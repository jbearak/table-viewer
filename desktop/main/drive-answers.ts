// Asking a file's drive about it without waiting on a drive that does not
// answer. Kept outside main.ts so it can be tested without loading Electron.
import * as fs from 'fs';
import { on_drive } from '../../src/drive-queue';
import { find_drive } from '../../src/drives';

/** How long launch, a click or a list waits for a drive before going on without its answer. */
export const PATIENCE_MS = 300;

/**
 * What a drive says of a path. `silent` is no answer yet, or an error that
 * tells of the drive rather than the file: the file may well be there, so it
 * is never treated as gone.
 */
export type DriveAnswer = fs.Stats | 'missing' | 'silent';

/** `answer`, or `otherwise` once `PATIENCE_MS` have passed without it. */
export async function with_patience<T>(answer: Promise<T>, otherwise: T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const silence = new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(otherwise), PATIENCE_MS);
    });
    try {
        return await Promise.race([answer, silence]);
    } finally {
        clearTimeout(timer);
    }
}

/** Questions still out, so that asking again does not queue another. */
const asking = new Map<string, Promise<DriveAnswer>>();

/** Ask about a path, and wait for the answer however long it takes. */
export function wait_for_drive(file_path: string): Promise<DriveAnswer> {
    let answer = asking.get(file_path);
    if (answer === undefined) {
        find_drive(file_path);
        answer = on_drive(file_path, () => fs.promises.stat(file_path)).catch(
            (error: NodeJS.ErrnoException): DriveAnswer =>
                error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'missing' : 'silent',
        ).finally(() => asking.delete(file_path));
        asking.set(file_path, answer);
    }
    return answer;
}

/** Ask about a path, and settle for `silent` after `PATIENCE_MS`. */
export function ask_drive(file_path: string): Promise<DriveAnswer> {
    return with_patience(wait_for_drive(file_path), 'silent');
}

/** What a folder holds, however long that takes; nothing when it cannot be read. */
export function list_folder(folder: string): Promise<fs.Dirent[]> {
    find_drive(folder);
    return on_drive(folder, () => fs.promises.readdir(folder, { withFileTypes: true })).catch(() => []);
}

/** Whether the drive has said that a path is not a file. */
export async function is_gone(file_path: string): Promise<boolean> {
    const answer = await ask_drive(file_path);
    return answer === 'missing' || (answer !== 'silent' && !answer.isFile());
}

/** Those of `file_paths` that `is_gone` holds for, all asked at once. */
export async function gone_files(file_paths: Iterable<string>): Promise<ReadonlySet<string>> {
    const paths = [...new Set(file_paths)];
    const gone = await Promise.all(paths.map(is_gone));
    return new Set(paths.filter((_path, index) => gone[index]));
}
