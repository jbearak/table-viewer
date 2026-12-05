import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { resolve_git_executable } from '../git-executable';
import { node_git_lfs_port } from '../node-git-lfs';

function lookup(platform: NodeJS.Platform, env: Record<string, string>, present: string[]) {
    return { platform, env, is_executable: (candidate: string) => present.includes(candidate) };
}

describe('resolve_git_executable', () => {
    test('POSIX skips empty and relative PATH entries', () => {
        expect(resolve_git_executable(lookup(
            'darwin',
            { PATH: ':.:bin:/opt/git/bin:/usr/bin' },
            ['git', './git', 'bin/git', '/usr/bin/git'],
        ))).toBe('/usr/bin/git');
    });

    test('Windows reads Path case-insensitively and never the working directory', () => {
        expect(resolve_git_executable(lookup(
            'win32',
            { Path: ';.;tools;\\rooted;"C:\\Program Files\\Git\\cmd"' },
            [
                'git.exe',
                '.\\git.exe',
                'tools\\git.exe',
                '\\rooted\\git.exe',
                'C:\\Program Files\\Git\\cmd\\git.exe',
            ],
        ))).toBe('C:\\Program Files\\Git\\cmd\\git.exe');
    });

    test('Windows only accepts extensions a shell-less spawn can start', () => {
        expect(resolve_git_executable(lookup(
            'win32',
            { PATH: 'C:\\a;C:\\b' },
            ['C:\\a\\git.cmd', 'C:\\a\\git.bat', 'C:\\a\\git', 'C:\\b\\git.exe'],
        ))).toBe('C:\\b\\git.exe');
    });

    test('no git on PATH resolves to nothing rather than a bare name', () => {
        expect(resolve_git_executable(lookup('linux', { PATH: '/usr/bin' }, []))).toBeUndefined();
        expect(resolve_git_executable(lookup('win32', {}, []))).toBeUndefined();
    });
});

describe('node_git_lfs_port', () => {
    const original_path = process.env.PATH;
    let directory: string | undefined;

    afterEach(() => {
        process.env.PATH = original_path;
        if (directory) fs.rmSync(directory, { recursive: true, force: true });
        directory = undefined;
    });

    test.skipIf(process.platform === 'win32')(
        'does not run a git planted next to the opened file',
        async () => {
            directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-git-plant-'));
            const marker = path.join(directory, 'planted-git-ran');
            const planted = path.join(directory, 'git');
            fs.writeFileSync(planted, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
            fs.chmodSync(planted, 0o755);
            const file = path.join(directory, 'data.csv');
            fs.writeFileSync(file, 'a\n');
            // An empty PATH entry means "the working directory" to a bare-name
            // lookup, which is the POSIX shape of Windows' cwd-first search.
            process.env.PATH = `:${original_path ?? ''}`;

            await node_git_lfs_port.pull({
                scheme: 'file',
                authority: '',
                path: file,
                query: '',
                fragment: '',
                fsPath: file,
            });

            expect(fs.existsSync(marker)).toBe(false);
        },
    );
});
