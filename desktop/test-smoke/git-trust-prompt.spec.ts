// Downloading Git LFS contents asks before git runs in the file's repository.
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { isolated_user_data, launch_app } from './smoke-helpers';

const VIEWER_URL_PREFIX = 'tv-app://viewer';

let app: ElectronApplication | undefined;
let user_data_dir = '';

test.beforeEach(() => {
    user_data_dir = isolated_user_data('table-viewer-git-trust-');
});

test.afterEach(async () => {
    await app?.close().catch(() => {});
    app = undefined;
    fs.rmSync(user_data_dir, { recursive: true, force: true });
});

test.skip(process.platform === 'win32', 'the git stub is a shell script');

test('declining the prompt runs no git; accepting runs it and is remembered', async () => {
    const repo = path.join(user_data_dir, 'repo');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    const file = path.join(repo, 'data.csv');
    fs.writeFileSync(file, [
        'version https://git-lfs.github.com/spec/v1',
        `oid sha256:${'a'.repeat(64)}`,
        'size 1234',
        '',
    ].join('\n'));

    // A git stub first on PATH that records each run and defers to the real one,
    // except that `git lfs` fails as a retryable network error, so the test does
    // not depend on Git LFS being installed.
    const real_git = execFileSync('sh', ['-c', 'command -v git']).toString().trim();
    const bin = path.join(user_data_dir, 'bin');
    fs.mkdirSync(bin);
    const runs = path.join(user_data_dir, 'git-runs.log');
    fs.writeFileSync(path.join(bin, 'git'), [
        '#!/bin/sh',
        `echo "$*" >> '${runs}'`,
        'if [ "$1" = lfs ]; then echo "batch request: connection refused" >&2; exit 2; fi',
        `exec '${real_git}' "$@"`,
        '',
    ].join('\n'));
    fs.chmodSync(path.join(bin, 'git'), 0o755);
    const git_runs = () => (fs.existsSync(runs) ? fs.readFileSync(runs, 'utf8').trim().split('\n') : []);

    app = await launch_app(user_data_dir, [file], { PATH: `${bin}:${process.env.PATH ?? ''}` });
    const viewer = (): Page | undefined =>
        app!.windows().find((candidate) => candidate.url().startsWith(VIEWER_URL_PREFIX));
    await expect.poll(viewer, { timeout: 30_000 }).toBeTruthy();
    const page = viewer()!;

    // Answer the prompt from main, recording what it said.
    const answer_prompt_with = (response: number) => app!.evaluate(({ dialog }, choice) => {
        const main = globalThis as typeof globalThis & { __tvPrompts?: string[] };
        main.__tvPrompts ??= [];
        dialog.showMessageBox = (async (...args: unknown[]) => {
            const options = args[args.length - 1] as Electron.MessageBoxOptions;
            main.__tvPrompts!.push(`${options.message} | ${options.detail ?? ''}`);
            return { response: choice, checkboxChecked: false };
        }) as typeof dialog.showMessageBox;
    }, response);
    const prompts = () => app!.evaluate(() =>
        (globalThis as typeof globalThis & { __tvPrompts?: string[] }).__tvPrompts ?? []);

    await answer_prompt_with(1);
    await page.getByRole('button', { name: 'Download contents' }).click();
    await expect(page.locator('.lfs-banner')).toContainText('chose not to trust this folder');
    expect(await prompts()).toEqual([expect.stringContaining(`runs Git in ${fs.realpathSync(repo)}`)]);
    expect(git_runs()).toEqual([]);

    await answer_prompt_with(0);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect.poll(() => git_runs()[0], { timeout: 30_000 }).toBe('rev-parse --show-toplevel');
    expect(await prompts()).toHaveLength(2);

    // The download fails (there is no LFS remote); trying again runs git
    // without asking, because this folder is now trusted.
    const toplevel_runs = () => git_runs().filter((run) => run === 'rev-parse --show-toplevel').length;
    await expect(page.locator('.lfs-banner')).not.toContainText('chose not to trust this folder', { timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible({ timeout: 30_000 });
    expect(toplevel_runs()).toBe(1);
    await answer_prompt_with(1);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect.poll(toplevel_runs, { timeout: 30_000 }).toBe(2);
    expect(await prompts()).toHaveLength(2);
});
