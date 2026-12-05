/**
 * Finds `git` on `PATH` as an absolute path, without ever looking in the
 * current directory.
 *
 * The LFS port spawns git with the opened file's directory as its working
 * directory. Spawning a bare `git` there is unsafe on Windows: libuv, like
 * `CreateProcess`, tries the working directory before `PATH`, so a `git.exe`
 * shipped next to the file would run instead of the real one. A relative or
 * empty `PATH` entry has the same effect on any platform. Resolving the
 * executable here, from absolute `PATH` entries only, takes the file's
 * directory out of the lookup.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface GitExecutableLookup {
    readonly platform: NodeJS.Platform;
    readonly env: Readonly<Record<string, string | undefined>>;
    /** True when `candidate` is a file this process may execute. */
    readonly is_executable: (candidate: string) => boolean;
}

/** Windows `PATH` is case-insensitive (`Path` is common), POSIX is not. */
function path_variable(lookup: GitExecutableLookup): string | undefined {
    if (lookup.platform !== 'win32') return lookup.env.PATH;
    for (const [name, value] of Object.entries(lookup.env)) {
        if (name.toUpperCase() === 'PATH') return value;
    }
    return undefined;
}

/**
 * The absolute path of the first `git` on `PATH`, or undefined when there is
 * none. Never falls back to a bare `git`, which would bring the working
 * directory back into the search.
 */
export function resolve_git_executable(lookup: GitExecutableLookup): string | undefined {
    const windows = lookup.platform === 'win32';
    const path_api = windows ? path.win32 : path.posix;
    // Only extensions a shell-less spawn can start: `.cmd` and `.bat` need cmd.exe.
    const names = windows ? ['git.exe', 'git.com'] : ['git'];
    const entries = (path_variable(lookup) ?? '').split(windows ? ';' : ':');
    for (const raw_entry of entries) {
        // Windows allows quoted entries such as "C:\Program Files\Git\cmd".
        const entry = windows ? raw_entry.trim().replace(/^"(.*)"$/u, '$1') : raw_entry;
        if (!entry || !path_api.isAbsolute(entry)) continue;
        // `isAbsolute` accepts a drive-relative `\dir` on Windows; require a
        // drive letter or a UNC prefix so the entry cannot follow the cwd's drive.
        if (windows && !/^(?:[a-zA-Z]:[\\/]|[\\/]{2})/u.test(entry)) continue;
        for (const name of names) {
            const candidate = path_api.join(entry, name);
            if (lookup.is_executable(candidate)) return candidate;
        }
    }
    return undefined;
}

function is_executable_file(candidate: string): boolean {
    try {
        if (!fs.statSync(candidate).isFile()) return false;
        if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

/** `resolve_git_executable` for this process. */
export function current_git_executable(): string | undefined {
    return resolve_git_executable({
        platform: process.platform,
        env: process.env,
        is_executable: is_executable_file,
    });
}
