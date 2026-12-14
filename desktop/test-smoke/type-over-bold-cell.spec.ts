// A number typed into a cell styled only by its font (here bold, no rich
// text) is saved as the number, in the cell's own style, as Excel keeps it.
// The editor shows such a cell as `**7.25**`; plain "5" typed over it once
// read as the bold removed and was saved as the unbolded text "5".
//
// No menu is used and nothing depends on the window holding OS focus.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test, expect } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { isolated_user_data, launch_app } from './smoke-helpers';
import { build_fixture_xlsx } from '../../src/test/helpers/xlsx-structure-fixture';
import { ZipPackage } from '../../src/zip-package';

const GRID_CANVAS = '[data-testid="data-grid-canvas"]';
const VIEWER_URL_PREFIX = 'tv-app://viewer';

let app: ElectronApplication | undefined;
let page: Page;
let root: string;

test.beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tv-type-over-bold-')));
});

test.afterEach(async () => {
    await app?.close().catch(() => {});
    app = undefined;
    fs.rmSync(root, { recursive: true, force: true });
});

const cell = (column: number, row: number) => page.locator(`#glide-cell-${column}-${row}`);

/** The saved `<c>` at `ref`. */
function saved_cell(file: string, ref: string): string | undefined {
    const sheet = ZipPackage.open(new Uint8Array(fs.readFileSync(file))).read_text('/xl/worksheets/sheet1.xml')!;
    return new RegExp(`<c r="${ref}"[^>]*?(?:/>|>.*?</c>)`).exec(sheet)?.[0];
}

test('a number typed into a bold cell is saved as the number, still bold', async () => {
    test.setTimeout(120_000);
    const file = path.join(root, 'bold.xlsx');
    // Style 1 is the fixture's bold font.
    fs.writeFileSync(file, build_fixture_xlsx({
        sheets: [{
            name: 'Sheet1',
            body: '<sheetData><row r="1"><c r="A1" s="1"><v>7.25</v></c>'
                + '<c r="B1" t="inlineStr"><is><t>plain</t></is></c></row></sheetData>',
        }],
    }));
    app = await launch_app(isolated_user_data('tv-type-over-bold-data-'), [file]);
    await expect.poll(
        () => app!.windows().filter((candidate) => candidate.url().startsWith(VIEWER_URL_PREFIX)).length,
        { timeout: 60_000 },
    ).toBe(1);
    page = app.windows().find((candidate) => candidate.url().startsWith(VIEWER_URL_PREFIX))!;
    await page.locator(GRID_CANVAS).first().waitFor({ state: 'visible', timeout: 60_000 });
    await expect(cell(1, 0)).toHaveText('7.25', { timeout: 60_000 });
    await expect(cell(1, 0)).toHaveAttribute('aria-readonly', 'false', { timeout: 60_000 });

    // Select A1 and type over it.
    const box = (await page.locator(GRID_CANVAS).first().boundingBox())!;
    await page.mouse.click(box.x + 30 + 60, box.y + 36 + 12);
    await expect(cell(1, 0)).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.type('5', { delay: 3 });
    await expect(page.locator('.cell-editor-input')).toHaveValue('5');
    await page.keyboard.press('Enter');
    await expect(cell(1, 0)).toHaveText('5');

    const written = fs.statSync(file).mtimeMs;
    await page.getByRole('button', { name: 'Save' }).click();
    await expect.poll(() => fs.statSync(file).mtimeMs > written, { timeout: 60_000 }).toBe(true);
    // The number, in the cell's own bold style: no inline string, no runs.
    await expect.poll(() => saved_cell(file, 'A1'), { timeout: 30_000 }).toBe('<c r="A1" s="1"><v>5</v></c>');
});
