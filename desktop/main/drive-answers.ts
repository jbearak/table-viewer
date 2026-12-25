// Asking a file's drive about it without waiting on a drive that does not
// answer. Kept outside main.ts so it can be tested without loading Electron.
import * as fs from 'fs';
import { note_device, on_drive } from '../../src/drive-queue';

/** How long launch, a click or a list waits for a drive before going on without its answer. */
export const PATIENCE_MS = 300;

/**
 * What a drive says of a path. `silent` is no answer yet, or an error that
 * tells of the drive rather than the file: the file may well be there, so it
 * is never treated as gone.
 */
export type DriveAnswer = fs.Stats | 'missing' | 'silent';

/** Questions still out, so that asking again does not queue another. */
const asking = new Map<string, Promise<DriveAnswer>>();

function answer_for(file_path: string): Promise<DriveAnswer> {
    let answer = asking.get(file_path);
    if (answer === undefined) {
        answer = on_drive(file_path, () => fs.promises.stat(file_path), true).then(
            (stat): DriveAnswer => {
                note_device(file_path, stat);
                return stat;
            },
            (error: NodeJS.ErrnoException): DriveAnswer =>
                error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'missing' : 'silent',
        ).finally(() => asking.delete(file_path));
        asking.set(file_path, answer);
    }
    return answer;
}

/** Ask about a path, and settle for `silent` after `PATIENCE_MS`. */
export async function ask_drive(file_path: string): Promise<DriveAnswer> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const silence = new Promise<DriveAnswer>((resolve) => {
        timer = setTimeout(() => resolve('silent'), PATIENCE_MS);
    });
    try {
        return await Promise.race([answer_for(file_path), silence]);
    } finally {
        clearTimeout(timer);
    }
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
