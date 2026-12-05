/**
 * Asks before Git runs in a directory the user has not vouched for.
 *
 * Downloading LFS contents runs `git` inside the opened file's repository, and
 * git honours that repository's own `.git/config`: `core.fsmonitor`,
 * `core.sshCommand`, a `credential.helper` starting with `!`, hooks, and more
 * can each run an arbitrary program. A folder that came from an archive or a
 * download can carry such a config. VS Code covers this with Workspace Trust
 * (the extension does not run in Restricted Mode); the desktop app has no
 * equivalent, so it asks here, once per directory per session, before the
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

const DECLINED_DETAIL = 'Git was not run, because you chose not to trust this folder.';

/**
 * The directory git will run in, as the OS will resolve it: git discovers its
 * repository from the physical working directory, so a symlinked path must
 * not be trusted under its lexical name.
 *
 * Deliberately not the repository root. Finding the repository git will use
 * means re-implementing git's discovery (`.git` files, `commondir`, invalid
 * `HEAD`s, ceiling directories, …), and any gap lets one approval cover a
 * different repository. Keying on the exact directory needs none of that:
 * another directory, even in the same repository, is simply asked about again.
 */
export function trust_key_for_directory(directory: string): string {
    try {
        return fs.realpathSync.native(directory);
    } catch {
        return directory;
    }
}

/** Asks the user whether git may run in `directory`. */
export type ConfirmGitTrust = (directory: string) => Promise<boolean>;

export interface GitTrustGate {
    /** Resolves true when git may run for a file in `directory`, asking
     *  through `confirm` if that directory is not trusted yet. */
    allow(directory: string, confirm: ConfirmGitTrust): Promise<boolean>;
}

/**
 * One gate per app: a directory trusted from one window is trusted in every
 * window for the rest of the session, and concurrent requests for the same
 * directory (a compare resolving both sides) share one prompt.
 */
export function create_git_trust_gate(
    key_of: (directory: string) => string = trust_key_for_directory,
): GitTrustGate {
    const trusted = new Set<string>();
    const pending = new Map<string, Promise<boolean>>();
    return {
        allow(directory, confirm) {
            const key = key_of(directory);
            if (trusted.has(key)) return Promise.resolve(true);
            const existing = pending.get(key);
            if (existing) return existing;
            const asked = confirm(key)
                .catch(() => false)
                .then((allowed) => {
                    if (allowed) trusted.add(key);
                    return allowed;
                })
                .finally(() => pending.delete(key));
            pending.set(key, asked);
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
