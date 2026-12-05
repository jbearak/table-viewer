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
    test('walks up to the nearest .git without running git', () => {
        const exists = (candidate: string) => candidate === path.join(repo, '.git');
        expect(repository_root_for_prompt(path.dirname(file), exists)).toBe(repo);
    });

    test('falls back to the directory itself outside any repository', () => {
        expect(repository_root_for_prompt(path.dirname(file), () => false)).toBe(path.dirname(file));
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
