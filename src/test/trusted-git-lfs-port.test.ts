import * as path from 'node:path';
import { describe, expect, test } from 'vitest';
import type { GitLfsPort } from '../host-ports';
import type { ResourceUriLike } from '../resource-identity';
import { create_trusted_git_lfs_port } from '../trusted-git-lfs-port';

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
        }, new Set(), resolve_link);

        expect(await port.pull(resource(file))).toMatchObject({ type: 'failed', reason: 'failed' });
        expect(await port.smudge(resource(file), pointer)).toMatchObject({ type: 'failed', reason: 'failed' });
        expect(calls).toEqual([]);
        expect(asked).toEqual([real_dir, real_dir]);
    });

    test('asks once per real directory and runs git there', async () => {
        const calls: string[] = [];
        const asked: string[] = [];
        const trusted = new Set<string>();
        const confirm = async (directory: string) => {
            asked.push(directory);
            return true;
        };
        const port = create_trusted_git_lfs_port(recording_inner(calls), confirm, trusted, resolve_link);

        await port.pull(resource(file));
        await port.smudge(resource(file), pointer);
        // The same folder reached under its real name, from another window's port.
        const other_window = create_trusted_git_lfs_port(recording_inner(calls), confirm, trusted, resolve_link);
        await other_window.pull(resource(path.join(real_dir, 'other.csv')));
        // A different folder is asked about.
        await port.pull(resource(path.resolve('/work/elsewhere/table.csv')));

        expect(asked).toEqual([real_dir, path.resolve('/work/elsewhere')]);
        const real_file = path.join(real_dir, 'table.csv');
        expect(calls).toEqual([
            `pull ${real_file}`,
            `smudge ${real_file}`,
            `pull ${path.join(real_dir, 'other.csv')}`,
            `pull ${path.resolve('/work/elsewhere/table.csv')}`,
        ]);
    });

    test('a directory that cannot be resolved, or a failed prompt, runs no git', async () => {
        const calls: string[] = [];
        const unresolvable = create_trusted_git_lfs_port(recording_inner(calls), async () => true, new Set(), () => undefined);
        expect(await unresolvable.pull(resource(file))).toMatchObject({ type: 'failed' });
        const throwing = create_trusted_git_lfs_port(recording_inner(calls), async () => {
            throw new Error('window closed');
        }, new Set(), resolve_link);
        expect(await throwing.pull(resource(file))).toMatchObject({ type: 'failed' });
        expect(calls).toEqual([]);
    });

    test('concurrent requests for one directory share one prompt, and a refusal is asked again later', async () => {
        const calls: string[] = [];
        const answers: ((allowed: boolean) => void)[] = [];
        const port = create_trusted_git_lfs_port(recording_inner(calls), () => new Promise<boolean>((resolve) => {
            answers.push(resolve);
        }), new Set(), resolve_link);

        const first = port.pull(resource(file));
        const second = port.smudge(resource(file), pointer);
        await Promise.resolve();
        expect(answers).toHaveLength(1);
        answers[0]!(false);
        expect(await first).toMatchObject({ type: 'failed' });
        expect(await second).toMatchObject({ type: 'failed' });
        expect(calls).toEqual([]);

        const retry = port.pull(resource(file));
        await Promise.resolve();
        expect(answers).toHaveLength(2);
        answers[1]!(true);
        expect(await retry).toEqual({ type: 'resolved' });
    });
});
