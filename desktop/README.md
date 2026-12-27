# Table Viewer desktop app

Standalone Electron shell for Table Viewer. It reuses the shared viewer controller (`src/viewer-controller.ts`), the state store, and the same webview bundle as the VS Code extension; only the shell (windows, menus, dialogs, preferences, custom `tv-app://` protocol) is desktop-specific.

## Windows

Every open file gets its own window (`desktop/main/viewer-windows.ts`), so spreadsheets can be resized, moved, and shown side by side — the way an Excel user expects, and more flexible than a tab strip. Opening a file that is already open focuses its window instead of loading it twice.

With no file open the app shows a small welcome window (`desktop/renderer/welcome.html`), which offers **Open File…** and **Preferences…** (the latter lives in the app menu on macOS and under File elsewhere); **File → New Window** (`Cmd/Ctrl+N`) opens another one, and so does launching the app a second time with no file argument. Opening a file from a welcome window replaces it — a launcher has nothing to show once it has produced a viewer window — while **File → Open…** from a viewer window leaves that window on its own file. `Cmd/Ctrl+W` closes a window; as on any Mac app, closing the last one leaves the app running with just the menu bar (on Windows and Linux it quits).

New windows are placed by `desktop/main/window-geometry.ts`: the first is centered, each further one cascades down and right from the most recent, and every window is clamped to fit the display's work area — including a size remembered from a larger monitor. How big a new window is comes from the **New window size** preference:

- **Match last window** (the default) follows the size you last gave a viewer window, picked up from the resize itself, so opening a second file mid-session matches the window you just sized without having to close it first. A maximized or fullscreen window is not followed — that size is a mode, not a preference. This is the native-app convention: window geometry is state the app keeps for you, so the width and height shown in Preferences are a readout rather than fields.
- **Fixed size** makes the width and height yours to type, and stops the app changing them, so resizing a window afterwards cannot rewrite what you set.

## Prerequisites

- Node.js >= 26.5.1 and `npm install` at the repo root.

## Run in development

```sh
npm run desktop:dev
```

This builds `dist/webview` (shared with the extension) and `dist/desktop` (main process, preloads, welcome/prefs renderers via `desktop/build.mjs`), then launches Electron. Open files via **File → Open…**, the command line (`electron dist/desktop/main.js path/to/file.csv`), or Finder "Open with…" once packaged.

## Packaging (unsigned local macOS builds)

```sh
npm run desktop:package       # dmg + zip in dist/desktop-packages/
npm run desktop:package:zip   # unsigned local-install zip, check-only updater
npm run desktop:package:dir   # unpacked .app only; updater config is omitted
```

All three pass `-c.mac.identity=null`, so they never need a certificate. Gatekeeper will warn on first launch of an unsigned app (right-click → Open, or `xattr -dr com.apple.quarantine "Table Viewer.app"`). The local-install ZIP can check GitHub and direct the user to a newer release, but deliberately cannot download or install it: Squirrel.Mac cannot install over an unsigned app. Use a signed release build to test the complete macOS update flow; a `--dir`-only build also omits `app-update.yml`.

`npm run desktop:package:release` is the same build *without* those overrides. CI requires a Developer ID certificate for official releases and notarizes when all notarytool credentials are set — see [docs/homebrew-tap.md](../docs/homebrew-tap.md#signing).

## Packaging (Windows)

```sh
npm run desktop:package:win   # setup + portable exe, x64 + arm64
```

Must be run on Windows — electron-builder's NSIS and portable targets shell out to Windows tooling.

The release workflow runs the same command on Windows after the SQLite/runtime release gates pass, uploads all four executables with checksums plus the installed and portable update manifests and setup blockmaps, and requires that artifact before publishing the GitHub Release. Windows builds are unsigned, so SmartScreen shows its first-run warning.

Four exes land in `dist/desktop-packages/`: `table-viewer-<version>-<arch>-setup.exe` and `table-viewer-<version>-<arch>-portable.exe` for each of `x64` and `arm64`. Both forms check GitHub Releases automatically and expose **Help → Check for Updates…**. Installed builds use `latest.yml` / `latest-arm64.yml` and electron-updater's NSIS flow. Portable builds use the isolated `latest-portable.yml` / `latest-portable-arm64.yml` channels, download the complete replacement executable, and hand it to a small native helper after the normal viewer/SQLite quit fence. The portable file's directory must be writable; the updater never elevates automatically. It keeps the old executable as a backup until the replacement reaches a healthy startup acknowledgement, rolling back if replacement or relaunch fails. Packaging runs each architecture separately so every manifest selects exactly one architecture and distribution form. The per-target `artifactName` overrides in `electron-builder.yml` exist because both targets emit `.exe` and would otherwise collide on the shared name, and `nsis.buildUniversalInstaller: false` is what splits the installer per architecture instead of shipping one that carries both payloads.

File associations for the installer are registered by `desktop/installer.nsh` (wired in via `nsis.include`), not by electron-builder's `fileAssociations`. The generated ones write the *default* value of `HKCU\Software\Classes\.csv` — which is how Windows records the default program — so installing would have taken `.xlsx` from Excel. The hand-written version writes a vendor-prefixed ProgID plus an `OpenWithProgids` entry instead, so the app shows up in "Open with…" and the user's default is untouched. This is also why `fileAssociations` is scoped under `mac:` in the config: electron-builder concatenates the root and per-platform lists, so a top-level entry cannot be kept away from Windows.

electron-builder does not apply `nsis.include` to the portable target. On portable startup, `desktop/main/windows-file-associations.ts` therefore registers separate `TableViewerPortable.*` ProgIDs under `HKCU`, pointing at the stable outer portable exe rather than its temporary extracted copy. It uses the same extension and description set as the installer, updates moved-executable paths on the next launch, and likewise leaves current defaults untouched. These registrations are required for `app.addRecentDocument` to populate the Windows Jump List. Because a portable exe has no uninstaller, deleting it can leave those per-user entries behind.

Windows builds are always unsigned: there is no Authenticode certificate, so nothing in the config attempts signing. SmartScreen shows "Windows protected your PC" on first run of an unsigned exe. Note that `CSC_IDENTITY_AUTO_DISCOVERY` does *not* apply here despite the generic name — in electron-builder it is read only by `isAutoDiscoveryCodeSignIdentity`, whose sole consumer is the macOS signing path, so it governs Developer ID keychain discovery and has no effect on Windows certificate selection. That is why `release-build.yml` pins it off on the *macOS* packaging step, and why there is nothing to pin for a local Windows build. To keep a certificate in your store from being picked up on Windows, use electron-builder's `win.certificateSubjectName`/`certificateSha1` or `CSC_LINK`, which are the knobs that path actually consults.

The config lives in `desktop/electron-builder.yml`:

- File associations declare the app as *a* handler for `csv`/`tsv`/`xlsx`/`xls`/`parquet`/`dta`/`rds`/`rda` (`rank: Alternate`) so it appears in "Open with…" without claiming default-handler status.
- The app bundle contains only the esbuild outputs (`dist/desktop`, `dist/webview`) plus `package.json` — no `node_modules`; runtime packages such as `electron-updater` are bundled into the main-process output.
- Signed packaged macOS builds and packaged Windows builds use GitHub update metadata. Installed Windows builds retain electron-updater's NSIS channels; portable Windows builds use separate project-owned channels and an architecture-matched replacement helper. Startup checks stay silent when current or unsuccessful; **Table Viewer → Check for Updates…** on macOS and **Help → Check for Updates…** on Windows give explicit feedback that distinguishes an offline device, an unreachable GitHub update service, and missing or invalid release files. Unsigned macOS local installs are check-only and direct available updates to GitHub Releases because Squirrel.Mac cannot install over an unsigned app. Installation in supported builds always waits for the normal viewer/SQLite quit fence.
- `artifactName` names the dmg/zip `table-viewer-<version>-<arch>` rather than after `productName`, which has a space — those filenames are part of the download URL the Homebrew cask pins.
- License notices for the GPL-3.0 app are shipped in the packaged app's resources directory (`Contents/Resources` on macOS, `resources/` on Windows): `LICENSE.txt` (Table Viewer), `THIRD_PARTY_NOTICES.txt` (generated from the production npm dependency closure by `desktop/collect-licenses.mjs`), `LICENSE.electron.txt`, and `LICENSES.chromium.html`. The `afterPack` hook (`desktop/after-pack.mjs`) asserts all four are present and non-empty in the packaged app, because a missing `extraResources` source is only a *warning* in electron-builder — a half-installed `node_modules/electron` otherwise yields a normal-looking dmg or installer with the Electron/Chromium attributions silently absent.
- Desktop preparation runs Electron's proxy-aware, idempotent installer before bundling, retrying transient download failures up to three times. CI also caches the verified artifact by OS, architecture, and dependency lock. This repairs an install whose binary download was skipped or interrupted; a complete extraction is left untouched. Windows packaging separately retries electron-builder up to three times because its architecture-specific Electron archives and installer tools are downloaded after npm installation; the release workflow persists both download caches under a packaging-specific x64/arm64 key.

## Smoke test

```sh
npm run test:desktop-smoke
```

The Playwright Electron specs in `desktop/test-smoke/` drive the built development bundle. They cover the main viewer and CSV save workflow, the launcher and new-window flow, row and column editing, Find, Parquet, Compare, the update window, and state recovery across clean relaunches and forced termination.

**Only the specs that need no focus run in CI, and the split is a property of how they are written.** Two jobs in `.github/workflows/ci.yml` run them on `macos-latest`:

- `desktop-relaunch` runs `npm run test:desktop-smoke:relaunch`: `state-relaunch.spec.ts` and `structure-relaunch.spec.ts`.
- `desktop-smoke` runs `npm run test:desktop-smoke:unfocused`: `structure-smoke.spec.ts`, `edit-without-mode.spec.ts`, `append-row-lifecycle.spec.ts`, `append-relaunch-close.spec.ts`, `composer-shutdown.spec.ts`, and `update-window.spec.ts`.

They are CI-safe because they drive no application-menu commands and make no focus assertions. They act through the page's own input events (clicks, keys, context menus), and read results back through the grid's accessibility cells, the state database, and the file on disk, none of which depends on the app being frontmost. **Keep it that way.** A focus assertion or a menu-routed command added to any of them makes its CI job flaky on a shared runner, and it will fail intermittently rather than plainly. The rest of the suite invokes application-menu items (`click_menu_item`, `open_preferences`, or its own `Menu.getApplicationMenu()` lookup), whose commands Electron routes to the focused window, so it stays out of CI (the Linux runner would also need xvfb plus Electron sandbox flags); run the full `npm run test:desktop-smoke` locally on a desktop OS instead.

When a spec polls a saved workbook, poll `read_workbook` from `smoke-helpers.ts` rather than `parse_xlsx`. The app saves in place, so a read can catch the file half-written, and `expect.poll` gives up at the first thrown error; `read_workbook` reads that as "not yet".

**Leave the machine alone while the full suite runs.** These specs drive a real app on your real desktop, and the menu-routed commands (Edit → Copy, Select All, View → Zoom) stop reaching the grid once the app is no longer frontmost — so switching to another window mid-run fails the suite. It is not a hermetic test: reproduced deliberately by activating another app on a loop, it fails the very first run, always in one of the focus-dependent tests. Everything that *can* be waited for is (see `click_grid_cell` and `focus_viewer`); frontmost-ness is the part no amount of waiting fixes, since taking focus back would just fight whoever is using the machine.

The structure specs (`structure-smoke.spec.ts`, `structure-relaunch.spec.ts`) launch the app as shipped, with no test switch for row and column editing. They read the Edit menu's Undo label from the history state the renderer reports, through the menu's own label rule, so they need no focus. Set `TABLE_VIEWER_SMOKE_SCREENSHOTS` to a directory to save a screenshot at each scenario's checkpoint.

The app honors `TABLE_VIEWER_USER_DATA_DIR` to relocate `userData` (settings, state store, single-instance lock); the smoke test uses it to isolate each run in a temp directory. It is read from the environment of *any* launch, so treat it as a production override rather than a test-only hook. The single-instance lock is keyed on the userData path Electron is given, so the value is resolved through `canonical_existing_path` (existing prefix via `realpath`) to collapse symlink, relative, and case-different spellings of one directory onto a single key. That is not a full guarantee: two genuinely different userData directories whose `state/` subdirectories are the same physical directory still each win the lock, and no single-process check can detect it — after which "Set Aside and Start Fresh", whose all-processes-closed attestation authorizes reclaiming a peer's reader token by exact id, would move the database out from under the other instance's live handle. Do not point it at a location another Table Viewer instance is using.

## State and settings

- Per-file view state: `userData/state/file-state.sqlite3`, a SQLite database in
  rollback-journal mode (`journal_mode=DELETE`, `synchronous=FULL`). Its hot
  `-journal` sidecar belongs to it and is never separated from it — the two are
  preserved, moved, and recovered as one set. Coordination markers live beside it
  in `.file-state.sqlite3.recovery-gate/`, and a set-aside database is moved to a
  sibling `file-state.sqlite3.recovery.<uuid>/` directory rather than deleted.
  Physically separate from the VS Code extension's database; no state is shared
  or synchronized between the two.
- Preferences: `userData/settings.json`, edited via the Preferences window (**Cmd+,**).

**Stored File State…** (the app menu on macOS, **File** elsewhere) opens a
window listing what that database holds — one row per remembered file, with its
size, when it was last used, and whether it has unsaved edits or is open right
now — and lets the user clear entries by selection or by rule, reclaiming the
disk space with a `VACUUM`. It is a sandboxed renderer like Preferences and
About, but the page itself is the shared `src/state-inspector/ui.ts`, which the
VS Code command renders too; only the transport differs. The rules that decide
what may be deleted live in `src/sqlite-file-state-maintenance.ts`, deliberately
not in the renderer — see [docs/development.md](../docs/development.md#inspecting-and-trimming-stored-state).

The app declines a *location* whose reachable directory handle rejects fsync,
and says so before creating anything. It no longer declines a whole platform: on
Windows the default Node primitive is attempted, so future runtime support is
used automatically; only a directory-open result proving that Node cannot obtain
a handle is skipped, matching SQLite's own Windows posture. Windows therefore
runs the same recovery matrix as every other platform in
`desktop/packaged-recovery-gate.mjs`.

### Windows durability verification

Windows is not a dropped target. The refusal above is a statement about
*evidence*, not about Windows, so `desktop/windows-durability-probe.mjs` runs on
the CI `windows-durability` job to gather it: which flush and write-through
primitives the packaged Electron runtime can actually reach, what each one
guarantees and what it does not, what the volume's filesystem really is (reported,
not assumed), and — as a skeleton, one or two representative cut points today —
what a kill-crash at a durable cut point leaves behind. It emits one JSON object
with a `verdict` of `verified`, `not-verified`, or `inconclusive`, derived from
those observations rather than written down.

The decision tree the verdict feeds, both branches of which are explicit:

- **The gate verifies.** Windows's durability rests on the same evidence standard
  macOS's does — a documented contract plus kill-crash verification against the
  packaged runtime.
- **The gate cannot verify.** Windows still ships the state backend on SQLite's
  own Windows durability posture: use a reachable directory flush, but omit it
  when the default Node directory open proves no handle can be obtained. The
  outstanding cut points stay recorded as pending.

Note that the shipping decision no longer waits on this probe:
`assert_sqlite_directory_durability_supported` attempts the default primitive and
skips only that proven-unavailable directory-open case rather than refusing the
platform. What the probe still decides is what the durability claim in this
document is allowed to say.

Neither branch permits silent weakening. A `not-verified` verdict is a result and
does **not** fail CI — a job that failed on an unproven primitive would only
create pressure to find a way to make it pass. Only a malfunction of the probe
itself fails. Equally, a `verified` verdict is unreachable from a partial run: the
report lists covered *and* pending cut points, and the verdict requires the matrix
to be complete, so two green cut points can never be mistaken for verification.
Completing that matrix is the next step; extending `REPRESENTATIVE_CUT_POINTS` in
the probe is all it takes mechanically.

Run it locally on a Windows machine with `npm run probe:windows:durability`. On
any other platform it reports that it did not run and exits 0.

The font family and font size preferences style the whole app — viewer windows, the welcome window, the Preferences window itself, and the About window — mirroring how the extension's font settings apply to its entire UI. Worksheet tabs (the sheet strip *inside* an Excel file) default to a vertical orientation.

The Color scheme preference (`theme`) is `system` by default, which follows the OS light/dark setting; `light` and `dark` pin it. It is applied by handing the value to Electron's `nativeTheme.themeSource`, so Color scheme only picks the *mode*. Two further preferences pick which theme paints each mode: `lightThemeId` and `darkThemeId`. Keeping a slot per mode means switching Color scheme back and forth never loses the theme chosen for the other mode.

`resolve_theme_id` in `desktop/main/theme-definitions.ts` is the single place the active theme is computed (mode from `nativeTheme.shouldUseDarkColors`, theme from the matching slot), so no call site can get the mode right while ignoring the theme choice. `theme-definitions.ts` is also the registry of the shipped themes — the two hand-tuned VS Code look-alikes (Light, Dark), the original Macher Light/Dark pair, and ports of Solarized, Catppuccin, Gruvbox, SynthWave '84, Cyberpunk, VS Code Red, and VS Code's Dark and Light High Contrast themes. Their semantic roles are expanded into the full `--vscode-*` set by `desktop/main/theme-palette.ts`. Ported palettes are attributed in [NOTICE.md](../NOTICE.md).

The Preferences **Color theme** select is a view of the live theme payload rather than of the settings file, so it lists the themes for whichever mode is resolved *right now* and retargets itself when the OS flips under Color scheme = System.

## About window

**About Table Viewer** (the app menu on macOS, **Help** elsewhere) opens a small custom window (`desktop/renderer/about.html`) rather than the native macOS About panel: GPL-3.0 expects an interactive program to surface its license and warranty notice, and the native panel cannot host the links that make that practical. It offers the app's own license, [NOTICE.md](../NOTICE.md), and the generated npm package notices.

The display name in the markup is hardcoded, because `app.name` is the package name (`table-viewer`) outside a packaged build. The version is not read from Electron either: `app.getVersion()` reports *Electron's* version in a dev run (the app is launched as `electron dist/desktop/main.js`, and `dist/desktop` has no `package.json`), so `desktop/build.mjs` injects the root `package.json` version into the main bundle as `__APP_VERSION__` — one source of truth, correct in both modes. The window is a sandboxed renderer like Preferences, so its preload cannot call `shell` itself; the link targets go over IPC and the main process maps each target name to a URL, so a compromised renderer cannot open an arbitrary one.

`notices_file_path` (`desktop/main/notices-path.ts`) resolves the bundled `THIRD_PARTY_NOTICES.txt`, which lives in two different places: `dist/desktop/` in a dev run, and `Contents/Resources/` in a packaged app (electron-builder excludes it from `files` and ships it via `extraResources`). It only exists once `desktop/collect-licenses.mjs` has run, which `npm run desktop:dev` now does.

## Editing `.xlsx`, `.csv`, and `.tsv` files

Modern Excel (`.xlsx`), `.csv`, and `.tsv` files support the same editing workflow as the VS Code extension; legacy Excel (`.xls`), Stata (`.dta`), Parquet (`.parquet`), and R (`.rds`, `.rda`) files are read-only. Double-click a cell or start typing to change its value; `Cmd/Ctrl+S` or the toolbar's **Save** button saves back to the opened file, and **Discard** drops every unsaved change. Desktop state is stored separately from the VS Code extension, as described above.

Unsaved edits are durable: the shared controller persists `pendingEdits` per file in the state store and hands them back when the file is reopened, so closing a window does not lose a draft — it comes back where you left it (hot-exit semantics, the same as the VS Code extension). Closing therefore does not prompt.

Because the draft is invisible until then, the window says so instead: `desktop/main/dirty-state.ts` derives an "unsaved edits" flag from the viewer protocol messages already passing through `viewer-windows.ts`, and the window marks itself edited — a dot in the close button on macOS (`setDocumentEdited`, which needs the represented filename that is already set), a `•` before the file name in the title elsewhere. The flag comes from both directions, and needs both: the webview posts `pendingEditsChanged` while editing (and `null` after a save), but a draft *restored* from an earlier session arrives host → webview in `editSessionResult` / `workbookSnapshot`, since the webview only posts `pendingEditsChanged` once it holds an editing session and has something to report.

## Zoom

**View → Zoom In / Zoom Out / Actual Size** (`Cmd/Ctrl` with `+`, `-`, `0`) zoom the focused window only, like a browser tab or Excel's per-workbook zoom. The menu items are custom rather than the stock zoom roles so the level stays inside the range in `desktop/main/zoom.ts`.

Chromium keys zoom by *origin*, so viewer windows sharing one host would silently share one zoom level. Each window therefore loads its own `tv-app://viewer-<n>/index.html` (`viewer_url` in `desktop/main/viewer-html.ts`); the protocol handler serves every `viewer-<n>` host from the same generated page.

## Edit menu

The Edit menu is hand-built rather than `role: 'editMenu'`. The stock menu's Delete and Paste and Match Style items have nothing to act on — the grid is a canvas with no DOM selection — so they are omitted, and its Undo and Redo roles reach only the focused page's *text* undo, never the workbook history. Cut and Paste keep their native roles, because the one place they mean anything is the CSV cell editor's text field, which is exactly what those roles operate on.

Undo and Redo are custom items that name the gesture they would apply — "Undo Paste" — and read plain "Undo" or "Redo" when the stack is empty. The history lives in the renderer, which a native menu cannot read, so the webview posts a `historyMenuStateChanged` projection of it (`src/webview/history-menu-projection.ts`); `viewer-windows.ts` retains the latest one per window and asks main.ts to rebuild the application menu when it is the focused window's. The rebuild is not an economy measure avoided — a MenuItem's label is fixed at construction, so a changing label *means* a new menu — and `desktop/main/history-menu-model.ts` answers what each item should read.

Both items are always enabled. In a document window the keystroke *is* the menu item, and the main process's copy of the history is one message and one menu rebuild behind the page, so an item that greyed out would swallow presses the page has an answer for: a Redo pressed before the Undo in front of it has come back (the page holds it and carries it out), an Undo that has run into a barrier (the page says why), a press right after the first step is recorded. With an empty stack the press reaches the page and there is nothing to carry out. A window with no history model (the welcome window, Preferences, the state inspector, and a viewer whose focus is in a cell editor's text field) has the page's own text undo, a different stack whose contents nothing in the main process can see, and `Cmd/Ctrl+Z` inside an open cell editor must remain that text undo.

Redo carries one accelerator per platform (`Cmd+Shift+Z` on macOS, `Ctrl+Y` elsewhere) because a menu item can carry only one. The renderer accepts either chord when it sees a keystroke directly.

Copy and Select All are custom items. Their native roles would both do nothing on the canvas *and* claim `Cmd/Ctrl+C` / `Cmd/Ctrl+A` before the page could handle them (on macOS an application-menu key equivalent never reaches the renderer). Instead, `route_edit_command` in `desktop/main/main.ts` forwards the intent to the viewer window the click came from as an `editCommand` host message; `src/webview/edit-command.ts` then decides whether the focused text field or the grid should receive it. Menu clicks in any other window (the welcome window, or Preferences, whose fields are ordinary inputs) fall back to the native editing command. Routing keys off the window Electron reports with the click, not a separately sampled focus — sampling focus is racy and can silently drop the command.
