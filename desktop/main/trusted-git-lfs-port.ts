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
 * The nearest ancestor of `directory` holding a `.git` entry (directory, or
 * file for worktrees and submodules), or `directory` itself when there is
 * none. Found without running git, which is the point.
 */
export function repository_root_for_prompt(
    directory: string,
    exists: (candidate: string) => boolean = fs.existsSync,
): string {
    let current = directory;
    for (;;) {
        if (exists(path.join(current, '.git'))) return current;
        const parent = path.dirname(current);
        if (parent === current) return directory;
        current = parent;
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
