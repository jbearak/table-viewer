// The viewer renderer is sandboxed and cannot navigate away or open windows.
import * as fs from 'fs';
import * as path from 'path';
import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { isolated_user_data, launch_app } from './smoke-helpers';

const GRID_CANVAS = '[data-testid="data-grid-canvas"]';
const VIEWER_URL_PREFIX = 'tv-app://viewer';

let app: ElectronApplication | undefined;
let user_data_dir = '';

test.beforeEach(() => {
    user_data_dir = isolated_user_data('table-viewer-navigation-');
});

test.afterEach(async () => {
    await app?.close().catch(() => {});
    app = undefined;
    fs.rmSync(user_data_dir, { recursive: true, force: true });
});

test('a viewer window stays on its page and opens no other window', async () => {
    const file = path.join(user_data_dir, 'guard.csv');
    fs.writeFileSync(file, 'name\na\n');
    app = await launch_app(user_data_dir, [file]);
    const viewer = (): Page | undefined =>
        app!.windows().find((candidate) => candidate.url().startsWith(VIEWER_URL_PREFIX));
    await expect.poll(viewer, { timeout: 30_000 }).toBeTruthy();
    const page = viewer()!;
    await page.locator(GRID_CANVAS).first().waitFor({ state: 'visible' });
    const viewer_url = page.url();

    // Sandboxed, and it still rendered the grid above.
    // getLastWebPreferences exists at runtime but is missing from Electron's types.
    const sandboxed = await app.evaluate(({ webContents }, url) => {
        const contents = webContents.getAllWebContents().find((candidate) => candidate.getURL() === url) as
            | { getLastWebPreferences(): { sandbox?: boolean } | null }
            | undefined;
        return contents?.getLastWebPreferences()?.sandbox;
    }, viewer_url);
    expect(sandboxed).toBe(true);

    // Record each navigation attempt main sees, so the check below waits for
    // the attempt to have happened rather than for a fixed delay.
    await app.evaluate(({ webContents }, url) => {
        const contents = webContents.getAllWebContents().find((candidate) => candidate.getURL() === url)!;
        const seen: string[] = [];
        (globalThis as typeof globalThis & { __tvNavigations?: string[] }).__tvNavigations = seen;
        contents.on('will-navigate', (_event, target) => seen.push(target));
    }, viewer_url);

    const opened = await page.evaluate(() => window.open('https://example.com/popup') === null);
    expect(opened).toBe(true);
    await page.evaluate(() => {
        window.location.href = 'https://example.com/elsewhere';
    });
    await expect.poll(() => app!.evaluate(() =>
        (globalThis as typeof globalThis & { __tvNavigations?: string[] }).__tvNavigations ?? []),
    { timeout: 15_000 }).toContain('https://example.com/elsewhere');

    // Asked of main and of the live document, not through a locator: Playwright
    // saw the navigation start and would wait for it to finish, which it never
    // does once main cancels it.
    const still_on_viewer = await app.evaluate(({ webContents }, url) =>
        webContents.getAllWebContents().some((contents) => contents.getURL() === url), viewer_url);
    expect(still_on_viewer).toBe(true);
    expect(await page.evaluate((selector) => document.querySelector(selector) !== null, GRID_CANVAS)).toBe(true);
    expect(app.windows().filter((candidate) => candidate.url().startsWith('https:'))).toEqual([]);
});
