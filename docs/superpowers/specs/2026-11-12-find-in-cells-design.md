# Find text in cells

Status: design, 2026-11-12. The search moved to the host on 2026-12-25: it was
a scan of every row in the webview, 10,007 page requests for a million rows.

## Goal

Press `Cmd+F` (macOS) or `Ctrl+F` (Linux, Windows) in a table, type text, and
jump to the cells that contain it. Works the same in the VS Code extension
(custom editor and CSV preview) and the desktop app.

## Non-goals (follow-ups)

- Replace.
- Searching every worksheet at once. Find covers the active worksheet; switching
  tabs keeps the query and the next search runs on the new tab.
- A total match count ("3 of 120") and highlighting every match. Both need a
  full pass over the sheet before showing anything; see "Why no count".
- Regular expressions, whole-word matching, a Match Case toggle.
- Searching column names (the header row) or hidden rows and columns.
- `F3` / `Cmd+G` for next match, and prefilling the query from the selection.

## What the user sees

A find bar floats over the grid's top-right corner, like the VS Code find
widget:

```
[ Find…            ]  No matches   [↑] [↓] [×]
```

- `Cmd/Ctrl+F` opens the bar and focuses its input. If the bar is already open,
  it focuses the input and selects its text, so typing replaces the query (the
  browser and VS Code convention).
- Typing searches as you type: the first match at or after the active cell
  becomes the selected cell and scrolls into view. The selection outline is the
  match marker; no extra tint.
- `Enter` / `↓` moves to the next match; `Shift+Enter` / `↑` to the previous.
  Both wrap around the end of the sheet. The buttons are for mouse users.
- `Escape` or `×` closes the bar and returns focus to the grid, leaving the last
  match selected so the user can act on it (copy, edit, highlight).
- The status text is empty while matches are found, `Searching…` while a scan
  is running, and `No matches` after a full lap finds nothing. A scan that is
  stopped (see "Invalidation") clears the status rather than leaving a stale
  `Searching…` or `No matches`.

## What counts as a match

Find answers "where does this text appear in what I am looking at?". So it
searches the view, not the file:

- **Cells**: the active worksheet's displayed rows (after filters, in the
  current sort order, including Pending Rows and rows pending removal, which
  stay visible) crossed with its visible columns. Hidden columns and rows that
  filters or **Hide rows** remove are skipped.
- **Text**: the text the cell paints, as `displayed_text` in `cell-renderer.ts`
  computes it: the formatted value when Formatting is on and the raw value when
  it is off, a pending edit's text in place of the stored value, and a
  recalculated formula result (which `displayed_text` renders as
  `base → result` when the workbook cached a different base; both sides then
  match). The Diff toggle's and git compare's `before` text is not part of
  `displayed_text`, so it does not match.
- **Comparison**: case-insensitive substring, folding both sides as
  `toLocaleLowerCase()` does in the window's locale, except that `I`, `İ`, `ı`
  and `i` are one letter in Turkish and Azeri, and that in Lithuanian an accented
  `i` matches with and without a dot (`src/text-fold.ts`). No other
  normalization. An empty query matches nothing and clears the status.
- **Merged cells**: only the anchor cell carries text; selecting it selects the
  whole merged block (`select_active_display_cell` already snaps).

This differs from **Contains** deliberately: filters test stored values; Find
tests shown text, because the user is looking for what they can see.

## Order and starting point

Row-major in display order: left to right across visible columns, then the next
display row. `Enter` starts one cell after the active cell; typing starts *at*
the active cell, so extending the query keeps the current match when it still
matches. With no active cell, or one no longer in the view, search starts at the
top-left. Reaching the end wraps to the start; a full lap with no match reports
`No matches`.

## How it works

### Who decides what

The host holds the rows, but not what the user sees: pending edits, Pending
Rows, recalculated formula results, and Formatting state live in the webview, and
`displayed_text` is webview code. So the host never says what matches. It says
which cells the webview has to look at, and the webview tests the text each one
paints. There is one definition of a match, `find_matcher` over `displayed_text`.

The webview describes the grid in its request (`FindCellsRequest`):

- which source column each grid column shows, and where the grid shows source
  rows, as runs (`PendingRowProjection.source_row_runs`). Pending Rows and rows
  pending removal belong to the webview, which looks at those itself;
- the cells of source rows whose painted text can differ from the file's
  (`changed_find_cells` in `grid-shell.tsx`): edits, affected formulas and array
  outputs, calculated results, a Save's cells until the reload, Pending Column
  cells, and every formula once rows or columns have moved. Naming too many costs
  a little time; leaving one out would hide its text. **A new way for a cell to
  paint something other than the file's text must be added there.**

The host (`src/find-cells.ts`) walks one span of the grid and answers with, in
walking order, every changed cell it passes, as `requestRows` would send it, and
the first other cell whose stored text matches, where it stops. The stored text
is `persisted_displayed_text`, which `displayed_text` itself falls back to. A
user with one unsaved edit, or ten thousand, gets the same fast search: only
those cells come back.

### The walk

`scan_for_match` (`find-model.ts`) covers one lap as two spans, either side of the
wrap, asking again past the last cell an answer covers. An answer is posted once
it holds 4,096 cells or 4 MiB, or has held a changed cell for 50 ms, because the
match may be among those. When the grid has rows of its own, which the host
cannot search, there is an answer every 50 ms, so that they are searched on the
way. Once a match is known its row is loaded, and then selected. If the grid
shows that row empty after all, as in a damaged Parquet file, the walk goes on.

### Reading few rows

- **CSV**: `CsvDataSource.screen_text` tests the file's own text, 256 KiB of whole
  records at a time, and only blocks that could match are parsed. The test may
  only rule out records that truly cannot match: `text-screen.ts` says why
  quotes, folding in context, and locale cannot make it wrong, and a property
  test checks it. Sorted and filtered views use the same blocks.
- **Parquet and .dta**, sorted or filtered: rows far apart in the file each cost
  a read of their own, so the rows are taken in the order shown a piece at a
  time (256 rows, then 512, and so on), and those of a piece are read in the
  file's order, keeping the match that comes first as shown. So a near match
  takes a few reads. What a far one takes depends on the file:
  - Where no column can hold text of any length (`rows_weigh_alike`), a stretch
    of 256 rows is read whole when the view shows more than one row in three of
    it, which is quicker than reading them apart. Once a piece took about a
    quarter of the reads the whole file would, all that is left is searched the
    same way at once.
  - Elsewhere a row the view hides, or shows much further on, could be far
    heavier than those wanted, so a stretch is read whole only when all its rows
    are wanted. Reading all that is left at once would save little, and put off
    a match, so a piece is at most a sixteenth of the file, or 256 rows of a
    small one.

  Rows read apart are read 256 together, or up to 1,024 while that is quick and
  their text is within the 8 MB the grid reads ahead. Rows heavy enough for the
  grid to page them by fewer are read as many together as the grid reads.
- **Others**: rows are read as the grid's pages are, in larger blocks.

A row too heavy to post, and a page the source cannot read, show no text, as the
grid shows none (`RowReader`); a pass that saw one says so.

### Staying out of the way

The host scans for at most about 10 ms before it lets other work in, sizing its
reads by the time the last one took. One synchronous read of a slow disk can
still take longer, as it does for `requestRows`.

One search runs at a time. It ends at once, without another read, when a newer
one arrives, the webview cancels it, a sort or filter request arrives, or the
file, the view or the window is replaced. The file is checked for a change at
every slice, and an answer names the generation it was asked in.

### Invalidation

A scan records a *find epoch* when it starts. The epoch changes whenever
anything that decides text or coordinates changes: the query, Formatting, the
column projection, the pending rows and columns, the dirty store, the formula
results and impact, which land asynchronously, the generation, or a sort, filter
or hide starting. The change cancels the host's search in the same step
(`stop_find`); a stale scan stops without moving the selection, and the status
clears. Nothing restarts automatically except the query itself: a new keystroke
starts a new incremental search, and otherwise the user presses `Enter`.

The exception is a search of the first rows of a workbook that is still loading.
If it finds nothing there, it goes on saying that it is searching, and is made
again once the whole workbook is here and the formulas it stores no results for
are calculated, unless the focus has left the bar by then. One that is still
running when the rest of the workbook arrives, and stops for it, starts over.

### Open cell editor

Opening Find (by chord or menu) first calls the grid's existing
`commit_live_edit()`, which folds the open editor's text into the dirty map and
dismisses Glide's overlay, the same lifecycle App already uses before a
transform or column-visibility change. The just-typed text is therefore
searchable, and moving the selection never leaves a stale overlay. If
`commit_live_edit()` returns `false` (the edit was refused), the bar does not
open and the editor stays open with its text.

### State across remounts

App owns find state (open, query, status) because transforms and sheet switches
remount `GridShell`. The scan itself lives in `GridShell` behind a
`find(query, direction, inclusive)` action on `GridActionsHandle`. App calls it
only through the current handle and only when the handle's `sheet_index`
matches `active_sheet_index`, the check `pending_sheet_action_to_run` already
makes. A remount ends any running scan (the old instance unmounts, its loader
clears, its epoch is stale) and clears the status; the query stays in the bar.

### Why no count

A count or an all-matches tint requires reading every row before showing the
first answer, which takes seconds for a large Parquet file. Find Next stops at
the first hit, which is usually near. A count
can be added later, computed in the background after the first match lands,
without changing this design.

### Modules

- `src/webview/find-model.ts` (pure): `find_matcher` and `scan_for_match`. Tested
  without React or a grid.
- `src/webview/find-request.ts` (pure): the row runs and changed cells of a
  request, and the host's cells and the window's own rows in walking order.
- `src/find-cells.ts`: the host's search. `panel-core.ts` admits a request, ends
  it when it is superseded, and posts the answer.
- `src/data-source/text-screen.ts`, `src/text-fold.ts`,
  `src/displayed-cell-text.ts`: the text test, the fold, and the stored text,
  each shared by both sides that need it.
- `src/webview/grid-shell.tsx`: the `find` action (epoch, request, texts) and
  `select_find_match`. Not `select_active_display_cell`, which writes the
  selection *and* scrolls: Glide already scrolls a controlled selection change
  into view, and the second, imperative scroll in the same tick measures against
  a visible region Glide has not updated yet, so a far match landed at twice its
  offset (the bottom of the sheet). `select_find_match` scrolls only when the
  selection does not change.
- `src/webview/find-bar.tsx` (new): the bar.
- `src/webview/app.tsx`: find state; a capture-phase `keydown` listener for
  `Cmd/Ctrl+F` beside the undo/redo listener, for the same reason (Glide eats
  key events on the way up); `run_edit_command` handles `'find'` *before* its
  text-field branch, so the menu path opens Find even from a cell editor
  instead of copying the field.
- `src/webview/edit-command.ts`: `EditCommand` gains `'find'`.
  `is_find_hotkey` (exactly one of Meta/Ctrl, no Alt, no Shift, key `f`) lives
  in `find-model.ts`.

### Keyboard routing per host

- **VS Code**: the webview's capture listener handles the chord and calls
  `preventDefault` + `stopPropagation`, as the undo listener does, so the chord
  is not forwarded to the workbench. `enableFindWidget` stays off: VS Code's
  widget searches DOM text and the grid is a canvas. This must be checked by
  hand in a real VS Code window, because no automated suite drives a VS Code
  webview's keyboard.
- **Desktop**: add **Edit → Find…** with accelerator `CmdOrCtrl+F`. The menu
  item makes the feature discoverable, and the accelerator owns the chord
  before the page. The command union `'copy' | 'selectAll' | 'undo' | 'redo'`
  gains `'find'` at its three sites: `src/types.ts` (`editCommand`),
  `desktop/main/viewer-windows.ts` (`send_edit_command`), and
  `desktop/main/main.ts` (`route_edit_command`). `route_edit_command`'s native
  fallback returns early for `'find'`, so the chord does nothing in welcome,
  preferences, or the state inspector instead of falling through to
  `contents.redo()`.

### Edge cases

- **CSV edit mode**: filters pause in edit mode, so display order is source
  order plus Pending Rows. Find works unchanged.
- **No rows or no visible columns**: the bar opens; any query reports
  `No matches`.
- **Truncated CSV** (`csvMaxRows`): searches the rows that were loaded, which is
  what the grid shows.

## Testing

- `find-model.test.ts`: matching; row-major order with wrap in both directions;
  inclusive vs exclusive start; partial answers; a stale scan asks nothing more.
- `find-cells.test.ts`: rows parsed for a near, far and absent match; the text
  screen against random records, damaged bytes and locales; withheld and
  unreadable rows; slices and cancellation; malformed requests.
- `find-request.test.ts`: runs over moved, inserted and removed rows; walking order.
- `find-model.test.ts`: `is_find_hotkey` accepts `Cmd+F` / `Ctrl+F`, rejects
  `Cmd+Ctrl+F`, `Alt`, `Shift`.
- Grid-level tests (existing GridShell harness): a pending edit's text is found
  and its stored value is not; a match in a row after a Pending Row is found
  (display vs loader rows); a hidden column is skipped; Formatting off matches
  the raw value; opening Find with an open editor commits its text, and a
  refused commit leaves the editor open and the bar closed.
- Desktop smoke: open a fixture, press `Cmd/Ctrl+F`, type a value from a row far
  below the fold, poll the grid's accessibility cell until it reports the match
  selected; `Escape` returns focus to the grid.
- Manual: the chord in a VS Code custom editor opens the bar and not VS Code's
  find.

## Docs

A **Find text** section in the user docs beside filtering.
