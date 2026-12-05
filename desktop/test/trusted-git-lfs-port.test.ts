import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, test } from 'vitest';
import type { GitLfsPort } from '../../src/host-ports';
import {
    create_git_trust_gate,
    create_trusted_git_lfs_port,
    trust_key_for_directory,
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

describe('trust_key_for_directory', () => {
    test('is the real directory, so a symlink cannot borrow another folder\'s trust', () => {
        const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tv-trust-')));
        try {
            const real = path.join(base, 'real');
            fs.mkdirSync(real);
            fs.symlinkSync(real, path.join(base, 'link'));
            expect(trust_key_for_directory(path.join(base, 'link'))).toBe(real);
        } finally {
            fs.rmSync(base, { recursive: true, force: true });
        }
    });
});

describe('create_trusted_git_lfs_port', () => {
    const key_of = () => repo;

    test('declining runs no git and leaves a retryable failure', async () => {
        const calls: string[] = [];
        const asked: string[] = [];
        const port = create_trusted_git_lfs_port(
            recording_inner(calls),
            create_git_trust_gate(key_of),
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
        const gate = create_git_trust_gate(key_of);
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
            create_git_trust_gate(key_of),
            async () => { throw new Error('window closed'); },
        );
        expect(await port.pull(resource(file))).toMatchObject({ type: 'failed' });
        expect(calls).toEqual([]);
    });
});
