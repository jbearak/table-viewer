/**
 * Asks before Git runs in a repository the user has not vouched for.
 *
 * Downloading LFS contents runs `git` inside the opened file's repository, and
 * git honours that repository's own `.git/config`: `core.fsmonitor`,
 * `core.sshCommand`, a `credential.helper` starting with `!`, hooks, and more
 * can each run an arbitrary program. A folder that came from an archive or a
 * download can carry such a config. VS Code covers this with Workspace Trust
 * (the extension does not run in Restricted Mode); the desktop app has no
 * equivalent, so it asks here, once per repository per session, before the
 * first git process starts.
 *
 * The settings cannot be neutralized with `-c` overrides instead: the port
 * relies on the user's real credential helper and ssh setup, and the set of
 * config keys that run programs is open-ended.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { GitLfsPort } from '../../src/host-ports';
import type { ResourceUriLike } from '../../src/resource-identity';

const DECLINED_DETAIL = 'Git was not run, because you chose not to trust this repository.';

/**
 * The repository git will find from `directory`: the nearest ancestor of its
 * real path holding a `.git` file (worktrees, submodules) or a `.git`
 * directory with `HEAD`, `objects` and `refs`, as git requires; or the real
 * directory itself when there is none. Found without running git, which is
 * the point.
 *
 * The real path, because git discovers from the physical working directory:
 * walking a symlinked path's lexical parents could name (and reuse the trust
 * of) a different repository than the one whose config git then loads. The
 * same checks git applies, so an empty decoy `.git` cannot stand in for a
 * parent repository git would actually use.
 */
export type EntryKind = 'file' | 'directory' | undefined;

export function repository_root_for_prompt(
    directory: string,
    kind_of: (candidate: string) => EntryKind = entry_kind,
    real_path: (candidate: string) => string = real_path_or_self,
): string {
    const start = real_path(directory);
    let current = start;
    for (;;) {
        const dot_git = path.join(current, '.git');
        const kind = kind_of(dot_git);
        if (kind === 'file' || (kind === 'directory'
            && ['HEAD', 'objects', 'refs'].every((name) => kind_of(path.join(dot_git, name)) !== undefined))) {
            return current;
        }
        const parent = path.dirname(current);
        if (parent === current) return start;
        current = parent;
    }
}

function entry_kind(candidate: string): EntryKind {
    try {
        const stat = fs.statSync(candidate);
        return stat.isDirectory() ? 'directory' : 'file';
    } catch {
        return undefined;
    }
}

function real_path_or_self(candidate: string): string {
    try {
        return fs.realpathSync.native(candidate);
    } catch {
        return candidate;
    }
}

/** Asks the user whether git may run in `repository`. */
export type ConfirmGitTrust = (repository: string) => Promise<boolean>;

export interface GitTrustGate {
    /** Resolves true when git may run for a file in `directory`, asking
     *  through `confirm` if the repository is not trusted yet. */
    allow(directory: string, confirm: ConfirmGitTrust): Promise<boolean>;
}

/**
 * One gate per app: a repository trusted from one window is trusted in every
 * window for the rest of the session, and concurrent requests for the same
 * repository (a compare resolving both sides) share one prompt.
 */
export function create_git_trust_gate(
    root_of: (directory: string) => string = repository_root_for_prompt,
): GitTrustGate {
    const trusted = new Set<string>();
    const pending = new Map<string, Promise<boolean>>();
    return {
        allow(directory, confirm) {
            const root = root_of(directory);
            if (trusted.has(root)) return Promise.resolve(true);
            const existing = pending.get(root);
            if (existing) return existing;
            const asked = confirm(root)
                .catch(() => false)
                .then((allowed) => {
                    if (allowed) trusted.add(root);
                    return allowed;
                })
                .finally(() => pending.delete(root));
            pending.set(root, asked);
            return asked;
        },
    };
}

function directory_of(resource: ResourceUriLike): string | undefined {
    const candidate = resource.fsPath;
    return typeof candidate === 'string' && path.isAbsolute(candidate)
        ? path.dirname(candidate)
        : undefined;
}

/** `inner` with every operation behind `gate`. */
export function create_trusted_git_lfs_port(
    inner: GitLfsPort,
    gate: GitTrustGate,
    confirm: ConfirmGitTrust,
): GitLfsPort {
    return {
        async pull(resource) {
            const directory = directory_of(resource);
            // A path the inner port cannot use as a cwd is refused there,
            // without spawning anything, so there is nothing to ask about.
            if (directory !== undefined && !await gate.allow(directory, confirm)) {
                return { type: 'failed', reason: 'failed', detail: DECLINED_DETAIL };
            }
            return inner.pull(resource);
        },
        async smudge(resource, pointer) {
            const directory = directory_of(resource);
            if (directory !== undefined && !await gate.allow(directory, confirm)) {
                return { type: 'failed', reason: 'failed', detail: DECLINED_DETAIL };
            }
            return inner.smudge(resource, pointer);
        },
    };
}
