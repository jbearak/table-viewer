// VS Code–backed implementations of the host ports (host-ports.ts). This is
// the only module that bridges the shared viewer controller to the `vscode`
// API surface it used to call directly.
import * as path from 'node:path';
import * as vscode from 'vscode';
import { create_worker_xlsx_workbook_opener } from './xlsx-workbook-opener';
import { capture_in_worker } from './xlsx-worker';
import {
    file_size_limit_dialog_detail,
    file_size_limit_dialog_message,
    saved_view_reset_dialog,
    type ConfigPort,
    type FileSizeLimitDialogChoice,
    type FileSystemPort,
    type HostUiPort,
    type ViewerHost,
} from './host-ports';
import type { ResourceUriLike } from './resource-identity';
import {
    get_csv_max_rows,
    get_default_orientation,
    get_diff_on_by_default,
    get_font_family,
    get_font_size,
    get_max_file_size_mib,
} from './viewer-config';
import { node_git_lfs_port } from './node-git-lfs';
import { create_trusted_git_lfs_port } from './trusted-git-lfs-port';
import { write_file_atomic } from './atomic-file-write';
import { vscode_file_refresh_watcher_factory } from './vscode-file-refresh-watcher';
import { build_webview_html } from './webview-html';

function to_vscode_uri(resource: ResourceUriLike): vscode.Uri {
    // attach_viewer passes through the exact uri object it was given, so in the
    // extension this is always already a vscode.Uri; the rebuild below only
    // runs for synthetic identities (string paths).
    if (typeof vscode.Uri === 'function' && resource instanceof vscode.Uri) {
        return resource;
    }
    return vscode.Uri.from({
        scheme: resource.scheme,
        authority: resource.authority,
        path: resource.path,
        query: resource.query,
        fragment: resource.fragment,
    });
}

/**
 * Only regular files are tables. A local FIFO or device (a repository can ship
 * one, or a symlink to one, with a `.csv` name) never finishes reading: VS
 * Code's readFile blocks on a FIFO for good and grows /dev/zero until the
 * extension host runs out of memory. VS Code's stat reports neither as a
 * File, so both the stat and every read check it first, as the desktop port
 * does (desktop/main/desktop-host-ports.ts). Other schemes are left to their
 * providers.
 */
async function stat_regular_file(uri: vscode.Uri): Promise<vscode.FileStat> {
    const stat = await vscode.workspace.fs.stat(uri);
    if (uri.scheme === 'file' && (stat.type & vscode.FileType.File) === 0) {
        throw new Error('Not a regular file');
    }
    return stat;
}

export const vscode_file_system_port: FileSystemPort = {
    async stat(resource) {
        const stat = await stat_regular_file(to_vscode_uri(resource));
        return { size: stat.size, mtime: stat.mtime };
    },
    async read_file(resource) {
        const uri = to_vscode_uri(resource);
        if (uri.scheme === 'file') await stat_regular_file(uri);
        return vscode.workspace.fs.readFile(uri);
    },
    async write_file(resource, content) {
        const uri = to_vscode_uri(resource);
        // The extension runs on the workspace host (`extensionKind`), so a
        // `file:` URI is a local path and can be replaced atomically. Other
        // schemes belong to their filesystem providers.
        if (uri.scheme === 'file') {
            const outcome = await write_file_atomic(uri.fsPath, content);
            if (outcome.mode === 'in-place') {
                console.warn(`Saved in place, not atomically, because ${outcome.reason}.`);
            }
            return;
        }
        await vscode.workspace.fs.writeFile(uri, content);
    },
};

export const vscode_host_ui_port: HostUiPort = {
    show_warning(message) {
        void vscode.window.showWarningMessage(message);
    },
    show_error(message) {
        return Promise.resolve(vscode.window.showErrorMessage(message)).then(() => {});
    },
    async show_saved_view_reset_dialog() {
        const { message, detail, action } = saved_view_reset_dialog;
        const choice = await vscode.window.showWarningMessage(message, { modal: true, detail }, action);
        return choice === action ? 'reset' : 'cancel';
    },
    async show_file_size_limit_dialog(details): Promise<FileSizeLimitDialogChoice> {
        const choice = await vscode.window.showWarningMessage(
            file_size_limit_dialog_message(details),
            { modal: true, detail: file_size_limit_dialog_detail(details) },
            'Open Anyway',
            'Change Limit',
        );
        return choice === 'Open Anyway'
            ? 'openAnyway'
            : choice === 'Change Limit'
                ? 'configure'
                : 'cancel';
    },
    async open_setting(target): Promise<void> {
        await vscode.commands.executeCommand(
            'workbench.action.openSettings',
            `@id:tableViewer.${target}`,
        );
    },
    open_external(url) {
        void vscode.env.openExternal(vscode.Uri.parse(url));
    },
};

export const vscode_config_port: ConfigPort = {
    font_family: get_font_family,
    font_size: get_font_size,
    max_file_size_mib: get_max_file_size_mib,
    csv_max_rows: get_csv_max_rows,
    default_tab_orientation: get_default_orientation,
    diff_on_by_default: get_diff_on_by_default,
    on_font_change(listener) {
        return vscode.workspace.onDidChangeConfiguration((event) => {
            if (
                !event.affectsConfiguration('tableViewer.fontFamily')
                && !event.affectsConfiguration('tableViewer.fontSize')
            ) return;
            listener();
        });
    },
};

/** Directories approved until the window reloads. */
const trusted_git_directories = new Set<string>();

async function confirm_git_trust(directory: string): Promise<boolean> {
    const choice = await vscode.window.showWarningMessage(
        'Run Git in this folder?',
        {
            modal: true,
            detail: `Downloading the contents runs Git in ${directory}, `
                + 'using the settings of the repository that contains it. '
                + 'Those settings can run programs on your computer, so continue only if you trust where this folder came from. '
                + 'Table Viewer will not ask again about this folder until the window reloads.',
        },
        'Run Git',
    );
    return choice === 'Run Git';
}

export const vscode_viewer_host: ViewerHost = {
    fs: vscode_file_system_port,
    captureXlsxCells: capture_in_worker,
    // Built beside extension.js.
    xlsxWorkbookOpener: create_worker_xlsx_workbook_opener({
        worker_path: path.join(__dirname, 'xlsx-workbook-open-worker.js'),
        on_fallback: (error) => console.error('The XLSX open worker failed; parsing on the extension host thread', error),
    }),
    ui: vscode_host_ui_port,
    config: vscode_config_port,
    refreshWatcherFactory: vscode_file_refresh_watcher_factory,
    // The extension host is Node, so the shared implementation applies; there
    // is no vscode API for LFS to prefer over it. Workspace Trust does not
    // cover every repository git may load, so it asks first, as the desktop does.
    gitLfs: create_trusted_git_lfs_port(node_git_lfs_port, confirm_git_trust, trusted_git_directories),
};

/** Build the viewer HTML from a vscode webview + extension uri (asWebviewUri
 *  and cspSource are vscode-specific; the shared builder takes plain URLs). */
export function build_vscode_webview_html(
    webview: vscode.Webview,
    extension_uri: vscode.Uri,
    nonce: string,
    font_family: string | null = get_font_family(),
    font_size: number | null = get_font_size(),
): string {
    const asset_url = (file: string) => webview.asWebviewUri(
        vscode.Uri.joinPath(extension_uri, 'dist', 'webview', file),
    ).toString();
    return build_webview_html(
        {
            scriptUrl: asset_url('index.js'),
            styleUrl: asset_url('index.css'),
            cspSource: webview.cspSource,
        },
        nonce,
        font_family,
        font_size,
    );
}
