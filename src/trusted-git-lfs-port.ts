/**
 * Asks before Git runs in a directory the user has not vouched for.
 *
 * Downloading LFS contents runs `git` inside the opened file's repository, and
 * git honours that repository's own `.git/config`: `core.fsmonitor`,
 * `core.sshCommand`, a `credential.helper` starting with `!`, hooks, and more
 * can each run an arbitrary program. A folder that came from an archive or a
 * download can carry such a config. Both hosts ask here. The desktop app has no
 * Workspace Trust. In VS Code, Workspace Trust covers only the workspace
 * folders, while git may load a repository outside them: a file opened from
 * elsewhere, a trusted folder inside an untrusted repository, a `.git` git
 * skips as invalid, or a linked worktree whose config lives elsewhere. Telling
 * those apart without running git is guesswork, so the extension asks too.
 *
 * The settings cannot be neutralized with `-c` overrides instead: the port
 * relies on the user's real credential helper and ssh setup, and the set of
 * config keys that run programs is open-ended.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { GitLfsPort, GitLfsResolveOutcome } from './host-ports';
import type { ResourceUriLike } from './resource-identity';

const DECLINED_DETAIL = 'Git was not run, because you chose not to trust this folder.';

/** The real path of `directory`, or undefined when it cannot be resolved. */
function real_directory(directory: string): string | undefined {
    try {
        return fs.realpathSync.native(directory);
    } catch {
        return undefined;
    }
}

/** Asks the user whether git may run in `directory`. */
export type ConfirmGitTrust = (directory: string) => Promise<boolean>;

/**
 * `inner` with every operation behind a prompt naming the directory git will
 * run in.
 *
 * An approval is added to `trusted` and not asked about again; the caller
 * decides how long that set lives (the desktop app keeps one per app run, so
 * nothing is remembered across launches). A folder replaced at the same path
 * during that run (a re-extracted archive) keeps the approval; asking on every
 * download guarded against that, at the cost of a prompt each time in the
 * user's own repositories. A refusal is not remembered, so Try again asks
 * again.
 *
 * The directory is the real path, and it is also what git is given. Git
 * discovers its repository from the physical working directory, so trusting a
 * symlinked path under its lexical name could approve one repository and run
 * in another; passing the resolved path on keeps the approved directory and
 * the one git runs in the same when the opened path's symlink is re-pointed
 * while the prompt is open. A process that can rename the approved directory
 * itself could still swap it; that needs live local write access, which is
 * outside what this guards against. It is deliberately not the repository root: finding the repository
 * git will use means re-implementing git's discovery (`.git` files,
 * `commondir`, invalid `HEAD`s, …), and the prompt only has to name where git
 * runs.
 */
export function create_trusted_git_lfs_port(
    inner: GitLfsPort,
    confirm: ConfirmGitTrust,
    trusted: Set<string>,
    resolve_directory: (directory: string) => string | undefined = real_directory,
): GitLfsPort {
    /** Prompts still open, by directory, so concurrent requests (both sides
     *  of a comparison) share one instead of stacking a second. */
    const asking = new Map<string, Promise<boolean>>();
    /** `resource` re-rooted at its approved real directory, or the outcome to
     *  report instead of running git. */
    const approve = async (
        resource: ResourceUriLike,
    ): Promise<{ readonly resource: ResourceUriLike } | { readonly refused: GitLfsResolveOutcome & { type: 'failed' } }> => {
        const file_path = resource.fsPath;
        // A path the inner port cannot use as a cwd is refused there, without
        // spawning anything, so there is nothing to ask about.
        if (typeof file_path !== 'string' || !path.isAbsolute(file_path)) return { resource };
        const directory = resolve_directory(path.dirname(file_path));
        if (directory === undefined) return { refused: { type: 'failed', reason: 'notARepository' } };
        if (!trusted.has(directory)) {
            let answer = asking.get(directory);
            if (answer === undefined) {
                // The approval is recorded before the prompt stops being
                // shared, so no request in between asks again.
                answer = confirm(directory).catch(() => false).then((allowed) => {
                    if (allowed) trusted.add(directory);
                    asking.delete(directory);
                    return allowed;
                });
                asking.set(directory, answer);
            }
            if (!await answer) return { refused: { type: 'failed', reason: 'failed', detail: DECLINED_DETAIL } };
        }
        const real_file = path.join(directory, path.basename(file_path));
        return { resource: { ...resource, path: real_file, fsPath: real_file } };
    };
    return {
        async pull(resource) {
            const approved = await approve(resource);
            return 'refused' in approved ? approved.refused : inner.pull(approved.resource);
        },
        async smudge(resource, pointer) {
            const approved = await approve(resource);
            return 'refused' in approved ? approved.refused : inner.smudge(approved.resource, pointer);
        },
    };
}
