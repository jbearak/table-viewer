// Build script for the desktop (Electron) bundles. Produces dist/desktop/*
// alongside the extension's dist/extension.js and dist/webview/* — the viewer
// windows reuse the existing dist/webview bundle (npm run bundle:webview).
//
// Deliberately separate entry points from the extension build so the `vscode`
// module never enters a desktop bundle (only `electron` stays external).
import { build } from 'esbuild';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop_dir = dirname(fileURLToPath(import.meta.url));
const repo_dir = join(desktop_dir, '..');
const out_dir = join(repo_dir, 'dist', 'desktop');

// The app's own version, injected into the main bundle as __APP_VERSION__.
// `app.getVersion()` cannot be trusted in a dev run: the app is launched as
// `electron dist/desktop/main.js` and dist/desktop has no package.json, so
// Electron reports *its own* version. Injecting at build time keeps the root
// package.json the single source of truth and is right in both modes.
const { version } = JSON.parse(await readFile(join(repo_dir, 'package.json'), 'utf8'));
const install_updates = process.env.TABLE_VIEWER_INSTALL_UPDATES !== '0';

const node_common = {
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'es2022',
    // Built-in SQLite must remain a runtime import. Bundling a shim would hide
    // whether the embedded Node runtime actually supplies the API and could make
    // packaged builds depend on node_modules.
    external: [
        'electron',
        'node:sqlite',
    ],
    sourcemap: true,
    outdir: out_dir,
    logLevel: 'info',
};

await mkdir(out_dir, { recursive: true });

// Main process (pulls in the shared viewer controller + state store).
// Only this bundle gets the version define — the About renderer receives it over
// IPC rather than being built with its own copy.
await build({
    ...node_common,
    entryNames: '[name]',
    // The XLSX workers are loaded by path from main.js's directory
    // (desktop/main/viewer-windows.ts), so they must land beside it.
    entryPoints: [
        join(desktop_dir, 'main', 'main.ts'),
        join(repo_dir, 'src', 'xlsx-workbook-open-worker.ts'),
        join(repo_dir, 'src', 'xlsx-workbook-write-worker.ts'),
    ],
    define: {
        __APP_VERSION__: JSON.stringify(version),
        __INSTALL_APP_UPDATES__: JSON.stringify(install_updates),
    },
});

// Runtime-only probe and gate bundles. Keep them outside dist/desktop so
// electron-builder cannot accidentally ship test code with the standalone
// application.
//
// The recovery gate is a second entry point rather than part of the probe
// because it forks itself: the child re-enters the same bundle and hard-aborts at
// a durable cut point, and a bundle that also had to survive being imported for
// its exported helpers would be two contracts in one file. The Windows durability
// probe is a third for the same reason — it forks itself too — and because it
// answers a different question: not "does the contract hold" but "which
// primitives does this platform actually have", which is an investigation whose
// negative results are results rather than failures.
await build({
    ...node_common,
    entryPoints: [
        join(desktop_dir, 'electron-sqlite-runtime-probe.mjs'),
        join(desktop_dir, 'packaged-recovery-gate.mjs'),
        join(desktop_dir, 'windows-durability-probe.mjs'),
    ],
    outdir: join(repo_dir, 'dist', 'runtime-probes'),
});

// Preload scripts (need Node/electron require at runtime → cjs, not browser).
await build({
    ...node_common,
    entryPoints: [
        join(desktop_dir, 'preload', 'viewer-preload.ts'),
        join(desktop_dir, 'preload', 'welcome-preload.ts'),
        join(desktop_dir, 'preload', 'prefs-preload.ts'),
        join(desktop_dir, 'preload', 'about-preload.ts'),
        join(desktop_dir, 'preload', 'state-inspector-preload.ts'),
        join(desktop_dir, 'preload', 'app-update-preload.ts'),
        join(desktop_dir, 'preload', 'compare-preload.ts'),
    ],
});

// Renderer scripts for the welcome (launcher), preferences, About, and
// stored-file-state pages.
await build({
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    sourcemap: true,
    outdir: out_dir,
    logLevel: 'info',
    entryPoints: [
        join(desktop_dir, 'renderer', 'welcome.ts'),
        join(desktop_dir, 'renderer', 'prefs.ts'),
        join(desktop_dir, 'renderer', 'about.ts'),
        join(desktop_dir, 'renderer', 'state-inspector.ts'),
        join(desktop_dir, 'renderer', 'app-update.ts'),
        join(desktop_dir, 'renderer', 'compare.ts'),
    ],
});

// Static pages.
for (const file of [
    'welcome.html', 'prefs.html', 'about.html', 'state-inspector.html', 'app-update.html',
    'compare.html',
]) {
    await copyFile(join(desktop_dir, 'renderer', file), join(out_dir, file));
}
