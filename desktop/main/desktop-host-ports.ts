// Desktop implementations of the shared host ports (src/host-ports.ts).
// The FileSystemPort is pure Node; the HostUiPort takes injected dialog
// callbacks so tabs.ts can back them with electron `dialog` while tests use
// fakes. This module deliberately does not import `electron`.
import * as fs from 'fs';
import type {
    FileSizeLimitDialogChoice,
    FileSizeLimitDialogDetails,
    FileSystemPort,
    HostUiPort,
    ViewerSettingTarget,
} from '../../src/host-ports';
import type { ResourceUriLike } from '../../src/resource-identity';
import { write_file_atomic } from '../../src/atomic-file-write';
import { incremental_content_digest } from '../../src/content-digest';

function file_path_of(resource: ResourceUriLike): string {
    if (resource.scheme.toLowerCase() !== 'file') {
        throw new Error(`Unsupported resource scheme: ${resource.scheme}`);
    }
    return resource.fsPath;
}

/**
 * Only regular files are tables. A path the user opens can be a symlink to a
 * device or a FIFO (a repository can ship one with a `.csv` name): a device
 * like /dev/zero reports size 0 and passes the size limit, then never ends; a
 * FIFO blocks the open itself. Every load stats before it opens, so refusing
 * here keeps them all away from the file; `read_file` checks again through
 * the descriptor it reads.
 */
function assert_regular_file(stat: fs.Stats): void {
    if (!stat.isFile()) throw new Error('Not a regular file');
}

/** Non-blocking where the platform has it, so opening a FIFO returns at once. */
const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);

/** What a digest read holds of the file at once. */
const DIGEST_CHUNK_BYTES = 1024 * 1024;

export const node_file_system_port: FileSystemPort = {
    async stat(resource) {
        const stat = await fs.promises.stat(file_path_of(resource));
        assert_regular_file(stat);
        return { size: stat.size, mtime: stat.mtime.getTime() };
    },
    async read_file(resource) {
        const handle = await fs.promises.open(file_path_of(resource), READ_FLAGS);
        try {
            assert_regular_file(await handle.stat());
            return await handle.readFile();
        } finally {
            await handle.close();
        }
    },
    async read_digest(resource) {
        const handle = await fs.promises.open(file_path_of(resource), READ_FLAGS);
        try {
            assert_regular_file(await handle.stat());
            const hash = incremental_content_digest();
            const chunk = Buffer.allocUnsafe(DIGEST_CHUNK_BYTES);
            let byteLength = 0;
            for (;;) {
                const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
                if (bytesRead === 0) return { digest: hash.digest(), byteLength };
                hash.update(chunk.subarray(0, bytesRead));
                byteLength += bytesRead;
            }
        } finally {
            await handle.close();
        }
    },
    async write_file(resource, content) {
        const outcome = await write_file_atomic(file_path_of(resource), content);
        if (outcome.mode === 'in-place') {
            console.warn(`Saved in place, not atomically, because ${outcome.reason}.`);
        }
    },
};

export interface DesktopUiDialogs {
    show_warning(message: string): void;
    show_error(message: string): void | Promise<void>;
    show_file_size_limit_dialog(
        details: FileSizeLimitDialogDetails,
    ): Promise<FileSizeLimitDialogChoice>;
    open_setting(target: ViewerSettingTarget): Promise<void>;
    open_external(url: string): void;
}

export function create_desktop_ui_port(dialogs: DesktopUiDialogs): HostUiPort {
    return {
        show_warning: (message) => dialogs.show_warning(message),
        show_error: (message) => dialogs.show_error(message),
        show_file_size_limit_dialog: (details) =>
            dialogs.show_file_size_limit_dialog(details),
        open_setting: (target) => dialogs.open_setting(target),
        open_external: (url) => dialogs.open_external(url),
    };
}
