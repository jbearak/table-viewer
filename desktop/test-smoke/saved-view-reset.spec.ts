import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, type ElectronApplication } from '@playwright/test';
import { canonical_file_key } from '../../src/resource-identity';
import { open_desktop_state_database } from '../main/desktop-state-database';
import { isolated_user_data, launch_app, repo_dir, state_database_path } from './smoke-helpers';

test('launches with a damaged saved view and opens the CSV after Reset and Open', async () => {
    const directory = isolated_user_data('tv-reset-view-');
    const file = path.join(directory, 'table.csv');
    let app: ElectronApplication | undefined;
    try {
        fs.copyFileSync(path.join(repo_dir, 'src', 'test', 'fixtures', 'basic.csv'), file);
        const seed = await open_desktop_state_database(directory, 'smoke', () => 100);
        if (seed.type !== 'opened') throw new Error('Could not seed the desktop database.');
        try {
            await seed.opened.store.compare_and_set(canonical_file_key(file), 0, {});
        } finally { await seed.opened.close(); }
        const db = new DatabaseSync(state_database_path(directory));
        try {
            db.prepare('UPDATE entries SET state_json = ?').run('{"columnWidths":"oops"}');
        } finally { db.close(); }

        app = await launch_app(directory);
        await open_with_prompts(app, file, 'Alice');
        expect(await prompts(app)).toEqual(["Table Viewer can't read this file's saved view."]);
    } finally {
        await app?.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('opens another draft and leaves unreadable edits in Stored File State', async () => {
    const directory = isolated_user_data('tv-damaged-edits-');
    const healthy = path.join(directory, 'healthy.csv');
    const broken = path.join(directory, 'broken.csv');
    let app: ElectronApplication | undefined;
    try {
        const seed = await open_desktop_state_database(directory, 'smoke', () => 100);
        if (seed.type !== 'opened') throw new Error('Could not seed the desktop database.');
        try {
            for (const file of [healthy, broken]) {
                fs.copyFileSync(path.join(repo_dir, 'src', 'test', 'fixtures', 'basic.csv'), file);
                await seed.opened.store.compare_and_set(canonical_file_key(file), 0, {
                    pendingEdits: [{ cells: { '0:0': { value: 'Alicia', base: 'Alice' } } }],
                });
            }
        } finally { await seed.opened.close(); }
        const db = new DatabaseSync(state_database_path(directory));
        try {
            const key = canonical_file_key(broken);
            db.prepare("UPDATE entries SET state_json = json_set(state_json, '$.activeSheetIndex', 'oops') WHERE path = ?").run(key);
            const row = () => db.prepare('SELECT * FROM entries WHERE path = ?').get(key);
            const before = row();
            expect(before?.has_pending_edits).toBe(1);

            app = await launch_app(directory);
            await open_with_prompts(app, healthy, 'Alicia');
            await app.evaluate(({ app }, target) => {
                app.emit('open-file', { preventDefault() {} }, target);
            }, broken);
            await expect.poll(() => prompts(app!), { timeout: 30_000 }).toEqual([
                expect.stringMatching(/can't read the unsaved edits.*Stored File State….*deletes the edits for good/),
            ]);
            expect(row()).toEqual(before);
        } finally { db.close(); }
    } finally {
        await app?.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

function prompts(app: ElectronApplication) {
    return app.evaluate(() => (globalThis as typeof globalThis & { __savedViewPrompts: string[] }).__savedViewPrompts);
}

async function open_with_prompts(app: ElectronApplication, file: string, expected: string) {
    await expect.poll(() => app.windows().some(page => page.url().endsWith('welcome.html')),
        { timeout: 30_000 }).toBe(true);
    await app.evaluate(({ app, dialog }, target) => {
        const prompts: string[] = [];
        Object.assign(globalThis, { __savedViewPrompts: prompts });
        dialog.showMessageBox = (async (...args: unknown[]) => {
            const options = args.at(-1) as Electron.MessageBoxOptions;
            prompts.push(options.message);
            return { response: options.buttons?.indexOf('Reset and Open') ?? -1, checkboxChecked: false };
        }) as typeof dialog.showMessageBox;
        app.emit('open-file', { preventDefault() {} }, target);
    }, file);
    const viewer = () => app.windows().find(page => page.url().startsWith('tv-app://viewer'));
    await expect.poll(viewer, { timeout: 30_000 }).toBeTruthy();
    await expect(viewer()!.locator('#glide-cell-1-0')).toHaveText(expected);
}
