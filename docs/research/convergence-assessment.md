# Will the review loop converge?

13 December 2026 · Rounds 22–26 · Main at `e92811d7` ([#500](https://github.com/jbearak/table-viewer/pull/500)). Source locations below refer to that commit except in the Copy comparison.

**Verdict — I would not budget a finite number of further review rounds to get reliable XLSX Save, Undo and Copy.** A clean review is possible. It would be weak evidence that the next combination of gestures is safe. On current main, adding unrelated restores to a successful Save can turn an Excel error into ordinary text without warning. That behavior follows from the design even when every size check works as intended.

Keep the reader, package writer, desktop worker and grid. Change who owns the exact before and after values of *edited* XLSX cells. I recommend a small host-side prototype before committing to a migration. The evidence does not justify rewriting the viewer.

**14 December update.** The prototype passed the go/no-go test. The [migration results](#migration-results) below describe the scope we implemented, compatibility limits and observed costs. The original assessment and source locations remain pinned to the baseline.

## A test that changes the decision

I varied the existing bulk restore test on main. A1 currently contains numeric zero. Undo wants to restore the Excel error `#DIV/0!`. The other rows restore ordinary decimals. Only the number of unrelated rows varies.

| Pending restores | Renderer decision | Saved A1 in worksheet XML | Result |
| ---: | --- | --- | --- |
| 6,000 | Keep stored cells | `<c r="A1" t="e"><v>#DIV/0!</v></c>` | Error |
| 60,000 | Drop stored cells | `<c r="A1" t="inlineStr"><is><t xml:space="preserve">#DIV/0!</t></is></c>` | Text |

Both host Saves succeeded. The text looks identical, but a formula testing for an error now gets a different answer. The existing test uses `0.50` → `0.5`, where retyping happens to preserve the number.

**How to repeat.** In the fixture at `src/test/undo-after-save-stored-receipt.test.ts:1128–1185`, replace entry `0:0` with the following, run both counts, apply the production preflight to the worksheet and call `store.drop_restores` only if it returns true. Request the receipt for `0:0` when kept and no keys when dropped. Inspect A1 after the real host and package writer finish.

```ts
const value = '#DIV/0!'
cells['0:0'] = make_dirty_entry(value, '0', undefined, undefined, undefined, undefined, {
    formattingKnown: true,
    storedValue: { value, cell: { t: 'e', v: value }, over: { v: '0' } },
})
```

I also substituted that entry and history value in the mounted app test at `src/test/app.test.ts:20223–20258`. At 60,000 the Save message had lost the restore and requested no keys. Neither the renderer test nor the host runs emitted a warning. These were temporary tests seeded at the pending-edit stage. They establish the Save behavior, leaving open which bulk gestures can get that far through replay and durable admission. The separate report of a bare Save failure around 120,000 cells in [#500](https://github.com/jbearak/table-viewer/pull/500) is a different failure mode. The limit is in bytes.

## Is discovery slowing down?

**It fell early, then flattened at a nonzero rate.** I counted distinct findings marked blocking in the first completed Astra correctness report against each round's starting main, using the completed part 2 report for round 26. I excluded nonblocking findings, extra reviewers, follow-ups on candidate branches and repeat review cycles. This gives a comparable sample, not a census. The starting commits and finding descriptions below make the counts auditable independently of how fixes were packaged.

| Round | Starting main | New blockers in that pass | What the pass found | Merged PRs | Non-test TS/TSX lines added |
| --- | --- | ---: | --- | ---: | ---: |
| 22 | `58f71a4e` | 7 | A1–A7. Cell kind, four ways to delete a changed row, missing merge label, blank Parquet rows | 4 | 1,356 |
| 23 | `adf2239e` | 4 | A1–A4. Added link deleted, mixed revisions, readable rows disappear, stale Compare label | 4 | 897 |
| 24 | `a50c542d` | 2 | A1–A2. Pre-existing link deleted, retyping loses the kind check | 4 | 505 |
| 25 | `6b5cae48` | 3 | A1–A3. Revert loses kind, partial native paste, invisible range-link label | 5 | 1,434 |
| 26 | `8502676a` | 3 | A1–A3. Paste follows a click, link label becomes a number, Cut converts typed values to text | 7 | 5,769 |

Round 22 alone counts four examples that one row digest addressed. Group those together and the series starts at four. Group round 23's two reader failures and round 26's two Cut conversions as well and it becomes **4, 3, 2, 3, 2**. Neither count supports extrapolation to zero. Review focus and breadth varied. These are newly *found* bugs, some long-standing. There is no denominator of equally tested workflows, users or hours from which to estimate incidence.

I checked the 24 first-parent merges with `git log --first-parent 58f71a4e..origin/main` and read each body with `gh pr view`. The rounds correspond to #477–480, #481–484, #485–488, #489–493 and #494–500. Additions sum each commit's `git diff --numstat` for .ts/.tsx outside test directories and .test/.spec files. They include unrelated work such as .xls memory improvements. They measure change volume, not bug counts or net size. For example, #483 shipped a round 22 finding in round 23. #494 and #499 changed refusal behavior. Neither represents a new silent loss. The unmerged Copy branch is excluded.

### What each fix closed

| Root cause | Fixes in order | Scope of the fix |
| --- | --- | --- |
| File-side type disappears when an edit changes state | [#483](https://github.com/jbearak/table-viewer/pull/483) captures a saved appended cell's kind, [#487](https://github.com/jbearak/table-viewer/pull/487) carries it through retyping, [#492](https://github.com/jbearak/table-viewer/pull/492) remembers it after removal, [#495](https://github.com/jbearak/table-viewer/pull/495) marks it unconfirmed after overflow or possible remapping | Four stages of the same number `42` versus text `"42"` problem. The last closes a class of invalidations for tracked cells. An ordinary base can still lack kind evidence altogether. |
| Row identity and link semantics differ between consumers | [#479](https://github.com/jbearak/table-viewer/pull/479) fingerprints the stored row, [#482](https://github.com/jbearak/table-viewer/pull/482) adds range links and normalizes row attributes, [#485](https://github.com/jbearak/table-viewer/pull/485) counts the link in sheet extent, [#490](https://github.com/jbearak/table-viewer/pull/490) reads, copies and edits its label | The digest fixed several comparisons at once. The same `B4:B4` spelling then had to be understood separately for deletion, placement and display. |
| Display or clipboard projection loses information | [#477](https://github.com/jbearak/table-viewer/pull/477) shares TSV accounting and preserves empty records, [#480](https://github.com/jbearak/table-viewer/pull/480) fetches visible merge anchors, [#481](https://github.com/jbearak/table-viewer/pull/481) paints current Compare text first, [#486](https://github.com/jbearak/table-viewer/pull/486) checks native clipboard residency, [#489](https://github.com/jbearak/table-viewer/pull/489) separates link-only edits from values and fixes multi-selection | Shared accounting closes a bounded class. A painter's sample cannot stand in for a loaded editable cell. Each consumer otherwise needs its own rule. |
| Reader working set and file revision | [#478](https://github.com/jbearak/table-viewer/pull/478) shrinks Parquet reads and recovers the reader, [#484](https://github.com/jbearak/table-viewer/pull/484) checks revision on reads, [#488](https://github.com/jbearak/table-viewer/pull/488) extends checks to caches and in-flight work, [#491](https://github.com/jbearak/table-viewer/pull/491) preserves the on-demand flag in Compare and bounds Auto-fit work, [#496](https://github.com/jbearak/table-viewer/pull/496) packs .xls records and estimates memory | Reader and storage changes address broad classes. Recovery exposed a version-mixing problem. Cache hits and Compare bypassed successive checks. These need separate tests even with perfect XLSX history. |
| Gesture outlives its destination | [#493](https://github.com/jbearak/table-viewer/pull/493) checks paste coverage, [#494](https://github.com/jbearak/table-viewer/pull/494) defers Save, [#497](https://github.com/jbearak/table-viewer/pull/497) captures identities and rechecks after waits | The strongest improvement here is binding work to the gesture. It covers many timing orders. Deferring Save fixes one ordering contract. |
| Operation loses the original stored cell | [#498](https://github.com/jbearak/table-viewer/pull/498) carries Cut content and style, [#499](https://github.com/jbearak/table-viewer/pull/499) saves excess repeated carries as values with a count, [#500](https://github.com/jbearak/table-viewer/pull/500) returns before and after cells for Undo | Broad wins within each operation. Cut, Undo and Copy still obtain their source differently. The error-cell experiment shows why a successful fallback can remain lossy. |

The last four kind fixes alone added 322, 133, 798 and 754 non-test TS/TSX lines respectively. #500 added another 2,022 across 19 non-test TS/TSX files. The strongest evidence is the repeated need to transport the same fact through another transition, not the raw line count.

## Where one cell's truth lives

I count **nine semantic representations** in the ordinary XLSX paths, including optional alternatives. A given gesture uses a subset. This counts a wire copy of the same shape once and separates forms that can answer different questions.

| Form | What it knows and where it lives |
| --- | --- |
| 1. Stored workbook | Worksheet `<c>`, style and shared string tables, metadata and related parts. A hyperlink can supply a label without a `<c>`. `src/xlsx-package.ts:1369–1428,2556–2579` |
| 2. Read model | `CellData` separates raw scalar, formatted display, optional numeric scalar, type, formula and pending result. A page can be absent. `src/types.ts:124–136` |
| 3. Editor base | `cell_edit_base` projects the cell to text, effective runs or a formula. Distinct stored types can now compare alike. `src/cell-edit-model.ts:207–223` |
| 4. Clipboard | TSV plus in-app literal/string/formula information. A dirty value and a loaded cell take different paths. `src/webview/grid-copy-model.ts:214–257`, `src/webview/grid-shell.tsx:10363,12691–12702` |
| 5. Pending edit | The renderer's `CsvDirtyEntry` holds value and base strings, optional kinds, runs, link change, restore and move origin. The session can separately remember a removed entry's file side. `src/types.ts:2197–2253,2291`, `src/webview/edit-session-store.ts:178–193` |
| 6. History | Before/after overlays and persisted dimensions. `HistoryValue` can carry kind, restore and stored cell, all excluded from visible-value equality. Replay reconstructs a pending entry. `src/webview/history-cell-state-model.ts:67–91,120–129,876–905`, `src/webview/history-replay-model.ts:294–304` |
| 7. Write intent | Save sends both text edits and dirty entries. The host resolves headers and formulas, constrains restores, then creates `XlsxCellEdit`s. Links travel separately. `src/webview/app.tsx:4677–4699`, `src/viewer-controller.ts:1798–1844` |
| 8. Cut carry | The writer follows the recorded origin in the verified package and can splice attributes and inner XML, with separate style handling. `src/xlsx-package.ts:2509–2516,2556–2578`, `src/xlsx-cell-write.ts:392–395` |
| 9. Receipt and restore | Selected before/after cells become structured `StoredCell` values. Missing, absent XML and unsupported markup differ. A restore binds a value to a cell and optionally the cell it expects to replace. `src/stored-cell.ts:37–87`, `src/xlsx-package.ts:3388–3393,3473–3498` |

**Process ownership.** VS Code and Electron both attach the shared controller (`src/custom-editor.ts:386`, `desktop/main/viewer-windows.ts:994,1667`). The renderer owns live edits and history. A protocol copy of the overlay crosses to the host, which reconstructs entries for durable replay (`src/webview/history-replay-wire-model.ts:63–114`, `src/history-replay-durable-model.ts:136–162`). The host owns file authority, pending recovery state, conflict checks and commit. The extension can write in process. Desktop can send bytes, planned edits and capture keys to a worker, which returns bytes, optional stored cells and fallback counts (`src/viewer-controller.ts:2466–2484`, `src/xlsx-workbook-write-job.ts:20–43,88–108`, `desktop/main/xlsx-workbook-writer.ts:44–73,104`, `desktop/main/xlsx-workbook-write-worker.ts:14–29`). The worker adds copying cost but makes no independent history decisions.

### Why these failures recur

1. **Different questions use the same text.** Typing `1e3`, moving the literal string `1e3` and restoring a number displayed as `1000` have different semantics. The serializer selects stored content, formula, carry, rich/forced text or inferred input (`src/xlsx-cell-write.ts:366–431`). Losing one optional field can turn an existing cell into a new typing operation. The conflict check only requests kind when evidence or a restore requires it (`src/csv-base-validation.ts:196–208`).
2. **Undo already records deltas. What changes is their meaning after Save.** Rebase rebuilds both sides against what Save reported. An omitted receipt can explicitly discard a restore (`src/webview/history-cell-state-model.ts:812–849,876–905`). A move anywhere in the Save, or a structural receipt, disables capture for the whole operation (`src/viewer-controller.ts:14229–14245`). Thus one cell's reversibility depends on unrelated work.
3. **The limits protect different resources but change semantics.** History allows a million cells and 256 MiB per action. A receipt permits 262,144 cells and 128 MiB. Known kinds have a roughly 100,000-entry workbook budget. Durable pending state has 8 MiB per worksheet with reserved space. Exceeding them can omit a receipt, prompt for confirmation or remove restores across all live stores (`src/history-limits.ts:2–3`, `src/stored-cell-receipt.ts:24–30`, `src/webview/edit-session-store.ts:531–539`, `src/pending-changes.ts:135–138`, `src/webview/app.tsx:4656–4666,4715–4729`, `src/webview/edit-session-registry.ts:1312–1314`). The 16 MiB carry limit is specifically for *repeat* carries beyond the first per source, ordinarily absent in Cut (`src/xlsx-package.ts:3650–3657`).
4. **The moving base is mostly a problem of identity across operations.** The host verifies stat, digest and authority, patches a byte snapshot and checks again before writing (`src/viewer-controller.ts:14170–14200,14457–14480`). It does not blindly mutate a live file. After a refresh, an address, style index or string index can still mean something else. A link edit can also change value XML. A list of requested coordinates cannot prove what the writer actually changed.

One qualification for the next investigation. An oversized publication can return `undefined` and reach a console warning. The host also rejects matching flush waiters (`src/types.ts:4031–4042,4080–4088`, `src/viewer-controller.ts:17162–17184,17211–17217,5360–5368`). I have not established that an ordinary current renderer can silently lose a draft through that path. Test the acknowledgement and recovery outcome before counting it.

## Round 26 decision on Copy

**Withdraw `t3/r26-movetype-c1` at `13c15b77` from this round.** No PR was open. Leave the branch intact for its fixtures. Sonnet approved with concerns, Sol requested changes, and all 228 unfocused desktop smoke tests passed. This was the fourth review cycle. I reran the three focused comparisons against the branch and main. The first comparison used the planner directly. The app clears both stacks on a Cut Save (`src/webview/app.tsx:4901–4917`, `src/webview/history-stack-model.ts:2969–2978`), so that comparison alone does not establish a user-visible regression. The tests assert the observed differences, so passing them confirms the regressions.

| Sequence | Main at `e92811d7` | Copy candidate |
| --- | --- | --- |
| Paste a copied percentage over italic numeric 12 and save with an unrelated Cut. Undo the paste. | Initial paste is text `50%`. The isolated replay planner restores italic 12. The app also has a separate Cut barrier that clears the stack. | Initial paste correctly stores numeric 0.5 with percent style. The same isolated planner returns a conflict because the Save omitted the receipt (`src/webview/history-cell-state-model.ts:988–994`). |
| Undo that kind of saved paste, then copy the restored 12 elsewhere before saving the Undo. | Destination is numeric 12 with General style. | Source saves as italic numeric 12, destination as inline text with the old percent style (`src/webview/grid-shell.tsx:4129–4154`). Neither build gives a perfect style clone. |
| Copy a display-only link label `1e3`, clear the link, Save, then paste. | Writes numeric 1000. | Preserves text here, but calls an empty change list exact even though clearing the link created a stored cell (`src/viewer-controller.ts:1937–1946`). This is a faulty proof of freshness, not a worse displayed result in this case. |

Sol's recorded host benchmark at 100,000 cells grew from 4.66 to 6.74 MB per Save result, with similar elapsed times. At one million across ten sheets both sent 46.58 MB because the extra list was omitted. I reran the isolated retention probe. After 32 transitions of 100,000 coordinates the candidate held about 91 MB above baseline after GC. The count of transitions is bounded, and the sets are expensive even when few origins matter (`src/webview/own-save-transitions.ts:32–41,57–80`). This measures the transition store, not total app memory.

A quick receipt patch would still leave the unsaved restore source and the retained sets. Fixing all three would change what the writer reports, what Copy reads and how the renderer tracks revisions. That exceeds the review cap and fails the no-regression rule. Main retains its existing Copy limitations, including loss of exact stored type or style.

## Smallest change I would try

Give the existing host edit session **one immutable version per touched XLSX cell state**. Start with ordinary same-sheet values and styles. No full workbook in memory, new calculation engine or replacement serializer.

- **Capture once.** At edit admission resolve a source by workbook revision, worksheet identity and row/column identity. Record the exact prior cell or confirmed absence, including referenced string content and style/metadata dependencies. Keep unsupported content explicitly opaque and revision-bound. A naked XML fragment with `s="2"` or a shared-string index is unsafe to transplant across revisions.
- **Apply one operation.** Distinguish typed input, clear, copy from a captured version, and move with its dependent changes. Infer only typed input, once against a recorded formatting context. An in-app copy pins the effective version at Copy time, including pending Undo. Native clipboard text and HTML remain available synchronously. Give the renderer a projection and a version handle. For asynchronous capture, reserve the origin at the gesture and sequence dependent actions behind it. Never resolve it from a later selection.
- **Undo by reference.** Keep the existing gesture stack and view history. For covered cells store before/after version handles and expected current versions. Undo and Redo atomically swap the relevant dimensions after checking identity. Retain an independent link change when undoing only a value. Save advances the persisted baseline without reconstructing either side from display text. A foreign change requires comparing the actual stored base or surfacing a conflict. Invalidate or remap on a structural change before accepting another operation.
- **Commit what was written.** Reuse the package writer. Have it report actual changes, including implicit label promotions and retargeted formulas, to the host in bounded batches. Bind the committed result to the new revision only after the write succeeds. The worker remains stateless. A missing optional renderer receipt cannot change an existing version. Use the stored-cell codec where supported and keep package-level moves for links, notes, pictures, names, tables, validation, formatting and formula dependencies.
- **Bound storage independently of meaning.** Intern repeated content, keep only versions referenced by pending edits, clipboard and live history, and spill immutable blocks to the existing local state store or a companion file. Publish blocks before atomically committing a small versioned manifest. Acknowledge only a recoverable generation. Reclaim unreachable blocks, test interruptions and clean up on discard. Keep durable draft references valid on restart. Do not rely on a process-local handle in a draft. If exact output cannot be produced, Save still writes what it can and reports the affected count, sheets and lost properties. A recovery failure must be visible separately from file Save success.

This removes three failure paths for covered operations. A copied restore and the restored source read the same version. Removing an overlay cannot erase the comparison base. Omitting a wire receipt cannot convert an existing error into typed text. It does **not** solve unloaded pages, file-format coverage, writer mistakes, genuine external conflicts or resource exhaustion.

### Cost and a shippable sequence

These are planning estimates for one experienced engineer including tests and review, with roughly a factor of two uncertainty. The main unknowns are performance on large pastes, durable recovery across versions, and identity through structural edits.

1. **3–5 engineer-days for a decision point.** Keep current behavior. Build a differential harness around the case above, the two Copy regressions and the kind-change sequence. Prototype host versions for ordinary values off the shipping path. Compare saved XML and reread data, retained bytes and wall time on both write paths. Stop if a simpler design passes the same tests.
2. **1–2 weeks for a shadow implementation.** Capture and compare ordinary typed, cleared and restored cells on one sheet. Keep the current writer authoritative. Exercise both hosts, delayed acknowledgements, reload, sibling panels and partial writes. Make mismatches visible to tests.
3. **2–3 weeks for recovery and cutover.** Add chunked persistence, lifecycle and restart tests, then switch whole eligible sessions behind a reversible flag. Read old drafts through the legacy path. Only enable the new format where downgrade and recovery are tested. Avoid switching owners halfway through history. Keep mixed operations on the existing path until the entire transaction is supported.
4. **2–4 weeks for in-app Copy and mixed operations.** Pin clipboard origins, test paste over pending Undo and an unrelated Cut in the same Save. Include implicit writes and structural identity changes before widening eligibility. Delete the superseded kind memory, restore shipping and transition bookkeeping for migrated paths. Treat general structural Undo and cross-sheet fidelity as separate estimates.

Allow **about 6–10 engineer-weeks for this slice**, with the first week as a go/no-go decision. The estimate excludes a general Excel-compatible move engine. The assessment preceded implementation.

**Meanwhile**, keep fixing reproduced losses and crashes, make lossy fallback counts visible, and investigate the 8 MiB cases before raising any limits. Stop adding a new receipt, precedence rule or renderer cache for each gesture. Do not broaden clone support or change Open limits. Keep the existing review bar. For future rounds report new main reproductions separately from regressions caught on proposed branches.

## Strongest case for staying with the current design

The early improvement is real. A four-case row-loss cluster yielded to one normalized digest (`src/xlsx-row-digest.ts:339–364`). Paste now rechecks stable row identities and column keys (`src/webview/grid-shell.tsx:14015–14039`). Replay already plans overlapping writes against staged results (`src/webview/history-replay-model.ts:152–167`). The writer already observes actual before/after XML, and #500 tests exact values through both direct and off-thread writes (`src/xlsx-package.ts:3388–3393`, `src/test/undo-after-save-stored-receipt.test.ts:211–240`). Reviewers are also testing more ambitious behavior. A rejected Copy branch is evidence that review caught a regression before release.

A credible cheaper plan is to keep renderer history, share a single typed edit representation, stream exact receipts in chunks and unify the clipboard and preview readers. It avoids host latency, new disk lifetimes, migration risk and a second implementation during rollout. For ordinary edits that could be sufficient.

What tips my decision is that streaming the response alone leaves the next durable request too large. Better typing alone cannot recover a missing before-image. And a mixed Save can omit that image for a single cell with no size pressure at all. A renderer-only alternative must also retain exact versions through recovery, rebase and external change. I would put those responsibilities beside the host's existing file authority.

**What would change my mind.** Run the cheaper plan against the same matrix. Vary only unrelated batch size, add an unrelated Cut, alternate Save and Undo/Redo, copy during pending Undo, change only the external kind, and restart with a pending draft. Check typed XML, resolved style and link, displayed and copied values, conflict behavior and any loss notice. Require identical unaffected cells on both hosts across the limits, bounded retained memory after repeated Saves and no new refusal. If the existing model passes while removing the special cases, choose it. A quiet review round alone is a weaker test.

## Migration results

The shadow prototype recovered the error, the precise decimal and the copied style at 6,000, 60,000 and 125,000 rows with the package writer and a fresh SQLite connection. That justified switching ordinary XLSX source cells to host-owned versions. The original Copy branch remains withdrawn.

### What changed

- On a first edit the grid pins the physical revision supplied by the host. Republishing the draft cannot move that basis. The host keeps up to two adopted packages of at most 8 MiB each to compare edited cells after an external change. When neither the original package nor a stored guard is available, a different file digest still calls for review. That can prompt on an unrelated change, especially after a restart. Conflict observations carry the input digest and cannot acknowledge a later refresh. The grid already blocks edits during Save. The matching completion supplies the revision for the next gesture, including one before refresh.
- The writer reads the requested cells from verified input and actual output. This covers a hyperlink label materialized by clearing the link and an independent paste in the same Save as a Cut. Large desktop jobs do those reads in the worker. The host stores each distinct physical value once, including its formatting dependencies. If the workbook redefines a theme or a referenced palette color, a paste preserves the checked value and reports the loss of formatting. The same check covers rich-text runs. A missing cell, a styled blank and an unsupported cell are distinct.
- History still records user gestures in the renderer. A reference identifies a particular stored version, including when two versions display the same text. The version to restore and the version expected on disk are separate. Recalculation can change a cached formula result without invalidating its guard. Save still translates formulas and applies changes to the checked package.
- In-window Copy on the same worksheet pins the effective value before waiting for clipboard data. A pending Undo can supply that version directly. A subsequent Save waits for outstanding capture, and an accepted Paste keeps its reservation through a replacement Copy. A pending row or column takes the captured value, so a rounded clipboard display does not change the number. These destinations report a value-only paste because they cannot carry the stored version. Formula translation, layout changes and cross-sheet paste retain their existing paths. Cut keeps its barrier except for a contiguous suffix of independent versioned actions.

### Failure and recovery

The existing 8 MiB worksheet allowance for ordinary changes and layout remains in effect. A versioned draft uses up to 128 MiB of restore entries per worksheet and a shared, bounded 128 MiB version directory. Pages are at most 8 MiB each. When a different window has a full history, the latest committed directory can also back recovered cells until that window releases space. The committed directory and local history are bounded separately. If the combined draft would be too large, the last acknowledged draft stays recoverable. Save warns before writing the checked values directly and journals that write against the earlier generation. Copy and the worker cap capture at 262,144 cells and apply byte budgets too. Excess copies paste as values with a count. Insufficient Undo capture and loss of formatting during writing have separate notices. The application never changes the file's Open limits for this feature.

Draft version 3 uses the same SQLite transaction and tables. The database requires a newer reader while any version 3 draft or staged state exists. **Older builds cannot open any entries in that database until those drafts are saved or discarded and the stages retire.** Both a newly opened and an already running build at `e92811d7` stopped at their protocol check and could read again after cleanup. A live old writer on the same workbook is a conflict. A lease with a pending draft stays protective when its process ID is still live, even after a clock correction. A reused process ID can therefore cause a conservative warning. With an older writer active on another file, a direct Save can still use the exact versions in memory. It warns that only the last acknowledged draft is recoverable until the write finishes, and journals the write against that generation without changing the reader protocol.

A journal records the checked input and output digests before replacement. On restart the input keeps the draft, the output retires the accepted worksheets, and an unrecognized digest leaves the outcome unresolved. A byte-identical Save skips replacement. A failed draft publication preserves the prior generation and reports the problem. Close requires a successful replacement or Save for that worksheet, even if another worksheet committed later. File-write success and draft-cleanup failure are reported separately.

### Measured costs

These are individual local runs on macOS arm64. The controller harness retains messages and fixture data. Peak resident memory includes the test process. Times are observations, not service guarantees.

| Workload | Baseline | Versioned path |
| --- | --- | --- |
| 100,000 writes, one sheet, SQLite, no history keys | 4.54 s, 1.59 GB peak | 4.87 s, 1.56 GB peak |
| 1,000,000 writes, ten sheets, SQLite, no history keys | 46.80 s, 7.06 GB peak | 47.84 s, 8.14 GB peak |
| 125,000 repeated-value edits and a saved Undo | Save failure reported around 120,000 rows in [#500](https://github.com/jbearak/table-viewer/pull/500), with a different workload | One history action, 125,000 restored cells, successful reopen and Save |
| 120,000 distinct cells, staged Undo and restart | Prepared the replay, then declined the commit | Committed all 120,000 in 3.22 s, reopened in 9.63 s and saved in 13.91 s |
| 125,000 distinct restorations with 250,000 references | No corresponding version store | 36.7 MB serialized, 2.06 s to publish one more edit |

The first two rows use 100 columns, an edit from 1 to 2 at every address, and an empty list of history requests. The Save reply grew by 160 bytes and 880 bytes respectively. The table uses a larger heap allowance for the stress harness. With the default 4,192 MiB JavaScript heap limit, the million-cell case completed in 46.63 s on main and 44.81 s on the new path. Peak process memory was about 4.43 GiB and 5.42 GiB respectively. The large-memory case remains expensive. In particular, one keystroke after a large Undo can still rewrite an entire SQLite row.

For the end-to-end history case, start with an error at A1 and a stored `1.50` in every other row. Replace them with zero, Save, plan Undo, publish, close SQLite, reopen and Save. Check for an Excel error and the final literal `<v>1.50</v>` in the XML, then confirm the draft is gone. The local controller run took 8.36 s to reopen and 13.01 s for the final Save. A separate test used distinct decimals to measure directory size without benefiting from repeated values.

The staged replay case used `#DIV/0!` and distinct numbers ending in `.50`. The new path preserved both the stored error and the last `<v>119999.50</v>` through restart. The previous build refused the staged commit. A separate test of that build's direct Save path, starting with the planned Undo, dropped the stored values during renderer preflight. Save then succeeded with the error as inline text and the last number as `119999.5`.

Copying one clean cell in a 66 MB workbook with 400,000 rows and ten columns took about 1.1 s. With capture on the host thread, the largest observed gap between timer callbacks was 1,159 ms. With capture on a worker that gap was 12 ms across three runs per host bundle, sampling every 10 ms. The worker keeps the host responsive while Paste waits for the result. These timings measure the controller and worker in Node.

The regression suites cover the page boundary, interrupted writes, exact replay, stale bases, Copy during Undo, prior readers and malformed generations. Desktop tests also drive the native clipboard event handlers, Save, Undo, Redo and relaunch. The migration narrows the state a future fix must reconstruct. It does not make structural Undo, cross-sheet Copy or all external file races safe by construction.

### Large drafts after the migration

I reran the distinct-value case against [#501](https://github.com/jbearak/table-viewer/pull/501) and the SQLite implementation that reuses unchanged pages. With 125,000 restores and 250,000 version references, I closed the store, reopened it, read the draft and added one ordinary cell. The measurements below cover the state replacement after that read. The byte counts measure payloads passed to SQLite, excluding indexes and filesystem traffic.

| Measure | Inline draft at 742ca0d4 | Paged draft |
| --- | ---: | ---: |
| Payload sent to SQLite | 36,708,696 bytes | 76,926 bytes |
| State replacement | 2.54 s | 1.44 s |
| Time from acquiring the write lock to starting commit | 1.54 s | 0.09 s |
| Peak process memory through that edit | 1,138 MiB | 763 MiB |

Replacing the first numeric restore then sent 335,324 bytes. The amount depends on the edit. For example, mixing workbook revisions can force many cells to encode their base digests individually. A live older writer can also keep a draft inline so it can finish saving.

I also measured how much memory stays live between edits. The host used to retain up to 32 complete snapshots for late acknowledgments, including ones the panel had already applied. In a controller run with 12,000 restored cells, I edited a single cell 36 times, cleared the test transport's log of old snapshots and requested garbage collection after each edit. On #501 the JavaScript heap grew from 114 to 274 MiB and leveled off. Releasing each applied snapshot from the delivery ledger kept the heap at 110 MiB throughout the run. Deliveries still awaiting acknowledgment keep their original retry behavior.

In a separate controller run I saved 120,000 distinct edits, undid them, reopened the draft, added a number and saved again. Publishing that extra edit took 3.20 s, down from 4.81 s. Peak process memory over the full run fell from 3,720 to 3,338 MiB. The final worksheet retained the error, the last decimal's stored precision and the new number. Large edits remain expensive because the app still builds the next draft in memory and verifies all the old bytes before replacing it.
