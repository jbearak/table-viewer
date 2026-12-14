/* eslint-disable sonarjs/no-duplicate-string */
import * as React from "react";
import { flushSync } from "react-dom";
import { assert, assertNever, maybe } from "../common/support.js";
import { clamp, uniq, flatten, range, debounce } from "../common/collection-utils.js";
import {
    type EditableGridCell,
    type GridCell,
    GridCellKind,
    type GridSelection,
    isEditableGridCell,
    type Rectangle,
    isReadWriteCell,
    type InnerGridCell,
    InnerGridCellKind,
    CompactSelection,
    type Slice,
    isInnerOnlyCell,
    type ProvideEditorCallback,
    type GridColumn,
    isObjectEditorCallbackResult,
    type Item,
    type MarkerCell,
    type ValidatedGridCell,
    type ImageEditorType,
    type CustomCell,
    BooleanEmpty,
    BooleanIndeterminate,
    type FillHandleDirection,
    type EditListItem,
    type CellEditSource,
    type CellActiviationBehavior,
} from "../internal/data-grid/data-grid-types.js";
import DataGridSearch, { type DataGridSearchProps } from "../internal/data-grid-search/data-grid-search.js";
import type { RowMoveBlock } from "../internal/data-grid-dnd/data-grid-dnd.js";
import { browserIsOSX } from "../common/browser-detect.js";
import {
    getDataEditorTheme,
    makeCSSStyle,
    type FullTheme,
    type Theme,
    ThemeContext,
    mergeAndRealizeTheme,
} from "../common/styles.js";
import type { DataGridRef } from "../internal/data-grid/data-grid.js";
import { getScrollBarWidth, useDeepMemo, useEventListener, useStateWithReactiveInput, whenDefined } from "../common/utils.js";
import { MergedCellResolver } from "../internal/data-grid/merged-cell-resolver.js";
import {
    isGroupEqual,
    itemsAreEqual,
    itemIsInRect,
    gridSelectionHasItem,
    getFreezeTrailingHeight,
} from "../internal/data-grid/render/data-grid-lib.js";
import { GroupRename } from "./group-rename.js";
import { measureColumn, useColumnSizer } from "./use-column-sizer.js";
import { isHotkey } from "../common/is-hotkey.js";
import { type SelectionBlending, useSelectionBehavior } from "../internal/data-grid/use-selection-behavior.js";
import { useCellsForSelection } from "./use-cells-for-selection.js";
import { unquote, expandSelection, copyToClipboard, toggleBoolean, joinSelectionRanges } from "./data-editor-fns.js";
import { DataEditorContainer } from "../internal/data-editor-container/data-grid-container.js";
import { useAutoscroll } from "./use-autoscroll.js";
import type { CustomRenderer, CellRenderer, InternalCellRenderer } from "../cells/cell-types.js";
import {
    copyBufferContainsCut,
    cutSourceCells,
    decodeHTML,
    getCopyBufferContents,
    resolveCopyBufferValue,
    verifiedCopyOrigin,
    beginClipboardOperation,
    currentClipboardOperationId,
    resolveTextCopy,
    ownCopyCells,
    withoutCopyProvenance,
    type ClipboardAction,
    type CopyBuffer,
    type CutSourceCell,
    type CutSourceIdentity,
} from "./copy-paste.js";
import { useRemAdjuster } from "./use-rem-adjuster.js";
import { withAlpha } from "../internal/data-grid/color-parser.js";
import { combineRects, getClosestRect, pointInRect } from "../common/math.js";
import {
    type HeaderClickedEventArgs,
    type GroupHeaderClickedEventArgs,
    type CellClickedEventArgs,
    type FillPatternEventArgs,
    type GridMouseEventArgs,
    groupHeaderKind,
    outOfBoundsKind,
    type GridMouseCellEventArgs,
    headerKind,
    type GridDragEventArgs,
    mouseEventArgsAreEqual,
    type GridKeyEventArgs,
} from "../internal/data-grid/event-args.js";
import { type Keybinds, useKeybindingsWithDefaults } from "./data-editor-keybindings.js";
import type { Highlight } from "../internal/data-grid/render/data-grid-render.cells.js";

// Fork change: imported, not React.lazy. The webview is one bundle, so lazy
// loading saved nothing, and the first editor opened suspended for a task while
// the import settled. Keys typed in that gap reached the grid and reopened the
// editor with only the last of them.
import DataGridOverlayEditor from "../internal/data-grid-overlay-editor/data-grid-overlay-editor.js";

// There must be a better way
let idCounter = 0;

export interface RowMarkerOptions {
    kind: "checkbox" | "number" | "clickable-number" | "checkbox-visible" | "both" | "none";
    checkboxStyle?: "circle" | "square";
    startIndex?: number;
    /** Returns the number displayed for a zero-based grid row. Takes precedence over `startIndex`. */
    /** Return undefined while the display-to-source mapping is still loading. */
    getRowNumber?: (row: number) => number | undefined;
    width?: number;
    theme?: Partial<Theme>;
}

interface MouseState {
    readonly previousSelection?: GridSelection;
    readonly fillHandle?: boolean;
}

type Props = Partial<
    Omit<
        DataGridSearchProps,
        | "accessibilityHeight"
        | "canvasRef"
        | "cellXOffset"
        | "cellYOffset"
        | "className"
        | "clientSize"
        | "columns"
        | "disabledRows"
        | "enableGroups"
        | "firstColAccessible"
        | "firstColSticky"
        | "freezeColumns"
        | "hasAppendRow"
        | "getCellContent"
        | "getCellRenderer"
        | "getCellsForSelection"
        | "gridRef"
        | "groupHeaderHeight"
        | "headerHeight"
        | "isFilling"
        | "isFocused"
        | "imageWindowLoader"
        | "lockColumns"
        | "maxColumnWidth"
        | "mergedCells"
        | "minColumnWidth"
        | "nonGrowWidth"
        | "onCanvasBlur"
        | "onCanvasFocused"
        | "onCellFocused"
        | "onContextMenu"
        | "onDragEnd"
        | "onMouseDown"
        | "onMouseMove"
        | "onMouseUp"
        | "onVisibleRegionChanged"
        | "rowHeight"
        | "rows"
        | "scrollRef"
        | "searchInputRef"
        | "selectedColumns"
        | "selection"
        | "theme"
        | "translateX"
        | "translateY"
        | "verticalBorder"
    >
>;

type EmitEvents = "copy" | "paste" | "delete" | "fill-right" | "fill-down";

/**
 * Fork change: whether a key types one character, so that it starts an edit.
 * Upstream takes printable ASCII only, which ignores é, ж, or ü typed on a
 * layout that has them. A non-ASCII character with Alt is left out: on macOS
 * that is Option, whose characters double as shortcuts (Option+Shift+A types
 * Å and sorts).
 */
function isTypedCharacter(key: string, altKey: boolean): boolean {
    const code = key.codePointAt(0) ?? 0;
    if (Array.from(key).length !== 1 || code < 0x20 || code === 0x7f) return false;
    return code < 0x7f || !altKey;
}

function getSpanStops(cells: readonly (readonly GridCell[])[]): number[] {
    return uniq(
        flatten(
            flatten(cells)
                .filter(c => c.span !== undefined)
                .map(c => range((c.span?.[0] ?? 0) + 1, (c.span?.[1] ?? 0) + 1))
        )
    );
}

function shiftSelection(input: GridSelection, offset: number): GridSelection {
    if (input === undefined || offset === 0 || (input.columns.length === 0 && input.current === undefined))
        return input;

    return {
        current:
            input.current === undefined
                ? undefined
                : {
                      cell: [input.current.cell[0] + offset, input.current.cell[1]],
                      range: {
                          ...input.current.range,
                          x: input.current.range.x + offset,
                      },
                      rangeStack: input.current.rangeStack.map(r => ({
                          ...r,
                          x: r.x + offset,
                      })),
                  },
        rows: input.rows,
        columns: input.columns.offset(offset),
    };
}

/**
 * @category DataEditor
 */
export interface PasteRowsAdmission {
    /** Exact topology expected after installing only this admission's rows. */
    readonly topologyKey: unknown;
    rollback(): void;
}

/** A paste event's clipboard, taken while the event is live. */
interface CapturedPaste {
    readonly html?: string;
    readonly text?: string;
    /** The latest copy's token at that moment. */
    readonly operationId?: string;
    /** The host's own text copy, when the clipboard was it at that moment. */
    readonly textCopy?: CopyBuffer;
}

/**
 * Fork addition: where a paste lands, taken from the selection committed at
 * its gesture, in the topology and the grid mount it was taken in. A paste can
 * wait (for the host to grant editing, or behind another paste); a click
 * meanwhile does not move it, and a grid remounted meanwhile ends it.
 */
interface PasteDestination {
    readonly target: Item | undefined;
    readonly topologyKey: unknown;
    readonly mount: number;
    readonly id: PasteId;
}

/**
 * Fork addition: one paste, from its gesture to its end. Each host callback a
 * paste makes (`onPasteAdmission`, `onPaste`, `onPasteRowsNeeded`,
 * `onPasteTarget`, and `onCellsEdited` with source "paste") receives it, so a
 * host keeping state per paste reads that paste's own, never another's.
 */
export type PasteId = object;

/** The cell a paste into this selection starts at, in grid coordinates. */
function pasteTargetOf(gridSelection: GridSelection, rowMarkerOffset: number): Item | undefined {
    if (gridSelection.current !== undefined) {
        return [gridSelection.current.range.x, gridSelection.current.range.y];
    }
    if (gridSelection.columns.length === 1) return [gridSelection.columns.first() ?? 0, 0];
    if (gridSelection.rows.length === 1) return [rowMarkerOffset, gridSelection.rows.first() ?? 0];
    return undefined;
}

export interface DataEditorProps extends Props, Pick<DataGridSearchProps, "imageWindowLoader"> {
    /** Emitted whenever the user has requested the deletion of the selection.
     * @group Editing
     */
    readonly onDelete?: (selection: GridSelection) => boolean | GridSelection;
    /** Reports a workbook-aware paste that was refused before any cells changed. */
    readonly onClipboardPasteError?: (message: string) => void;
    /** Changes whenever an outstanding cut must be invalidated. */
    readonly cutValidationKey?: unknown;
    /** Stable worksheet identity used to validate a cut before a trailing row exists. */
    readonly clipboardSource?: string;
    readonly clipboardProjectionGeneration?: number;
    /**
     * Fork addition: merged cell ranges in cell coordinates (x = column,
     * y = row, width = column span, height = row span). Each range renders as
     * a single cell showing its anchor (top-left) cell's content. Ranges are
     * deep-memoized internally, so a new array with equal contents does not
     * defeat blitting. Overlapping, single-cell, and out-of-grid ranges are
     * ignored, as are ranges reaching into frozen trailing rows or crossing
     * the frozen-column boundary (their cells render unmerged).
     * @group Data
     */
    readonly mergedRanges?: readonly Rectangle[];
    /** Emitted whenever a cell edit is completed.
     * @group Editing
     */
    readonly onCellEdited?: (cell: Item, newValue: EditableGridCell) => void;
    /** Emitted whenever a cell mutation is completed and provides all edits inbound as a single batch.
     *
     * `source` names the gesture the batch came from. A consumer that groups
     * edits — an undo history, say — needs it to label and bound the operation,
     * and cannot recover it afterwards: paste and fill both cross asynchronous
     * clipboard and cell-loading work, so a marker set before the operation
     * could be overwritten by a second one before this callback arrived.
     *
     * Fork addition: `"stopped"` refuses like `"refused"`, but the host has
     * already said why, so a paste rolls back without its own message.
     * @group Editing
     */
    readonly onCellsEdited?: (
        newValues: readonly EditListItem[],
        source: CellEditSource,
        /** Fork addition: for a paste, the paste's id (see `PasteId`). */
        pasteId?: PasteId
    ) => boolean | "refused" | "stopped" | void;
    /** Emitted whenever a row append operation is requested. Append location can be set in callback.
     * @group Editing
     */
    readonly onRowAppended?: () => Promise<
        | "top"
        | "bottom"
        | number
        | { readonly row: number; readonly ready: () => boolean }
        | undefined
    > | void;
    /** Emitted when a column header should show a context menu. Usually right click.
     * @group Events
     */
    readonly onHeaderClicked?: (colIndex: number, event: HeaderClickedEventArgs) => void;
    /** Emitted when a group header is clicked.
     * @group Events
     */
    readonly onGroupHeaderClicked?: (colIndex: number, event: GroupHeaderClickedEventArgs) => void;
    /** Emitted whe the user wishes to rename a group.
     * @group Events
     */
    readonly onGroupHeaderRenamed?: (groupName: string, newVal: string) => void;
    /** Emitted when a cell is clicked.
     * @group Events
     */
    readonly onCellClicked?: (cell: Item, event: CellClickedEventArgs) => void;
    /** Emitted when a cell is activated, by pressing Enter, Space or double clicking it.
     * @group Events
     */
    readonly onCellActivated?: (cell: Item) => void;

    /**
     * Emitted whenever the user initiats a pattern fill using the fill handle. This event provides both
     * a patternSource region and a fillDestination region, and can be prevented.
     * @group Editing
     */
    readonly onFillPattern?: (event: FillPatternEventArgs) => void;
    /** Emitted when editing has finished, regardless of data changing or not.
     * @group Editing
     */
    readonly onFinishedEditing?: (newValue: GridCell | undefined, movement: Item) => void;
    /** Emitted when a column header should show a context menu. Usually right click.
     * @group Events
     */
    readonly onHeaderContextMenu?: (colIndex: number, event: HeaderClickedEventArgs) => void;
    /** Emitted when a group header should show a context menu. Usually right click.
     * @group Events
     */
    readonly onGroupHeaderContextMenu?: (colIndex: number, event: GroupHeaderClickedEventArgs) => void;
    /** Emitted when a cell should show a context menu. Usually right click.
     * @group Events
     */
    readonly onCellContextMenu?: (cell: Item, event: CellClickedEventArgs) => void;
    /** Used for validating cell values during editing.
     * @group Editing
     * @param cell The cell which is being validated.
     * @param newValue The new value being proposed.
     * @param prevValue The previous value before the edit.
     * @returns A return of false indicates the value will not be accepted. A value of
     * true indicates the value will be accepted. Returning a new GridCell will immediately coerce the value to match.
     */
    readonly validateCell?: (
        cell: Item,
        newValue: EditableGridCell,
        prevValue: GridCell
    ) => boolean | ValidatedGridCell;

    /** The columns to display in the data grid.
     * @group Data
     */
    readonly columns: readonly GridColumn[];

    /** Controls the trailing row used to insert new data into the grid.
     * @group Editing
     */
    readonly trailingRowOptions?: {
        /** If the trailing row should be tinted */
        readonly tint?: boolean;
        /** A hint string displayed on hover. Usually something like "New row" */
        readonly hint?: string;
        /** When set to true, the trailing row is always visible. */
        readonly sticky?: boolean;
        /** The icon to use for the cell. Either a GridColumnIcon or a member of the passed headerIcons */
        readonly addIcon?: string;
        /** Overrides the column to focus when a new row is created. */
        readonly targetColumn?: number | GridColumn;
    };
    /** Controls the height of the header row
     * @defaultValue 36
     * @group Style
     */
    readonly headerHeight?: number;
    /** Controls the header of the group header row
     * @defaultValue `headerHeight`
     * @group Style
     */
    readonly groupHeaderHeight?: number;

    /**
     * The number of rows in the grid.
     * @group Data
     */
    readonly rows: number;

    /** Determines if row markers should be automatically added to the grid.
     * Interactive row markers allow the user to select a row.
     *
     * - "clickable-number" renders a number that can be clicked to
     *   select the row
     * - "both" causes the row marker to show up as a number but
     *   reveal a checkbox when the marker is hovered.
     *
     * @defaultValue `none`
     * @group Style
     */
    readonly rowMarkers?: RowMarkerOptions["kind"] | RowMarkerOptions;
    /**
     * Sets the width of row markers in pixels, if unset row markers will automatically size.
     * @group Style
     * @deprecated Use `rowMarkers` instead.
     */
    readonly rowMarkerWidth?: number;
    /** Changes the starting index for row markers.
     * @defaultValue 1
     * @group Style
     * @deprecated Use `rowMarkers` instead.
     */
    readonly rowMarkerStartIndex?: number;

    /** Changes the theme of the row marker column
     * @group Style
     * @deprecated Use `rowMarkers` instead.
     */
    readonly rowMarkerTheme?: Partial<Theme>;

    /** Sets the width of the data grid.
     * @group Style
     */
    readonly width?: number | string;
    /** Sets the height of the data grid.
     * @group Style
     */
    readonly height?: number | string;
    /** Custom classname for data grid wrapper.
     * @group Style
     */
    readonly className?: string;

    /** If set to `default`, `gridSelection` will be coerced to always include full spans.
     * @group Selection
     * @defaultValue `default`
     */
    readonly spanRangeBehavior?: "default" | "allowPartial";

    /** Controls which types of selections can exist at the same time in the grid. If selection blending is set to
     * exclusive, the grid will clear other types of selections when the exclusive selection is made. By default row,
     * column, and range selections are exclusive.
     * @group Selection
     * @defaultValue `exclusive`
     * */
    readonly rangeSelectionBlending?: SelectionBlending;
    /** {@inheritDoc rangeSelectionBlending}
     * @group Selection
     */
    readonly columnSelectionBlending?: SelectionBlending;
    /** {@inheritDoc rangeSelectionBlending}
     * @group Selection
     */
    readonly rowSelectionBlending?: SelectionBlending;
    /** Controls if multi-selection is allowed. If disabled, shift/ctrl/command clicking will work as if no modifiers
     * are pressed.
     *
     * When range select is set to cell, only one cell may be selected at a time. When set to rect one one rect at a
     * time. The multi variants allow for multiples of the rect or cell to be selected.
     * @group Selection
     * @defaultValue `rect`
     */
    readonly rangeSelect?: "none" | "cell" | "rect" | "multi-cell" | "multi-rect";
    /** {@inheritDoc rangeSelect}
     * @group Selection
     * @defaultValue `multi`
     */
    readonly columnSelect?: "none" | "single" | "multi";
    /** {@inheritDoc rangeSelect}
     * @group Selection
     * @defaultValue `multi`
     */
    readonly rowSelect?: "none" | "single" | "multi";

    /** Sets the initial scroll Y offset.
     * @see {@link scrollOffsetX}
     * @group Advanced
     */
    readonly scrollOffsetY?: number;
    /** Sets the initial scroll X offset
     * @see {@link scrollOffsetY}
     * @group Advanced
     */
    readonly scrollOffsetX?: number;

    /** Determins the height of each row.
     * @group Style
     * @defaultValue 34
     */
    readonly rowHeight?: DataGridSearchProps["rowHeight"];
    /** Fires whenever the mouse moves
     * @group Events
     * @param args
     */
    readonly onMouseMove?: DataGridSearchProps["onMouseMove"];

    /**
     * The minimum width a column can be resized to.
     * @defaultValue 50
     * @group Style
     */
    readonly minColumnWidth?: DataGridSearchProps["minColumnWidth"];
    /**
     * The maximum width a column can be resized to.
     * @defaultValue 500
     * @group Style
     */
    readonly maxColumnWidth?: DataGridSearchProps["maxColumnWidth"];
    /**
     * The maximum width a column can be automatically sized to.
     * @defaultValue `maxColumnWidth`
     * @group Style
     */
    readonly maxColumnAutoWidth?: number;

    /**
     * Used to provide an override to the default image editor for the data grid. `provideEditor` may be a better
     * choice for most people.
     * @group Advanced
     * */
    readonly imageEditorOverride?: ImageEditorType;
    /**
     * If specified, it will be used to render Markdown, instead of the default Markdown renderer used by the Grid.
     * You'll want to use this if you need to process your Markdown for security purposes, or if you want to use a
     * renderer with different Markdown features.
     * @group Advanced
     */
    readonly markdownDivCreateNode?: (content: string) => DocumentFragment;

    /** Callback for providing a custom editor for a cell.
     * @group Editing
     */
    readonly provideEditor?: ProvideEditorCallback<GridCell>;
    /**
     * Allows coercion of pasted values.
     * @group Editing
     * @param val The pasted value
     * @param cell The cell being pasted into
     * @returns `undefined` to accept default behavior or a `GridCell` which should be used to represent the pasted value.
     */
    readonly coercePasteValue?: (val: string, cell: GridCell) => GridCell | undefined;

    /**
     * Emitted when the grid selection is cleared.
     * @group Selection
     */
    readonly onSelectionCleared?: () => void;

    /**
     * The current selection of the data grid. Contains all selected cells, ranges, rows, and columns.
     * Used in conjunction with {@link onGridSelectionChange}
     * method to implement a controlled selection.
     * @group Selection
     */
    readonly gridSelection?: GridSelection;
    /**
     * Emitted whenever the grid selection changes. Specifying
     * this function will make the grid’s selection controlled, so
     * so you will need to specify {@link gridSelection} as well. See
     * the "Controlled Selection" example for details.
     *
     * @param newSelection The new gridSelection as created by user input.
     * @group Selection
     */
    readonly onGridSelectionChange?: (newSelection: GridSelection) => void;
    /**
     * Emitted whenever the visible cells change, usually due to scrolling.
     * @group Events
     * @param range An inclusive range of all visible cells. May include cells obscured by UI elements such
     * as headers.
     * @param tx The x transform of the cell region.
     * @param ty The y transform of the cell region.
     * @param extras Contains information about the selected cell and
     * any visible freeze columns.
     */
    readonly onVisibleRegionChanged?: (
        range: Rectangle,
        tx: number,
        ty: number,
        extras: {
            /** The selected item if visible */
            selected?: Item;
            /** A selection of visible freeze columns
             * @deprecated
             */
            freezeRegion?: Rectangle;

            /**
             * All visible freeze regions
             */
            freezeRegions?: readonly Rectangle[];
        }
    ) => void;

    /**
     * The primary callback for getting cell data into the data grid.
     * @group Data
     * @param cell The location of the cell being requested.
     * @returns A valid GridCell to be rendered by the Grid.
     */
    readonly getCellContent: (cell: Item, mergePaint?: boolean) => GridCell;
    /**
     * Determines if row selection requires a modifier key to enable multi-selection or not. In auto mode it adapts to
     * touch or mouse environments automatically, in multi-mode it always acts as if the multi key (Ctrl) is pressed.
     * @group Editing
     * @defaultValue `auto`
     */
    readonly rowSelectionMode?: "auto" | "multi";

    /**
     * Add table headers to copied data.
     * @group Editing
     * @defaultValue `false`
     */
    readonly copyHeaders?: boolean;

    /**
     * Determins which keybindings are enabled.
     * @group Editing
     */
    readonly keybindings?: Partial<Keybinds>;

    /**
     * Determines if the data editor should immediately begin editing when the user types on a selected cell
     * @group Editing
     */
    readonly editOnType?: boolean;

    /**
     * Used to fetch large amounts of cells at once. Used for copy/paste, if unset copy will not work.
     *
     * `getCellsForSelection` is called when the user copies a selection to the clipboard or the data editor needs to
     * inspect data which may be outside the curently visible range. It must return a two-dimensional array (an array of
     * rows, where each row is an array of cells) of the cells in the selection's rectangle. Note that the rectangle can
     * include cells that are not currently visible.
     *
     * If `true` is passed instead of a callback, the data grid will internally use the `getCellContent` callback to
     * provide a basic implementation of `getCellsForSelection`. This can make it easier to light up more data grid
     * functionality, but may have negative side effects if your data source is not able to handle being queried for
     * data outside the normal window.
     *
     * If `getCellsForSelection` returns a thunk, the data may be loaded asynchronously, however the data grid may be
     * unable to properly react to column spans when performing range selections. Copying large amounts of data out of
     * the grid will depend on the performance of the thunk as well.
     * @group Data
     * @param {Rectangle} selection The range of requested cells
     * @param {AbortSignal} abortSignal A signal indicating the requested cells are no longer needed
     * @returns A row-major collection of cells or an async thunk which returns a row-major collection.
     */
    readonly getCellsForSelection?: DataGridSearchProps["getCellsForSelection"] | true;

    /**
     * Fork addition: the most whole rows a native copy or cut of a row
     * selection reads. Past it a copy takes the first rows only and a cut
     * takes nothing, and `onCopyRowsLimited` says which. Unset, no limit.
     */
    readonly maxCopyRows?: number;
    /** Fork addition: a row selection's cut was refused by `maxCopyRows`. A clipped copy is in `onCopyRows`. */
    /**
     * Called as a cut begins, before the selection is read for the clipboard.
     * Table Viewer: puts back cells a Save put on screen, so a cut takes what
     * the grid holds.
     */
    readonly onBeforeCut?: () => void;
    readonly onCopyRowsLimited?: (event: {
        readonly action: "copy" | "cut";
        readonly selected: number;
        readonly copied: number;
    }) => void;
    /**
     * Fork addition: a native copy or cut of a multiple selection (a range
     * with a `rangeStack`) was refused, as Excel refuses it: a copy whose
     * ranges share neither their rows nor their columns, or any cut. Nothing
     * is read or written and the clipboard keeps what it had.
     */
    readonly onMultipleSelectionsRefused?: (action: "copy" | "cut") => void;
    /**
     * Fork addition: a native copy or cut is about to read its cells for the
     * clipboard. `rows` are the grid rows it reads, as inclusive runs, and
     * `columns` the columns it copies (covered merge cells among them copy
     * blank, as `mergedRanges` says). `copied` is how many rows it reads and `selected` how many the selection
     * holds, more when `maxCopyRows` clips a copy. Returning false refuses the
     * copy or cut before any cell is read: nothing is written, the event's
     * default is prevented (the clipboard keeps what it had), and a cut runs
     * no `onBeforeCut` and does not replace the last clipboard operation.
     * Synchronous, so it runs while the event's clipboard is writable.
     * Table Viewer refuses both once the file changed on disk, refuses a cut
     * with rows not loaded, and warns of a copy with rows not loaded.
     */
    readonly captureCopyVersions?: (event: {
        readonly rows: readonly { readonly start: number; readonly end: number }[];
        readonly columns: readonly number[];
    }) => Promise<import("../../copied-cell-versions").CopiedVersions> | undefined;
    readonly onCopyRows?: (event: {
        readonly action: "copy" | "cut";
        readonly rows: readonly { readonly start: number; readonly end: number }[];
        readonly columns: readonly number[];
        readonly copied: number;
        readonly selected: number;
    }) => boolean | void;

    /** The number of columns which should remain in place when scrolling horizontally. The row marker column, if
     * enabled is always frozen and is not included in this count.
     * @defaultValue 0
     * @group Style
     */
    readonly freezeColumns?: DataGridSearchProps["freezeColumns"];

    /**
     * Controls the drawing of the left hand vertical border of a column. If set to a boolean value it controls all
     * borders.
     * @defaultValue `true`
     * @group Style
     */
    readonly verticalBorder?: DataGridSearchProps["verticalBorder"] | boolean;

    /**
     * Called when data is pasted into the grid. If left undefined, the `DataEditor` will operate in a
     * fallback mode and attempt to paste the text buffer into the current cell assuming the current cell is not
     * readonly and can accept the data type. If `onPaste` is set to false or the function returns false, the grid will
     * simply ignore paste. If `onPaste` evaluates to true the grid will attempt to split the data by tabs and newlines
     * and paste into available cells.
     *
     * The grid will not attempt to add additional rows if more data is pasted then can fit. In that case it is
     * advisable to simply return false from onPaste and handle the paste manually.
     *
     * Fork addition: a paste that moves a matched cut also receives the cut's
     * source cells, so the host can refuse the move before anything changes.
     * @group Editing
     */
    readonly onPaste?: ((
        target: Item,
        values: readonly (readonly string[])[],
        cutSources?: readonly CutSourceCell[],
        /** Fork addition: the paste's id (see `PasteId`). */
        pasteId?: PasteId,
    ) => boolean) | boolean;
    /** Admit enough rows for one rectangular paste before any destination cell changes. */
    readonly onPasteRowsNeeded?: (
        count: number,
        expectedTopologyKey: unknown,
        /** Fork addition: the paste's id (see `PasteId`). */
        pasteId?: PasteId,
    ) => Promise<boolean | PasteRowsAdmission>;
    /** Changes whenever numeric paste coordinates acquire a different meaning. */
    readonly pasteTopologyKey?: string | number;
    /**
     * Fork addition: asked before a paste into the focused grid reads its target.
     * The paste waits for the returned promise, then runs against the props of
     * the render committed by then, so a host can make the grid editable first.
     * A promise that resolves `false` drops the paste. `pasted` settles once
     * the paste has run, been dropped, or failed.
     */
    readonly onPasteAdmission?: (
        pasted: Promise<void>,
        target?: Item,
        pasteId?: PasteId,
    ) => Promise<unknown> | undefined;
    /**
     * Fork addition: where a paste's target, taken from the selection at its
     * gesture (in data columns, as `onPaste` has it), is now. Asked once its
     * clipboard is read and again once the rows it appends are in, so a host
     * that names its rows and columns by identity can follow them through a
     * re-sort, a column shown or hidden, or rows added above. Undefined: the
     * target is gone, and the paste stops, changing nothing. The answers must
     * agree, or the paste stops. Without it, the paste stops if the layout
     * changed at all since its gesture.
     */
    readonly onPasteTarget?: (gestureTarget: Item, pasteId?: PasteId) => Item | undefined;
    /**
     * Fork addition: asked before an overlay editor opens on an activatable cell.
     * Returning true means the host took the request and will call
     * `openOverlay` itself (or drop it); the grid opens nothing.
     */
    readonly onOverlayOpenRequest?: (cell: Item, initialValue: string | undefined) => boolean;
    /** Adds row state to the accessibility tree without changing visible cell text. */
    readonly getRowAccessibilityLabel?: (row: number) => string | undefined;

    /**
     * The theme used by the data grid to get all color and font information
     * @group Style
     */
    readonly theme?: Partial<Theme>;

    readonly renderers?: readonly InternalCellRenderer<InnerGridCell>[];

    /**
     * An array of custom renderers which can be used to extend the data grid.
     * @group Advanced
     */
    readonly customRenderers?: readonly CustomRenderer<any>[];

    /**
     * Scales most elements in the theme to match rem scaling automatically
     * @defaultValue false
     */
    readonly scaleToRem?: boolean;

    /**
     * Custom predicate function to decide whether the click event occurred outside the grid
     * Especially used when custom editor is opened with the portal and is outside the grid, but there is no possibility
     * to add a class "click-outside-ignore"
     * If this function is supplied and returns false, the click event is ignored
     */
    readonly isOutsideClick?: (e: MouseEvent | TouchEvent) => boolean;

    /**
     * Controls which directions fill is allowed in.
     */
    readonly allowedFillDirections?: FillHandleDirection;

    /**
     * Determines when a cell is considered activated and will emit the `onCellActivated` event. Generally an activated
     * cell will open to edit mode.
     */
    readonly cellActivationBehavior?: CellActiviationBehavior;

    /**
     * Controls if focus will trap inside the data grid when doing tab and caret navigation.
     */
    readonly trapFocus?: boolean;

    /**
     * Allows overriding the default amount of bloom (the size growth of the overlay editor)
     */
    readonly editorBloom?: readonly [number, number];
}

type ScrollToFn = (
    col: number | { amount: number; unit: "cell" | "px" },
    row: number | { amount: number; unit: "cell" | "px" },
    dir?: "horizontal" | "vertical" | "both",
    paddingX?: number,
    paddingY?: number,
    options?: {
        hAlign?: "start" | "center" | "end" | "start-if-oversized";
        vAlign?: "start" | "center" | "end";
    }
) => void;

/** @category DataEditor */
export interface DataEditorRef {
    /**
     * Programatically appends a row.
     * @param col The column index to focus in the new row.
     * @returns A promise which waits for the append to complete.
     */
    appendRow: (col: number, openOverlay?: boolean) => Promise<void>;
    /**
     * Triggers cells to redraw.
     */
    updateCells: DataGridRef["damage"];
    /**
     * Gets the screen space bounds of the requested item.
     */
    getBounds: DataGridRef["getBounds"];
    /**
     * Triggers the data grid to focus itself or the correct accessibility element.
     */
    focus: DataGridRef["focus"];
    /**
     * Closes the active overlay editor without emitting an edit.
     *
     * Consumers that need to preserve the live value must snapshot it before
     * calling this. This is intentionally imperative: changing provideEditor or
     * the controlled selection does not reliably unmount an overlay Glide has
     * already opened.
     */
    dismissOverlay: () => void;
    /**
     * Fork addition: opens the overlay editor on the selected cell as a key press
     * or double click would, without consulting `onOverlayOpenRequest`. Returns
     * false, having done nothing, when `cell` is not the selected cell, is
     * scrolled out of view, or does not allow an overlay.
     *
     * The editor is mounted before this returns. A host calls it from outside
     * any input event, where React would otherwise defer the render, and a key
     * pressed in that gap would reach the grid and open the editor again with
     * only that key.
     */
    openOverlay: (cell: Item, initialValue?: string) => boolean;
    /**
     * Generic API for emitting events as if they had been triggered via user interaction.
     */
    emit: (eventName: EmitEvents) => Promise<void>;
    /**
     * Scrolls to the desired cell or location in the grid.
     */
    scrollTo: ScrollToFn;
    /**
     * Causes the columns in the selection to have their natural size recomputed and re-emitted as a resize event.
     */
    remeasureColumns: (cols: CompactSelection) => void;
}

const loadingCell: GridCell = {
    kind: GridCellKind.Loading,
    allowOverlay: false,
};

const emptyGridSelection: GridSelection = {
    columns: CompactSelection.empty(),
    rows: CompactSelection.empty(),
    current: undefined,
};

const DataEditorImpl: React.ForwardRefRenderFunction<DataEditorRef, DataEditorProps> = (p, forwardedRef) => {
    const [gridSelectionInner, setGridSelectionInner] = React.useState<GridSelection>(emptyGridSelection);

    const [overlay, setOverlay] = React.useState<{
        target: Rectangle;
        content: GridCell;
        theme: FullTheme;
        initialValue: string | undefined;
        cell: Item;
        highlight: boolean;
        forceEditMode: boolean;
    }>();
    const searchInputRef = React.useRef<HTMLInputElement | null>(null);
    const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
    const [mouseState, setMouseState] = React.useState<MouseState>();
    const scrollRef = React.useRef<HTMLDivElement | null>(null);
    const lastSent = React.useRef<[number, number]>();

    const safeWindow = typeof window === "undefined" ? null : window;

    const {
        imageEditorOverride,
        getRowThemeOverride,
        markdownDivCreateNode,
        width,
        height,
        columns: columnsIn,
        rows,
        getCellContent,
        onCellClicked,
        onCellActivated,
        onFillPattern,
        onFinishedEditing,
        coercePasteValue,
        drawHeader: drawHeaderIn,
        drawCell: drawCellIn,
        editorBloom,
        onHeaderClicked,
        onColumnProposeMove,
        spanRangeBehavior = "default",
        onGroupHeaderClicked,
        onCellContextMenu,
        className,
        onHeaderContextMenu,
        getCellsForSelection: getCellsForSelectionIn,
        maxCopyRows,
        onCopyRowsLimited,
        onCopyRows,
        captureCopyVersions,
        onBeforeCut,
        onMultipleSelectionsRefused,
        onGroupHeaderContextMenu,
        onGroupHeaderRenamed,
        onCellEdited,
        onCellsEdited,
        onSearchResultsChanged: onSearchResultsChangedIn,
        searchResults,
        onSearchValueChange,
        searchValue,
        onKeyDown: onKeyDownIn,
        onKeyUp: onKeyUpIn,
        keybindings: keybindingsIn,
        editOnType = true,
        onRowAppended,
        onColumnMoved,
        validateCell: validateCellIn,
        highlightRegions: highlightRegionsIn,
        mergedRanges: mergedRangesIn,
        rangeSelect = "rect",
        columnSelect = "multi",
        rowSelect = "multi",
        rangeSelectionBlending = "exclusive",
        columnSelectionBlending = "exclusive",
        rowSelectionBlending = "exclusive",
        onDelete: onDeleteIn,
        onDragStart,
        onMouseMove,
        onPaste,
        onPasteRowsNeeded,
        pasteTopologyKey,
        onPasteAdmission,
        onPasteTarget,
        onOverlayOpenRequest,
        getRowAccessibilityLabel,
        onClipboardPasteError,
        cutValidationKey,
        clipboardSource,
        clipboardProjectionGeneration,
        copyHeaders = false,
        freezeColumns = 0,
        cellActivationBehavior = "second-click",
        rowSelectionMode = "auto",
        onHeaderMenuClick,
        getGroupDetails,
        onSearchClose: onSearchCloseIn,
        onItemHovered,
        onSelectionCleared,
        showSearch: showSearchIn,
        onVisibleRegionChanged,
        gridSelection: gridSelectionOuter,
        onGridSelectionChange,
        minColumnWidth: minColumnWidthIn = 50,
        maxColumnWidth: maxColumnWidthIn = 500,
        maxColumnAutoWidth: maxColumnAutoWidthIn,
        provideEditor,
        trailingRowOptions,
        freezeTrailingRows = 0,
        allowedFillDirections = "orthogonal",
        scrollOffsetX,
        scrollOffsetY,
        verticalBorder,
        onDragOverCell,
        onDrop,
        onColumnResize: onColumnResizeIn,
        onColumnResizeEnd: onColumnResizeEndIn,
        onColumnResizeStart: onColumnResizeStartIn,
        customRenderers: additionalRenderers,
        fillHandle,
        drawFocusRing = true,
        experimental,
        fixedShadowX,
        fixedShadowY,
        headerIcons,
        imageWindowLoader,
        initialSize,
        isDraggable,
        onDragLeave,
        onRowMoved,
        canMoveRows,
        onRowProposeMove,
        canMoveColumns,
        getColumnAccessibilityLabel,
        overscrollX: overscrollXIn,
        overscrollY: overscrollYIn,
        preventDiagonalScrolling,
        rightElement,
        rightElementProps,
        trapFocus = false,
        smoothScrollX,
        smoothScrollY,
        scaleToRem = false,
        rowHeight: rowHeightIn = 34,
        headerHeight: headerHeightIn = 36,
        groupHeaderHeight: groupHeaderHeightIn = headerHeightIn,
        theme: themeIn,
        isOutsideClick,
        renderers,
    } = p;

    const rowMarkersObj = typeof p.rowMarkers === "string" ? undefined : p.rowMarkers;

    const rowMarkers = rowMarkersObj?.kind ?? (p.rowMarkers as RowMarkerOptions["kind"]) ?? "none";
    const rowMarkerWidthRaw = rowMarkersObj?.width ?? p.rowMarkerWidth;
    const rowMarkerStartIndex = rowMarkersObj?.startIndex ?? p.rowMarkerStartIndex ?? 1;
    const getRowMarkerNumber = rowMarkersObj?.getRowNumber;
    const rowMarkerTheme = rowMarkersObj?.theme ?? p.rowMarkerTheme;
    const rowMarkerCheckboxStyle = rowMarkersObj?.checkboxStyle ?? "square";

    const minColumnWidth = Math.max(minColumnWidthIn, 20);
    const maxColumnWidth = Math.max(maxColumnWidthIn, minColumnWidth);
    const maxColumnAutoWidth = Math.max(maxColumnAutoWidthIn ?? maxColumnWidth, minColumnWidth);

    const docStyle = React.useMemo(() => {
        if (typeof window === "undefined") return { fontSize: "16px" };
        return window.getComputedStyle(document.documentElement);
    }, []);

    const remSize = React.useMemo(() => Number.parseFloat(docStyle.fontSize), [docStyle]);

    const { rowHeight, headerHeight, groupHeaderHeight, theme, overscrollX, overscrollY } = useRemAdjuster({
        groupHeaderHeight: groupHeaderHeightIn,
        headerHeight: headerHeightIn,
        overscrollX: overscrollXIn,
        overscrollY: overscrollYIn,
        remSize,
        rowHeight: rowHeightIn,
        scaleToRem,
        theme: themeIn,
    });

    const keybindings = useKeybindingsWithDefaults(keybindingsIn);

    const rowMarkerWidth = rowMarkerWidthRaw ?? (rows > 10_000 ? 48 : rows > 1000 ? 44 : rows > 100 ? 36 : 32);
    const hasRowMarkers = rowMarkers !== "none";
    const rowMarkerOffset = hasRowMarkers ? 1 : 0;
    const showTrailingBlankRow = onRowAppended !== undefined;
    const lastRowSticky = trailingRowOptions?.sticky === true;

    const [showSearchInner, setShowSearchInner] = React.useState(false);
    const showSearch = showSearchIn ?? showSearchInner;

    const onSearchClose = React.useCallback(() => {
        if (onSearchCloseIn !== undefined) {
            onSearchCloseIn();
        } else {
            setShowSearchInner(false);
        }
    }, [onSearchCloseIn]);

    // Fork addition: build the merged-range resolver in mangled (inner)
    // coordinates. Deep-memo the ranges first so callers passing a fresh but
    // content-equal array every render keep a stable resolver identity —
    // computeCanBlit compares it by reference. The grid bounds let the
    // resolver drop ranges that would index columns or rows that don't
    // exist, and the freeze parameters drop merges reaching into frozen
    // trailing rows or crossing the frozen-column boundary — those cells
    // occupy screen positions no single merged rectangle can describe, so
    // they render (and behave) as ordinary unmerged cells.
    const mergedRanges = useDeepMemo(mergedRangesIn);
    const mergedCells = React.useMemo(() => {
        if (mergedRanges === undefined || mergedRanges.length === 0) return undefined;
        const resolver = new MergedCellResolver(
            mergedRanges,
            rowMarkerOffset,
            columnsIn.length + rowMarkerOffset,
            rows - freezeTrailingRows,
            freezeColumns + rowMarkerOffset
        );
        return resolver.isEmpty ? undefined : resolver;
    }, [mergedRanges, rowMarkerOffset, columnsIn.length, rows, freezeTrailingRows, freezeColumns]);

    const gridSelectionOuterMangled: GridSelection | undefined = React.useMemo((): GridSelection | undefined => {
        return gridSelectionOuter === undefined ? undefined : shiftSelection(gridSelectionOuter, rowMarkerOffset);
    }, [gridSelectionOuter, rowMarkerOffset]);
    const gridSelection = gridSelectionOuterMangled ?? gridSelectionInner;

    const abortControllerRef = React.useRef() as React.MutableRefObject<AbortController>;
    if (abortControllerRef.current === undefined) abortControllerRef.current = new AbortController();

    React.useEffect(() => () => abortControllerRef?.current.abort(), []);

    const [getCellsForSelection, getCellsForSeletionDirect] = useCellsForSelection(
        getCellsForSelectionIn,
        getCellContent,
        rowMarkerOffset,
        abortControllerRef.current,
        rows
    );

    const validateCell = React.useCallback<NonNullable<typeof validateCellIn>>(
        (cell, newValue, prevValue) => {
            if (validateCellIn === undefined) return true;
            const item: Item = [cell[0] - rowMarkerOffset, cell[1]];
            return validateCellIn?.(item, newValue, prevValue);
        },
        [rowMarkerOffset, validateCellIn]
    );

    const expectedExternalGridSelection = React.useRef<GridSelection | undefined>(gridSelectionOuter);
    const setGridSelection = React.useCallback(
        (newVal: GridSelection, expand: boolean): void => {
            if (expand) {
                newVal = expandSelection(
                    newVal,
                    getCellsForSelection,
                    rowMarkerOffset,
                    spanRangeBehavior,
                    abortControllerRef.current
                );
            }
            // Fork addition: every selection reaching this chokepoint holds
            // the merged-cell invariants — the active cell is a merge anchor
            // (never a covered cell) and the range never cuts a merge in
            // half (fixpoint growth). Producers that need directional
            // semantics (navigation stepping past a merge) resolve those
            // before calling here.
            if (mergedCells !== undefined && newVal.current !== undefined) {
                const [anchorCol, anchorRow] = mergedCells.anchorOf(...newVal.current.cell);
                const expandedRange = mergedCells.expandRange(newVal.current.range);
                if (
                    expandedRange !== newVal.current.range ||
                    anchorCol !== newVal.current.cell[0] ||
                    anchorRow !== newVal.current.cell[1]
                ) {
                    newVal = {
                        ...newVal,
                        current: {
                            ...newVal.current,
                            cell: [anchorCol, anchorRow],
                            range: expandedRange,
                        },
                    };
                }
            }
            if (onGridSelectionChange !== undefined) {
                expectedExternalGridSelection.current = shiftSelection(newVal, -rowMarkerOffset);
                onGridSelectionChange(expectedExternalGridSelection.current);
            } else {
                setGridSelectionInner(newVal);
            }
        },
        [onGridSelectionChange, getCellsForSelection, rowMarkerOffset, spanRangeBehavior, mergedCells]
    );

    // Fork change: the column whose border was pressed. The columns can
    // change while the border is held; a call for an index that no longer
    // holds a column names this one (only the pressed index can be such a
    // call: the grid skips the selection's other columns that are gone).
    const resizePressedColumnRef = React.useRef<GridColumn>();

    const onColumnResize = whenDefined(
        onColumnResizeIn,
        React.useCallback<NonNullable<typeof onColumnResizeIn>>(
            (_, w, ind, wg) => {
                const column = columnsIn[ind - rowMarkerOffset] ?? resizePressedColumnRef.current;
                if (column === undefined) return;
                onColumnResizeIn?.(column, w, ind - rowMarkerOffset, wg);
            },
            [onColumnResizeIn, rowMarkerOffset, columnsIn]
        )
    );

    const onColumnResizeEnd = whenDefined(
        onColumnResizeEndIn,
        React.useCallback<NonNullable<typeof onColumnResizeEndIn>>(
            (_, w, ind, wg) => {
                const column = columnsIn[ind - rowMarkerOffset] ?? resizePressedColumnRef.current;
                if (column === undefined) return;
                onColumnResizeEndIn?.(column, w, ind - rowMarkerOffset, wg);
            },
            [onColumnResizeEndIn, rowMarkerOffset, columnsIn]
        )
    );

    // Defined whenever any resize callback is, so the pressed column is
    // always recorded.
    const onColumnResizeStart = whenDefined(
        onColumnResizeStartIn ?? onColumnResizeIn ?? onColumnResizeEndIn,
        React.useCallback<NonNullable<typeof onColumnResizeStartIn>>(
            (_, w, ind, wg) => {
                resizePressedColumnRef.current = columnsIn[ind - rowMarkerOffset];
                onColumnResizeStartIn?.(columnsIn[ind - rowMarkerOffset], w, ind - rowMarkerOffset, wg);
            },
            [onColumnResizeStartIn, rowMarkerOffset, columnsIn]
        )
    );

    const drawHeader = whenDefined(
        drawHeaderIn,
        React.useCallback<NonNullable<typeof drawHeaderIn>>(
            (args, draw) => {
                return drawHeaderIn?.({ ...args, columnIndex: args.columnIndex - rowMarkerOffset }, draw) ?? false;
            },
            [drawHeaderIn, rowMarkerOffset]
        )
    );

    const drawCell = whenDefined(
        drawCellIn,
        React.useCallback<NonNullable<typeof drawCellIn>>(
            (args, draw) => {
                return drawCellIn?.({ ...args, col: args.col - rowMarkerOffset }, draw) ?? false;
            },
            [drawCellIn, rowMarkerOffset]
        )
    );

    const onDelete = React.useCallback<NonNullable<DataEditorProps["onDelete"]>>(
        sel => {
            if (onDeleteIn !== undefined) {
                const result = onDeleteIn(shiftSelection(sel, -rowMarkerOffset));
                if (typeof result === "boolean") {
                    return result;
                }
                return shiftSelection(result, rowMarkerOffset);
            }
            return true;
        },
        [onDeleteIn, rowMarkerOffset]
    );

    const [setCurrent, setSelectedRows, setSelectedColumns] = useSelectionBehavior(
        gridSelection,
        setGridSelection,
        rangeSelectionBlending,
        columnSelectionBlending,
        rowSelectionBlending,
        rangeSelect
    );

    const mergedTheme = React.useMemo(() => {
        return mergeAndRealizeTheme(getDataEditorTheme(), theme);
    }, [theme]);

    const [clientSize, setClientSize] = React.useState<readonly [number, number, number]>([0, 0, 0]);

    const rendererMap = React.useMemo(() => {
        if (renderers === undefined) return {};
        const result: Partial<Record<InnerGridCellKind | GridCellKind, InternalCellRenderer<InnerGridCell>>> = {};
        for (const r of renderers) {
            result[r.kind] = r;
        }
        return result;
    }, [renderers]);

    const getCellRenderer: <T extends InnerGridCell>(cell: T) => CellRenderer<T> | undefined = React.useCallback(
        <T extends InnerGridCell>(cell: T) => {
            if (cell.kind !== GridCellKind.Custom) {
                return rendererMap[cell.kind] as unknown as CellRenderer<T>;
            }
            return additionalRenderers?.find(x => x.isMatch(cell)) as CellRenderer<T>;
        },
        [additionalRenderers, rendererMap]
    );

    // eslint-disable-next-line prefer-const
    let { sizedColumns: columns, nonGrowWidth } = useColumnSizer(
        columnsIn,
        rows,
        getCellsForSeletionDirect,
        clientSize[0] - (rowMarkerOffset === 0 ? 0 : rowMarkerWidth) - clientSize[2],
        minColumnWidth,
        maxColumnAutoWidth,
        mergedTheme,
        getCellRenderer,
        abortControllerRef.current
    );
    if (rowMarkers !== "none") nonGrowWidth += rowMarkerWidth;

    const enableGroups = React.useMemo(() => {
        return columns.some(c => c.group !== undefined);
    }, [columns]);

    const totalHeaderHeight = enableGroups ? headerHeight + groupHeaderHeight : headerHeight;

    const numSelectedRows = gridSelection.rows.length;
    const rowMarkerChecked =
        rowMarkers === "none" ? undefined : numSelectedRows === 0 ? false : numSelectedRows === rows ? true : undefined;

    const mangledCols = React.useMemo(() => {
        if (rowMarkers === "none") return columns;
        return [
            {
                title: "",
                width: rowMarkerWidth,
                icon: undefined,
                hasMenu: false,
                style: "normal" as const,
                themeOverride: rowMarkerTheme,
                rowMarker: rowMarkerCheckboxStyle,
                rowMarkerChecked,
            },
            ...columns,
        ];
    }, [rowMarkers, columns, rowMarkerWidth, rowMarkerTheme, rowMarkerCheckboxStyle, rowMarkerChecked]);

    const [visibleRegionY, visibleRegionTy] = React.useMemo(() => {
        return [
            scrollOffsetY !== undefined && typeof rowHeight === "number" ? Math.floor(scrollOffsetY / rowHeight) : 0,
            scrollOffsetY !== undefined && typeof rowHeight === "number" ? -(scrollOffsetY % rowHeight) : 0,
        ];
    }, [scrollOffsetY, rowHeight]);

    type VisibleRegion = Rectangle & {
        /** value in px */
        tx?: number;
        /** value in px */
        ty?: number;
        extras?: {
            selected?: Item;
            /**
             * @deprecated
             */
            freezeRegion?: Rectangle;

            /**
             * All visible freeze regions
             */
            freezeRegions?: readonly Rectangle[];
        };
    };

    const visibleRegionRef = React.useRef<VisibleRegion>({
        height: 1,
        width: 1,
        x: 0,
        y: 0,
    });
    const visibleRegionInput = React.useMemo<VisibleRegion>(
        () => ({
            x: visibleRegionRef.current.x,
            y: visibleRegionY,
            width: visibleRegionRef.current.width ?? 1,
            height: visibleRegionRef.current.height ?? 1,
            // tx: 'TODO',
            ty: visibleRegionTy,
        }),
        [visibleRegionTy, visibleRegionY]
    );

    const hasJustScrolled = React.useRef(false);

    const [visibleRegion, setVisibleRegion, empty] = useStateWithReactiveInput<VisibleRegion>(visibleRegionInput);
    React.useLayoutEffect(() => {
        visibleRegionRef.current = visibleRegion;
    }, [visibleRegion]);

    const vScrollReady = (visibleRegion.height ?? 1) > 1;
    React.useLayoutEffect(() => {
        if (scrollOffsetY !== undefined && scrollRef.current !== null && vScrollReady) {
            if (scrollRef.current.scrollTop === scrollOffsetY) return;
            scrollRef.current.scrollTop = scrollOffsetY;
            if (scrollRef.current.scrollTop !== scrollOffsetY) {
                empty();
            }
            hasJustScrolled.current = true;
        }
    }, [scrollOffsetY, vScrollReady, empty]);

    const hScrollReady = (visibleRegion.width ?? 1) > 1;
    React.useLayoutEffect(() => {
        if (scrollOffsetX !== undefined && scrollRef.current !== null && hScrollReady) {
            if (scrollRef.current.scrollLeft === scrollOffsetX) return;
            scrollRef.current.scrollLeft = scrollOffsetX;
            if (scrollRef.current.scrollLeft !== scrollOffsetX) {
                empty();
            }
            hasJustScrolled.current = true;
        }
    }, [scrollOffsetX, hScrollReady, empty]);

    const cellXOffset = visibleRegion.x + rowMarkerOffset;
    const cellYOffset = visibleRegion.y;

    const gridRef = React.useRef<DataGridRef | null>(null);
    // A cut is valid only until the next edit and can be pasted once. The ID is
    // also embedded in our private HTML payload, so arbitrary clipboard HTML
    // cannot request source deletion.
    const pendingCutOperationIdRef = React.useRef<string | undefined>();
    const pendingClipboardOperationIdRef = React.useRef<string | undefined>();
    const pendingCutCellsRef = React.useRef<CutSourceIdentity | undefined>();
    const pasteTopologyKeyRef = React.useRef(pasteTopologyKey);
    // Fork addition: this mount of the grid, which a paste begun in it must
    // still be in after each wait (see PasteDestination).
    const pasteMountRef = React.useRef(0);
    React.useEffect(() => () => {
        pasteMountRef.current += 1;
    }, []);
    const onPasteTargetRef = React.useRef(onPasteTarget);
    onPasteTargetRef.current = onPasteTarget;
    // Fork addition: the paste handler current when the clipboard has been
    // read, not the one this paste's run began with: the grid it judges for
    // (its columns, which of them are removed) may have changed while it read.
    const onPasteRef = React.useRef(onPaste);
    onPasteRef.current = onPaste;
    React.useLayoutEffect(() => {
        pasteTopologyKeyRef.current = pasteTopologyKey;
    }, [pasteTopologyKey]);
    React.useLayoutEffect(() => {
        pendingCutOperationIdRef.current = undefined;
        pendingCutCellsRef.current = undefined;
    }, [cutValidationKey]);

    const focus = React.useCallback((immediate?: boolean) => {
        if (immediate === true) {
            gridRef.current?.focus();
        } else {
            window.requestAnimationFrame(() => {
                gridRef.current?.focus();
            });
        }
    }, []);

    const mangledRows = showTrailingBlankRow ? rows + 1 : rows;

    const mangledOnCellsEdited = React.useCallback<NonNullable<typeof onCellsEdited>>(
        (items: readonly EditListItem[], source: CellEditSource, pasteId?: PasteId) => {
            const mangledItems =
                rowMarkerOffset === 0
                    ? items
                    : items.map(x => ({
                          ...x,
                          location: [x.location[0] - rowMarkerOffset, x.location[1]] as const,
                      }));
            // Fork addition: a paste's id, to hosts that keep state per paste.
            const r = pasteId === undefined
                ? onCellsEdited?.(mangledItems, source)
                : onCellsEdited?.(mangledItems, source, pasteId);

            if (r !== "refused" && r !== "stopped") {
                pendingCutOperationIdRef.current = undefined;
                pendingCutCellsRef.current = undefined;
            }

            if (r !== true && r !== "refused" && r !== "stopped") {
                for (const i of mangledItems) onCellEdited?.(i.location, i.value);
            }

            return r;
        },
        [onCellEdited, onCellsEdited, rowMarkerOffset]
    );

    const [fillHighlightRegion, setFillHighlightRegion] = React.useState<Rectangle | undefined>();

    // this will generally be undefined triggering the memo less often
    const highlightRange =
        gridSelection.current !== undefined &&
        gridSelection.current.range.width * gridSelection.current.range.height > 1
            ? gridSelection.current.range
            : undefined;

    const highlightFocus = drawFocusRing ? gridSelection.current?.cell : undefined;
    const highlightFocusCol = highlightFocus?.[0];
    const highlightFocusRow = highlightFocus?.[1];

    const highlightRegions = React.useMemo(() => {
        if (
            (highlightRegionsIn === undefined || highlightRegionsIn.length === 0) &&
            (highlightRange ?? highlightFocusCol ?? highlightFocusRow ?? fillHighlightRegion) === undefined
        )
            return undefined;

        const regions: Highlight[] = [];

        if (highlightRegionsIn !== undefined) {
            for (const r of highlightRegionsIn) {
                const maxWidth = mangledCols.length - r.range.x - rowMarkerOffset;
                if (maxWidth > 0) {
                    regions.push({
                        color: r.color,
                        range: {
                            ...r.range,
                            x: r.range.x + rowMarkerOffset,
                            width: Math.min(maxWidth, r.range.width),
                        },
                        style: r.style,
                    });
                }
            }
        }

        if (fillHighlightRegion !== undefined) {
            regions.push({
                color: withAlpha(mergedTheme.accentColor, 0),
                range: fillHighlightRegion,
                style: "dashed",
            });
        }

        if (highlightRange !== undefined) {
            regions.push({
                color: withAlpha(mergedTheme.accentColor, 0.5),
                range: highlightRange,
                style: "solid-outline",
            });
        }

        if (highlightFocusCol !== undefined && highlightFocusRow !== undefined) {
            regions.push({
                color: mergedTheme.accentColor,
                range: {
                    x: highlightFocusCol,
                    y: highlightFocusRow,
                    width: 1,
                    height: 1,
                },
                style: "solid-outline",
            });
        }

        return regions.length > 0 ? regions : undefined;
    }, [
        fillHighlightRegion,
        highlightRange,
        highlightFocusCol,
        highlightFocusRow,
        highlightRegionsIn,
        mangledCols.length,
        mergedTheme.accentColor,
        rowMarkerOffset,
    ]);

    const mangledColsRef = React.useRef(mangledCols);
    React.useLayoutEffect(() => {
        mangledColsRef.current = mangledCols;
    }, [mangledCols]);
    const getMangledCellContent = React.useCallback(
        ([col, row]: Item, forceStrict: boolean = false, mergePaint = false): InnerGridCell => {
            const isTrailing = showTrailingBlankRow && row === mangledRows - 1;
            const isRowMarkerCol = col === 0 && hasRowMarkers;
            if (isRowMarkerCol) {
                if (isTrailing) {
                    return loadingCell;
                }
                return {
                    kind: InnerGridCellKind.Marker,
                    allowOverlay: false,
                    checkboxStyle: rowMarkerCheckboxStyle,
                    checked: gridSelection?.rows.hasIndex(row) === true,
                    markerKind: rowMarkers === "clickable-number" ? "number" : rowMarkers,
                    row: getRowMarkerNumber === undefined
                        ? rowMarkerStartIndex + row
                        : getRowMarkerNumber(row),
                    // Fork change: a row move starts from a press inside the
                    // selected block, so markers keep their plain look.
                    drawHandle: false,
                    cursor: rowMarkers === "clickable-number" ? "pointer" : undefined,
                };
            } else if (isTrailing) {
                //If the grid is empty, we will return text
                const isFirst = col === rowMarkerOffset;

                const maybeFirstColumnHint = isFirst ? trailingRowOptions?.hint ?? "" : "";
                const c = mangledColsRef.current[col];

                if (c?.trailingRowOptions?.disabled === true) {
                    return loadingCell;
                } else {
                    const hint = c?.trailingRowOptions?.hint ?? maybeFirstColumnHint;
                    const icon = c?.trailingRowOptions?.addIcon ?? trailingRowOptions?.addIcon;
                    return {
                        kind: InnerGridCellKind.NewRow,
                        hint,
                        allowOverlay: false,
                        icon,
                    };
                }
            } else {
                const outerCol = col - rowMarkerOffset;
                if (forceStrict || experimental?.strict === true) {
                    const vr = visibleRegionRef.current;
                    const isOutsideMainArea =
                        vr.x > outerCol ||
                        outerCol > vr.x + vr.width ||
                        vr.y > row ||
                        row > vr.y + vr.height ||
                        row >= rowsRef.current;
                    const isSelected = outerCol === vr.extras?.selected?.[0] && row === vr.extras?.selected[1];
                    let isInFreezeArea = false;
                    if (vr.extras?.freezeRegions !== undefined) {
                        for (const fr of vr.extras.freezeRegions) {
                            if (pointInRect(fr, outerCol, row)) {
                                isInFreezeArea = true;
                                break;
                            }
                        }
                    }

                    // Fork addition: a merge anchor may sit outside the
                    // visible region while its merge is still on screen; the
                    // renderer reads the anchor's content, so it must not be
                    // swapped for a loading cell.
                    const mergeAnchor = mergedCells?.getRange(col, row);
                    const isVisibleMergeAnchor =
                        mergeAnchor !== undefined && mergeAnchor.x === col && mergeAnchor.y === row;
                    if (isOutsideMainArea && !isSelected && !isInFreezeArea && !isVisibleMergeAnchor) {
                        return loadingCell;
                    }
                }
                let result = mergePaint ? getCellContent([outerCol, row], true) : getCellContent([outerCol, row]);
                if (rowMarkerOffset !== 0 && result.span !== undefined) {
                    result = {
                        ...result, // FIXME: Mutate
                        span: [result.span[0] + rowMarkerOffset, result.span[1] + rowMarkerOffset],
                    };
                }
                return result;
            }
        },
        [
            showTrailingBlankRow,
            mangledRows,
            hasRowMarkers,
            rowMarkerCheckboxStyle,
            gridSelection?.rows,
            rowMarkers,
            rowMarkerStartIndex,
            getRowMarkerNumber,
            onRowMoved,
            rowMarkerOffset,
            trailingRowOptions?.hint,
            trailingRowOptions?.addIcon,
            experimental?.strict,
            mergedCells,
            getCellContent,
        ]
    );
    const getMangledCellContentRef = React.useRef(getMangledCellContent);
    React.useLayoutEffect(() => {
        getMangledCellContentRef.current = getMangledCellContent;
    }, [getMangledCellContent]);
    // Fork addition: a paste that waited for rows commits through the edit
    // callback rendered with them. The one from the render the paste began in
    // has never seen those rows, so it cannot place an edit on them.
    const mangledOnCellsEditedRef = React.useRef(mangledOnCellsEdited);
    React.useLayoutEffect(() => {
        mangledOnCellsEditedRef.current = mangledOnCellsEdited;
    }, [mangledOnCellsEdited]);

    const mangledGetGroupDetails = React.useCallback<NonNullable<DataEditorProps["getGroupDetails"]>>(
        group => {
            let result = getGroupDetails?.(group) ?? { name: group };
            if (onGroupHeaderRenamed !== undefined && group !== "") {
                result = {
                    // FIXME: Mutate
                    icon: result.icon,
                    name: result.name,
                    overrideTheme: result.overrideTheme,
                    actions: [
                        ...(result.actions ?? []),
                        {
                            title: "Rename",
                            icon: "renameIcon",
                            onClick: e =>
                                setRenameGroup({
                                    group: result.name,
                                    bounds: e.bounds,
                                }),
                        },
                    ],
                };
            }
            return result;
        },
        [getGroupDetails, onGroupHeaderRenamed]
    );

    const setOverlaySimple = React.useCallback(
        (val: Omit<NonNullable<typeof overlay>, "theme">) => {
            const [col, row] = val.cell;
            const column = mangledCols[col];
            const groupTheme =
                column?.group !== undefined ? mangledGetGroupDetails(column.group)?.overrideTheme : undefined;
            const colTheme = column?.themeOverride;
            const rowTheme = getRowThemeOverride?.(row);

            setOverlay({
                ...val,
                theme: mergeAndRealizeTheme(mergedTheme, groupTheme, colTheme, rowTheme, val.content.themeOverride),
            });
        },
        [getRowThemeOverride, mangledCols, mangledGetGroupDetails, mergedTheme]
    );

    const reselect = React.useCallback(
        (bounds: Rectangle, fromKeyboard: boolean, initialValue?: string, requested = false) => {
            if (gridSelection.current === undefined) return;

            const [col, row] = gridSelection.current.cell;
            const c = getMangledCellContent([col, row]);
            if (c.kind !== GridCellKind.Boolean && c.allowOverlay) {
                // Fork addition: the host may take the request and open the
                // overlay later through `openOverlay`.
                if (!requested && onOverlayOpenRequest?.([col - rowMarkerOffset, row], initialValue) === true) {
                    return;
                }
                let content = c;
                if (initialValue !== undefined) {
                    switch (content.kind) {
                        case GridCellKind.Number: {
                            const d = maybe(() => (initialValue === "-" ? -0 : Number.parseFloat(initialValue)), 0);
                            content = {
                                ...content,
                                data: Number.isNaN(d) ? 0 : d,
                            };
                            break;
                        }
                        case GridCellKind.Text:
                        case GridCellKind.Markdown:
                        case GridCellKind.Uri:
                            content = {
                                ...content,
                                data: initialValue,
                            };
                            break;
                    }
                }

                setOverlaySimple({
                    target: bounds,
                    content,
                    initialValue,
                    cell: [col, row],
                    highlight: initialValue === undefined,
                    forceEditMode: initialValue !== undefined,
                });
            } else if (c.kind === GridCellKind.Boolean && fromKeyboard && c.readonly !== true) {
                mangledOnCellsEdited(
                    [
                        {
                            location: gridSelection.current.cell,
                            value: {
                                ...c,
                                data: toggleBoolean(c.data),
                            },
                        },
                    ],
                    "edit"
                );
                gridRef.current?.damage([{ cell: gridSelection.current.cell }]);
            }
        },
        [
            getMangledCellContent,
            gridSelection,
            mangledOnCellsEdited,
            onOverlayOpenRequest,
            rowMarkerOffset,
            setOverlaySimple,
        ]
    );

    const focusOnRowFromTrailingBlankRow = React.useCallback(
        (col: number, row: number) => {
            const bounds = gridRef.current?.getBounds(col, row);
            if (bounds === undefined || scrollRef.current === null) {
                return;
            }

            const content = getMangledCellContent([col, row]);
            if (!content.allowOverlay) {
                return;
            }

            setOverlaySimple({
                target: bounds,
                content,
                initialValue: undefined,
                highlight: true,
                cell: [col, row],
                forceEditMode: true,
            });
        },
        [getMangledCellContent, setOverlaySimple]
    );

    const scrollTo = React.useCallback<ScrollToFn>(
        (col, row, dir = "both", paddingX = 0, paddingY = 0, options = undefined): void => {
            if (scrollRef.current !== null) {
                const grid = gridRef.current;
                const canvas = canvasRef.current;

                const trueCol = typeof col !== "number" ? (col.unit === "cell" ? col.amount : undefined) : col;
                const trueRow = typeof row !== "number" ? (row.unit === "cell" ? row.amount : undefined) : row;
                const desiredX = typeof col !== "number" && col.unit === "px" ? col.amount : undefined;
                const desiredY = typeof row !== "number" && row.unit === "px" ? row.amount : undefined;
                if (grid !== null && canvas !== null) {
                    let targetRect: Rectangle = {
                        x: 0,
                        y: 0,
                        width: 0,
                        height: 0,
                    };

                    let scrollX = 0;
                    let scrollY = 0;

                    if (trueCol !== undefined || trueRow !== undefined) {
                        targetRect = grid.getBounds((trueCol ?? 0) + rowMarkerOffset, trueRow ?? 0) ?? targetRect;
                        if (targetRect.width === 0 || targetRect.height === 0) return;
                    }

                    const scrollBounds = canvas.getBoundingClientRect();
                    const scale = scrollBounds.width / canvas.offsetWidth;

                    if (desiredX !== undefined) {
                        targetRect = {
                            ...targetRect,
                            x: desiredX - scrollBounds.left - scrollRef.current.scrollLeft,
                            width: 1,
                        };
                    }
                    if (desiredY !== undefined) {
                        targetRect = {
                            ...targetRect,
                            y: desiredY + scrollBounds.top - scrollRef.current.scrollTop,
                            height: 1,
                        };
                    }

                    if (targetRect !== undefined) {
                        const bounds = {
                            x: targetRect.x - paddingX,
                            y: targetRect.y - paddingY,
                            width: targetRect.width + 2 * paddingX,
                            height: targetRect.height + 2 * paddingY,
                        };

                        let frozenWidth = 0;
                        for (let i = 0; i < freezeColumns; i++) {
                            frozenWidth += columns[i].width;
                        }
                        let trailingRowHeight = 0;
                        const freezeTrailingRowsEffective = freezeTrailingRows + (lastRowSticky ? 1 : 0);
                        if (freezeTrailingRowsEffective > 0) {
                            trailingRowHeight = getFreezeTrailingHeight(
                                mangledRows,
                                freezeTrailingRowsEffective,
                                rowHeight
                            );
                        }

                        // scrollBounds is already scaled
                        let sLeft = frozenWidth * scale + scrollBounds.left + rowMarkerOffset * rowMarkerWidth * scale;
                        let sRight = scrollBounds.right;
                        let sTop = scrollBounds.top + totalHeaderHeight * scale;
                        let sBottom = scrollBounds.bottom - trailingRowHeight * scale;

                        const minx = targetRect.width + paddingX * 2;
                        switch (options?.hAlign) {
                            case "start-if-oversized":
                                if (minx <= sRight - sLeft) break;
                                sRight = sLeft + minx;
                                break;
                            case "start":
                                sRight = sLeft + minx;
                                break;
                            case "end":
                                sLeft = sRight - minx;
                                break;
                            case "center":
                                sLeft = Math.floor((sLeft + sRight) / 2) - minx / 2;
                                sRight = sLeft + minx;
                                break;
                        }

                        const miny = targetRect.height + paddingY * 2;
                        switch (options?.vAlign) {
                            case "start":
                                sBottom = sTop + miny;
                                break;
                            case "end":
                                sTop = sBottom - miny;
                                break;
                            case "center":
                                sTop = Math.floor((sTop + sBottom) / 2) - miny / 2;
                                sBottom = sTop + miny;
                                break;
                        }

                        if (sLeft > bounds.x) {
                            scrollX = bounds.x - sLeft;
                        } else if (sRight < bounds.x + bounds.width) {
                            scrollX = bounds.x + bounds.width - sRight;
                        }

                        if (sTop > bounds.y) {
                            scrollY = bounds.y - sTop;
                        } else if (sBottom < bounds.y + bounds.height) {
                            scrollY = bounds.y + bounds.height - sBottom;
                        }

                        if (dir === "vertical" || (typeof col === "number" && col < freezeColumns)) {
                            scrollX = 0;
                        } else if (
                            dir === "horizontal" ||
                            (typeof row === "number" && row >= mangledRows - freezeTrailingRowsEffective)
                        ) {
                            scrollY = 0;
                        }

                        if (scrollX !== 0 || scrollY !== 0) {
                            // Remove scaling as scrollTo method is unaffected by transform scale.
                            if (scale !== 1) {
                                scrollX /= scale;
                                scrollY /= scale;
                            }
                            scrollRef.current.scrollTo(
                                scrollX + scrollRef.current.scrollLeft,
                                scrollY + scrollRef.current.scrollTop
                            );
                        }
                    }
                }
            }
        },
        [
            rowMarkerOffset,
            freezeTrailingRows,
            rowMarkerWidth,
            totalHeaderHeight,
            freezeColumns,
            columns,
            mangledRows,
            lastRowSticky,
            rowHeight,
        ]
    );

    const focusCallback = React.useRef(focusOnRowFromTrailingBlankRow);
    const getCellContentRef = React.useRef(getCellContent);
    const rowsRef = React.useRef(rows);
    React.useLayoutEffect(() => {
        focusCallback.current = focusOnRowFromTrailingBlankRow;
        getCellContentRef.current = getCellContent;
        rowsRef.current = rows;
    }, [focusOnRowFromTrailingBlankRow, getCellContent, rows]);
    const appendRow = React.useCallback(
        async (col: number, openOverlay: boolean = true): Promise<void> => {
            const c = mangledCols[col];
            if (c?.trailingRowOptions?.disabled === true) {
                return;
            }
            const appendResult = onRowAppended?.();

            let r: "top" | "bottom" | number | {
                readonly row: number;
                readonly ready: () => boolean;
            } | undefined = undefined;
            let bottom = true;
            if (appendResult !== undefined) {
                r = await appendResult;
                if (r === "top") bottom = false;
                if (typeof r === "number" || typeof r === "object") bottom = false;
            }

            let backoff = 0;
            const doFocus = () => {
                if (typeof r === "object" ? !r.ready() : rowsRef.current <= rows) {
                    if (backoff < 500) {
                        window.setTimeout(doFocus, backoff);
                    }
                    backoff = 50 + backoff * 2;
                    return;
                }

                const row = typeof r === "number"
                    ? r
                    : typeof r === "object"
                        ? r.row
                        : bottom ? rows : 0;
                scrollToRef.current(col - rowMarkerOffset, row);
                setCurrent(
                    {
                        cell: [col, row],
                        range: {
                            x: col,
                            y: row,
                            width: 1,
                            height: 1,
                        },
                    },
                    false,
                    false,
                    "edit"
                );

                const cell = getCellContentRef.current([col - rowMarkerOffset, row]);
                if (cell.allowOverlay && isReadWriteCell(cell) && cell.readonly !== true && openOverlay) {
                    // wait for scroll to have a chance to process
                    window.setTimeout(() => {
                        focusCallback.current(col, row);
                    }, 0);
                }
            };
            // Queue up to allow the consumer to react to the event and let us check if they did
            doFocus();
        },
        [mangledCols, onRowAppended, rowMarkerOffset, rows, setCurrent]
    );

    const getCustomNewRowTargetColumn = React.useCallback(
        (mangledCol: number): number | undefined => {
            const col = mangledCol - rowMarkerOffset;
            const customTargetColumn =
                columns[col]?.trailingRowOptions?.targetColumn ?? trailingRowOptions?.targetColumn;

            if (typeof customTargetColumn === "number") {
                return customTargetColumn + rowMarkerOffset;
            }

            if (typeof customTargetColumn === "object") {
                const maybeIndex = columnsIn.indexOf(customTargetColumn);
                if (maybeIndex >= 0) {
                    return maybeIndex + rowMarkerOffset;
                }
            }

            return undefined;
        },
        [columns, columnsIn, rowMarkerOffset, trailingRowOptions?.targetColumn]
    );

    const lastSelectedRowRef = React.useRef<number>();
    const lastSelectedColRef = React.useRef<number>();

    const themeForCell = React.useCallback(
        (cell: InnerGridCell, pos: Item): FullTheme => {
            const [col, row] = pos;
            return mergeAndRealizeTheme(
                mergedTheme,
                mangledCols[col]?.themeOverride,
                getRowThemeOverride?.(row),
                cell.themeOverride
            );
        },
        [getRowThemeOverride, mangledCols, mergedTheme]
    );

    const handleSelect = React.useCallback(
        (args: GridMouseEventArgs) => {
            const isMultiKey = browserIsOSX.value ? args.metaKey : args.ctrlKey;
            const isMultiRow = isMultiKey && rowSelect === "multi";
            const isMultiCol = isMultiKey && columnSelect === "multi";
            const [col, row] = args.location;
            const selectedColumns = gridSelection.columns;
            const selectedRows = gridSelection.rows;
            const [cellCol, cellRow] = gridSelection.current?.cell ?? [];
            // eslint-disable-next-line unicorn/prefer-switch
            if (args.kind === "cell") {
                lastSelectedColRef.current = undefined;

                lastMouseSelectLocation.current = [col, row];

                if (col === 0 && hasRowMarkers) {
                    if (
                        (showTrailingBlankRow === true && row === rows) ||
                        rowMarkers === "number" ||
                        rowSelect === "none"
                    )
                        return;

                    const markerCell = getMangledCellContent(args.location);
                    if (markerCell.kind !== InnerGridCellKind.Marker) {
                        return;
                    }

                    // Fork change: upstream made a marker select only through
                    // its checkbox once rows could move; here a marker press
                    // selects as it always has, and the drag layer arms a move
                    // only for a press inside the selected block.

                    setOverlay(undefined);
                    focus();
                    const isSelected = selectedRows.hasIndex(row);

                    const lastHighlighted = lastSelectedRowRef.current;
                    if (
                        rowSelect === "multi" &&
                        (args.shiftKey || args.isLongTouch === true) &&
                        lastHighlighted !== undefined &&
                        selectedRows.hasIndex(lastHighlighted)
                    ) {
                        const newSlice: Slice = [Math.min(lastHighlighted, row), Math.max(lastHighlighted, row) + 1];

                        if (isMultiRow || rowSelectionMode === "multi") {
                            setSelectedRows(undefined, newSlice, true);
                        } else {
                            setSelectedRows(CompactSelection.fromSingleSelection(newSlice), undefined, isMultiRow);
                        }
                    } else if (isMultiRow || args.isTouch || rowSelectionMode === "multi") {
                        if (isSelected) {
                            setSelectedRows(selectedRows.remove(row), undefined, true);
                        } else {
                            setSelectedRows(undefined, row, true);
                            lastSelectedRowRef.current = row;
                        }
                    } else if (isSelected && selectedRows.length === 1) {
                        setSelectedRows(CompactSelection.empty(), undefined, isMultiKey);
                    } else {
                        setSelectedRows(CompactSelection.fromSingleSelection(row), undefined, isMultiKey);
                        lastSelectedRowRef.current = row;
                    }
                } else if (col >= rowMarkerOffset && showTrailingBlankRow && row === rows) {
                    const customTargetColumn = getCustomNewRowTargetColumn(col);
                    void appendRow(customTargetColumn ?? col);
                } else {
                    if (cellCol !== col || cellRow !== row) {
                        const cell = getMangledCellContent(args.location);
                        const renderer = getCellRenderer(cell);

                        if (renderer?.onSelect !== undefined) {
                            let prevented = false;
                            renderer.onSelect({
                                ...args,
                                cell,
                                posX: args.localEventX,
                                posY: args.localEventY,
                                bounds: args.bounds,
                                preventDefault: () => (prevented = true),
                                theme: themeForCell(cell, args.location),
                            });
                            if (prevented) {
                                return;
                            }
                        }
                        const isLastStickyRow = lastRowSticky && row === rows;

                        const startedFromLastSticky =
                            lastRowSticky && gridSelection !== undefined && gridSelection.current?.cell[1] === rows;

                        if (
                            (args.shiftKey || args.isLongTouch === true) &&
                            cellCol !== undefined &&
                            cellRow !== undefined &&
                            gridSelection.current !== undefined &&
                            !startedFromLastSticky
                        ) {
                            if (isLastStickyRow) {
                                // If we're making a selection and shift click in to the last sticky row,
                                // just drop the event. Don't kill the selection.
                                return;
                            }

                            const left = Math.min(col, cellCol);
                            const right = Math.max(col, cellCol);
                            const top = Math.min(row, cellRow);
                            const bottom = Math.max(row, cellRow);
                            setCurrent(
                                {
                                    ...gridSelection.current,
                                    range: {
                                        x: left,
                                        y: top,
                                        width: right - left + 1,
                                        height: bottom - top + 1,
                                    },
                                },
                                true,
                                isMultiKey,
                                "click"
                            );
                            lastSelectedRowRef.current = undefined;
                            focus();
                        } else {
                            setCurrent(
                                {
                                    cell: [col, row],
                                    range: { x: col, y: row, width: 1, height: 1 },
                                },
                                true,
                                isMultiKey,
                                "click"
                            );
                            lastSelectedRowRef.current = undefined;
                            setOverlay(undefined);
                            focus();
                        }
                    }
                }
            } else if (args.kind === "header") {
                lastMouseSelectLocation.current = [col, row];
                setOverlay(undefined);
                if (hasRowMarkers && col === 0) {
                    lastSelectedRowRef.current = undefined;
                    lastSelectedColRef.current = undefined;
                    if (rowSelect === "multi") {
                        if (selectedRows.length !== rows) {
                            setSelectedRows(CompactSelection.fromSingleSelection([0, rows]), undefined, isMultiKey);
                        } else {
                            setSelectedRows(CompactSelection.empty(), undefined, isMultiKey);
                        }
                        focus();
                    }
                } else {
                    const lastCol = lastSelectedColRef.current;
                    if (
                        columnSelect === "multi" &&
                        (args.shiftKey || args.isLongTouch === true) &&
                        lastCol !== undefined &&
                        selectedColumns.hasIndex(lastCol)
                    ) {
                        const newSlice: Slice = [Math.min(lastCol, col), Math.max(lastCol, col) + 1];

                        if (isMultiCol) {
                            setSelectedColumns(undefined, newSlice, isMultiKey);
                        } else {
                            setSelectedColumns(CompactSelection.fromSingleSelection(newSlice), undefined, isMultiKey);
                        }
                    } else if (isMultiCol) {
                        if (selectedColumns.hasIndex(col)) {
                            setSelectedColumns(selectedColumns.remove(col), undefined, isMultiKey);
                        } else {
                            setSelectedColumns(undefined, col, isMultiKey);
                        }
                        lastSelectedColRef.current = col;
                    } else if (columnSelect !== "none") {
                        setSelectedColumns(CompactSelection.fromSingleSelection(col), undefined, isMultiKey);
                        lastSelectedColRef.current = col;
                    }
                    lastSelectedRowRef.current = undefined;
                    focus();
                }
            } else if (args.kind === groupHeaderKind) {
                lastMouseSelectLocation.current = [col, row];
            } else if (args.kind === outOfBoundsKind && !args.isMaybeScrollbar) {
                setGridSelection(emptyGridSelection, false);
                setOverlay(undefined);
                focus();
                onSelectionCleared?.();
                lastSelectedRowRef.current = undefined;
                lastSelectedColRef.current = undefined;
            }
        },
        [
            appendRow,
            columnSelect,
            focus,
            getCellRenderer,
            getCustomNewRowTargetColumn,
            getMangledCellContent,
            gridSelection,
            hasRowMarkers,
            lastRowSticky,
            onSelectionCleared,
            onRowMoved,
            rowMarkerOffset,
            rowMarkers,
            rowSelect,
            rowSelectionMode,
            rows,
            setCurrent,
            setGridSelection,
            setSelectedColumns,
            setSelectedRows,
            showTrailingBlankRow,
            themeForCell,
        ]
    );
    const isActivelyDraggingHeader = React.useRef(false);
    const lastMouseSelectLocation = React.useRef<readonly [number, number]>();
    const touchDownArgs = React.useRef(visibleRegion);
    const mouseDownData = React.useRef<{
        time: number;
        button: number;
        location: Item;
    }>();
    const onMouseDown = React.useCallback(
        (args: GridMouseEventArgs) => {
            isPrevented.current = false;
            touchDownArgs.current = visibleRegionRef.current;
            if (args.button !== 0 && args.button !== 1) {
                mouseDownData.current = undefined;
                return;
            }

            const time = performance.now();
            mouseDownData.current = {
                button: args.button,
                time,
                location: args.location,
            };

            if (args?.kind === "header") {
                isActivelyDraggingHeader.current = true;
            }

            const fh = args.kind === "cell" && args.isFillHandle;

            if (!fh && args.kind !== "cell" && args.isEdge) return;

            setMouseState({
                previousSelection: gridSelection,
                fillHandle: fh,
            });
            lastMouseSelectLocation.current = undefined;

            if (!args.isTouch && args.button === 0 && !fh) {
                handleSelect(args);
            } else if (!args.isTouch && args.button === 1) {
                lastMouseSelectLocation.current = args.location;
            }
        },
        [gridSelection, handleSelect]
    );

    const [renameGroup, setRenameGroup] = React.useState<{
        group: string;
        bounds: Rectangle;
    }>();

    const handleGroupHeaderSelection = React.useCallback(
        (args: GridMouseEventArgs) => {
            if (args.kind !== groupHeaderKind || columnSelect !== "multi") {
                return;
            }
            const isMultiKey = browserIsOSX.value ? args.metaKey : args.ctrlKey;
            const [col] = args.location;
            const selectedColumns = gridSelection.columns;

            if (col < rowMarkerOffset) return;

            const needle = mangledCols[col];
            let start = col;
            let end = col;
            for (let i = col - 1; i >= rowMarkerOffset; i--) {
                if (!isGroupEqual(needle.group, mangledCols[i].group)) break;
                start--;
            }

            for (let i = col + 1; i < mangledCols.length; i++) {
                if (!isGroupEqual(needle.group, mangledCols[i].group)) break;
                end++;
            }

            focus();

            if (isMultiKey) {
                if (selectedColumns.hasAll([start, end + 1])) {
                    let newVal = selectedColumns;
                    for (let index = start; index <= end; index++) {
                        newVal = newVal.remove(index);
                    }
                    setSelectedColumns(newVal, undefined, isMultiKey);
                } else {
                    setSelectedColumns(undefined, [start, end + 1], isMultiKey);
                }
            } else {
                setSelectedColumns(CompactSelection.fromSingleSelection([start, end + 1]), undefined, isMultiKey);
            }
        },
        [columnSelect, focus, gridSelection.columns, mangledCols, rowMarkerOffset, setSelectedColumns]
    );

    const isPrevented = React.useRef(false);

    const normalSizeColumn = React.useCallback(
        async (col: number): Promise<void> => {
            if (getCellsForSelection !== undefined && onColumnResize !== undefined) {
                const start = visibleRegionRef.current.y;
                const end = visibleRegionRef.current.height;
                let cells = getCellsForSelection(
                    {
                        x: col,
                        y: start,
                        width: 1,
                        height: Math.min(end, rows - start),
                    },
                    abortControllerRef.current.signal
                );
                if (typeof cells !== "object") {
                    cells = await cells();
                }
                const inputCol = columns[col - rowMarkerOffset];
                const offscreen = document.createElement("canvas");
                const ctx = offscreen.getContext("2d", { alpha: false });
                if (ctx !== null) {
                    ctx.font = mergedTheme.baseFontFull;
                    const newCol = measureColumn(
                        ctx,
                        mergedTheme,
                        inputCol,
                        0,
                        cells,
                        minColumnWidth,
                        maxColumnAutoWidth,
                        false,
                        getCellRenderer
                    );
                    onColumnResize?.(inputCol, newCol.width, col, newCol.width);
                    // Fork change: a fit is a whole resize gesture, so it ends like
                    // one. Without the end call the consumer cannot tell a finished
                    // fit from a drag still in progress.
                    onColumnResizeEnd?.(inputCol, newCol.width, col, newCol.width);
                }
            }
        },
        [
            columns,
            getCellsForSelection,
            maxColumnAutoWidth,
            mergedTheme,
            minColumnWidth,
            onColumnResize,
            onColumnResizeEnd,
            rowMarkerOffset,
            rows,
            getCellRenderer,
        ]
    );

    const [scrollDir, setScrollDir] = React.useState<GridMouseEventArgs["scrollEdge"]>();

    const fillPattern = React.useCallback(
        async (previousSelection: GridSelection, currentSelection: GridSelection) => {
            const patternRange = previousSelection.current?.range;

            if (
                patternRange === undefined ||
                getCellsForSelection === undefined ||
                currentSelection.current === undefined
            ) {
                return;
            }
            const currentRange = currentSelection.current.range;

            if (onFillPattern !== undefined) {
                let canceled = false;
                onFillPattern({
                    fillDestination: { ...currentRange, x: currentRange.x - rowMarkerOffset },
                    patternSource: { ...patternRange, x: patternRange.x - rowMarkerOffset },
                    preventDefault: () => (canceled = true),
                });
                if (canceled) return;
            }

            let cells = getCellsForSelection(patternRange, abortControllerRef.current.signal);
            if (typeof cells !== "object") cells = await cells();

            const pattern = cells;

            // loop through all cells in currentSelection.current.range
            const editItemList: EditListItem[] = [];
            for (let x = 0; x < currentRange.width; x++) {
                for (let y = 0; y < currentRange.height; y++) {
                    const cell: Item = [currentRange.x + x, currentRange.y + y];
                    if (itemIsInRect(cell, patternRange)) continue;
                    const patternCell = pattern[y % patternRange.height][x % patternRange.width];
                    if (isInnerOnlyCell(patternCell) || !isReadWriteCell(patternCell)) continue;
                    editItemList.push({
                        location: cell,
                        value: { ...patternCell },
                    });
                }
            }
            mangledOnCellsEdited(editItemList, "fill");

            gridRef.current?.damage(
                editItemList.map(c => ({
                    cell: c.location,
                }))
            );
        },
        [getCellsForSelection, mangledOnCellsEdited, onFillPattern, rowMarkerOffset]
    );

    const fillRight = React.useCallback(() => {
        if (gridSelection.current === undefined || gridSelection.current.range.width <= 1) return;

        const firstColSelection = {
            ...gridSelection,
            current: {
                ...gridSelection.current,
                range: {
                    ...gridSelection.current.range,
                    width: 1,
                },
            },
        };

        void fillPattern(firstColSelection, gridSelection);
    }, [fillPattern, gridSelection]);

    const fillDown = React.useCallback(() => {
        if (gridSelection.current === undefined || gridSelection.current.range.height <= 1) return;

        const firstRowSelection = {
            ...gridSelection,
            current: {
                ...gridSelection.current,
                range: {
                    ...gridSelection.current.range,
                    height: 1,
                },
            },
        };

        void fillPattern(firstRowSelection, gridSelection);
    }, [fillPattern, gridSelection]);

    const onMouseUp = React.useCallback(
        (args: GridMouseEventArgs, isOutside: boolean) => {
            const mouse = mouseState;
            setMouseState(undefined);
            setFillHighlightRegion(undefined);
            setScrollDir(undefined);
            isActivelyDraggingHeader.current = false;

            if (isOutside) return;

            if (
                mouse?.fillHandle === true &&
                gridSelection.current !== undefined &&
                mouse.previousSelection?.current !== undefined
            ) {
                if (fillHighlightRegion === undefined) return;
                const newRange = {
                    ...gridSelection,
                    current: {
                        ...gridSelection.current,
                        range: combineRects(mouse.previousSelection.current.range, fillHighlightRegion),
                    },
                };
                void fillPattern(mouse.previousSelection, newRange);
                setGridSelection(newRange, true);
                return;
            }

            const [col, row] = args.location;
            const [lastMouseDownCol, lastMouseDownRow] = lastMouseSelectLocation.current ?? [];

            const preventDefault = () => {
                isPrevented.current = true;
            };

            const handleMaybeClick = (a: GridMouseCellEventArgs): boolean => {
                const isValidClick = a.isTouch || (lastMouseDownCol === col && lastMouseDownRow === row);
                if (isValidClick) {
                    onCellClicked?.([col - rowMarkerOffset, row], {
                        ...a,
                        preventDefault,
                    });
                }
                if (a.button === 1) return !isPrevented.current;
                if (!isPrevented.current) {
                    const c = getMangledCellContent(args.location);
                    const r = getCellRenderer(c);
                    if (r !== undefined && r.onClick !== undefined && isValidClick) {
                        const newVal = r.onClick({
                            ...a,
                            cell: c,
                            posX: a.localEventX,
                            posY: a.localEventY,
                            bounds: a.bounds,
                            theme: themeForCell(c, args.location),
                            preventDefault,
                        });
                        if (newVal !== undefined && !isInnerOnlyCell(newVal) && isEditableGridCell(newVal)) {
                            mangledOnCellsEdited([{ location: a.location, value: newVal }], "edit");
                            gridRef.current?.damage([
                                {
                                    cell: a.location,
                                },
                            ]);
                        }
                    }
                    if (isPrevented.current || gridSelection.current === undefined) return false;

                    let shouldActivate = false;
                    switch (c.activationBehaviorOverride ?? cellActivationBehavior) {
                        case "double-click":
                        case "second-click": {
                            if (mouse?.previousSelection?.current?.cell === undefined) break;
                            const [selectedCol, selectedRow] = gridSelection.current.cell;
                            const [prevCol, prevRow] = mouse.previousSelection.current.cell;
                            const isClickOnSelected =
                                col === selectedCol && col === prevCol && row === selectedRow && row === prevRow;
                            shouldActivate =
                                isClickOnSelected &&
                                (a.isDoubleClick === true || cellActivationBehavior === "second-click");
                            break;
                        }
                        case "single-click": {
                            shouldActivate = true;
                            break;
                        }
                    }
                    if (shouldActivate) {
                        onCellActivated?.([col - rowMarkerOffset, row]);
                        reselect(a.bounds, false);
                        return true;
                    }
                }
                return false;
            };

            const clickLocation = args.location[0] - rowMarkerOffset;
            if (args.isTouch) {
                const vr = visibleRegionRef.current;
                const touchVr = touchDownArgs.current;
                if (vr.x !== touchVr.x || vr.y !== touchVr.y) {
                    // we scrolled, abort
                    return;
                }
                // take care of context menus first if long pressed item is already selected
                if (args.isLongTouch === true) {
                    if (args.kind === "cell" && itemsAreEqual(gridSelection.current?.cell, args.location)) {
                        onCellContextMenu?.([clickLocation, args.location[1]], {
                            ...args,
                            preventDefault,
                        });
                        return;
                    } else if (args.kind === "header" && gridSelection.columns.hasIndex(col)) {
                        onHeaderContextMenu?.(clickLocation, { ...args, preventDefault });
                        return;
                    } else if (args.kind === groupHeaderKind) {
                        if (clickLocation < 0) {
                            return;
                        }

                        onGroupHeaderContextMenu?.(clickLocation, { ...args, preventDefault });
                        return;
                    }
                }
                if (args.kind === "cell") {
                    // click that cell
                    if (!handleMaybeClick(args)) {
                        handleSelect(args);
                    }
                } else if (args.kind === groupHeaderKind) {
                    onGroupHeaderClicked?.(clickLocation, { ...args, preventDefault });
                } else {
                    if (args.kind === headerKind) {
                        onHeaderClicked?.(clickLocation, {
                            ...args,
                            preventDefault,
                        });
                    }
                    handleSelect(args);
                }
                return;
            }

            if (args.kind === "header") {
                if (clickLocation < 0) {
                    return;
                }

                if (args.isEdge) {
                    if (args.isDoubleClick === true) {
                        void normalSizeColumn(col);
                    }
                } else if (args.button === 0 && col === lastMouseDownCol && row === lastMouseDownRow) {
                    onHeaderClicked?.(clickLocation, { ...args, preventDefault });
                }
            }

            if (args.kind === groupHeaderKind) {
                if (clickLocation < 0) {
                    return;
                }

                if (args.button === 0 && col === lastMouseDownCol && row === lastMouseDownRow) {
                    onGroupHeaderClicked?.(clickLocation, { ...args, preventDefault });
                    if (!isPrevented.current) {
                        handleGroupHeaderSelection(args);
                    }
                }
            }

            if (args.kind === "cell" && (args.button === 0 || args.button === 1)) {
                handleMaybeClick(args);
            }

            lastMouseSelectLocation.current = undefined;
        },
        [
            mouseState,
            gridSelection,
            rowMarkerOffset,
            fillHighlightRegion,
            fillPattern,
            setGridSelection,
            onCellClicked,
            getMangledCellContent,
            getCellRenderer,
            cellActivationBehavior,
            themeForCell,
            mangledOnCellsEdited,
            onCellActivated,
            reselect,
            onCellContextMenu,
            onHeaderContextMenu,
            onGroupHeaderContextMenu,
            handleSelect,
            onGroupHeaderClicked,
            onHeaderClicked,
            normalSizeColumn,
            handleGroupHeaderSelection,
        ]
    );

    const onMouseMoveImpl = React.useCallback(
        (args: GridMouseEventArgs) => {
            const a: GridMouseEventArgs = {
                ...args, // FIXME: Mutate
                location: [args.location[0] - rowMarkerOffset, args.location[1]] as any,
            };
            onMouseMove?.(a);

            if (mouseState !== undefined && args.buttons === 0) {
                setMouseState(undefined);
                setFillHighlightRegion(undefined);
                setScrollDir(undefined);
                isActivelyDraggingHeader.current = false;
            }

            setScrollDir(cv => {
                if (isActivelyDraggingHeader.current) return [args.scrollEdge[0], 0];
                if (args.scrollEdge[0] === cv?.[0] && args.scrollEdge[1] === cv[1]) return cv;
                return mouseState === undefined || (mouseDownData.current?.location[0] ?? 0) < rowMarkerOffset
                    ? undefined
                    : args.scrollEdge;
            });
        },
        [mouseState, onMouseMove, rowMarkerOffset]
    );

    const onHeaderMenuClickInner = React.useCallback(
        (col: number, screenPosition: Rectangle) => {
            onHeaderMenuClick?.(col - rowMarkerOffset, screenPosition);
        },
        [onHeaderMenuClick, rowMarkerOffset]
    );

    const currentCell = gridSelection?.current?.cell;
    const onVisibleRegionChangedImpl = React.useCallback(
        (
            region: Rectangle,
            clientWidth: number,
            clientHeight: number,
            rightElWidth: number,
            tx: number,
            ty: number
        ) => {
            hasJustScrolled.current = false;
            let selected = currentCell;
            if (selected !== undefined) {
                selected = [selected[0] - rowMarkerOffset, selected[1]];
            }

            const freezeRegion =
                freezeColumns === 0
                    ? undefined
                    : {
                          x: 0,
                          y: region.y,
                          width: freezeColumns,
                          height: region.height,
                      };

            const freezeRegions: Rectangle[] = [];
            if (freezeRegion !== undefined) freezeRegions.push(freezeRegion);
            if (freezeTrailingRows > 0) {
                freezeRegions.push({
                    x: region.x - rowMarkerOffset,
                    y: rows - freezeTrailingRows,
                    width: region.width,
                    height: freezeTrailingRows,
                });

                if (freezeColumns > 0) {
                    freezeRegions.push({
                        x: 0,
                        y: rows - freezeTrailingRows,
                        width: freezeColumns,
                        height: freezeTrailingRows,
                    });
                }
            }

            const newRegion = {
                x: region.x - rowMarkerOffset,
                y: region.y,
                width: region.width,
                height: showTrailingBlankRow && region.y + region.height >= rows ? region.height - 1 : region.height,
                tx,
                ty,
                extras: {
                    selected,
                    freezeRegion,
                    freezeRegions,
                },
            };
            visibleRegionRef.current = newRegion;
            setVisibleRegion(newRegion);
            setClientSize([clientWidth, clientHeight, rightElWidth]);
            onVisibleRegionChanged?.(newRegion, newRegion.tx, newRegion.ty, newRegion.extras);
        },
        [
            currentCell,
            rowMarkerOffset,
            showTrailingBlankRow,
            rows,
            freezeColumns,
            freezeTrailingRows,
            setVisibleRegion,
            onVisibleRegionChanged,
        ]
    );

    // Fork change: column moves report a block and the column it lands
    // before, in data columns; the caller moves the selection with the block.
    const onColumnMovedImpl = whenDefined(
        onColumnMoved,
        React.useCallback(
            (block: RowMoveBlock, before: number) => {
                onColumnMoved?.(
                    { start: block.start - rowMarkerOffset, end: block.end - rowMarkerOffset },
                    before - rowMarkerOffset
                );
            },
            [onColumnMoved, rowMarkerOffset]
        )
    );
    const canMoveColumnsImpl = whenDefined(
        canMoveColumns,
        React.useCallback(
            (block: RowMoveBlock) =>
                canMoveColumns?.({ start: block.start - rowMarkerOffset, end: block.end - rowMarkerOffset }) ?? true,
            [canMoveColumns, rowMarkerOffset]
        )
    );
    const onColumnProposeMoveImpl = whenDefined(
        onColumnProposeMove,
        React.useCallback(
            (block: RowMoveBlock, before: number) =>
                onColumnProposeMove?.(
                    { start: block.start - rowMarkerOffset, end: block.end - rowMarkerOffset },
                    before - rowMarkerOffset
                ) ?? true,
            [onColumnProposeMove, rowMarkerOffset]
        )
    );
    const getColumnAccessibilityLabelImpl = whenDefined(
        getColumnAccessibilityLabel,
        React.useCallback(
            (col: number) => getColumnAccessibilityLabel?.(col - rowMarkerOffset),
            [getColumnAccessibilityLabel, rowMarkerOffset]
        )
    );

    const isActivelyDragging = React.useRef(false);
    const onDragStartImpl = React.useCallback(
        (args: GridDragEventArgs) => {
            if (args.location[0] === 0 && rowMarkerOffset > 0) {
                args.preventDefault();
                return;
            }
            onDragStart?.({
                ...args,
                location: [args.location[0] - rowMarkerOffset, args.location[1]] as any,
            });

            if (!args.defaultPrevented()) {
                isActivelyDragging.current = true;
            }
            setMouseState(undefined);
        },
        [onDragStart, rowMarkerOffset]
    );

    const onDragEnd = React.useCallback(() => {
        isActivelyDragging.current = false;
    }, []);

    const hoveredRef = React.useRef<GridMouseEventArgs>();
    const onItemHoveredImpl = React.useCallback(
        (args: GridMouseEventArgs) => {
            // make sure we still have a button down
            if (mouseEventArgsAreEqual(args, hoveredRef.current)) return;
            hoveredRef.current = args;
            if (mouseDownData?.current?.button !== undefined && mouseDownData.current.button >= 1) return;
            if (
                args.buttons !== 0 &&
                mouseState !== undefined &&
                mouseDownData.current?.location[0] === 0 &&
                args.location[0] === 0 &&
                rowMarkerOffset === 1 &&
                rowSelect === "multi" &&
                mouseState.previousSelection &&
                !mouseState.previousSelection.rows.hasIndex(mouseDownData.current.location[1]) &&
                gridSelection.rows.hasIndex(mouseDownData.current.location[1])
            ) {
                const start = Math.min(mouseDownData.current.location[1], args.location[1]);
                const end = Math.max(mouseDownData.current.location[1], args.location[1]) + 1;
                setSelectedRows(CompactSelection.fromSingleSelection([start, end]), undefined, false);
            }
            if (
                args.buttons !== 0 &&
                mouseState !== undefined &&
                gridSelection.current !== undefined &&
                !isActivelyDragging.current &&
                !isActivelyDraggingHeader.current &&
                (rangeSelect === "rect" || rangeSelect === "multi-rect")
            ) {
                const [selectedCol, selectedRow] = gridSelection.current.cell;
                // eslint-disable-next-line prefer-const
                let [col, row] = args.location;

                if (row < 0) {
                    row = visibleRegionRef.current.y;
                }

                if (mouseState.fillHandle === true && mouseState.previousSelection?.current !== undefined) {
                    const prevRange = mouseState.previousSelection.current.range;
                    row = Math.min(row, showTrailingBlankRow ? rows - 1 : rows);
                    const rect = getClosestRect(prevRange, col, row, allowedFillDirections);
                    setFillHighlightRegion(rect);
                } else {
                    const startedFromLastStickyRow = showTrailingBlankRow && selectedRow === rows;
                    if (startedFromLastStickyRow) return;

                    const landedOnLastStickyRow = showTrailingBlankRow && row === rows;
                    if (landedOnLastStickyRow) {
                        if (args.kind === outOfBoundsKind) row--;
                        else return;
                    }

                    col = Math.max(col, rowMarkerOffset);

                    const deltaX = col - selectedCol;
                    const deltaY = row - selectedRow;

                    const newRange: Rectangle = {
                        x: deltaX >= 0 ? selectedCol : col,
                        y: deltaY >= 0 ? selectedRow : row,
                        width: Math.abs(deltaX) + 1,
                        height: Math.abs(deltaY) + 1,
                    };

                    setCurrent(
                        {
                            ...gridSelection.current,
                            range: newRange,
                        },
                        true,
                        false,
                        "drag"
                    );
                }
            }

            onItemHovered?.({
                ...args,
                location: [args.location[0] - rowMarkerOffset, args.location[1]] as any,
                ...(args.kind === "cell" && args.physicalLocation !== undefined
                    ? { physicalLocation: [args.physicalLocation[0] - rowMarkerOffset, args.physicalLocation[1]] as any }
                    : {}),
            });
        },
        [
            allowedFillDirections,
            mouseState,
            rowMarkerOffset,
            rowSelect,
            gridSelection,
            rangeSelect,
            onItemHovered,
            setSelectedRows,
            showTrailingBlankRow,
            rows,
            setCurrent,
        ]
    );

    const adjustSelectionOnScroll = React.useCallback(() => {
        const args = hoveredRef.current;
        if (args === undefined) return;
        const [xDir, yDir] = args.scrollEdge;
        let [col, row] = args.location;
        const visible = visibleRegionRef.current;
        if (xDir === -1) {
            col = visible.extras?.freezeRegion?.x ?? visible.x;
        } else if (xDir === 1) {
            col = visible.x + visible.width;
        }
        if (yDir === -1) {
            row = Math.max(0, visible.y);
        } else if (yDir === 1) {
            row = Math.min(rows - 1, visible.y + visible.height);
        }
        col = clamp(col, 0, mangledCols.length - 1);
        row = clamp(row, 0, rows - 1);
        onItemHoveredImpl({
            ...args,
            location: [col, row] as any,
        });
    }, [mangledCols.length, onItemHoveredImpl, rows]);

    useAutoscroll(scrollDir, scrollRef, adjustSelectionOnScroll);

    // 1 === move one
    // 2 === move to end
    const adjustSelection = React.useCallback(
        (direction: [0 | 1 | -1 | 2 | -2, 0 | 1 | -1 | 2 | -2]) => {
            if (gridSelection.current === undefined) return;

            const [x, y] = direction;
            const [col, row] = gridSelection.current.cell;
            const old = gridSelection.current.range;
            let left = old.x;
            let right = old.x + old.width;
            let top = old.y;
            let bottom = old.y + old.height;

            // take care of vertical first in case new spans come in
            if (y !== 0) {
                switch (y) {
                    case 2: {
                        // go to end
                        bottom = rows;
                        top = row;
                        scrollTo(0, bottom, "vertical");

                        break;
                    }
                    case -2: {
                        // go to start
                        top = 0;
                        bottom = row + 1;
                        scrollTo(0, top, "vertical");

                        break;
                    }
                    case 1: {
                        // motion down
                        if (top < row) {
                            top++;
                            // Fork addition: a shrinking edge may not cut a
                            // merge — step past it (setGridSelection would
                            // otherwise re-grow the range, freezing the edge).
                            if (mergedCells !== undefined) {
                                top = mergedCells.adjustRowBoundary(top, left, right, row);
                            }
                            scrollTo(0, top, "vertical");
                        } else {
                            bottom = Math.min(rows, bottom + 1);
                            scrollTo(0, bottom, "vertical");
                        }

                        break;
                    }
                    case -1: {
                        // motion up
                        if (bottom > row + 1) {
                            bottom--;
                            // Fork addition: see motion down.
                            if (mergedCells !== undefined) {
                                bottom = mergedCells.adjustRowBoundary(bottom, left, right, row + 1);
                            }
                            scrollTo(0, bottom, "vertical");
                        } else {
                            top = Math.max(0, top - 1);
                            scrollTo(0, top, "vertical");
                        }

                        break;
                    }
                    default: {
                        assertNever(y);
                    }
                }
            }

            if (x !== 0) {
                if (x === 2) {
                    right = mangledCols.length;
                    left = col;
                    scrollTo(right - 1 - rowMarkerOffset, 0, "horizontal");
                } else if (x === -2) {
                    left = rowMarkerOffset;
                    right = col + 1;
                    scrollTo(left - rowMarkerOffset, 0, "horizontal");
                } else {
                    let disallowed: number[] = [];
                    if (getCellsForSelection !== undefined) {
                        const cells = getCellsForSelection(
                            {
                                x: left,
                                y: top,
                                width: right - left - rowMarkerOffset,
                                height: bottom - top,
                            },
                            abortControllerRef.current.signal
                        );

                        if (typeof cells === "object") {
                            disallowed = getSpanStops(cells);
                        }
                    }
                    if (x === 1) {
                        // motion right
                        let done = false;
                        if (left < col) {
                            if (disallowed.length > 0) {
                                const target = range(left + 1, col + 1).find(
                                    n => !disallowed.includes(n - rowMarkerOffset)
                                );
                                if (target !== undefined) {
                                    left = target;
                                    done = true;
                                }
                            } else {
                                left++;
                                done = true;
                            }
                            // Fork addition: a shrinking edge may not cut a
                            // merge (vertical analog of getSpanStops). A
                            // merge jump can land on a span stop and vice
                            // versa; both only move toward the active cell,
                            // so alternating them reaches a fixpoint.
                            if (done && mergedCells !== undefined) {
                                let prev = -1;
                                while (prev !== left) {
                                    prev = left;
                                    left = mergedCells.adjustColBoundary(left, top, bottom, col);
                                    if (left < col && disallowed.includes(left - rowMarkerOffset)) {
                                        left =
                                            range(left + 1, col + 1).find(
                                                n => !disallowed.includes(n - rowMarkerOffset)
                                            ) ?? col;
                                    }
                                }
                            }
                            if (done) scrollTo(left, 0, "horizontal");
                        }
                        if (!done) {
                            right = Math.min(mangledCols.length, right + 1);
                            scrollTo(right - 1 - rowMarkerOffset, 0, "horizontal");
                        }
                    } else if (x === -1) {
                        // motion left
                        let done = false;
                        if (right > col + 1) {
                            if (disallowed.length > 0) {
                                const target = range(right - 1, col, -1).find(
                                    n => !disallowed.includes(n - rowMarkerOffset)
                                );
                                if (target !== undefined) {
                                    right = target;
                                    done = true;
                                }
                            } else {
                                right--;
                                done = true;
                            }
                            // Fork addition: see motion right.
                            if (done && mergedCells !== undefined) {
                                let prev = -1;
                                while (prev !== right) {
                                    prev = right;
                                    right = mergedCells.adjustColBoundary(right, top, bottom, col + 1);
                                    if (right > col + 1 && disallowed.includes(right - rowMarkerOffset)) {
                                        right =
                                            range(right - 1, col, -1).find(
                                                n => !disallowed.includes(n - rowMarkerOffset)
                                            ) ?? col + 1;
                                    }
                                }
                            }
                            if (done) scrollTo(right - rowMarkerOffset, 0, "horizontal");
                        }
                        if (!done) {
                            left = Math.max(rowMarkerOffset, left - 1);
                            scrollTo(left - rowMarkerOffset, 0, "horizontal");
                        }
                    } else {
                        assertNever(x);
                    }
                }
            }

            setCurrent(
                {
                    cell: gridSelection.current.cell,
                    range: {
                        x: left,
                        y: top,
                        width: right - left,
                        height: bottom - top,
                    },
                },
                true,
                false,
                "keyboard-select"
            );
        },
        [getCellsForSelection, gridSelection, mangledCols.length, rowMarkerOffset, rows, scrollTo, setCurrent, mergedCells]
    );

    const updateSelectedCell = React.useCallback(
        (
            col: number,
            row: number,
            fromEditingTrailingRow: boolean,
            freeMove: boolean,
            stepPastMerges: boolean = false
        ): boolean => {
            const rowMax = mangledRows - (fromEditingTrailingRow ? 0 : 1);
            col = clamp(col, rowMarkerOffset, columns.length - 1 + rowMarkerOffset);
            row = clamp(row, 0, rowMax);

            // Fork addition: navigation treats a merge as one cell — any
            // merged target canonicalizes to its anchor. Directional callers
            // (keyboard movement) additionally pass stepPastMerges so a step
            // landing inside the merge the active cell already occupies
            // continues past the merge in the direction of travel; absolute
            // jumps (search, context menu) only canonicalize. Mirrors the
            // app's move_active_cell oracle.
            if (mergedCells !== undefined) {
                const [curCol, curRow] = currentCell ?? [col, row];
                let range = mergedCells.getRange(col, row);
                if (stepPastMerges && range !== undefined && itemIsInRect([curCol, curRow], range)) {
                    if (row > curRow) row = range.y + range.height;
                    else if (row < curRow) row = range.y - 1;
                    if (col > curCol) col = range.x + range.width;
                    else if (col < curCol) col = range.x - 1;
                    col = clamp(col, rowMarkerOffset, columns.length - 1 + rowMarkerOffset);
                    row = clamp(row, 0, rowMax);
                    range = mergedCells.getRange(col, row);
                }
                if (range !== undefined) {
                    col = range.x;
                    row = range.y;
                }
            }

            if (col === currentCell?.[0] && row === currentCell?.[1]) return false;
            if (freeMove && gridSelection.current !== undefined) {
                const newStack = [...gridSelection.current.rangeStack];
                if (gridSelection.current.range.width > 1 || gridSelection.current.range.height > 1) {
                    newStack.push(gridSelection.current.range);
                }
                setGridSelection(
                    {
                        ...gridSelection,
                        current: {
                            cell: [col, row],
                            range: { x: col, y: row, width: 1, height: 1 },
                            rangeStack: newStack,
                        },
                    },
                    true
                );
            } else {
                setCurrent(
                    {
                        cell: [col, row],
                        range: { x: col, y: row, width: 1, height: 1 },
                    },
                    true,
                    false,
                    "keyboard-nav"
                );
            }

            if (lastSent.current !== undefined && lastSent.current[0] === col && lastSent.current[1] === row) {
                lastSent.current = undefined;
            }

            scrollTo(col - rowMarkerOffset, row);

            return true;
        },
        [
            mangledRows,
            rowMarkerOffset,
            columns.length,
            currentCell,
            gridSelection,
            scrollTo,
            setGridSelection,
            setCurrent,
            mergedCells,
        ]
    );

    const onFinishEditing = React.useCallback(
        (newValue: GridCell | undefined, movement: readonly [-1 | 0 | 1, -1 | 0 | 1]) => {
            if (overlay?.cell !== undefined && newValue !== undefined && isEditableGridCell(newValue)) {
                const result = mangledOnCellsEdited(
                    [{ location: overlay.cell, value: newValue }],
                    "edit"
                );
                if (result === "refused" || result === "stopped") return false;
                window.requestAnimationFrame(() => {
                    gridRef.current?.damage([
                        {
                            cell: overlay.cell,
                        },
                    ]);
                });
            }
            focus(true);
            setOverlay(undefined);

            const [movX, movY] = movement;
            if (gridSelection.current !== undefined && (movX !== 0 || movY !== 0)) {
                const entersPastLastDataRow =
                    showTrailingBlankRow &&
                    newValue !== undefined &&
                    movX === 0 &&
                    movY === 1 &&
                    gridSelection.current.cell[1] === rows - 1;
                if (entersPastLastDataRow) {
                    const selectedColumn = gridSelection.current.cell[0];
                    const customTargetColumn = getCustomNewRowTargetColumn(selectedColumn);
                    void appendRow(customTargetColumn ?? selectedColumn);
                    onFinishedEditing?.(newValue, movement);
                    return true;
                }
                const isEditingTrailingRow =
                    gridSelection.current.cell[1] === mangledRows - 1 && newValue !== undefined;
                updateSelectedCell(
                    clamp(gridSelection.current.cell[0] + movX, 0, mangledCols.length - 1),
                    clamp(gridSelection.current.cell[1] + movY, 0, mangledRows - 1),
                    isEditingTrailingRow,
                    false,
                    true
                );
            }
            onFinishedEditing?.(newValue, movement);
            return true;
        },
        [
            overlay?.cell,
            focus,
            gridSelection,
            onFinishedEditing,
            mangledOnCellsEdited,
            mangledRows,
            updateSelectedCell,
            mangledCols.length,
            showTrailingBlankRow,
            rows,
            getCustomNewRowTargetColumn,
            appendRow,
        ]
    );

    const overlayID = React.useMemo(() => {
        return `gdg-overlay-${idCounter++}`;
    }, []);

    /**
     * Fork addition: collect a range's deletions without emitting them.
     *
     * Split out of `deleteRange` because ONE Delete keypress can cover a primary
     * range, a stack of secondary ranges, whole rows and whole columns, and the
     * consumer records one undoable action per emitted batch — so emitting per
     * range made a single keypress take several undos to walk back. The caller
     * accumulates across every range it is clearing and emits once.
     */
    const collectRangeDeletions = React.useCallback(
        (r: Rectangle, editList: EditListItem[], seen?: Set<string>) => {
            for (let x = r.x; x < r.x + r.width; x++) {
                for (let y = r.y; y < r.y + r.height; y++) {
                    // Fork addition: a merged block deletes as one cell — clear the
                    // anchor, never the covered members (whose worksheet cells are
                    // hidden by the merge and must not receive edits).
                    if (mergedCells?.isCovered(x, y) === true) continue;
                    const cellValue = getCellContent([x - rowMarkerOffset, y]);
                    if (!cellValue.allowOverlay && cellValue.kind !== GridCellKind.Boolean) continue;
                    let newVal: InnerGridCell | undefined = undefined;
                    if (cellValue.kind === GridCellKind.Custom) {
                        const toDelete = getCellRenderer(cellValue);
                        const editor = toDelete?.provideEditor?.(cellValue);
                        if (toDelete?.onDelete !== undefined) {
                            newVal = toDelete.onDelete(cellValue);
                        } else if (isObjectEditorCallbackResult(editor)) {
                            newVal = editor?.deletedValue?.(cellValue);
                        }
                    } else if (
                        (isEditableGridCell(cellValue) && cellValue.allowOverlay) ||
                        cellValue.kind === GridCellKind.Boolean
                    ) {
                        const toDelete = getCellRenderer(cellValue);
                        newVal = toDelete?.onDelete?.(cellValue);
                    }
                    if (newVal !== undefined && !isInnerOnlyCell(newVal) && isEditableGridCell(newVal)) {
                        // Range stacks and whole-row/column selections can overlap.
                        // One gesture still edits a cell once: duplicate entries
                        // would make history account and replay the same location
                        // twice inside its now-single action.
                        const key = `${x}:${y}`;
                        if (seen?.has(key) === true) continue;
                        seen?.add(key);
                        editList.push({ location: [x, y], value: newVal });
                    }
                }
            }
        },
        [getCellContent, getCellRenderer, rowMarkerOffset, mergedCells]
    );

    /**
     * Fork addition: emit one `"delete"` batch for everything a keypress clears.
     *
     * Called even for an empty list, matching what a single-range delete of
     * unclearable cells did before the split.
     */
    const emitDeletions = React.useCallback(
        (editList: EditListItem[]) => {
            mangledOnCellsEdited(editList, "delete");
            gridRef.current?.damage(editList.map(x => ({ cell: x.location })));
        },
        [mangledOnCellsEdited]
    );

    const deleteRange = React.useCallback(
        (r: Rectangle) => {
            focus();
            const editList: EditListItem[] = [];
            collectRangeDeletions(r, editList);
            emitDeletions(editList);
        },
        [collectRangeDeletions, emitDeletions, focus]
    );

    const overlayOpen = overlay !== undefined;

    const handleFixedKeybindings = React.useCallback(
        (event: GridKeyEventArgs): boolean => {
            const cancel = () => {
                event.stopPropagation();
                event.preventDefault();
            };

            const details = {
                didMatch: false,
            };

            const { bounds } = event;
            const selectedColumns = gridSelection.columns;
            const selectedRows = gridSelection.rows;

            const keys = keybindings;

            if (!overlayOpen && isHotkey(keys.clear, event, details)) {
                setGridSelection(emptyGridSelection, false);
                onSelectionCleared?.();
            } else if (!overlayOpen && isHotkey(keys.selectAll, event, details)) {
                setGridSelection(
                    {
                        columns: CompactSelection.empty(),
                        rows: CompactSelection.empty(),
                        current: {
                            cell: gridSelection.current?.cell ?? [rowMarkerOffset, 0],
                            range: {
                                x: rowMarkerOffset,
                                y: 0,
                                width: columnsIn.length,
                                height: rows,
                            },
                            rangeStack: [],
                        },
                    },
                    false
                );
            } else if (isHotkey(keys.search, event, details)) {
                searchInputRef?.current?.focus({ preventScroll: true });
                setShowSearchInner(true);
            } else if (isHotkey(keys.delete, event, details)) {
                const callbackResult = onDelete?.(gridSelection) ?? true;
                if (callbackResult !== false) {
                    const toDelete = callbackResult === true ? gridSelection : callbackResult;

                    // delete order:
                    // 1) primary range
                    // 2) secondary ranges
                    // 3) columns
                    // 4) rows

                    // Fork change: accumulated across every range this ONE
                    // keypress clears, then emitted once. The consumer records an
                    // undoable action per batch, so a batch per range meant a
                    // multi-range or whole-row Delete took several undos to walk
                    // back — one gesture, one entry.
                    focus();
                    const editList: EditListItem[] = [];
                    const seen = new Set<string>();
                    if (toDelete.current !== undefined) {
                        collectRangeDeletions(toDelete.current.range, editList, seen);
                        for (const r of toDelete.current.rangeStack) {
                            collectRangeDeletions(r, editList, seen);
                        }
                    }

                    for (const r of toDelete.rows) {
                        collectRangeDeletions({
                            x: rowMarkerOffset,
                            y: r,
                            width: columnsIn.length,
                            height: 1,
                        }, editList, seen);
                    }

                    for (const col of toDelete.columns) {
                        collectRangeDeletions({
                            x: col,
                            y: 0,
                            width: 1,
                            height: rows,
                        }, editList, seen);
                    }
                    emitDeletions(editList);
                }
            }

            if (details.didMatch) {
                cancel();
                return true;
            }

            if (gridSelection.current === undefined) return false;
            let [col, row] = gridSelection.current.cell;
            let freeMove = false;
            let cancelOnlyOnMove = false;

            if (isHotkey(keys.scrollToSelectedCell, event, details)) {
                scrollToRef.current(col - rowMarkerOffset, row);
            } else if (columnSelect !== "none" && isHotkey(keys.selectColumn, event, details)) {
                if (selectedColumns.hasIndex(col)) {
                    setSelectedColumns(selectedColumns.remove(col), undefined, true);
                } else {
                    if (columnSelect === "single") {
                        setSelectedColumns(CompactSelection.fromSingleSelection(col), undefined, true);
                    } else {
                        setSelectedColumns(undefined, col, true);
                    }
                }
            } else if (rowSelect !== "none" && isHotkey(keys.selectRow, event, details)) {
                if (selectedRows.hasIndex(row)) {
                    setSelectedRows(selectedRows.remove(row), undefined, true);
                } else {
                    if (rowSelect === "single") {
                        setSelectedRows(CompactSelection.fromSingleSelection(row), undefined, true);
                    } else {
                        setSelectedRows(undefined, row, true);
                    }
                }
            } else if (!overlayOpen && bounds !== undefined && isHotkey(keys.activateCell, event, details)) {
                if (row === rows && showTrailingBlankRow) {
                    window.setTimeout(() => {
                        const customTargetColumn = getCustomNewRowTargetColumn(col);
                        void appendRow(customTargetColumn ?? col);
                    }, 0);
                } else {
                    onCellActivated?.([col - rowMarkerOffset, row]);
                    reselect(bounds, true);
                }
            } else if (gridSelection.current.range.height > 1 && isHotkey(keys.downFill, event, details)) {
                fillDown();
            } else if (gridSelection.current.range.width > 1 && isHotkey(keys.rightFill, event, details)) {
                fillRight();
            } else if (isHotkey(keys.goToNextPage, event, details)) {
                row += Math.max(1, visibleRegionRef.current.height - 4); // partial cell accounting
            } else if (isHotkey(keys.goToPreviousPage, event, details)) {
                row -= Math.max(1, visibleRegionRef.current.height - 4); // partial cell accounting
            } else if (isHotkey(keys.goToFirstCell, event, details)) {
                setOverlay(undefined);
                row = 0;
                col = 0;
            } else if (isHotkey(keys.goToLastCell, event, details)) {
                setOverlay(undefined);
                row = Number.MAX_SAFE_INTEGER;
                col = Number.MAX_SAFE_INTEGER;
            } else if (isHotkey(keys.selectToFirstCell, event, details)) {
                setOverlay(undefined);
                adjustSelection([-2, -2]);
            } else if (isHotkey(keys.selectToLastCell, event, details)) {
                setOverlay(undefined);
                adjustSelection([2, 2]);
            } else if (!overlayOpen) {
                if (isHotkey(keys.goDownCell, event, details)) {
                    row += 1;
                } else if (isHotkey(keys.goUpCell, event, details)) {
                    row -= 1;
                } else if (isHotkey(keys.goRightCell, event, details)) {
                    col += 1;
                } else if (isHotkey(keys.goLeftCell, event, details)) {
                    col -= 1;
                } else if (isHotkey(keys.goDownCellRetainSelection, event, details)) {
                    row += 1;
                    freeMove = true;
                } else if (isHotkey(keys.goUpCellRetainSelection, event, details)) {
                    row -= 1;
                    freeMove = true;
                } else if (isHotkey(keys.goRightCellRetainSelection, event, details)) {
                    col += 1;
                    freeMove = true;
                } else if (isHotkey(keys.goLeftCellRetainSelection, event, details)) {
                    col -= 1;
                    freeMove = true;
                } else if (isHotkey(keys.goToLastRow, event, details)) {
                    row = rows - 1;
                } else if (isHotkey(keys.goToFirstRow, event, details)) {
                    row = Number.MIN_SAFE_INTEGER;
                } else if (isHotkey(keys.goToLastColumn, event, details)) {
                    col = Number.MAX_SAFE_INTEGER;
                } else if (isHotkey(keys.goToFirstColumn, event, details)) {
                    col = Number.MIN_SAFE_INTEGER;
                } else if (rangeSelect === "rect" || rangeSelect === "multi-rect") {
                    if (isHotkey(keys.selectGrowDown, event, details)) {
                        adjustSelection([0, 1]);
                    } else if (isHotkey(keys.selectGrowUp, event, details)) {
                        adjustSelection([0, -1]);
                    } else if (isHotkey(keys.selectGrowRight, event, details)) {
                        adjustSelection([1, 0]);
                    } else if (isHotkey(keys.selectGrowLeft, event, details)) {
                        adjustSelection([-1, 0]);
                    } else if (isHotkey(keys.selectToLastRow, event, details)) {
                        adjustSelection([0, 2]);
                    } else if (isHotkey(keys.selectToFirstRow, event, details)) {
                        adjustSelection([0, -2]);
                    } else if (isHotkey(keys.selectToLastColumn, event, details)) {
                        adjustSelection([2, 0]);
                    } else if (isHotkey(keys.selectToFirstColumn, event, details)) {
                        adjustSelection([-2, 0]);
                    }
                }
                cancelOnlyOnMove = details.didMatch;
            } else {
                if (isHotkey(keys.closeOverlay, event, details)) {
                    setOverlay(undefined);
                }

                if (isHotkey(keys.acceptOverlayDown, event, details)) {
                    setOverlay(undefined);
                    row++;
                }

                if (isHotkey(keys.acceptOverlayUp, event, details)) {
                    setOverlay(undefined);
                    row--;
                }

                if (isHotkey(keys.acceptOverlayLeft, event, details)) {
                    setOverlay(undefined);
                    col--;
                }

                if (isHotkey(keys.acceptOverlayRight, event, details)) {
                    setOverlay(undefined);
                    col++;
                }
            }
            // #endregion

            const moved = updateSelectedCell(col, row, false, freeMove, true);

            const didMatch = details.didMatch;

            if (didMatch && (moved || !cancelOnlyOnMove || trapFocus)) {
                cancel();
            }

            return didMatch;
        },
        [
            overlayOpen,
            gridSelection,
            keybindings,
            columnSelect,
            rowSelect,
            rangeSelect,
            rowMarkerOffset,
            rows,
            updateSelectedCell,
            setGridSelection,
            onSelectionCleared,
            columnsIn.length,
            onDelete,
            trapFocus,
            deleteRange,
            collectRangeDeletions,
            emitDeletions,
            setSelectedColumns,
            setSelectedRows,
            showTrailingBlankRow,
            getCustomNewRowTargetColumn,
            appendRow,
            onCellActivated,
            reselect,
            fillDown,
            fillRight,
            adjustSelection,
        ]
    );

    const onKeyDown = React.useCallback(
        (event: GridKeyEventArgs) => {
            let cancelled = false;
            if (onKeyDownIn !== undefined) {
                onKeyDownIn({
                    ...event,
                    cancel: () => {
                        cancelled = true;
                    },
                });
            }

            if (cancelled) return;

            if (handleFixedKeybindings(event)) return;

            if (gridSelection.current === undefined) return;
            const [col, row] = gridSelection.current.cell;
            const vr = visibleRegionRef.current;

            if (
                editOnType &&
                !event.metaKey &&
                !event.ctrlKey &&
                gridSelection.current !== undefined &&
                isTypedCharacter(event.key, event.altKey) &&
                event.bounds !== undefined &&
                isReadWriteCell(getCellContent([col - rowMarkerOffset, Math.max(0, Math.min(row, rows - 1))]))
            ) {
                if (
                    (!showTrailingBlankRow || row !== rows) &&
                    (vr.y > row || row > vr.y + vr.height || vr.x > col || col > vr.x + vr.width)
                ) {
                    return;
                }
                reselect(event.bounds, true, event.key);
                event.stopPropagation();
                event.preventDefault();
            }
        },
        [
            editOnType,
            onKeyDownIn,
            handleFixedKeybindings,
            gridSelection,
            getCellContent,
            rowMarkerOffset,
            rows,
            showTrailingBlankRow,
            reselect,
        ]
    );

    const onContextMenu = React.useCallback(
        (args: GridMouseEventArgs, preventDefault: () => void) => {
            const adjustedCol = args.location[0] - rowMarkerOffset;
            if (args.kind === "header") {
                onHeaderContextMenu?.(adjustedCol, { ...args, preventDefault });
            }

            if (args.kind === groupHeaderKind) {
                if (adjustedCol < 0) {
                    return;
                }
                onGroupHeaderContextMenu?.(adjustedCol, { ...args, preventDefault });
            }

            if (args.kind === "cell") {
                const [col, row] = args.location;
                onCellContextMenu?.([adjustedCol, row], {
                    ...args,
                    preventDefault,
                });

                if (!gridSelectionHasItem(gridSelection, args.location)) {
                    updateSelectedCell(col, row, false, false);
                }
            }
        },
        [
            gridSelection,
            onCellContextMenu,
            onGroupHeaderContextMenu,
            onHeaderContextMenu,
            rowMarkerOffset,
            updateSelectedCell,
        ]
    );

    const performPasteInternal = React.useCallback(
        async (
            e?: ClipboardEvent,
            captured?: CapturedPaste,
            topologyKeyAtStart = pasteTopologyKeyRef.current,
            destination?: PasteDestination
        ) => {
            if (!keybindings.paste) return;
            let expectedTopologyKey: unknown = topologyKeyAtStart;
            const topologyChanged = () => pasteTopologyKeyRef.current !== expectedTopologyKey;
            const reportTopologyChange = () => onClipboardPasteError?.(
                "The table layout changed while pasting. No cells were changed."
            );
            if (topologyChanged()) {
                reportTopologyChange();
                return;
            }
            // Fork addition: a paste begun in a grid that has since been
            // remounted, after any wait, ends there.
            const remounted = () => destination !== undefined && pasteMountRef.current !== destination.mount;
            if (remounted()) {
                reportTopologyChange();
                return;
            }
            // Fork addition: without a host to follow it, the gesture's target
            // means what it did only in the topology it was taken in.
            if (
                destination !== undefined
                && onPasteTargetRef.current === undefined
                && destination.topologyKey !== expectedTopologyKey
            ) {
                reportTopologyChange();
                return;
            }
            function pasteToCell(
                inner: InnerGridCell,
                target: Item,
                rawValue: string | boolean | string[] | number | boolean | BooleanEmpty | BooleanIndeterminate,
                formatted?: string | string[]
            ): EditListItem | undefined {
                const stringifiedRawValue =
                    typeof rawValue === "object" ? rawValue?.join("\n") ?? "" : rawValue?.toString() ?? "";

                if (!isInnerOnlyCell(inner) && isReadWriteCell(inner) && inner.readonly !== true) {
                    const coerced = coercePasteValue?.(stringifiedRawValue, inner);
                    if (coerced !== undefined && isEditableGridCell(coerced)) {
                        if (process.env.NODE_ENV !== "production" && coerced.kind !== inner.kind) {
                            // eslint-disable-next-line no-console
                            console.warn("Coercion should not change cell kind.");
                        }
                        return {
                            location: target,
                            value: coerced,
                        };
                    }
                    const r = getCellRenderer(inner);
                    if (r === undefined) return undefined;
                    if (r.kind === GridCellKind.Custom) {
                        assert(inner.kind === GridCellKind.Custom);
                        const newVal = (r as unknown as CustomRenderer<CustomCell<any>>).onPaste?.(
                            stringifiedRawValue,
                            inner.data
                        );
                        if (newVal === undefined) return undefined;
                        return {
                            location: target,
                            value: {
                                ...inner,
                                data: newVal,
                            },
                        };
                    } else {
                        const newVal = r.onPaste?.(stringifiedRawValue, inner, {
                            formatted,
                            formattedString: typeof formatted === "string" ? formatted : formatted?.join("\n"),
                            rawValue,
                        });
                        if (newVal === undefined) return undefined;
                        assert(newVal.kind === inner.kind);
                        return {
                            location: target,
                            value: newVal,
                        };
                    }
                }
                return undefined;
            }

            const focused =
                scrollRef.current?.contains(document.activeElement) === true ||
                canvasRef.current?.contains(document.activeElement) === true;

            // Fork addition: the selection at the gesture, not at this run.
            let target = destination !== undefined
                ? destination.target
                : pasteTargetOf(gridSelection, rowMarkerOffset);
            // Fork addition: where the host says the gesture's target is now.
            const followTarget = (gestureTarget: Item): Item | undefined => {
                const follow = onPasteTargetRef.current;
                if (follow === undefined) return gestureTarget;
                const now = follow([gestureTarget[0] - rowMarkerOffset, gestureTarget[1]], destination?.id);
                return now === undefined ? undefined : [now[0] + rowMarkerOffset, now[1]];
            };

            if (focused && target !== undefined) {
                let data: CopyBuffer | undefined;
                let text: string | undefined;

                const textPlain = "text/plain";
                const textHtml = "text/html";

                // Fork addition: which copy this window last made, read when
                // the clipboard is, so a copy made while this paste waits for
                // admission cannot vouch for what it took.
                let expectedOperation: string | undefined;
                // Not this window's verified copy: someone else's table.
                const strippedHtml = (html: string | undefined) => {
                    const decoded = html === undefined ? undefined : decodeHTML(html);
                    return decoded === undefined ? undefined : withoutCopyProvenance(decoded);
                };
                // The host's own text copy, exactly, when the clipboard is it.
                const fromClipboard = (html: string | undefined, plain: string | undefined) => {
                    const own = resolveTextCopy(html, plain);
                    // A match is the record that is current now; a copy made
                    // since the token was read would have replaced it.
                    if (own !== undefined) expectedOperation = currentClipboardOperationId();
                    data = own ?? strippedHtml(html);
                    if (data === undefined) text = plain;
                };

                if (captured?.html !== undefined || captured?.text !== undefined) {
                    expectedOperation = captured.operationId;
                    data = captured.textCopy ?? strippedHtml(captured.html);
                    if (data === undefined) text = captured.text;
                } else if (navigator.clipboard.read !== undefined) {
                    expectedOperation = currentClipboardOperationId();
                    const clipboardContent = await navigator.clipboard.read();
                    let html: string | undefined;
                    let plain: string | undefined;
                    for (const item of clipboardContent) {
                        if (html === undefined && item.types.includes(textHtml)) {
                            // eslint-disable-next-line unicorn/no-await-expression-member
                            html = await (await item.getType(textHtml)).text();
                        }
                        if (plain === undefined && item.types.includes(textPlain)) {
                            // eslint-disable-next-line unicorn/no-await-expression-member
                            plain = await (await item.getType(textPlain)).text();
                        }
                    }
                    fromClipboard(html, plain);
                } else if (navigator.clipboard.readText !== undefined) {
                    expectedOperation = currentClipboardOperationId();
                    text = await navigator.clipboard.readText();
                } else if (e !== undefined && e?.clipboardData !== null) {
                    expectedOperation = currentClipboardOperationId();
                    fromClipboard(
                        e.clipboardData.types.includes(textHtml) ? e.clipboardData.getData(textHtml) : undefined,
                        e.clipboardData.types.includes(textPlain) ? e.clipboardData.getData(textPlain) : undefined,
                    );
                } else {
                    return; // I didn't want to read that paste value anyway
                }

                const versions = data?.versions === undefined ? undefined : await data.versions;
                if (topologyChanged() || remounted()) {
                    reportTopologyChange();
                    return;
                }
                // Fork addition: the gesture's target, followed to where it is now.
                if (destination?.target !== undefined) {
                    const followed = followTarget(destination.target);
                    if (followed === undefined) {
                        reportTopologyChange();
                        return;
                    }
                    target = followed;
                }
                const onPaste = onPasteRef.current;

                const [targetCol, targetRow] = target;
                const destinationClipboard = getMangledCellContent(target).clipboardData;
                const targets_trailing_row = showTrailingBlankRow
                    && targetRow === rowsRef.current;
                const destinationSource = destinationClipboard?.source
                    ?? (targets_trailing_row ? clipboardSource : undefined);
                const destination_projection_generation =
                    destinationClipboard?.projectionGeneration
                    ?? (targets_trailing_row ? clipboardProjectionGeneration : undefined);
                const cutSources = data === undefined
                    ? undefined
                    : cutSourceCells(
                        data,
                        destinationSource,
                        pendingCutOperationIdRef.current,
                        pendingCutCellsRef.current,
                        destination_projection_generation,
                    );
                // A matched cut moves the cells it cut. The clipboard's copy can
                // differ in line endings (see cutSourceCells), so write the
                // buffer recorded at cut time, which the match proved is this one.
                if (cutSources !== undefined) data = pendingCutCellsRef.current;
                if (data !== undefined && copyBufferContainsCut(data) && cutSources === undefined) {
                    onClipboardPasteError?.(
                        "This cut is no longer active. Cut the cells again."
                    );
                    return;
                }
                if (cutSources !== undefined && onPaste === undefined) {
                    onClipboardPasteError?.(
                        "This grid accepts pasted ranges as one cell, so it cannot complete a cut move. No cells were changed."
                    );
                    return;
                }

                // Fork addition: covered merge cells are not editable —
                // reachable here via column/row selections whose first cell
                // is covered (current-cell selections always sit on anchors).
                if (mergedCells?.isCovered(targetCol, targetRow) === true && onPaste === undefined) return;

                let editList: EditListItem[] = [];
                let cutPasteComplete = true;
                let rowAdmission: PasteRowsAdmission | undefined;
                let result: ReturnType<typeof mangledOnCellsEditedRef.current>;
                // Fork addition: a paste that throws before its edits are applied
                // rolls back the rows it admitted and says so, rather than leave
                // them blank with no warning. The host throws from onCellsEdited
                // only when it applied nothing.
                try {
                    do {
                        if (onPaste === undefined) {
                            const cellData = getMangledCellContent(target);
                            const rawValue = text ?? data?.map(r => r.map(cb => cb.rawValue).join("\t")).join("\t") ?? "";
                            const newVal = pasteToCell(cellData, target, rawValue, undefined);
                            if (newVal !== undefined) {
                                editList.push(newVal);
                            }
                            break;
                        }

                        if (data === undefined) {
                            if (text === undefined) return;
                            data = unquote(text);
                            // Fork addition: the empty record after a final line
                            // break (as Excel ends every copy) holds no cell, so it
                            // is no row of the paste: it must not append one. A
                            // record of blank fields ("a\t\n") still writes them.
                            while (data.length > 1 && data[data.length - 1].length === 0) {
                                data = data.slice(0, -1);
                            }
                        }

                        if (
                            onPaste === false ||
                            (typeof onPaste === "function" &&
                                onPaste?.(
                                    [target[0] - rowMarkerOffset, target[1]],
                                    data.map(r => r.map(cb => cb.rawValue?.toString() ?? "")),
                                    // Fork addition: the matched cut's source cells.
                                    cutSources,
                                    destination?.id,
                                ) !== true)
                        ) {
                            return;
                        }

                        // Validate the rectangular paste before asking the owner to
                        // grow the row model. A refused width must be atomic: it
                        // cannot leave admitted blank rows behind merely because the
                        // vertical bound was checked first.
                        const rowsNeeded = targetRow + data.length - rowsRef.current;
                        if (rowsNeeded > 0) {
                            if (onPasteRowsNeeded === undefined) return;
                            const admission = await onPasteRowsNeeded(
                                rowsNeeded,
                                expectedTopologyKey,
                                destination?.id,
                            );
                            if (admission === false) return;
                            if (typeof admission === "object") rowAdmission = admission;
                            if (topologyChanged()) {
                                if (
                                    rowAdmission !== undefined
                                    && pasteTopologyKeyRef.current === rowAdmission.topologyKey
                                ) {
                                    expectedTopologyKey = rowAdmission.topologyKey;
                                } else {
                                    rowAdmission?.rollback();
                                    reportTopologyChange();
                                    return;
                                }
                            }
                            // Fork addition: after the wait for its rows, the paste
                            // is still in this grid, its target still where it was,
                            // and its rows are all there (rows that replace ones
                            // marked removed add none to the view); else it stops
                            // whole rather than land in part.
                            const followed = destination?.target === undefined
                                ? target
                                : followTarget(destination.target);
                            if (
                                remounted()
                                || followed === undefined
                                || followed[0] !== targetCol
                                || followed[1] !== targetRow
                                || targetRow + data.length > rowsRef.current
                            ) {
                                rowAdmission?.rollback();
                                reportTopologyChange();
                                return;
                            }
                        }

                        for (const [row, dataRow] of data.entries()) {
                            if (row + targetRow >= rowsRef.current) {
                                if (cutSources !== undefined) cutPasteComplete = false;
                                break;
                            }
                            for (const [col, dataItem] of dataRow.entries()) {
                                const index = [col + targetCol, row + targetRow] as const;
                                const [writeCol, writeRow] = index;
                                if (writeCol >= mangledCols.length || writeRow >= rowsRef.current) {
                                    if (cutSources !== undefined) cutPasteComplete = false;
                                    continue;
                                }
                                // Fork addition: covered merge cells are not
                                // editable — only the value landing on the
                                // anchor position writes into a merge.
                                if (mergedCells?.isCovered(writeCol, writeRow) === true) {
                                    if (cutSources !== undefined) cutPasteComplete = false;
                                    continue;
                                }
                                const cellData = getMangledCellContentRef.current(index);
                                const rawValue = resolveCopyBufferValue(
                                    dataItem,
                                    cellData.clipboardData,
                                    expectedOperation,
                                );
                                let newVal = pasteToCell(cellData, index, rawValue, dataItem.formatted);
                                // Fork addition: renderers report pasting a cell's own
                                // text as no change, but a cut still moves onto it — onto
                                // itself, or onto a cell that happens to read the same.
                                if (
                                    newVal === undefined
                                    && (cutSources !== undefined || versions !== undefined)
                                    && !isInnerOnlyCell(cellData)
                                    && isReadWriteCell(cellData)
                                    && cellData.readonly !== true
                                    && getCellRenderer(cellData) !== undefined
                                ) {
                                    const pasted = typeof rawValue === "object"
                                        ? rawValue?.join("\n") ?? ""
                                        : rawValue?.toString() ?? "";
                                    const current = cellData.kind === GridCellKind.Text
                                        ? cellData.data
                                        : cellData.kind === GridCellKind.Custom
                                            ? (cellData.data as { edit_value?: unknown } | undefined)?.edit_value
                                            : undefined;
                                    if (current === pasted) newVal = { location: index, value: cellData };
                                }
                                if (newVal !== undefined) {
                                    const target = cellData.clipboardData;
                                    // A matched cut writes the cells recorded at cut
                                    // time, so their literal mark is already verified;
                                    // the move itself is told by `movedFrom`.
                                    const copiedFrom = cutSources === undefined
                                        ? verifiedCopyOrigin(
                                            dataItem,
                                            target?.source ?? destinationSource,
                                            expectedOperation,
                                            versions,
                                        )
                                        : dataItem.copyMark?.literal !== undefined
                                            ? { literal: dataItem.copyMark.literal }
                                            : undefined;
                                    editList.push({
                                        ...newVal,
                                        ...(copiedFrom === undefined ? {} : { copiedFrom }),
                                        ...(target?.rowIdentity === undefined ? {} : {
                                            targetRowIdentity: target.rowIdentity,
                                            targetSourceColumn: target.location[0],
                                        }),
                                        ...(cutSources === undefined ? {} : {
                                            movedFrom: dataItem.clipboardData!.location,
                                            ...(dataItem.clipboardData!.rowIdentity === undefined ? {} : {
                                                movedFromRowIdentity:
                                                    dataItem.clipboardData!.rowIdentity,
                                            }),
                                        }),
                                    });
                                } else if (cutSources !== undefined) {
                                    cutPasteComplete = false;
                                }
                            }
                        }
                        // eslint-disable-next-line no-constant-condition
                    } while (false);

                    if (cutSources !== undefined && !cutPasteComplete) {
                        rowAdmission?.rollback();
                        onClipboardPasteError?.(
                            "The cut range cannot be moved to every destination cell. No cells were changed."
                        );
                        return;
                    }

                    // A cut is one move gesture. Clear only source cells not covered
                    // by a destination write, and emit the deletions with the paste
                    // so history records one action. Metadata from another sheet or
                    // projection remains a paste and cannot clear this grid.
                    if (cutSources !== undefined && editList.length > 0) {
                        const identityKey = (
                            identity: NonNullable<EditListItem["targetRowIdentity"]>,
                            sourceColumn: number,
                        ) => identity.kind === "source"
                            ? `source:${identity.sourceRow}:${sourceColumn}`
                            : `pending:${identity.pendingRowId}:${sourceColumn}`;
                        const destinations = new Set(editList.flatMap((item) =>
                            item.targetRowIdentity === undefined
                                || item.targetSourceColumn === undefined
                                ? []
                                : [identityKey(item.targetRowIdentity, item.targetSourceColumn)]));
                        const seen = new Set<string>();
                        const deletions: EditListItem[] = [];
                        for (const source of cutSources) {
                            // A covered merge cell is storage-less. Clearing it as
                            // well as the anchor would manufacture a second edit for
                            // one logical source value.
                            if (mergedCells?.isCovered(
                                source.gridLocation[0] + rowMarkerOffset,
                                source.gridLocation[1]
                            ) === true) continue;
                            const key = identityKey(source.rowIdentity, source.sourceColumn);
                            if (destinations.has(key) || seen.has(key)) continue;
                            seen.add(key);
                            deletions.push({
                                location: [
                                    source.gridLocation[0] + rowMarkerOffset,
                                    source.gridLocation[1],
                                ],
                                targetRowIdentity: source.rowIdentity,
                                targetSourceColumn: source.sourceColumn,
                                value: {
                                    kind: GridCellKind.Text,
                                    data: "",
                                    displayData: "",
                                    allowOverlay: true,
                                },
                            });
                        }
                        // Fork addition: joined without spreading into a call, which
                        // overflows the stack for a cut of some 100,000 cells.
                        editList = deletions.concat(editList);
                    }

                    result = mangledOnCellsEditedRef.current(editList, "paste", destination?.id);
                } catch (error) {
                    rowAdmission?.rollback();
                    onClipboardPasteError?.("The paste could not be applied, so nothing was changed.");
                    throw error;
                }
                // Fork addition: stopped by the host, which said why.
                if (result === "stopped") {
                    rowAdmission?.rollback();
                    return;
                }
                if (result === "refused") {
                    rowAdmission?.rollback();
                    onClipboardPasteError?.(
                        "The table is busy, so the paste was not applied. Try again."
                    );
                    return;
                }

                gridRef.current?.damage(
                    editList.map(c => ({
                        cell: c.location,
                    }))
                );
            }
        },
        [
            coercePasteValue,
            collectRangeDeletions,
            getCellRenderer,
            getMangledCellContent,
            gridSelection,
            keybindings.paste,
            mangledCols.length,
            mangledRows,
            onPasteRowsNeeded,
            pasteTopologyKey,
            clipboardSource,
            clipboardProjectionGeneration,
            onClipboardPasteError,
            rowMarkerOffset,
            rows,
            mergedCells,
        ]
    );
    // Publish the callback and topology together only after React commits. A
    // concurrent render may be interrupted after producing new closures; letting
    // the queue observe one of those beside the last committed topology would
    // combine two different coordinate systems.
    const pasteExecutionRef = React.useRef({
        perform: performPasteInternal,
        topologyKey: pasteTopologyKey,
        target: pasteTargetOf(gridSelection, rowMarkerOffset),
        rowMarkerOffset,
    });
    React.useLayoutEffect(() => {
        pasteExecutionRef.current = {
            perform: performPasteInternal,
            topologyKey: pasteTopologyKey,
            target: pasteTargetOf(gridSelection, rowMarkerOffset),
            rowMarkerOffset,
        };
    }, [gridSelection, performPasteInternal, pasteTopologyKey, rowMarkerOffset]);

    // A paste can cross asynchronous clipboard reads and host-backed row
    // admission. Serialize the whole gesture so the next paste samples the
    // selection and row extent produced by the previous one, not their stale
    // pre-admission values. ClipboardEvent data is captured synchronously because
    // browsers may clear its DataTransfer after the event returns.
    const pasteTailRef = React.useRef<Promise<void>>(Promise.resolve());
    const onPasteAdmissionRef = React.useRef(onPasteAdmission);
    onPasteAdmissionRef.current = onPasteAdmission;
    const onPasteInternal = React.useCallback((e?: ClipboardEvent) => {
        // Fork addition: only a paste aimed at the grid asks for admission, and
        // it asks now, while the event that carries the user's intent is live.
        let settlePasted!: () => void;
        const pasted = new Promise<void>(resolve => {
            settlePasted = resolve;
        });
        // Fork addition: where it lands, taken now, as the clipboard is.
        const gesture = pasteExecutionRef.current;
        const destination: PasteDestination = {
            target: gesture.target,
            topologyKey: gesture.topologyKey,
            mount: pasteMountRef.current,
            id: {},
        };
        const admission =
            scrollRef.current?.contains(document.activeElement) === true ||
            canvasRef.current?.contains(document.activeElement) === true
                ? onPasteAdmissionRef.current?.(
                    pasted,
                    destination.target === undefined
                        ? undefined
                        : [destination.target[0] - gesture.rowMarkerOffset, destination.target[1]],
                    destination.id,
                )
                : undefined;
        let captured: CapturedPaste | undefined;
        if (e?.clipboardData !== null && e?.clipboardData !== undefined) {
            const html = e.clipboardData.types.includes("text/html")
                ? e.clipboardData.getData("text/html")
                : undefined;
            const text = e.clipboardData.types.includes("text/plain")
                ? e.clipboardData.getData("text/plain")
                : undefined;
            // The copy this clipboard is checked against is the one current
            // now, not after admission: a later Copy must not vouch for it.
            const textCopy = resolveTextCopy(html, text);
            captured = {
                ...(html === undefined ? {} : { html }),
                ...(text === undefined ? {} : { text }),
                operationId: currentClipboardOperationId(),
                ...(textCopy === undefined ? {} : { textCopy }),
            };
        }
        const queued = pasteTailRef.current
            .catch(() => undefined)
            .then(() => admission)
            .catch(() => undefined)
            .then(granted => {
                // Refused: the grid did not become editable, so there is nothing to paste into.
                if (granted === false) return;
                const execution = pasteExecutionRef.current;
                return execution.perform(e, captured, execution.topologyKey, destination);
            });
        void queued.then(settlePasted, settlePasted);
        pasteTailRef.current = queued;
        return queued;
    }, []);

    useEventListener("paste", onPasteInternal, safeWindow, false, true);

    // While this function is async, we deeply prefer not to await if we don't have to. This will lead to unpacking
    // promises in rather awkward ways when possible to avoid awaiting. We have to use fallback copy mechanisms when
    // an await has happened.
    const onCopy = React.useCallback(
        async (e?: ClipboardEvent, ignoreFocus?: boolean, action: ClipboardAction = "copy") => {
            if (!keybindings.copy) return;
            const focused =
                ignoreFocus === true ||
                scrollRef.current?.contains(document.activeElement) === true ||
                canvasRef.current?.contains(document.activeElement) === true;

            const selectedColumns = gridSelection.columns;
            const selectedRows = gridSelection.rows;
            let operationId: string | undefined;

            // Fork addition: covered merge cells copy as blanks (the anchor
            // keeps the content), matching how a spreadsheet pastes a merge.
            // Each fetch below is a rectangle, so the origin maps cells back
            // to grid coordinates.
            const blankCoveredCells = (
                cells: readonly (readonly GridCell[])[],
                originCol: number,
                originRow: number
            ): readonly (readonly GridCell[])[] => {
                if (mergedCells === undefined) return cells;
                return cells.map((rowCells, r) =>
                    rowCells.map((cell, c) => {
                        if (!mergedCells.isCovered(originCol + c, originRow + r)) return cell;
                        return {
                            kind: GridCellKind.Text,
                            data: "",
                            displayData: "",
                            allowOverlay: false,
                            ...(cell.clipboardData === undefined
                                ? {}
                                : { clipboardData: cell.clipboardData }),
                        };
                    })
                );
            };

            // Fork: the rows this copy reads, as runs, for onCopyRows.
            const hostRows = (
                rowIndexes: Iterable<number>,
                gridColumns: readonly number[],
                selected: number
            ) => {
                const runs: { start: number; end: number }[] = [];
                let copied = 0;
                for (const row of rowIndexes) {
                    copied++;
                    const last = runs.at(-1);
                    if (last !== undefined && last.end + 1 === row) last.end = row;
                    else runs.push({ start: row, end: row });
                }
                return { rows: runs, columns: gridColumns.map(col => col - rowMarkerOffset), copied, selected };
            };

            const copyToClipboardWithHeaders = (
                cells: readonly (readonly GridCell[])[],
                columnIndexes: readonly number[]
            ) => {
                if (operationId === undefined
                    || pendingClipboardOperationIdRef.current !== operationId) return;
                if (action === "cut") {
                    // The cut's own cells, exactly, from the record the copy
                    // made, as its paste reads them.
                    const { textHtml } = getCopyBufferContents(cells, columnIndexes, action, operationId);
                    pendingCutCellsRef.current = ownCopyCells(operationId) ?? decodeHTML(textHtml);
                }
                if (!copyHeaders || action === "cut") {
                    copyToClipboard(cells, columnIndexes, e, action, operationId);
                } else {
                    const headers = columnIndexes.map(index => ({
                        kind: GridCellKind.Text,
                        data: columnsIn[index].title,
                        displayData: columnsIn[index].title,
                        allowOverlay: false,
                    })) as GridCell[];
                    copyToClipboard([headers, ...cells], columnIndexes, e, action, operationId);
                }
            };

            if (focused && getCellsForSelection !== undefined) {
                // Fork: a multiple selection copies as Excel copies it, its
                // ranges closed up into one block when they tile a grid (see
                // joinSelectionRanges). Otherwise, and for any cut of a
                // range with ranges kept beside it, nothing is copied rather
                // than one range.
                const joined = gridSelection.current === undefined
                    ? undefined
                    : joinSelectionRanges([...gridSelection.current.rangeStack, gridSelection.current.range]);
                if (
                    gridSelection.current !== undefined
                    && (joined === undefined || (action === "cut" && gridSelection.current.rangeStack.length > 0))
                ) {
                    e?.preventDefault();
                    onMultipleSelectionsRefused?.(action);
                    return;
                }
                // Fork: a cut of more whole rows than the host allows takes
                // nothing, and is refused before this operation replaces the
                // last one, whose payload stays on the clipboard.
                const rowLimit = maxCopyRows ?? Number.POSITIVE_INFINITY;
                if (
                    action === "cut"
                    && gridSelection.current === undefined
                    && selectedRows !== undefined
                    && selectedRows.length > rowLimit
                ) {
                    e?.preventDefault();
                    onCopyRowsLimited?.({ action, selected: selectedRows.length, copied: 0 });
                    return;
                }
                // Fork: the rows this copy reads, decided before it begins so
                // the host can refuse a cut the same way.
                const rowSelection = joined === undefined
                    && selectedRows !== undefined && selectedRows.length > 0;
                const toCopy: number[] = [];
                let copied: ReturnType<typeof hostRows> | undefined;
                if (joined !== undefined) {
                    const rowsRead = joined.rowSpans.length === 1
                        ? range(joined.rowSpans[0].y, joined.rowSpans[0].y + joined.rowSpans[0].height)
                        : joined.rowSpans.flatMap(span => range(span.y, span.y + span.height));
                    copied = hostRows(
                        rowsRead,
                        joined.columnSpans.flatMap(span => range(span.x, span.x + span.width)),
                        rowsRead.length
                    );
                } else if (rowSelection) {
                    // Fork: read no more rows than the host allows (a cut past
                    // it was refused above).
                    for (const rowIndex of selectedRows) {
                        if (toCopy.length >= rowLimit) break;
                        toCopy.push(rowIndex);
                    }
                    copied = hostRows(
                        toCopy, range(rowMarkerOffset, rowMarkerOffset + columnsIn.length), selectedRows.length);
                } else if (selectedColumns.length > 0) {
                    copied = hostRows(range(rows), [...selectedColumns], rows);
                }
                if (copied !== undefined && onCopyRows?.({ action, ...copied }) === false) {
                    e?.preventDefault();
                    return;
                }
                // Fork: only an admitted cut puts back what a Save displayed.
                if (action === "cut") onBeforeCut?.();
                operationId = beginClipboardOperation(
                    action === "copy" && copied !== undefined ? captureCopyVersions?.(copied) : undefined
                );
                pendingClipboardOperationIdRef.current = operationId;
                pendingCutOperationIdRef.current = action === "cut" ? operationId : undefined;
                pendingCutCellsRef.current = undefined;
                if (joined !== undefined) {
                    // The cells when they are at hand, so the write lands while
                    // the event's clipboard is writable; else a function that
                    // loads them, from a thunk or any thenable. Never
                    // `instanceof Promise`, which misses another realm's.
                    const read = (r: Rectangle) => {
                        const result: unknown = getCellsForSelection(r, abortControllerRef.current.signal);
                        if (typeof result === "function") {
                            const thunk = result as () => PromiseLike<readonly (readonly GridCell[])[]>;
                            return async () => blankCoveredCells(await thunk(), r.x, r.y);
                        }
                        if (typeof (result as { then?: unknown } | null)?.then === "function") {
                            const pending = result as PromiseLike<readonly (readonly GridCell[])[]>;
                            return async () => blankCoveredCells(await pending, r.x, r.y);
                        }
                        return blankCoveredCells(result as readonly (readonly GridCell[])[], r.x, r.y);
                    };
                    const { rowSpans, columnSpans } = joined;
                    let cells: readonly (readonly GridCell[])[];
                    if (rowSpans.length === 1 && columnSpans.length === 1) {
                        // One range copies the fetched cells as they are.
                        const block = read({ ...rowSpans[0], ...columnSpans[0] });
                        cells = typeof block === "function" ? await block() : block;
                    } else {
                        // Each row span's blocks, left to right, then the
                        // next row span below them.
                        const joinedRows: (readonly GridCell[])[] = [];
                        for (const rowSpan of rowSpans) {
                            const parts: (readonly (readonly GridCell[])[])[] = [];
                            for (const columnSpan of columnSpans) {
                                const block = read({ ...rowSpan, ...columnSpan });
                                parts.push(typeof block === "function" ? await block() : block);
                            }
                            if (parts.length === 1) {
                                for (const rowCells of parts[0]) joinedRows.push(rowCells);
                                continue;
                            }
                            for (let row = 0; row < rowSpan.height; row++) {
                                const joinedRow: GridCell[] = [];
                                for (const part of parts) {
                                    for (const cell of part[row]) joinedRow.push(cell);
                                }
                                joinedRows.push(joinedRow);
                            }
                        }
                        cells = joinedRows;
                    }
                    copyToClipboardWithHeaders(
                        cells,
                        columnSpans.flatMap(span => range(span.x - rowMarkerOffset, span.x + span.width - rowMarkerOffset))
                    );
                } else if (rowSelection) {
                    const cells = toCopy.map(rowIndex => {
                        const thunk = getCellsForSelection(
                            {
                                x: rowMarkerOffset,
                                y: rowIndex,
                                width: columnsIn.length,
                                height: 1,
                            },
                            abortControllerRef.current.signal
                        );
                        if (typeof thunk === "object") {
                            return thunk[0];
                        }
                        return thunk().then(v => v[0]);
                    });
                    const blankRows = (settled: readonly (readonly GridCell[])[]) =>
                        settled.map((rowCells, i) => blankCoveredCells([rowCells], rowMarkerOffset, toCopy[i])[0]);
                    if (cells.some(x => x instanceof Promise)) {
                        const settled = await Promise.all(cells);
                        copyToClipboardWithHeaders(blankRows(settled), range(columnsIn.length));
                    } else {
                        copyToClipboardWithHeaders(blankRows(cells as (readonly GridCell[])[]), range(columnsIn.length));
                    }
                } else if (selectedColumns.length > 0) {
                    const results: (readonly (readonly GridCell[])[])[] = [];
                    const cols: number[] = [];
                    for (const col of selectedColumns) {
                        let thunk = getCellsForSelection(
                            {
                                x: col,
                                y: 0,
                                width: 1,
                                height: rows,
                            },
                            abortControllerRef.current.signal
                        );
                        if (typeof thunk !== "object") {
                            thunk = await thunk();
                        }
                        results.push(blankCoveredCells(thunk, col, 0));
                        cols.push(col - rowMarkerOffset);
                    }
                    if (results.length === 1) {
                        copyToClipboardWithHeaders(results[0], cols);
                    } else {
                        // FIXME: this is dumb
                        const toCopy = results.reduce((pv, cv) => pv.map((row, index) => [...row, ...cv[index]]));
                        copyToClipboardWithHeaders(toCopy, cols);
                    }
                }
            }
        },
        [columnsIn, getCellsForSelection, gridSelection, keybindings.copy, rowMarkerOffset, rows, copyHeaders, mergedCells, maxCopyRows, onCopyRowsLimited, onCopyRows, captureCopyVersions, onBeforeCut, onMultipleSelectionsRefused]
    );

    useEventListener("copy", onCopy, safeWindow, false, false);

    const onCut = React.useCallback(
        async (e?: ClipboardEvent) => {
            if (!keybindings.cut) return;
            const focused =
                scrollRef.current?.contains(document.activeElement) === true ||
                canvasRef.current?.contains(document.activeElement) === true;

            if (!focused) return;
            await onCopy(e, undefined, "cut");
        },
        [keybindings.cut, onCopy]
    );

    useEventListener("cut", onCut, safeWindow, false, false);

    const onSearchResultsChanged = React.useCallback(
        (results: readonly Item[], navIndex: number) => {
            if (onSearchResultsChangedIn !== undefined) {
                if (rowMarkerOffset !== 0) {
                    results = results.map(item => [item[0] - rowMarkerOffset, item[1]]);
                }
                onSearchResultsChangedIn(results, navIndex);
                return;
            }
            if (results.length === 0 || navIndex === -1) return;

            const [col, row] = results[navIndex];
            if (lastSent.current !== undefined && lastSent.current[0] === col && lastSent.current[1] === row) {
                return;
            }
            lastSent.current = [col, row];
            updateSelectedCell(col, row, false, false);
        },
        [onSearchResultsChangedIn, rowMarkerOffset, updateSelectedCell]
    );

    // this effects purpose in life is to scroll the newly selected cell into view when and ONLY when that cell
    // is from an external gridSelection change. Also note we want the unmangled out selection because scrollTo
    // expects unmangled indexes
    const [outCol, outRow] = gridSelectionOuter?.current?.cell ?? [];
    const scrollToRef = React.useRef(scrollTo);
    React.useLayoutEffect(() => {
        scrollToRef.current = scrollTo;
    }, [scrollTo]);
    React.useLayoutEffect(() => {
        if (
            !hasJustScrolled.current &&
            outCol !== undefined &&
            outRow !== undefined &&
            (outCol !== expectedExternalGridSelection.current?.current?.cell[0] ||
                outRow !== expectedExternalGridSelection.current?.current?.cell[1])
        ) {
            scrollToRef.current(outCol, outRow);
        }
        hasJustScrolled.current = false; //only allow skipping a single scroll
    }, [outCol, outRow]);

    const selectionOutOfBounds =
        gridSelection.current !== undefined &&
        (gridSelection.current.cell[0] >= mangledCols.length || gridSelection.current.cell[1] >= mangledRows);
    React.useLayoutEffect(() => {
        if (selectionOutOfBounds) {
            setGridSelection(emptyGridSelection, false);
        }
    }, [selectionOutOfBounds, setGridSelection]);

    const disabledRows = React.useMemo(() => {
        if (showTrailingBlankRow === true && trailingRowOptions?.tint === true) {
            return CompactSelection.fromSingleSelection(mangledRows - 1);
        }
        return CompactSelection.empty();
    }, [mangledRows, showTrailingBlankRow, trailingRowOptions?.tint]);

    const mangledVerticalBorder = React.useCallback(
        (col: number) => {
            return typeof verticalBorder === "boolean"
                ? verticalBorder
                : verticalBorder?.(col - rowMarkerOffset) ?? true;
        },
        [rowMarkerOffset, verticalBorder]
    );

    const renameGroupNode = React.useMemo(() => {
        if (renameGroup === undefined || canvasRef.current === null) return null;
        const { bounds, group } = renameGroup;
        const canvasBounds = canvasRef.current.getBoundingClientRect();
        return (
            <GroupRename
                bounds={bounds}
                group={group}
                canvasBounds={canvasBounds}
                onClose={() => setRenameGroup(undefined)}
                onFinish={newVal => {
                    setRenameGroup(undefined);
                    onGroupHeaderRenamed?.(group, newVal);
                }}
            />
        );
    }, [onGroupHeaderRenamed, renameGroup]);

    const mangledFreezeColumns = Math.min(mangledCols.length, freezeColumns + (hasRowMarkers ? 1 : 0));

    React.useImperativeHandle(
        forwardedRef,
        () => ({
            appendRow: (col: number, openOverlay?: boolean) => appendRow(col + rowMarkerOffset, openOverlay),
            updateCells: damageList => {
                if (rowMarkerOffset !== 0) {
                    damageList = damageList.map(x => ({ cell: [x.cell[0] + rowMarkerOffset, x.cell[1]] }));
                }
                return gridRef.current?.damage(damageList);
            },
            getBounds: (col, row) => {
                if (canvasRef?.current === null || scrollRef?.current === null) {
                    return undefined;
                }

                if (col === undefined && row === undefined) {
                    // Return the bounds of the entire scroll area:
                    const rect = canvasRef.current.getBoundingClientRect();
                    const scale = rect.width / scrollRef.current.clientWidth;
                    return {
                        x: rect.x - scrollRef.current.scrollLeft * scale,
                        y: rect.y - scrollRef.current.scrollTop * scale,
                        width: scrollRef.current.scrollWidth * scale,
                        height: scrollRef.current.scrollHeight * scale,
                    };
                }
                return gridRef.current?.getBounds((col ?? 0) + rowMarkerOffset, row);
            },
            focus: () => gridRef.current?.focus(),
            dismissOverlay: () => setOverlay(undefined),
            openOverlay: (cell, initialValue) => {
                const selected = gridSelection.current?.cell;
                if (selected === undefined) return false;
                const [col, row] = cell;
                if (selected[0] !== col + rowMarkerOffset || selected[1] !== row) return false;
                const bounds = gridRef.current?.getBounds(selected[0], row);
                if (bounds === undefined) return false;
                const content = getMangledCellContent([selected[0], row]);
                if (content.kind === GridCellKind.Boolean || !content.allowOverlay) return false;
                flushSync(() => reselect(bounds, true, initialValue, true));
                return true;
            },
            emit: async e => {
                switch (e) {
                    case "delete":
                        onKeyDown({
                            bounds: undefined,
                            cancel: () => undefined,
                            stopPropagation: () => undefined,
                            preventDefault: () => undefined,
                            ctrlKey: false,
                            key: "Delete",
                            keyCode: 46,
                            metaKey: false,
                            shiftKey: false,
                            altKey: false,
                            rawEvent: undefined,
                            location: undefined,
                        });
                        break;
                    case "fill-right":
                        onKeyDown({
                            bounds: undefined,
                            cancel: () => undefined,
                            stopPropagation: () => undefined,
                            preventDefault: () => undefined,
                            ctrlKey: true,
                            key: "r",
                            keyCode: 82,
                            metaKey: false,
                            shiftKey: false,
                            altKey: false,
                            rawEvent: undefined,
                            location: undefined,
                        });
                        break;
                    case "fill-down":
                        onKeyDown({
                            bounds: undefined,
                            cancel: () => undefined,
                            stopPropagation: () => undefined,
                            preventDefault: () => undefined,
                            ctrlKey: true,
                            key: "d",
                            keyCode: 68,
                            metaKey: false,
                            shiftKey: false,
                            altKey: false,
                            rawEvent: undefined,
                            location: undefined,
                        });
                        break;
                    case "copy":
                        await onCopy(undefined, true);
                        break;
                    case "paste":
                        await onPasteInternal();
                        break;
                }
            },
            scrollTo,
            remeasureColumns: cols => {
                for (const col of cols) {
                    void normalSizeColumn(col + rowMarkerOffset);
                }
            },
        }),
        [
            appendRow,
            getMangledCellContent,
            gridSelection,
            normalSizeColumn,
            onCopy,
            onKeyDown,
            onPasteInternal,
            reselect,
            rowMarkerOffset,
            scrollTo,
        ]
    );

    const [selCol, selRow] = currentCell ?? [];
    const onCellFocused = React.useCallback(
        (cell: Item) => {
            const [col, row] = cell;

            if (row === -1) {
                if (columnSelect !== "none") {
                    setSelectedColumns(CompactSelection.fromSingleSelection(col), undefined, false);
                    focus();
                }
                return;
            }

            if (selCol === col && selRow === row) return;
            setCurrent(
                {
                    cell,
                    range: { x: col, y: row, width: 1, height: 1 },
                },
                true,
                false,
                "keyboard-nav"
            );
            scrollTo(col, row);
        },
        [columnSelect, focus, scrollTo, selCol, selRow, setCurrent, setSelectedColumns]
    );

    const [isFocused, setIsFocused] = React.useState(false);
    const setIsFocusedDebounced = React.useRef(
        debounce((val: boolean) => {
            setIsFocused(val);
        }, 5)
    );

    const onCanvasFocused = React.useCallback(() => {
        setIsFocusedDebounced.current(true);

        // check for mouse state, don't do anything if the user is clicked to focus.
        if (
            gridSelection.current === undefined &&
            gridSelection.columns.length === 0 &&
            gridSelection.rows.length === 0 &&
            mouseState === undefined
        ) {
            setCurrent(
                {
                    cell: [rowMarkerOffset, cellYOffset],
                    range: {
                        x: rowMarkerOffset,
                        y: cellYOffset,
                        width: 1,
                        height: 1,
                    },
                },
                true,
                false,
                "keyboard-select"
            );
        }
    }, [cellYOffset, gridSelection, mouseState, rowMarkerOffset, setCurrent]);

    const onFocusOut = React.useCallback(() => {
        setIsFocusedDebounced.current(false);
    }, []);

    const [idealWidth, idealHeight] = React.useMemo(() => {
        let h: number;
        const scrollbarWidth = experimental?.scrollbarWidthOverride ?? getScrollBarWidth();
        const rowsCountWithTrailingRow = rows + (showTrailingBlankRow ? 1 : 0);
        if (typeof rowHeight === "number") {
            h = totalHeaderHeight + rowsCountWithTrailingRow * rowHeight;
        } else {
            let avg = 0;
            const toAverage = Math.min(rowsCountWithTrailingRow, 10);
            for (let i = 0; i < toAverage; i++) {
                avg += rowHeight(i);
            }
            avg = Math.floor(avg / toAverage);

            h = totalHeaderHeight + rowsCountWithTrailingRow * avg;
        }
        h += scrollbarWidth;

        const w = mangledCols.reduce((acc, x) => x.width + acc, 0) + scrollbarWidth;

        // We need to set a reasonable cap here as some browsers will just ignore huge values
        // rather than treat them as huge values.
        return [`${Math.min(100_000, w)}px`, `${Math.min(100_000, h)}px`];
    }, [mangledCols, experimental?.scrollbarWidthOverride, rowHeight, rows, showTrailingBlankRow, totalHeaderHeight]);

    const cssStyle = React.useMemo(() => {
        return makeCSSStyle(mergedTheme);
    }, [mergedTheme]);

    return (
        <ThemeContext.Provider value={mergedTheme}>
            <DataEditorContainer
                style={cssStyle}
                className={className}
                inWidth={width ?? idealWidth}
                inHeight={height ?? idealHeight}>
                <DataGridSearch
                    fillHandle={fillHandle}
                    drawFocusRing={drawFocusRing}
                    experimental={experimental}
                    fixedShadowX={fixedShadowX}
                    fixedShadowY={fixedShadowY}
                    getRowThemeOverride={getRowThemeOverride}
                    headerIcons={headerIcons}
                    imageWindowLoader={imageWindowLoader}
                    initialSize={initialSize}
                    isDraggable={isDraggable}
                    onDragLeave={onDragLeave}
                    onRowMoved={onRowMoved}
                    canMoveRows={canMoveRows}
                    onRowProposeMove={onRowProposeMove}
                    overscrollX={overscrollX}
                    overscrollY={overscrollY}
                    preventDiagonalScrolling={preventDiagonalScrolling}
                    rightElement={rightElement}
                    rightElementProps={rightElementProps}
                    smoothScrollX={smoothScrollX}
                    smoothScrollY={smoothScrollY}
                    className={className}
                    enableGroups={enableGroups}
                    onCanvasFocused={onCanvasFocused}
                    onCanvasBlur={onFocusOut}
                    canvasRef={canvasRef}
                    onContextMenu={onContextMenu}
                    theme={mergedTheme}
                    cellXOffset={cellXOffset}
                    cellYOffset={cellYOffset}
                    accessibilityHeight={visibleRegion.height}
                    getRowAccessibilityLabel={getRowAccessibilityLabel}
                    getColumnAccessibilityLabel={getColumnAccessibilityLabelImpl}
                    onDragEnd={onDragEnd}
                    columns={mangledCols}
                    nonGrowWidth={nonGrowWidth}
                    drawHeader={drawHeader}
                    onColumnProposeMove={onColumnProposeMoveImpl}
                    canMoveColumns={canMoveColumnsImpl}
                    drawCell={drawCell}
                    disabledRows={disabledRows}
                    freezeColumns={mangledFreezeColumns}
                    lockColumns={rowMarkerOffset}
                    firstColAccessible={rowMarkerOffset === 0}
                    getCellContent={getMangledCellContent}
                    minColumnWidth={minColumnWidth}
                    maxColumnWidth={maxColumnWidth}
                    searchInputRef={searchInputRef}
                    showSearch={showSearch}
                    onSearchClose={onSearchClose}
                    highlightRegions={highlightRegions}
                    mergedCells={mergedCells}
                    getCellsForSelection={getCellsForSelection}
                    getGroupDetails={mangledGetGroupDetails}
                    headerHeight={headerHeight}
                    isFocused={isFocused}
                    groupHeaderHeight={enableGroups ? groupHeaderHeight : 0}
                    freezeTrailingRows={
                        freezeTrailingRows + (showTrailingBlankRow && trailingRowOptions?.sticky === true ? 1 : 0)
                    }
                    hasAppendRow={showTrailingBlankRow}
                    onColumnResize={onColumnResize}
                    onColumnResizeEnd={onColumnResizeEnd}
                    onColumnResizeStart={onColumnResizeStart}
                    onCellFocused={onCellFocused}
                    onColumnMoved={onColumnMovedImpl}
                    onDragStart={onDragStartImpl}
                    onHeaderMenuClick={onHeaderMenuClickInner}
                    onItemHovered={onItemHoveredImpl}
                    isFilling={mouseState?.fillHandle === true}
                    onMouseMove={onMouseMoveImpl}
                    onKeyDown={onKeyDown}
                    onKeyUp={onKeyUpIn}
                    onMouseDown={onMouseDown}
                    onMouseUp={onMouseUp}
                    onDragOverCell={onDragOverCell}
                    onDrop={onDrop}
                    onSearchResultsChanged={onSearchResultsChanged}
                    onVisibleRegionChanged={onVisibleRegionChangedImpl}
                    clientSize={clientSize}
                    rowHeight={rowHeight}
                    searchResults={searchResults}
                    searchValue={searchValue}
                    onSearchValueChange={onSearchValueChange}
                    rows={mangledRows}
                    scrollRef={scrollRef}
                    selection={gridSelection}
                    translateX={visibleRegion.tx}
                    translateY={visibleRegion.ty}
                    verticalBorder={mangledVerticalBorder}
                    gridRef={gridRef}
                    getCellRenderer={getCellRenderer}
                />
                {renameGroupNode}
                {overlay !== undefined && (
                    <React.Suspense fallback={null}>
                        <DataGridOverlayEditor
                            {...overlay}
                            validateCell={validateCell}
                            bloom={editorBloom}
                            id={overlayID}
                            getCellRenderer={getCellRenderer}
                            className={experimental?.isSubGrid === true ? "click-outside-ignore" : undefined}
                            provideEditor={provideEditor}
                            imageEditorOverride={imageEditorOverride}
                            onFinishEditing={onFinishEditing}
                            markdownDivCreateNode={markdownDivCreateNode}
                            isOutsideClick={isOutsideClick}
                        />
                    </React.Suspense>
                )}
            </DataEditorContainer>
        </ThemeContext.Provider>
    );
};

/**
 * The primary component of Glide Data Grid.
 * @category DataEditor
 * @param {DataEditorProps} props
 */
export const DataEditor = React.forwardRef(DataEditorImpl);
