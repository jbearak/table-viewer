# Development

Clone the repo and run `npm install`. Node >= 26.5.1 is required by `engines.node` in `package.json`; CI and release workflows pin exactly Node 26.5.1.

## npm scripts

**Typechecking** (the esbuild bundlers strip types without checking them, so this
is the only thing that does — CI runs it):

- `npm run typecheck:all` — all three projects at once
- `npm run typecheck` — extension, webview, and unit tests (`tsconfig.json`)
- `npm run typecheck:desktop` — desktop shell (`desktop/tsconfig.json`)
- `npm run typecheck:integration` — integration tests (`tsconfig.integration.json`)

**VS Code extension:**

- `npm run bundle && npm run bundle:webview` — build the extension and webview bundles
- `npm test` — vitest unit tests
- `npm run test:integration` — VS Code Extension Host integration tests
- `npm run package` — build the `.vsix` with vsce

**Desktop app:**

- `npm run desktop:dev` — build the bundles and launch the app with Electron
- `npm run desktop:package` — unsigned local macOS build (dmg + zip, under `dist/desktop-packages/`)
- `npm run desktop:package:dir` — unpacked `.app` only (faster, for local checks)
- `npm run desktop:package:win` — Windows setup + portable exe (x64 + arm64); must be run on Windows
- `npm run test:desktop-smoke` — Playwright Electron smoke tests (separate from the vitest suite)

See [desktop/README.md](../desktop/README.md) for more on the desktop shell.

## VS Code state storage

The VS Code product is one extension and one `.vsix`; it has no companion
extension and no cross-extension migration protocol.

Per-file state — column widths, row heights, scroll positions, sorts, filters,
highlights, and unsaved CSV/TSV edits — lives in SQLite at
`<globalStorageUri>/state/file-state.sqlite3`. VS Code already scopes
`globalStorageUri` by profile and by local or remote authority, so windows and
extension-host processes sharing that storage root share one database, while
different profiles, remote authorities, containers, or WSL environments
naturally get their own.

The database is created empty on first run. There is no import from the older
VS Code Memento store, and no synchronization with the standalone desktop app,
which keeps its own database under its user-data directory.

SQLite is the only backend on every platform, Windows included. The default Node
directory primitive is attempted on Windows, so future runtime support is used
automatically; only a directory-open result proving that Node cannot obtain a
handle is skipped, matching SQLite's own Windows posture. Once a directory handle
is reachable, a filesystem that rejects fsync is still a refusal, because that one
the user can act on by moving their storage.

Both products check the shared database structure and counters at launch, and
that SQLite can read every row. They check what a file's saved view, unsaved
edits, draft pages and staged changes hold when opening that file. Unreadable
edits stay in Stored File State until the user confirms their deletion. If only
the saved view is unreadable, Table Viewer offers to reset just that view unless
the entry has unsaved edits, a staged change, or another open view of the same
file. It checks again before deleting the entry in case another window changed it
while the dialog was open.

If the database genuinely cannot be opened, activation fails with an error naming
the database path and the underlying cause, and suggesting the two things that
help: close other windows using it, or move the file aside to start fresh.
Nothing in that directory is modified, deleted, or set aside automatically.

## Inspecting and trimming stored state

Both products expose the contents of that database to the user: the desktop app
under **Stored File State…** (in the app menu on macOS, the File menu elsewhere),
and the extension as the **Table Viewer: Manage Stored File State** command. Both
open the same interface — one entry per remembered file, with its size, when it
was last used, and whether it has unsaved edits or is open right now — and both
run the same code, `src/state-inspector/ui.ts`, bundled once per host.

Entries are cleared by selection — the header checkbox selects everything the
current filter shows — or by one of two rules: not opened in N days, or no longer
on disk. There is deliberately no "clear everything" button: selecting all and
clearing says the same thing while respecting the filter and showing the user
every row they are about to act on.

A long list keeps only the rows near the screen in the document
(`src/state-inspector/windowed-rows.ts`): with ten thousand files remembered,
building every row took over half a second per keystroke in the filter. The rest
are blank rows of about the right height, so the scrollbar covers the whole list
and moves a little as rows are drawn where paths wrap unevenly. `aria-rowcount`
and `aria-rowindex` give screen readers the real count, and the rows Tab would
reach next are always there. What is drawn is never what is selected: "select all"
and clearing work on the entries the filter shows, whether or not their rows
exist yet.

The word throughout the interface is *clear*, never *delete*, and a standing
paragraph at the top of the window says that clearing never touches the file on
disk. Both exist because "delete" next to a list of filenames reads as though it
were the files that were going.

Three rules apply to every route, and all of them live in
`src/sqlite-file-state-maintenance.ts` rather than in the UI:

- An entry this process has open, or one with a commit in flight, is never
  cleared. No confirmation overrides that.

  Note what is *not* in that rule. `entry_leases` has no foreign key to
  `writer_sessions` — a lease deliberately outlives its session so it can keep
  protecting an entry — and it is deleted only on a clean final close. Any
  process that is killed instead leaves its leases behind forever, and nothing
  reclaims them short of the coordination-generation bump in the recovery flow.
  They accumulate: one real VS Code database had seventeen leases from seventeen
  departed sessions across eight entries, nine of them on a single file.

  So a lease from another session proves nothing. Honouring it would have made
  those entries permanently unclearable, which is precisely what this window
  exists to fix, and reporting it as "open" told users a file was open when
  nothing was. Only this session's own leases count, because only those can be
  shown to be live — there is no sound liveness test for another session's, and
  this codebase refuses PID and heartbeat checks elsewhere for the same reason.
  The cost is bounded: on the desktop a single-instance lock means a foreign
  lease is always a leftover, and in VS Code, where sibling windows are real, the
  worst case is clearing view state a live window would rewrite anyway. Unsaved
  edits stay protected by their own gate, which is about the payload rather than
  about who was holding the row.

  **Automatic eviction follows the same rule.** `paths_leased_here` in
  `src/state.ts` is deliberately named for what it asks, and `evict_entries` is
  its only caller. Before, a lease left by a killed process pinned an entry
  against the `maxStoredFiles` cap forever *and* made it unclearable by hand —
  the store could grow past its own limit with rows nothing could reach. Manual
  and automatic retention now agree on what a lease means, which is the property
  worth keeping if either is ever changed again. The in-memory medium needed no
  change: its leases live in a per-runtime map, so it never could see another
  session's.
- An entry with unsaved edits is deletable only when the caller names that exact
  path as confirmed, which is what the second confirmation dialog collects. Since
  the gate is decided by the resolved target set rather than by which button was
  pressed, a bulk action cannot skip a warning a hand-picked one would show.
- Lease, stage, and unsaved-edit status is re-read inside the deleting
  transaction. A preview is a snapshot, and an entry that became busy in the
  meantime is skipped and reported rather than destroyed.

Deleting rows does not shrink the file: SQLite marks the freed pages reusable and
keeps them. A trim that removed anything therefore ends with a `VACUUM`, which
rewrites the file compactly. That needs an exclusive lock, so another process
holding the database makes it report `deferred` — the rows are still gone, and
the space returns with the next vacuum that gets the lock. `VACUUM` preserves
`application_id`, `user_version`, and the delete journal mode, so the fences
every open validates survive it; `src/test/sqlite-runtime.test.ts` covers that
directly, because getting it wrong would cost far more than the reclaimed space.

The listing marks an entry whose file is gone with a "Not on disk" badge, so the
bulk rule acts on something the user can already see rather than on an invisible
criterion. That check skips provider-backed keys: not every entry is keyed by a
filesystem path — virtual providers and untitled buffers use synthetic
`tableViewer.resource.v1:` keys (`src/resource-identity.ts`), which no `stat`
could ever find, so testing them would report every one of them as missing and
nominate it for clearing.

Colour is spent where it means something. No toolbar button is styled
destructive, because none of them clear anything on click — every one opens a
confirmation first. Red is reserved for the second confirmation, the unsaved-edits
step, which is the only action that cannot be undone.

## `scripts/setup.sh`

A maintainer convenience script: it does a full local install of both front ends from a working tree, so you can use your own build the way an end user would. It is not part of CI or the release pipeline — releases go through the GitHub Actions workflows in `.github/workflows/`, kicked off by [`scripts/bump-version.sh`](#scriptsbump-versionsh).

```sh
./scripts/setup.sh                 # extension + desktop app
./scripts/setup.sh --no-desktop    # extension only
./scripts/setup.sh --no-extension  # desktop app only
./scripts/setup.sh --help
```

Passing both `--no-` flags is an error (nothing left to install), as is any unrecognized argument. Flags are validated before any work starts.

What it does, in order:

1. **Preflight** — requires `node` and `npm` on `PATH`, and Node >= 26.5.1 (matching `engines.node`). Anything missing is a hard error.
2. **`npm install`** — always runs, regardless of flags.
3. **Extension** (skipped with `--no-extension`):
   - `npm run vscode:prepublish` to build the extension and webview bundles.
   - Deletes any `table-viewer-*.vsix` at the repo root, then `npm run package` to produce `table-viewer-<version>.vsix`, where `<version>` comes from `package.json`. The clean means the installed file can only be this run's build, and stale older-version VSIXes (which vsce leaves behind) don't accumulate. A missing VSIX at the expected path afterward is a hard error.
   - Installs that VSIX with `--install-extension … --force` into every editor found on `PATH`, trying `code`, `code-insiders`, `codium`, `kiro`, `antigravity`, `cursor`, and `windsurf`. Editors that aren't installed are reported as `not found` and skipped; an install that fails is reported as `failed` and does not stop the run. Finding no editors at all is a warning, not an error.
4. **Desktop app** (skipped with `--no-desktop`):
   - Skipped with a warning — not an error — on non-macOS hosts. `desktop/electron-builder.yml` does configure Windows targets, but the script's install step is macOS-specific (it copies into `/Applications` and clears the quarantine attribute), so it stays macOS-only. On Windows, run `npm run desktop:package:win` and install by hand: it writes four files to `dist/desktop-packages/`, so run the `table-viewer-<version>-<arch>-setup.exe` matching your machine's architecture (`x64` or `arm64`). The `-portable.exe` of the same architecture is the alternative — it runs as-is with no Start Menu entry and registers per-user **Open with** handlers on first launch.
   - `npm run desktop:package:dir` builds the unpacked bundle at `dist/desktop-packages/mac-<arch>/Table Viewer.app`.
   - Deletes any existing `/Applications/Table Viewer.app` and copies the fresh build in its place. Note this **replaces** an app installed there by other means. It also deletes `/Applications/Frames.app` if that is this app under the name it had in 1.0.0.
   - Clears the quarantine attribute (`xattr -dr com.apple.quarantine`) on the installed copy, so the unsigned build launches without the Gatekeeper prompt described in [desktop/README.md](../desktop/README.md).
5. **Summary** — prints the VSIX filename and the installed app path, listing only the halves that actually ran.

The script runs under `set -e`, so an unexpected failure in `npm install` or either build aborts it; the tolerated failures are exactly the ones called out above (missing editors, a per-editor install failure, unsupported host for the desktop build).

## `scripts/bump-version.sh`

The other maintainer script: it sets the version in `package.json`, commits that, and creates the annotated release tag. It builds and publishes nothing itself — pushing the tag is what starts the release.

```sh
./scripts/bump-version.sh          # patch bump (default)
./scripts/bump-version.sh minor
./scripts/bump-version.sh major
./scripts/bump-version.sh 1.2.3    # explicit version
./scripts/bump-version.sh 1.0.0-beta.1
./scripts/bump-version.sh --help
```

The argument is either a bump type (`major`, `minor`, `patch`) or an explicit `x.y.z` version with an optional pre-release suffix. Anything else exits 1 with the usage text.

What it does, in order:

1. **Preconditions** — the working tree must be clean (`git status --porcelain` empty), and the computed tag `v<version>` must not already exist. Either violation is a hard error before anything is modified.
2. **Computes the new version** — reads the current version out of `package.json`. For a bump type, any pre-release suffix is stripped first, so `patch` on `1.0.0-beta.1` yields `1.0.1`, not `1.0.0-beta.2`; `major` and `minor` zero out the components below them. An explicit version is used as given.
3. **Writes `package.json`** via Node (not `npm version`, so no lifecycle scripts run), then syncs `package-lock.json` with `npm install --package-lock-only --ignore-scripts`.
4. **Commits and tags** — stages just those files, commits as `chore: bump version to <version>`, and creates an annotated tag `v<version>`.
5. **Prints the push command.** It deliberately does not push.

Pushing the tag is the release trigger: `.github/workflows/release-build.yml` runs on `v*` tags, and `release-publish.yml` runs on that build's completion. Both also accept a manual `workflow_dispatch` with an explicit tag. A manual Release Build must be dispatched from that same tag ref (for example, `gh workflow run release-build.yml --ref v1.2.3 -f tag=v1.2.3`), so its run SHA and artifacts remain bound to the immutable release commit.

`release-build.yml` first runs the Windows SQLite public-open and packaged/runtime recovery gates against the immutable tag commit. Only after they pass does `build` package and upload the `.vsix` on Linux, and `desktop-windows` package the x64 and arm64 setup and portable executables. The `desktop` job packages the standalone macOS app (arm64 dmg + zip). The desktop jobs also validate and retain every update channel: `latest-mac.yml`, the installed Windows `latest.yml` / `latest-arm64.yml`, the portable Windows `latest-portable.yml` / `latest-portable-arm64.yml`, and the Windows setup blockmaps. Each Windows manifest contains one architecture and one distribution form. `release-publish.yml` revalidates that each manifest names the matching version/architecture payload, publishes the extension to both marketplaces, attaches all updater metadata with the binaries in the same GitHub Release, and seeds or updates the Homebrew tap. See the [Homebrew tap guide](homebrew-tap.md) for that flow, its one-time setup, and how code signing switches itself on.

```sh
git push && git push --tags
```

To undo a bump before pushing, drop the tag and the commit:

```sh
git tag -d v<version> && git reset --hard HEAD~1
```

## pqparser

Table Viewer reads Parquet files with [pqparser](https://github.com/jbearak/pqparser), which is not on npm. `package.json` installs it from the tarball attached to its GitHub release, and `package-lock.json` records that tarball's sha512, so npm refuses a tarball whose bytes differ from it. The tarball embeds pqparser's wasm module, so installing it needs no Rust. The extension and desktop bundles inline the package.

To move to a new version, release it from pqparser (its README's Release section: pushing a tag `vX.Y.Z` makes the release), then:

```sh
npm install --save https://github.com/jbearak/pqparser/releases/download/vX.Y.Z/pqparser-X.Y.Z.tgz
```

The release notes give the commit it was built from, the toolchain, and the tarball's SHA-256.

## r-data-parser

Table Viewer reads `.rds` and `.rda` files with [@jbearak/r-data-parser](https://github.com/jbearak/r-data-parser), which Manuscript Markdown shares. It is installed from its GitHub release as pqparser is, and its README says how to release it. The package reads R's format, and `src/data-source/r-source.ts` decides what of it is a sheet and how each column shows.

```sh
npm install --save https://github.com/jbearak/r-data-parser/releases/download/vX.Y.Z/jbearak-r-data-parser-X.Y.Z.tgz
```
