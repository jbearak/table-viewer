// Filesystem-facing half of the Compare dialog's path field: what a typed path
// is, and what it might be on its way to becoming.
//
// Separate from main.ts so it can be tested against a real temp directory
// without an Electron app, and separate from shared/compare-dialog-model.ts
// because that module is deliberately filesystem-free.
import * as path from 'path';
import type { ComparePathCheck } from '../shared/ipc';
import { ask_drive, list_folder } from './drive-answers';

/**
 * The one existing entry `candidate` is a proper prefix of, or undefined.
 *
 * Only a unique match completes. Two files sharing the prefix means the user
 * has not yet said which they mean, and picking one for them would silently
 * open the wrong file. Directories complete too — `~/rep` → `~/repos/` is
 * progress toward a file even though it is not one.
 *
 * `tilde_home` is the home directory `~` stands for, passed in rather than read
 * from the environment so the expansion is testable.
 */
export async function unique_completion(
    candidate: string,
    tilde_home?: string,
): Promise<string | undefined> {
    if (candidate.trim() === '') return undefined;
    const expanded = expand_tilde(candidate, tilde_home);
    // A trailing separator already names a directory; there is no partial
    // segment to finish, so there is nothing to complete.
    if (expanded.endsWith(path.sep)) return undefined;
    const parent = path.dirname(expanded);
    const partial = path.basename(expanded);
    if (partial === '') return undefined;
    const matches = (await list_folder(parent)).filter((entry) =>
        entry.name.startsWith(partial) && entry.name !== partial);
    if (matches.length !== 1) return undefined;
    const completed = path.join(parent, matches[0].name);
    // Directories get the separator, so the next keystroke continues the path
    // rather than landing against the folder name.
    return matches[0].isDirectory() ? completed + path.sep : completed;
}

/** `~` and `~/x` against the supplied home directory; anything else unchanged. */
export function expand_tilde(candidate: string, tilde_home?: string): string {
    if (!tilde_home) return candidate;
    if (candidate === '~') return tilde_home;
    // Both separators, not just `path.sep`. On Windows `path.sep` is `\`, but
    // `~/reports` is what people type and what every shell accepts, and Windows
    // takes forward slashes everywhere else too. Matching only `path.sep` there
    // left `~/x` unexpanded — the path was then checked, and opened, literally.
    if (candidate.startsWith('~/') || candidate.startsWith(`~${path.sep}`)) {
        return path.join(tilde_home, candidate.slice(2));
    }
    return candidate;
}

/**
 * The absolute file a typed path names: `~` expanded, then anything still
 * relative resolved against `base_dir`, the directory the dialog's checks were
 * made in.
 *
 * Absolute because the path outlives the dialog. It is handed to the
 * comparison window and kept in the launcher's Recent list, and a bare
 * `before.csv` stored there would reopen whichever `before.csv` sits in the
 * working directory of the launch that clicks the row.
 */
export function resolve_compare_path(
    candidate: string,
    tilde_home: string | undefined,
    base_dir: string,
): string {
    return path.resolve(base_dir, expand_tilde(candidate, tilde_home));
}

/** Whether the path names an existing directory, as far as its drive says. */
export async function is_existing_directory(
    candidate: string,
    tilde_home?: string,
): Promise<boolean> {
    if (candidate.trim() === '') return false;
    const answer = await ask_drive(expand_tilde(candidate, tilde_home));
    return typeof answer === 'object' && answer.isDirectory();
}

/**
 * What the main process is willing to say about a candidate path.
 *
 * Shared by the dialog's check and its submit so the boundary that opens a
 * window applies the same test the dialog was told to trust — a renderer that
 * skipped, raced, or lied about the check gets the same answer.
 *
 * A file whose drive does not answer counts as there: nobody has said it is
 * not, and its side of the comparison loads when the drive answers.
 */
export async function check_compare_path(
    candidate: string,
    tilde_home: string,
    base_dir: string,
    is_supported: (file_path: string) => boolean,
): Promise<ComparePathCheck> {
    // The same resolution the submit handler opens with, so the file
    // checked here is the file that opens.
    const resolved = resolve_compare_path(candidate, tilde_home, base_dir);
    const answer = await ask_drive(resolved);
    const exists = answer === 'silent' || (answer !== 'missing' && answer.isFile());
    // A directory and a unique completion are both reasons *not* to call a
    // path missing: the first says the user is navigating, the second that
    // they have typed enough to be unambiguous but not to the last letter.
    const is_directory = candidate.trim() !== ''
        && typeof answer === 'object' && answer.isDirectory();
    const completion = exists || is_directory
        ? undefined
        : await unique_completion(candidate, tilde_home);
    return {
        exists,
        supported: is_supported(resolved),
        extension: path.extname(resolved).toLowerCase().replace(/^\./, ''),
        ...(is_directory ? { isDirectory: true } : {}),
        ...(completion !== undefined ? { completion } : {}),
    };
}
