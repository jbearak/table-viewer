// Redo after undoing everything, in the desktop app.
//
// Undoing every unsaved change leaves the workbook clean, so the editing
// session behind the edits is released. Redo then acquires a session again
// and has to bring back exactly what was undone: cells, rows added at the end
// one after another, and rows added on a worksheet other than the one the
// new session is acquired on.
//
// No assertion needs the window focused, and no application-menu command is
// used: undo and redo arrive as the Edit menu sends them to the window. Every
// wait polls the accessibility table, the session attribute, or the file.
import * as fs from 'fs';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { build_fixture_xlsx, cell, row } from '../../src/test/helpers/xlsx-structure-fixture';
import { ZipPackage } from '../../src/zip-package';
import { a1_column_letters } from '../../src/xlsx-formula';
import { isolated_user_data, read_workbook, state_database_path } from './smoke-helpers';
import {
    cell_point,
    exit_app,
    grid_rows,
    install_dialog_capture,
    launch_structural_viewer,
    open_row_menu,
    choose_from_submenu,
    save_button,
    save_changes,
    take_dialogs,
    type_into_cell,
    wait_for_grid,
    viewer_count,
} from './structure-helpers';

let test_root: string;
let app: ElectronApplication | undefined;

test.beforeEach(() => {
    test_root = isolated_user_data('tv-undo-redo-release-');
});

test.afterEach(async () => {
    if (app) await exit_app(app);
    app = undefined;
    fs.rmSync(test_root, { recursive: true, force: true });
});

const CSV = 'Name,Age,City\nAlice,30,New York\nBob,25,London\nCharlie,35,Paris\n';
const ROWS: readonly (readonly (string | number)[])[] = [
    ['Name', 'Age', 'City'], ['Alice', 30, 'New York'], ['Bob', 25, 'London'], ['Charlie', 35, 'Paris'],
];

function sheet(name: string, rows: readonly (readonly (string | number)[])[]) {
    return {
        name,
        body: `<sheetData>${rows.map((cells, index) =>
            row(index + 1, cells.map((value, column) => cell(`${'ABC'[column]}${index + 1}`, value))))
            .join('')}</sheetData>`,
    };
}

async function open_file(name: string, content: string | Buffer): Promise<{ file: string; page: Page }> {
    const user_data_dir = path.join(test_root, 'user-data');
    fs.mkdirSync(user_data_dir);
    const file = path.join(test_root, name);
    fs.writeFileSync(file, content);
    const launched = await launch_structural_viewer(user_data_dir, file);
    app = launched.app;
    await install_dialog_capture(app);
    await wait_for_grid(launched.page);
    return { file, page: launched.page };
}

/** Each body row's cells, without the row label. */
async function body(page: Page): Promise<string[]> {
    return (await grid_rows(page)).map((line) => line.split('|').slice(1).join('|'));
}

/** Undo or redo, as the Edit menu sends it to the window. */
async function history(page: Page, command: 'undo' | 'redo'): Promise<void> {
    await page.evaluate((sent) => window.postMessage({ type: 'editCommand', command: sent }, '*'), command);
}

/** Undo or redo, and wait for the grid to show `rows`. */
async function step(page: Page, command: 'undo' | 'redo', rows: readonly string[]): Promise<void> {
    await history(page, command);
    await expect.poll(async () => {
        const shown = await body(page);
        // A refusal is a dialog; report it instead of waiting out the poll.
        const dialogs = (await take_dialogs(app!)).map((dialog) => dialog.message ?? '');
        return dialogs.length > 0 ? dialogs : shown;
    }).toEqual(rows);
}

async function expect_clean_and_released(page: Page): Promise<void> {
    await expect(save_button(page)).not.toHaveClass(/has-unsaved/);
    await expect.poll(() => page.locator('.grid-shell-root').getAttribute('data-edit-session')).toBe('none');
}

/** A saved worksheet's rows as `a|b|c`, trailing blank cells dropped. */
async function saved_sheet(file: string, index: number): Promise<string[] | undefined> {
    return (await read_workbook(file))?.data.sheets[index].rows.map((cells) => {
        const kept = cells.map((value) => value?.formatted ?? '');
        while (kept.length > 0 && kept[kept.length - 1] === '') kept.pop();
        return kept.join('|');
    });
}

// Use the grid's native copy and paste listeners with the two real flavors
// on a private DataTransfer. This leaves the desktop clipboard alone.
async function select_cell(page: Page, column: number): Promise<void> {
    const selected = page.locator('#glide-cell-' + (column + 1) + '-0');
    if (await selected.getAttribute('aria-selected') === 'true') {
        await page.locator('[data-testid="data-grid-canvas"]').first().focus();
    } else {
        const position = await cell_point(page, column, 0);
        await page.mouse.click(position.x, position.y);
    }
    await expect(selected).toHaveAttribute('aria-selected', 'true');
}

async function copy_cell(page: Page, column: number) {
    await select_cell(page, column);
    const copy = await page.evaluateHandle(() => {
        const clipboardData = new DataTransfer();
        document.activeElement!.dispatchEvent(new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true }));
        return clipboardData;
    });
    try {
        await expect.poll(() => copy.evaluate((data) => data.getData('text/html'))).toContain('data-tv-copy');
        return await copy.evaluate((data) => ({ html: data.getData('text/html'), text: data.getData('text/plain') }));
    } finally {
        await copy.dispose();
    }
}

async function paste_cell(page: Page, column: number, data: { html: string; text: string }): Promise<void> {
    await select_cell(page, column);
    await page.evaluate(({ html, text }) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', text);
        clipboardData.setData('text/html', html);
        document.activeElement!.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }, data);
}

test('Copy sends unrounded Excel numbers to another worksheet', async () => {
    const { file, page } = await open_file('decimal.xlsx', Buffer.from(build_fixture_xlsx({
        numberFormats: ['0.00'],
        sheets: [{
            name: 'Source',
            body: '<sheetData>' + row(1, [cell('A1', 'Amount'), cell('B1', 'Label')])
                + row(2, [cell('A2', 1.234567890123456, 4), cell('B2', 'First')])
                + row(3, [cell('A3', 2), cell('B3', 'Next')]) + '</sheetData>',
        }, sheet('Target', [['Value', 'Name'], [0, 'Left'], [3, 'Right']])],
    })));
    await expect.poll(() => body(page)).toEqual(['1.234567890123456|First', '2|Next']);
    await select_cell(page, 0);
    // Use the desktop Edit menu's Copy path. Capture both standard formats
    // in this window only, without writing to the system clipboard.
    const data = await page.evaluate(() => new Promise<{ html: string; text: string }>((resolve) => {
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
                async write([item]: ClipboardItem[]) {
                    const text = await (await item.getType('text/plain')).text();
                    const html = await (await item.getType('text/html')).text();
                    resolve({ html, text });
                },
                async writeText(text: string) { resolve({ html: '', text }); },
            },
        });
        window.postMessage({ type: 'editCommand', command: 'copy' }, '*');
    }));
    expect(data.text).toBe('1.234567890123456');
    expect(data.html).toContain('1.234567890123456');
    await page.locator('.sheet-tab', { hasText: 'Target' }).click();
    await expect.poll(() => body(page)).toEqual(['0|Left', '3|Right']);
    await paste_cell(page, 0, data);
    await save_changes(page);
    await expect.poll(() => ZipPackage.open(new Uint8Array(fs.readFileSync(file)))
        .read_text('/xl/worksheets/sheet2.xml')).toContain('<c r="A2"><v>1.234567890123456</v></c>');
    expect(await take_dialogs(app!)).toEqual([]);
});

test('Copy sends unrounded formula results through Undo, Redo and a reopened draft', async () => {
    const { file, page } = await open_file('thirds.xlsx', Buffer.from(build_fixture_xlsx({
        numberFormats: ['0.00', '0%'],
        sheets: [{
            name: 'Source',
            body: '<sheetData>' + row(1, [cell('A1', 'Share'), cell('B1', 'Label')])
                + row(2, [cell('A2', { f: '1/3', v: 1 / 3 }, 4), cell('B2', 'Third')])
                + row(3, [cell('A3', 1), cell('B3', 'All')]) + '</sheetData>',
        }, {
            name: 'Target',
            body: '<sheetData>' + row(1, [cell('A1', 'Fraction'), cell('B1', 'Name')])
                + row(2, [cell('A2', 0, 5), cell('B2', 'Left')])
                + row(3, [cell('A3', 3), cell('B3', 'Right')]) + '</sheetData>',
        }],
    })));
    await expect(page.locator('#glide-cell-2-0')).toHaveText('Third');
    const data = await copy_cell(page, 0);
    expect(data.text).toBe('0.3333333333333333');
    expect(data.html).toContain(data.text);
    await page.locator('.sheet-tab', { hasText: 'Target' }).click();
    const original = ['0|Left', '3|Right'];
    const pasted = [data.text + '|Left', '3|Right'];
    await expect.poll(() => body(page)).toEqual(original);
    await paste_cell(page, 0, data);
    await expect.poll(() => body(page)).toEqual(pasted);
    await step(page, 'undo', original);
    await step(page, 'redo', pasted);
    await close_viewer();

    const reopened = await launch_structural_viewer(path.join(test_root, 'user-data'), file);
    app = reopened.app;
    await install_dialog_capture(app);
    await wait_for_grid(reopened.page);
    await reopened.page.locator('.sheet-tab', { hasText: 'Target' }).click();
    await expect.poll(() => body(reopened.page)).toEqual(pasted);
    await save_changes(reopened.page);
    const xml = ZipPackage.open(new Uint8Array(fs.readFileSync(file))).read_text('/xl/worksheets/sheet2.xml');
    expect(xml).toContain('<c r="A2" s="5"><v>0.3333333333333333</v></c>');
    expect(await take_dialogs(app)).toEqual([]);
});

test('copying a pending Undo keeps the stored number and style across Save and Redo', async () => {
    test.setTimeout(120_000);
    const { file, page } = await open_file('copy.xlsx', Buffer.from(build_fixture_xlsx({
        sheets: [{
            name: 'Data',
            body: '<sheetData>' + row(1, [cell('A1', 'Left'), cell('B1', 'Right')])
                + '<row r="2"><c r="A2" s="1"><v>7.25</v></c><c r="B2"><v>12</v></c></row>'
                + row(3, [cell('A3', 3), cell('B3', 4)]) + '</sheetData>',
        }],
    })));
    const xml = () => ZipPackage.open(new Uint8Array(fs.readFileSync(file))).read_text('/xl/worksheets/sheet1.xml');
    const original = ['7.25|12', '3|4'];
    await expect.poll(() => body(page)).toEqual(original);
    await type_into_cell(page, 1, 0, '5');
    await save_changes(page);
    await expect_clean_and_released(page);
    await expect.poll(xml).toContain('<c r="A2" s="1"><v>5</v></c>');
    // The accessibility table exposes editor Markdown while editing.
    // Clipboard text and stored XML should both carry just the number.
    const editing = ['**7.25**|12', '3|4'];
    await step(page, 'undo', editing);
    const data = await copy_cell(page, 0);
    expect(data.text).toBe('7.25');
    await paste_cell(page, 1, data);
    const pasted = ['**7.25**|**7.25**', '3|4'];
    await expect.poll(() => body(page)).toEqual(pasted);
    await save_changes(page);
    await expect_clean_and_released(page);
    await expect.poll(xml).toContain('<c r="A2" s="1"><v>7.25</v></c>');
    await expect.poll(xml).toContain('<c r="B2" s="1"><v>7.25</v></c>');

    await step(page, 'undo', editing);
    await save_changes(page);
    await expect_clean_and_released(page);
    await expect.poll(xml).toContain('<c r="B2"><v>12</v></c>');
    await step(page, 'redo', pasted);
    await save_changes(page);
    await expect.poll(xml).toContain('<c r="B2" s="1"><v>7.25</v></c>');
    expect(await take_dialogs(app!)).toEqual([]);
});

async function close_viewer(): Promise<void> {
    await app!.evaluate(({ BrowserWindow }) => {
        for (const window of BrowserWindow.getAllWindows()) window.close();
    });
    await expect.poll(() => viewer_count(app!), { timeout: 30_000 }).toBe(0);
    await exit_app(app!);
    app = undefined;
}

test('a large saved Undo survives reopening, editing another cell and saving again', async () => {
    test.setTimeout(120_000);
    const width = 40;
    const height = 100;
    const columns = Array.from({ length: width }, (_, i) => a1_column_letters(i + 1));
    const header = row(1, columns.map((column) => cell(column + '1', 'Value ' + column)));
    const rows = Array.from({ length: height }, (_, i) => row(i + 2, columns.map((column, j) => {
        const n = i * width + j;
        return n === 0 ? '<c r="A2" t="e"><v>#DIV/0!</v></c>'
            : `<c r="${column}${i + 2}"><v>${n}.50</v></c>`;
    })));
    const { file, page } = await open_file('draft.xlsx', Buffer.from(build_fixture_xlsx({
        sheets: [{ name: 'Data', body: '<sheetData>' + header + rows.join('') + '</sheetData>' }],
    })));
    const xml = () => ZipPackage.open(new Uint8Array(fs.readFileSync(file))).read_text('/xl/worksheets/sheet1.xml');
    const last = columns[width - 1] + (height + 1);
    await expect(page.locator('#glide-cell-1-0')).toHaveText('#DIV/0!');
    const line = Array(width).fill('0').join('\t');
    await paste_cell(page, 0, { text: Array(height).fill(line).join('\n'), html: '' });
    await save_changes(page);
    await expect_clean_and_released(page);
    expect(xml()).toContain(`<c r="${last}"><v>0</v></c>`);
    await history(page, 'undo');
    await expect(save_button(page)).toHaveClass(/has-unsaved/);
    await close_viewer();

    // Check the closed database so this test never blocks the app's writer.
    const directory = path.join(test_root, 'user-data');
    const database = new DatabaseSync(state_database_path(directory), { readOnly: true });
    try {
        expect(database.prepare('SELECT count(*) AS n FROM draft_pages').get()?.n).toBeGreaterThan(1);
    } finally { database.close(); }
    const reopened = await launch_structural_viewer(directory, file);
    app = reopened.app;
    await install_dialog_capture(app);
    await wait_for_grid(reopened.page);
    await expect(reopened.page.locator('#glide-cell-1-0')).toHaveText('#DIV/0!');
    await type_into_cell(reopened.page, 2, 0, '7623');
    await save_changes(reopened.page);
    const saved = xml();
    expect(saved).toContain('<c r="A2" t="e"><v>#DIV/0!</v></c>');
    expect(saved).toContain('<c r="B2"><v>7623</v></c>');
    expect(saved).toContain(`<c r="${last}"><v>${width * height - 1}.50</v></c>`);
    expect(await take_dialogs(app)).toEqual([]);
});

test('a copy taken before another Save survives pasting, closing and relaunching', async () => {
    test.setTimeout(120_000);
    const { file, page } = await open_file('reopen.xlsx', Buffer.from(build_fixture_xlsx({
        sheets: [{
            name: 'Data',
            body: '<sheetData>' + row(1, [cell('A1', 'Left'), cell('B1', 'Right')])
                + '<row r="2"><c r="A2" t="e"><v>#DIV/0!</v></c><c r="B2"><v>12</v></c></row>'
                + row(3, [cell('A3', 3), cell('B3', 4)]) + '</sheetData>',
        }, sheet('Archive', Array.from({ length: 8000 }, (_, i) => [i, i * 13]))],
    })));
    // Exercise both the Copy and Save worker paths in the built app.
    expect(fs.statSync(file).size).toBeGreaterThan(64 * 1024);
    await expect.poll(() => body(page)).toEqual(['#DIV/0!|12', '3|4']);
    const data = await copy_cell(page, 0);
    expect(data.text).toBe('#DIV/0!');
    await type_into_cell(page, 1, 0, '5');
    await save_changes(page);
    await expect_clean_and_released(page);
    await expect.poll(() => body(page)).toEqual(['5|12', '3|4']);
    const changed = fs.readFileSync(file);
    await paste_cell(page, 1, data);
    const pasted = ['5|#DIV/0!', '3|4'];
    await expect.poll(() => body(page)).toEqual(pasted);
    expect(await take_dialogs(app!)).toEqual([]);
    await close_viewer();
    expect(fs.readFileSync(file).equals(changed)).toBe(true);
    const reopened = await launch_structural_viewer(path.join(test_root, 'user-data'), file);
    app = reopened.app;
    await install_dialog_capture(app);
    await wait_for_grid(reopened.page);
    await expect.poll(() => body(reopened.page)).toEqual(pasted);
    await save_changes(reopened.page);
    const xml = ZipPackage.open(new Uint8Array(fs.readFileSync(file))).read_text('/xl/worksheets/sheet1.xml');
    expect(xml).toContain('<c r="B2" t="e"><v>#DIV/0!</v></c>');
    expect(await take_dialogs(app)).toEqual([]);
});

for (const kind of ['csv', 'xlsx'] as const) {
    const fixture = () => kind === 'csv'
        ? CSV
        : Buffer.from(build_fixture_xlsx({ sheets: [sheet('Data', ROWS)] }));
    const saved = async (file: string): Promise<string[] | undefined> => kind === 'csv'
        ? fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(1).map((line) => {
            const cells = line.split(',');
            while (cells.length > 0 && cells[cells.length - 1] === '') cells.pop();
            return cells.join('|');
        })
        : (await saved_sheet(file, 0))?.slice(1);

    test(`${kind}: two cell edits undone to a clean workbook are both redone and saved`, async () => {
        const { file, page } = await open_file(`cells.${kind}`, fixture());
        const original = ['Alice|30|New York', 'Bob|25|London', 'Charlie|35|Paris'];
        await expect.poll(() => body(page)).toEqual(original);

        await type_into_cell(page, 1, 0, 'Ann');
        await type_into_cell(page, 3, 1, 'Leeds');
        const edited = ['Ann|30|New York', 'Bob|25|Leeds', 'Charlie|35|Paris'];
        await expect.poll(() => body(page)).toEqual(edited);

        await step(page, 'undo', ['Ann|30|New York', 'Bob|25|London', 'Charlie|35|Paris']);
        await step(page, 'undo', original);
        await expect_clean_and_released(page);

        await step(page, 'redo', ['Ann|30|New York', 'Bob|25|London', 'Charlie|35|Paris']);
        await step(page, 'redo', edited);
        await save_changes(page);
        await expect.poll(() => saved(file)).toEqual(edited);
    });

    test(`${kind}: two rows added one after the other at the end are undone and redone with the edits around them`, async () => {
        const { file, page } = await open_file(`appended.${kind}`, fixture());
        const original = ['Alice|30|New York', 'Bob|25|London', 'Charlie|35|Paris'];
        await expect.poll(() => body(page)).toEqual(original);

        // Enter on the last row adds a row and moves to it; Enter in that row
        // adds the next.
        await type_into_cell(page, 1, 2, 'Cy');
        const one_added = ['Alice|30|New York', 'Bob|25|London', 'Cy|35|Paris', '||'];
        await expect.poll(() => body(page)).toEqual(one_added);
        await type_into_cell(page, 1, 3, 'Dee');
        const two_added = ['Alice|30|New York', 'Bob|25|London', 'Cy|35|Paris', 'Dee||', '||'];
        await expect.poll(() => body(page)).toEqual(two_added);

        await step(page, 'undo', ['Alice|30|New York', 'Bob|25|London', 'Cy|35|Paris', 'Dee||']);
        await step(page, 'undo', one_added);
        await step(page, 'undo', ['Alice|30|New York', 'Bob|25|London', 'Cy|35|Paris']);
        await step(page, 'undo', original);
        await expect_clean_and_released(page);

        await step(page, 'redo', ['Alice|30|New York', 'Bob|25|London', 'Cy|35|Paris']);
        await step(page, 'redo', one_added);
        await step(page, 'redo', ['Alice|30|New York', 'Bob|25|London', 'Cy|35|Paris', 'Dee||']);
        await step(page, 'redo', two_added);
        await save_changes(page);
        await expect.poll(() => saved(file)).toEqual(['Alice|30|New York', 'Bob|25|London', 'Cy|35|Paris', 'Dee', '']);
    });
}

for (const added of ['appended', 'inserted'] as const) {
    test(`a row ${added} on another worksheet is redone after everything was undone`, async () => {
        const { file, page } = await open_file('two-sheets.xlsx', Buffer.from(build_fixture_xlsx({
            sheets: [
                sheet('First', [['Name', 'Age'], ['Alice', 30], ['Bob', 25]]),
                sheet('Second', [['Item', 'Qty'], ['apple', 1], ['pear', 2]]),
            ],
        })));
        await expect.poll(() => body(page)).toEqual(['Alice|30', 'Bob|25']);
        await type_into_cell(page, 1, 0, 'Ann');

        await page.locator('.sheet-tab', { hasText: 'Second' }).click();
        await expect.poll(() => body(page)).toEqual(['apple|1', 'pear|2']);
        const with_row = added === 'appended' ? ['apple|1', 'pear|2', '|'] : ['apple|1', '|', 'pear|2'];
        if (added === 'appended') {
            await page.getByRole('button', { name: 'Add rows' }).click();
            await page.getByRole('button', { name: 'Add row', exact: true }).click();
        } else {
            await choose_from_submenu(await open_row_menu(page, 1), 'Insert', 'Insert row above');
        }
        await expect.poll(() => body(page)).toEqual(with_row);

        // Undo follows each change to its worksheet.
        await step(page, 'undo', ['apple|1', 'pear|2']);
        await step(page, 'undo', ['Alice|30', 'Bob|25']);
        await expect_clean_and_released(page);

        await step(page, 'redo', ['Ann|30', 'Bob|25']);
        await step(page, 'redo', with_row);
        await save_changes(page);
        await expect.poll(() => saved_sheet(file, 0)).toEqual(['Name|Age', 'Ann|30', 'Bob|25']);
        await expect.poll(() => saved_sheet(file, 1)).toEqual(
            added === 'appended'
                ? ['Item|Qty', 'apple|1', 'pear|2', '']
                : ['Item|Qty', 'apple|1', '', 'pear|2'],
        );
    });
}
