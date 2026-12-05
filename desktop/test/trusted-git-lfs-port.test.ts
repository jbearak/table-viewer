import * as path from 'node:path';
import { describe, expect, test } from 'vitest';
import type { GitLfsPort } from '../../src/host-ports';
import type { ResourceUriLike } from '../../src/resource-identity';
import { create_trusted_git_lfs_port } from '../main/trusted-git-lfs-port';

const link_dir = path.resolve('/work/link');
const real_dir = path.resolve('/work/real');
const file = path.join(link_dir, 'table.csv');
const resource = (fsPath: string): ResourceUriLike => ({
    scheme: 'file', authority: '', path: fsPath, query: '', fragment: '', fsPath,
});
const pointer = { oid: 'a'.repeat(64), size: 10 };
const resolve_link = (directory: string) => (directory === link_dir ? real_dir : directory);

function recording_inner(calls: string[]): GitLfsPort {
    return {
        async pull(target) {
            calls.push(`pull ${target.fsPath}`);
            return { type: 'resolved' };
        },
        async smudge(target) {
            calls.push(`smudge ${target.fsPath}`);
            return { type: 'resolved', content: new Uint8Array(0) };
        },
    };
}

describe('create_trusted_git_lfs_port', () => {
    test('declining runs no git and leaves a retryable failure', async () => {
        const calls: string[] = [];
        const asked: string[] = [];
        const port = create_trusted_git_lfs_port(recording_inner(calls), async (directory) => {
            asked.push(directory);
            return false;
        }, resolve_link);

        expect(await port.pull(resource(file))).toMatchObject({ type: 'failed', reason: 'failed' });
        expect(await port.smudge(resource(file), pointer)).toMatchObject({ type: 'failed', reason: 'failed' });
        expect(calls).toEqual([]);
        expect(asked).toEqual([real_dir, real_dir]);
    });

    test('asks again for every operation and runs git in the approved real directory', async () => {
        const calls: string[] = [];
        let prompts = 0;
        const port = create_trusted_git_lfs_port(recording_inner(calls), async () => {
            prompts += 1;
            return true;
        }, resolve_link);

        await port.pull(resource(file));
        await port.smudge(resource(file), pointer);

        expect(prompts).toBe(2);
        const real_file = path.join(real_dir, 'table.csv');
        expect(calls).toEqual([`pull ${real_file}`, `smudge ${real_file}`]);
    });

    test('a directory that cannot be resolved, or a failed prompt, runs no git', async () => {
        const calls: string[] = [];
        const unresolvable = create_trusted_git_lfs_port(recording_inner(calls), async () => true, () => undefined);
        expect(await unresolvable.pull(resource(file))).toMatchObject({ type: 'failed' });
        const throwing = create_trusted_git_lfs_port(recording_inner(calls), async () => {
            throw new Error('window closed');
        }, resolve_link);
        expect(await throwing.pull(resource(file))).toMatchObject({ type: 'failed' });
        expect(calls).toEqual([]);
    });
});
