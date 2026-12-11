// Redo of an added row after its Undo was saved, in the desktop app.
//
// Compose a row and save, Undo and save (the row leaves the file), then Redo:
// the row comes back as an unsaved change, and Save writes it again. The
// restoration crosses both processes. The window's history names the format
// the restored row uses, and the host reserves that format for it, so the
// replay that follows has to name the same template on both sides. Before, the
// host named it by a digest of the format and the window by the row's history
// ID, so every such Redo was refused as "the workbook changed".
//
// No assertion needs the window focused: undo and redo arrive as the Edit menu
// sends them to the window. Every wait polls what the window shows.
import * as fs from 'fs';
import * as path from 'path';
import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { build_fixture_xlsx, cell, row } from '../../src/test/helpers/xlsx-structure-fixture';
import { isolated_user_data, read_workbook } from './smoke-helpers';
import {
    exit_app,
    grid_rows,
    install_applied_snapshot_capture,
    install_dialog_capture,
    install_history_menu_capture,
    launch_structural_viewer,
    save_and_reread,
    save_button,
    take_dialogs,
    wait_for_grid,
} from './structure-helpers';
import type { HistoryMenuState } from '../main/history-menu-model';

let test_root: string;
let app: ElectronApplication | undefined;

test.beforeEach(() => {
    test_root = isolated_user_data('tv-redo-saved-row-removal-');
});

test.afterEach(async () => {
    if (app) await exit_app(app);
    app = undefined;
    fs.rmSync(test_root, { recursive: true, force: true });
});

const ROWS: readonly (readonly (string | number)[])[] = [
    ['Name', 'Age', 'City'],
    ['Alice', 30, 'New York'],
    ['Bob', 25, 'London'],
];
const NATURAL = ['|Alice|30|New York', '|Bob|25|London'];
const RESTORED = [...NATURAL, '|Example||'];

/** The grid's rows without their accessible labels (a pending row has one). */
async function grid_cells(page: Page): Promise<string[]> {
    return (await grid_rows(page)).map((text) => text.slice(text.indexOf('|')));
}

const fixture = (kind: 'csv' | 'xlsx'): string | Buffer => kind === 'csv'
    ? `${ROWS.map((cells) => cells.join(',')).join('\n')}\n`
    : Buffer.from(build_fixture_xlsx({
        sheets: [{
            name: 'Data',
            body: `<sheetData>${ROWS.map((cells, index) =>
                row(index + 1, cells.map((value, column) =>
                    cell(`${'ABC'[column]}${index + 1}`, value)))).join('')}</sheetData>`,
        }],
    }));

async function history_state(electron_app: ElectronApplication): Promise<HistoryMenuState | undefined> {
    return electron_app.evaluate(() => (globalThis as typeof globalThis & {
        __tableViewerSmokeHistory?: HistoryMenuState;
    }).__tableViewerSmokeHistory);
}

async function press(page: Page, command: 'undo' | 'redo'): Promise<void> {
    await page.evaluate((sent) => window.postMessage({ type: 'editCommand', command: sent }, '*'), command);
}

async function compose(page: Page, value: string): Promise<void> {
    await page.getByRole('button', { name: 'Add rows', exact: true }).click();
    await page.getByRole('button', { name: 'Compose row…', exact: true }).click();
    const composer = page.getByRole('dialog', { name: 'Compose a row from the visible columns' });
    await composer.locator('#append-composer-0-0').fill(value);
    await composer.getByRole('button', { name: 'Stage row', exact: true }).click();
    await expect(composer).toHaveCount(0);
}

async function file_rows(file: string): Promise<string[]> {
    if (file.endsWith('.csv')) {
        // The fixture and the composed row hold no quotes or commas.
        return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line !== '')
            .slice(1).map((line) => `|${line.split(',').join('|')}`);
    }
    const sheet = (await read_workbook(file))?.data.sheets[0];
    return (sheet?.rows ?? []).slice(1).map((cells) =>
        ['', ...[0, 1, 2].map((column) => cells?.[column]?.formatted ?? '')].join('|'));
}

for (const kind of ['csv', 'xlsx'] as const) {
    test(`${kind}: Redo brings back an added row whose Undo was saved`, async () => {
        const file = path.join(test_root, `people.${kind}`);
        fs.writeFileSync(file, fixture(kind));
        const user_data_dir = path.join(test_root, 'user-data');
        fs.mkdirSync(user_data_dir);
        const launched = await launch_structural_viewer(user_data_dir, file);
        app = launched.app;
        const { page } = launched;
        await install_dialog_capture(app);
        await install_history_menu_capture(app);
        await install_applied_snapshot_capture(app);
        await wait_for_grid(page);
        await expect.poll(() => grid_cells(page)).toEqual(NATURAL);

        await compose(page, 'Example');
        await save_and_reread(app, page);
        await expect.poll(() => file_rows(file)).toEqual(RESTORED);

        await expect.poll(async () => (await history_state(app!))?.undoLabel).toBe('Compose row');
        await press(page, 'undo');
        const seen: unknown[] = [];
        await expect.poll(async () => {
            seen.push(...await take_dialogs(app!));
            return seen.length > 0
                || ((await save_button(page).getAttribute('class')) ?? '').includes('has-unsaved');
        }).toBe(true);
        expect(seen).toEqual([]);
        await save_and_reread(app, page);
        await expect.poll(() => file_rows(file)).toEqual(NATURAL);
        await expect.poll(async () => (await history_state(app!))?.redoLabel).toBe('Compose row');

        await press(page, 'redo');
        await expect(save_button(page)).toHaveClass(/has-unsaved/);
        await expect.poll(() => grid_cells(page)).toEqual(RESTORED);
        expect(await take_dialogs(app)).toEqual([]);

        await save_and_reread(app, page);
        await expect.poll(() => file_rows(file)).toEqual(RESTORED);
        expect(await take_dialogs(app)).toEqual([]);
    });
}
