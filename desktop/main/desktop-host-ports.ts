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
import { on_drive } from '../../src/drive-queue';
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

/** What one read asks the drive for, and what a digest holds of the file at once. */
const READ_CHUNK_BYTES = 1024 * 1024;

/** The largest file `readFile` accepts; it says so itself for a larger one. */
const MAX_READ_FILE_BYTES = 2 ** 31 - 1;

/** Reads a regular file through `use`. Every call takes the drive's turn, a
 *  chunk at a time, so a long read lets other files on the drive through and a
 *  drive that stops partway holds one thread. */
async function with_open_file<T>(
    file_path: string,
    use: (handle: fs.promises.FileHandle, size: number) => Promise<T>,
): Promise<T> {
    const handle = await on_drive(file_path, () => fs.promises.open(file_path, READ_FLAGS));
    try {
        const stat = await on_drive(file_path, () => handle.stat());
        assert_regular_file(stat);
        return await use(handle, stat.size);
    } finally {
        await on_drive(file_path, () => handle.close());
    }
}

export const node_file_system_port: FileSystemPort = {
    async stat(resource) {
        const file_path = file_path_of(resource);
        const stat = await on_drive(file_path, () => fs.promises.stat(file_path));
        assert_regular_file(stat);
        return { size: stat.size, mtime: stat.mtime.getTime() };
    },
    async read_file(resource) {
        const file_path = file_path_of(resource);
        return with_open_file(file_path, async (handle, size) => {
            if (size <= READ_CHUNK_BYTES || size > MAX_READ_FILE_BYTES) {
                return on_drive(file_path, () => handle.readFile());
            }
            const bytes = Buffer.allocUnsafeSlow(size);
            let length = 0;
            while (length < size) {
                const { bytesRead } = await on_drive(file_path, () => handle.read(
                    bytes, length, Math.min(READ_CHUNK_BYTES, size - length), null,
                ));
                if (bytesRead === 0) break;
                length += bytesRead;
            }
            return bytes.subarray(0, length);
        });
    },
    async read_digest(resource) {
        const file_path = file_path_of(resource);
        return with_open_file(file_path, async (handle) => {
            const hash = incremental_content_digest();
            const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
            let byteLength = 0;
            for (;;) {
                const { bytesRead } = await on_drive(
                    file_path, () => handle.read(chunk, 0, chunk.length, null),
                );
                if (bytesRead === 0) return { digest: hash.digest(), byteLength };
                hash.update(chunk.subarray(0, bytesRead));
                byteLength += bytesRead;
            }
        });
    },
    async write_file(resource, content) {
        const file_path = file_path_of(resource);
        const outcome = await on_drive(file_path, () => write_file_atomic(file_path, content), true);
        if (outcome.mode === 'in-place') {
            console.warn(`Saved in place, not atomically, because ${outcome.reason}.`);
        }
    },
};

export interface DesktopUiDialogs {
    show_warning(message: string): void;
    show_error(message: string): void | Promise<void>;
    show_saved_view_reset_dialog(): Promise<'reset' | 'cancel'>;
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
        show_saved_view_reset_dialog: () => dialogs.show_saved_view_reset_dialog(),
        show_file_size_limit_dialog: (details) =>
            dialogs.show_file_size_limit_dialog(details),
        open_setting: (target) => dialogs.open_setting(target),
        open_external: (url) => dialogs.open_external(url),
    };
}
