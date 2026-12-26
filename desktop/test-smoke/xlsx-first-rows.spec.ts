// A large .xlsx shows its first rows while a worker reads the rest. They can be
// scrolled, selected and copied, but not changed; a sort, a filter and a search
// wait for the workbook; and nothing moves when it arrives.
//
// The worker for the workbook is held, so each check happens before it reads
// the workbook, however fast that is. No native menu is used and nothing
// depends on the window holding OS focus.
import * as fs from 'fs';
import * as path from 'path';
import { test, expect } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { isolated_user_data, launch_app } from './smoke-helpers';
import { cell_point, choose, install_dialog_capture, open_column_menu, open_row_menu, take_dialogs } from './structure-helpers';
import { build_fixture_xlsx } from '../../src/test/helpers/xlsx-structure-fixture';

const GRID_CANVAS = '[data-testid="data-grid-canvas"]';
const VIEWER_URL_PREFIX = 'tv-app://viewer';
const ROWS = 40_000;
const STATUS = '.first-rows-status';

let app: ElectronApplication;
let root: string;
let file: string;

const note = (r: number) => `a longer note, number ${r}, so that the sheet is large`;

function workbook(name = 'n'): Uint8Array {
    const rows = Array.from({ length: ROWS }, (_, index) => {
        const r = index + 1;
        return `<row r="${r}"><c r="A${r}" t="inlineStr"><is><t>${name}${r}</t></is></c><c r="B${r}"><v>${r * 7 % 1000}</v></c>`
            + `<c r="C${r}" t="inlineStr"><is><t>${note(r)}</t></is></c></row>`;
    }).join('');
    return build_fixture_xlsx({ sheets: [
        { name: 'Large', body: `<dimension ref="A1:C${ROWS}"/><sheetData>${rows}</sheetData>` },
        { name: 'Other', body: '<dimension ref="A1:A2"/><sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="2"><c r="A2"><v>42</v></c></row></sheetData>' },
    ] });
}

/** Hold every worker that would read a whole workbook; the ones for first rows run. */
async function hold_workers(): Promise<void> {
    await app.evaluate(() => {
        const g = globalThis as unknown as { __held: (() => void)[]; __hold: boolean; __live: number };
        const worker_threads = process.mainModule!.require('node:worker_threads') as typeof import('node:worker_threads');
        const Original = worker_threads.Worker;
        Object.assign(g, { __held: [], __hold: true, __live: 0 });
        worker_threads.Worker = class extends Original {
            constructor(...args: ConstructorParameters<typeof Original>) {
                super(...args);
                g.__live += 1;
            }
            override postMessage(message: unknown, ...rest: never[]): void {
                const send = () => super.postMessage(message, ...rest);
                if ('structure' in (message as object) && g.__hold) g.__held.push(send);
                else send();
            }
            override terminate(): Promise<number> {
                g.__live -= 1;
                return super.terminate();
            }
        } as typeof Original;
    });
}

const release = () => app.evaluate(() => {
    const g = globalThis as unknown as { __held: (() => void)[]; __hold: boolean };
    g.__hold = false;
    for (const send of g.__held.splice(0)) send();
});

const viewers = () => app.windows().filter((page) => page.url().startsWith(VIEWER_URL_PREFIX));
const cell = (page: Page, column: number, row: number) => page.locator(`#glide-cell-${column + 1}-${row}`);

function open_file(): Promise<void> {
    return app.evaluate(({ app: electron_app }, target) => {
        setImmediate(() => electron_app.emit('second-instance', {}, ['electron', 'main.js', target], '/', undefined));
    }, file);
}

async function close_large(page: Page): Promise<void> {
    const closed = page.waitForEvent('close');
    await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows().find((window) => window.getTitle().includes('large'))!.close();
    });
    await closed;
}

async function open_held(): Promise<Page> {
    const known = new Set(viewers());
    await open_file();
    await expect.poll(() => viewers().find((page) => !known.has(page)), { timeout: 30_000 }).toBeTruthy();
    const page = viewers().find((candidate) => !known.has(candidate))!;
    await page.locator(GRID_CANVAS).first().waitFor({ state: 'visible' });
    await expect(cell(page, 0, 0)).toHaveText('n1');
    await expect(page.locator(STATUS)).toBeVisible();
    return page;
}

async function whole(page: Page): Promise<void> {
    await release();
    await expect(page.locator(STATUS)).toHaveCount(0, { timeout: 30_000 });
}

async function copy_sheet(page: Page): Promise<void> {
    await app.evaluate(({ clipboard }) => clipboard.writeText('nothing yet'));
    await page.locator('.sheet-tab', { hasText: 'Large' }).click({ button: 'right' });
    await choose(page.locator('[role="menu"]').first(), 'Copy sheet');
}

/** The sheet as it was copied, against what `workbook` wrote. */
async function expect_every_cell_of_the_file(): Promise<void> {
    const copied = () => app.evaluate(({ clipboard }) => clipboard.readText());
    await expect.poll(async () => (await copied()).split('\n').length, { timeout: 30_000 }).toBeGreaterThanOrEqual(ROWS);
    // Under the names of the columns.
    const cells = (await copied()).trimEnd().split(/\r?\n/).slice(-ROWS);
    expect(cells.filter((line, index) => line !== `n${index + 1}\t${(index + 1) * 7 % 1000}\t${note(index + 1)}`)).toEqual([]);
}

async function click_cell(page: Page, column: number, row: number): Promise<void> {
    const point = await cell_point(page, column, row);
    await page.mouse.click(point.x, point.y);
    await expect(cell(page, column, row)).toHaveAttribute('aria-selected', 'true');
}

test.beforeEach(async () => {
    root = isolated_user_data('tv-xlsx-first-rows-');
    file = path.join(root, 'large.xlsx');
    fs.writeFileSync(file, workbook());
    const small = path.join(root, 'small.csv');
    fs.writeFileSync(small, 'a\n1\n');
    app = await launch_app(path.join(root, 'state'), [small]);
    await expect.poll(() => viewers().length, { timeout: 30_000 }).toBe(1);
    await hold_workers();
});

test.afterEach(async () => {
    await app?.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
});

test('the selection, the scroll position and the pixels stay as the workbook arrives', async () => {
    const page = await open_held();
    await page.locator('.dvn-scroller').evaluate((element) => { element.scrollTop = 24 * 60; });
    await expect(cell(page, 0, 70)).toHaveText('n71');
    const point = await cell_point(page, 1, 4);
    await page.mouse.click(point.x, point.y);
    const selected = page.locator('[id^="glide-cell-2-"][aria-selected="true"]');
    await expect(selected).toHaveCount(1);
    const chosen = await selected.getAttribute('id');
    // Every frame until the workbook is here, the cells of the visible rows. A
    // GPU smooths the edges of text a little differently each time it draws
    // it, so only a change one can see counts.
    interface Watch { __frames: { seen: number; changed: number; remounted: boolean }; __watch: boolean }
    await page.evaluate((canvas_selector) => {
        const g = window as unknown as Watch;
        g.__frames = { seen: 0, changed: 0, remounted: false };
        g.__watch = true;
        const canvas = document.querySelector<HTMLCanvasElement>(canvas_selector)!;
        let first: Uint8ClampedArray | undefined;
        const sample = () => {
            const drawn = document.querySelector<HTMLCanvasElement>(canvas_selector);
            const pixels = drawn?.getContext('2d')?.getImageData(40, 40, 300, 240).data ?? new Uint8ClampedArray();
            first ??= pixels;
            let changed = 0;
            for (let at = 0; at < first.length; at += 1) if (Math.abs(first[at]! - (pixels[at] ?? 0)) > 96) changed += 1;
            g.__frames.seen += 1;
            g.__frames.changed = Math.max(g.__frames.changed, changed);
            g.__frames.remounted ||= drawn !== canvas;
            if (g.__watch) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
    }, GRID_CANVAS);
    await expect.poll(() => page.evaluate(() => (window as unknown as Watch).__frames.seen)).toBeGreaterThan(0);
    await whole(page);
    const frames = await page.evaluate(() => {
        const g = window as unknown as Watch;
        g.__watch = false;
        return g.__frames;
    });
    expect(frames).toMatchObject({ remounted: false });
    expect(frames.changed, 'color values that changed in the worst frame').toBeLessThan(40);
    await expect(page.locator(`#${chosen}`)).toHaveAttribute('aria-selected', 'true');
    expect(await page.locator('.dvn-scroller').evaluate((element) => element.scrollTop)).toBe(24 * 60);
});

test('rows past the first ones fill in when the workbook arrives', async () => {
    const page = await open_held();
    await page.locator('.dvn-scroller').evaluate((element) => { element.scrollTop = 24 * 20_000; });
    const far = page.locator('[id^="glide-cell-1-"]').first();
    await expect.poll(async () => Number((await far.getAttribute('id'))?.split('-').at(-1))).toBeGreaterThan(19_000);
    await expect(far).toHaveText('');
    await whole(page);
    await expect.poll(async () => {
        const row = Number((await far.getAttribute('id'))!.split('-').at(-1));
        return (await far.textContent()) === `n${row + 1}`;
    }).toBe(true);
});

test('nothing typed, pasted, cut or deleted meanwhile is kept, in any cell', async () => {
    const page = await open_held();
    await install_dialog_capture(app);
    await app.evaluate(({ clipboard }) => clipboard.writeText('pasted\tpasted\npasted\tpasted'));
    await expect(page.locator(STATUS)).toContainText('Editing is disabled until all rows are loaded.');
    await expect(cell(page, 0, 0)).toHaveAttribute('aria-readonly', 'true');
    await click_cell(page, 0, 0);
    await page.keyboard.type('a');
    await click_cell(page, 2, 0);
    await page.keyboard.type('bc', { delay: 10 });
    await page.keyboard.press('Enter');
    await page.keyboard.type('typed', { delay: 10 });
    await click_cell(page, 1, 3);
    await page.keyboard.press('Delete');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('ControlOrMeta+V');
    await page.keyboard.press('ControlOrMeta+X');
    const point = await cell_point(page, 0, 5);
    await page.mouse.dblclick(point.x, point.y);
    await page.keyboard.type('double', { delay: 10 });
    await page.keyboard.press('Tab');
    await whole(page);

    await copy_sheet(page);
    await expect_every_cell_of_the_file();
    await expect(page.locator('.cell-editor-input')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(await take_dialogs(app)).toEqual([]);

    // And now it takes an edit.
    await expect(cell(page, 0, 2)).toHaveAttribute('aria-readonly', 'false');
    await click_cell(page, 0, 2);
    await page.keyboard.type('typed', { delay: 10 });
    await page.keyboard.press('Enter');
    await expect(cell(page, 0, 2)).toHaveText('typed');
});

async function sort_column(page: Page, column: number, item: string): Promise<void> {
    const menu = await open_column_menu(page, column);
    await menu.getByRole('menuitemcheckbox', { name: item }).click();
    await expect(menu).toHaveCount(0);
}

test('a sort chosen early sorts the whole sheet', async () => {
    const page = await open_held();
    await sort_column(page, 0, 'Sort descending');
    await whole(page);
    await expect(cell(page, 0, 0)).toHaveText(`n${ROWS}`, { timeout: 30_000 });
});

test('of two sorts chosen early the newer is installed', async () => {
    const page = await open_held();
    await sort_column(page, 0, 'Sort descending');
    await sort_column(page, 1, 'Sort ascending');
    await whole(page);
    // Column B holds 7 times the row, modulo 1000.
    await expect(cell(page, 0, 0)).toHaveText('n1000', { timeout: 30_000 });
    await expect(cell(page, 0, 1)).toHaveText('n2000');
});

test('a row hidden early is hidden', async () => {
    const page = await open_held();
    await choose(await open_row_menu(page, 2), 'Hide row');
    await whole(page);
    await expect(cell(page, 0, 2)).toHaveText('n4', { timeout: 30_000 });
});

test('Find looks through the whole sheet', async () => {
    const page = await open_held();
    await click_cell(page, 0, 0);
    await page.keyboard.press('ControlOrMeta+F');
    await page.locator('input[aria-label="Find"]').fill(`n${ROWS - 5}`);
    await whole(page);
    await expect(cell(page, 0, ROWS - 6)).toHaveAttribute('aria-selected', 'true', { timeout: 30_000 });
});

test('Copy takes rows that are here at once, and Copy sheet waits for the others', async () => {
    const page = await open_held();
    await click_cell(page, 0, 2);
    await page.keyboard.press('ControlOrMeta+C');
    await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('n3');
    await copy_sheet(page);
    await whole(page);
    await expect_every_cell_of_the_file();
});

test('another worksheet says it is loading, stays chosen, and shows its rows', async () => {
    const page = await open_held();
    await page.locator('.sheet-tab', { hasText: 'Other' }).click();
    await expect(page.locator('.sheet-pane .loading')).toHaveText('Loading...');
    await expect(page.locator(GRID_CANVAS)).toHaveCount(0);
    await whole(page);
    await expect(page.locator('.sheet-tab.active')).toHaveText('Other');
    await expect(cell(page, 0, 1)).toHaveText('42');
    // Stored only now that there is a workbook, and stored.
    await close_large(page);
    const known = new Set(viewers());
    await open_file();
    await expect.poll(() => viewers().find((candidate) => !known.has(candidate)), { timeout: 30_000 }).toBeTruthy();
    const again = viewers().find((candidate) => !known.has(candidate))!;
    await expect(again.locator('.sheet-tab.active')).toHaveText('Other', { timeout: 30_000 });
});

test('a window that reloads meanwhile shows the first rows again', async () => {
    const page = await open_held();
    await page.reload();
    await expect(cell(page, 0, 0)).toHaveText('n1', { timeout: 30_000 });
    await expect(page.locator(STATUS)).toBeVisible();
    await sort_column(page, 0, 'Sort descending');
    await whole(page);
    await expect(cell(page, 0, 0)).toHaveText(`n${ROWS}`, { timeout: 30_000 });
});

test('closing the window asks nothing, and stops the worker', async () => {
    const page = await open_held();
    await install_dialog_capture(app);
    await click_cell(page, 0, 0);
    await page.keyboard.type('typed', { delay: 10 });
    await close_large(page);
    await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __live: number }).__live)).toBe(0);
    expect(await take_dialogs(app)).toEqual([]);
});

test('a file deleted meanwhile is an error, not half a workbook', async () => {
    const page = await open_held();
    await install_dialog_capture(app);
    const closed = page.waitForEvent('close');
    fs.rmSync(file);
    await release();
    await closed;
    expect((await take_dialogs(app)).map((dialog) => dialog.message).join()).not.toBe('');
});

test('a file replaced meanwhile shows the new one', async () => {
    const page = await open_held();
    fs.writeFileSync(file, workbook('new'));
    await whole(page);
    await expect(cell(page, 0, 0)).toHaveText('new1', { timeout: 30_000 });
});
