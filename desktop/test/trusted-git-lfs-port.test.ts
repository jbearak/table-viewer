import * as path from 'node:path';
import { describe, expect, test } from 'vitest';
import type { GitLfsPort } from '../../src/host-ports';
import {
    create_git_trust_gate,
    create_trusted_git_lfs_port,
    repository_root_for_prompt,
} from '../main/trusted-git-lfs-port';

const repo = path.resolve('/work/repo');
const file = path.join(repo, 'data', 'table.csv');
const resource = (fsPath: string) => ({
    scheme: 'file', authority: '', path: fsPath, query: '', fragment: '', fsPath,
});
const pointer = { oid: 'a'.repeat(64), size: 10 };

function recording_inner(calls: string[]): GitLfsPort {
    return {
        async pull() {
            calls.push('pull');
            return { type: 'resolved' };
        },
        async smudge() {
            calls.push('smudge');
            return { type: 'resolved', content: new Uint8Array(0) };
        },
    };
}

describe('repository_root_for_prompt', () => {
    const same = (candidate: string) => candidate;
    const tree = (entries: Record<string, 'file' | 'directory'>) =>
        (candidate: string) => entries[candidate];
    const dot_git = path.join(repo, '.git');
    const valid_repo = {
        [dot_git]: 'directory' as const,
        [path.join(dot_git, 'HEAD')]: 'file' as const,
        [path.join(dot_git, 'objects')]: 'directory' as const,
        [path.join(dot_git, 'refs')]: 'directory' as const,
    };

    test('walks up to the nearest repository without running git', () => {
        expect(repository_root_for_prompt(path.dirname(file), tree(valid_repo), same)).toBe(repo);
    });

    test('a .git file (worktree or submodule) marks a repository', () => {
        const sub = path.join(repo, 'data');
        expect(repository_root_for_prompt(sub, tree({ [path.join(sub, '.git')]: 'file' }), same)).toBe(sub);
    });

    test('an empty decoy .git directory does not hide the repository git would use', () => {
        const sub = path.join(repo, 'data');
        const decoy = { ...valid_repo, [path.join(sub, '.git')]: 'directory' as const };
        expect(repository_root_for_prompt(sub, tree(decoy), same)).toBe(repo);
    });

    test('walks from the real path, as git does', () => {
        const link = path.resolve('/elsewhere/link');
        const real = (candidate: string) => (candidate === link ? path.dirname(file) : candidate);
        expect(repository_root_for_prompt(link, tree(valid_repo), real)).toBe(repo);
    });

    test('falls back to the real directory itself outside any repository', () => {
        expect(repository_root_for_prompt(path.dirname(file), () => undefined, same)).toBe(path.dirname(file));
    });
});

describe('create_trusted_git_lfs_port', () => {
    const root_of = () => repo;

    test('declining runs no git and leaves a retryable failure', async () => {
        const calls: string[] = [];
        const asked: string[] = [];
        const port = create_trusted_git_lfs_port(
            recording_inner(calls),
            create_git_trust_gate(root_of),
            async (repository) => {
                asked.push(repository);
                return false;
            },
        );

        expect(await port.pull(resource(file))).toMatchObject({ type: 'failed', reason: 'failed' });
        expect(await port.smudge(resource(file), pointer)).toMatchObject({ type: 'failed', reason: 'failed' });
        expect(calls).toEqual([]);
        expect(asked).toEqual([repo, repo]);
    });

    test('one prompt covers concurrent requests and later windows for the same repository', async () => {
        const calls: string[] = [];
        let prompts = 0;
        let answer!: (allowed: boolean) => void;
        const gate = create_git_trust_gate(root_of);
        const confirm = () => {
            prompts += 1;
            return new Promise<boolean>((resolve) => { answer = resolve; });
        };
        const first = create_trusted_git_lfs_port(recording_inner(calls), gate, confirm);
        const both = Promise.all([first.pull(resource(file)), first.smudge(resource(file), pointer)]);
        answer(true);
        await both;

        const second_window = create_trusted_git_lfs_port(recording_inner(calls), gate, async () => {
            throw new Error('must not ask again');
        });
        await second_window.pull(resource(file));

        expect(prompts).toBe(1);
        expect(calls).toEqual(['pull', 'smudge', 'pull']);
    });

    test('a failed prompt counts as declining', async () => {
        const calls: string[] = [];
        const port = create_trusted_git_lfs_port(
            recording_inner(calls),
            create_git_trust_gate(root_of),
            async () => { throw new Error('window closed'); },
        );
        expect(await port.pull(resource(file))).toMatchObject({ type: 'failed' });
        expect(calls).toEqual([]);
    });
});
