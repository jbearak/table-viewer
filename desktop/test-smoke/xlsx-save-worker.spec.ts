// A large XLSX workbook is parsed, and rebuilt by a save, on a worker thread,
// so the main process keeps running while it is.
//
// No menu is used and nothing depends on the window holding OS focus.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test, expect } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { isolated_user_data, launch_app } from './smoke-helpers';
import { build_fixture_xlsx } from '../../src/test/helpers/xlsx-structure-fixture';
import { parse_xlsx } from '../../src/parse-xlsx';

const GRID_CANVAS = '[data-testid="data-grid-canvas"]';
const VIEWER_URL_PREFIX = 'tv-app://viewer';
// About 30 MB of worksheet XML: rebuilding it takes hundreds of milliseconds.
const ROWS = 200_000;

let app: ElectronApplication | undefined;
let page: Page;
let root: string;

test.beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tv-xlsx-save-worker-')));
});

test.afterEach(async () => {
    await app?.close().catch(() => {});
    app = undefined;
    fs.rmSync(root, { recursive: true, force: true });
});

const cell = (column: number, row: number) => page.locator(`#glide-cell-${column}-${row}`);

test('a large XLSX workbook opens and saves on worker threads', async () => {
    test.setTimeout(240_000);
    const file = path.join(root, 'large.xlsx');
    const rows: string[] = [];
    for (let r = 1; r <= ROWS; r++) {
        rows.push(`<row r="${r}"><c r="A${r}" t="inlineStr"><is><t>n${r}</t></is></c>`
            + `<c r="B${r}"><v>${r}</v></c><c r="C${r}" t="inlineStr"><is><t>c${r}</t></is></c>`
            + `<c r="D${r}"><v>${r * 0.5}</v></c><c r="E${r}" t="inlineStr"><is><t>note ${r % 997}</t></is></c></row>`);
    }
    const workbook = () => build_fixture_xlsx({
        // With its size stated, its first rows are shown while the rest is read.
        sheets: [{ name: 'Sheet1', body: `<dimension ref="A1:E${ROWS}"/><sheetData>${rows.join('')}</sheetData>` }],
    });
    fs.writeFileSync(file, workbook());

    app = await launch_app(isolated_user_data('tv-xlsx-save-worker-data-'), [file]);
    let stderr = '';
    app.process().stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    await expect.poll(
        () => app!.windows().filter((candidate) => candidate.url().startsWith(VIEWER_URL_PREFIX)).length,
        { timeout: 60_000 },
    ).toBe(1);
    page = app.windows().find((candidate) => candidate.url().startsWith(VIEWER_URL_PREFIX))!;
    // Short of the test's own limit, so that a click that hangs says which one.
    page.setDefaultTimeout(60_000);
    await page.locator(GRID_CANVAS).first().waitFor({ state: 'visible', timeout: 120_000 });
    await expect(cell(1, 0)).toHaveText('n1', { timeout: 120_000 });
    await expect(cell(1, 0)).toHaveAttribute('aria-readonly', 'false', { timeout: 120_000 });

    const box = (await page.locator(GRID_CANVAS).first().boundingBox())!;
    await page.mouse.click(box.x + 30 + 60, box.y + 36 + 12);
    await expect(cell(1, 0)).toHaveAttribute('aria-selected', 'true');
    const saved = 'from the worker';
    await page.keyboard.type(saved, { delay: 3 });
    await expect(page.locator('.cell-editor-input')).toHaveValue(saved);
    await page.keyboard.press('Enter');
    await expect(cell(1, 0)).toHaveText(saved);

    // Count worker threads by script, and track the main process's longest
    // gap between 5 ms ticks until the file is written.
    await app.evaluate(() => {
        type Probe = { workers: string[]; max_gap: number; last: number; timer?: ReturnType<typeof setInterval> };
        const g = globalThis as unknown as { __xlsx_save_probe: Probe };
        const worker_threads = process.mainModule!.require('node:worker_threads') as typeof import('node:worker_threads');
        const Original = worker_threads.Worker;
        const probe: Probe = { workers: [], max_gap: 0, last: performance.now() };
        g.__xlsx_save_probe = probe;
        worker_threads.Worker = class extends Original {
            constructor(...args: ConstructorParameters<typeof Original>) {
                super(...args);
                probe.workers.push(String(args[0]));
            }
        } as typeof Original;
        probe.timer = setInterval(() => {
            const now = performance.now();
            probe.max_gap = Math.max(probe.max_gap, now - probe.last);
            probe.last = now;
        }, 5);
    });
    const written = fs.statSync(file).mtimeMs;
    await page.getByRole('button', { name: 'Save' }).click();
    await expect.poll(() => fs.statSync(file).mtimeMs > written, { timeout: 120_000 }).toBe(true);
    const probe = await app.evaluate(() => {
        const probe = (globalThis as unknown as {
            __xlsx_save_probe: { workers: string[]; max_gap: number; last: number; timer?: ReturnType<typeof setInterval> };
        }).__xlsx_save_probe;
        clearInterval(probe.timer);
        return { workers: probe.workers, max_gap: Math.max(probe.max_gap, performance.now() - probe.last) };
    });
    test.info().annotations.push({
        type: 'main process longest tick gap during Save (ms)',
        description: probe.max_gap.toFixed(1),
    });
    expect(probe.workers.filter((script) => script.endsWith('xlsx-workbook-write-worker.js'))).toHaveLength(1);
    expect(stderr).not.toContain('The XLSX write worker failed');

    // The file holds the edit, read back the way the viewer reads it.
    await expect.poll(async () => {
        const { data } = await parse_xlsx(new Uint8Array(fs.readFileSync(file)));
        return [data.sheets[0]!.rows[0]![0]!.raw, data.sheets[0]!.rows[ROWS - 1]![0]!.raw, data.sheets[0]!.rows.length];
    }, { timeout: 60_000 }).toEqual([saved, `n${ROWS}`, ROWS]);

    // Another program's change is parsed on a worker as well.
    rows[0] = rows[0]!.replace('n1', 'from outside');
    fs.writeFileSync(file, workbook());
    await expect(cell(1, 0)).toHaveText('from outside', { timeout: 60_000 });
    expect(await app.evaluate(() => (globalThis as unknown as { __xlsx_save_probe: { workers: string[] } })
        .__xlsx_save_probe.workers.filter((script) => script.endsWith('xlsx-workbook-open-worker.js')).length))
        .toBeGreaterThan(0);
    // Neither at launch nor since.
    expect(stderr).not.toContain('The XLSX open worker failed');
});
