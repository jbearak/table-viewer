import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { write_xlsx_workbook_cell_edits } from '../../src/xlsx-package';
import { xlsx_workbook_write_job } from '../../src/xlsx-workbook-write-job';
import {
    create_worker_xlsx_workbook_writer,
    type XlsxWorkbookWritePath,
} from '../main/xlsx-workbook-writer';

const FIXTURE = join(__dirname, '..', '..', 'src', 'test', 'fixtures', 'formatted.xlsx');
let out_dir: string;
let worker_path: string;

beforeAll(async () => {
    out_dir = mkdtempSync(join(tmpdir(), 'table-viewer-xlsx-worker-'));
    // Built as desktop/build.mjs builds it.
    await build({
        entryPoints: [join(__dirname, '..', 'main', 'xlsx-workbook-write-worker.ts')],
        bundle: true,
        platform: 'node',
        format: 'cjs',
        target: 'es2022',
        outdir: out_dir,
        logLevel: 'silent',
    });
    worker_path = join(out_dir, 'xlsx-workbook-write-worker.js');
}, 60_000);

afterAll(() => rmSync(out_dir, { recursive: true, force: true }));

function writer(options: { worker_path?: string; min_worker_bytes?: number } = {}) {
    const paths: XlsxWorkbookWritePath[] = [];
    const fallbacks: unknown[] = [];
    const port = create_worker_xlsx_workbook_writer({
        worker_path: options.worker_path ?? worker_path,
        min_worker_bytes: options.min_worker_bytes ?? 0,
        on_fallback: (error) => fallbacks.push(error),
        on_write: (path) => paths.push(path),
    });
    return { port, paths, fallbacks };
}

const raw = new Uint8Array(readFileSync(FIXTURE));
const worksheets = [{ sheetIndex: 0, edits: [{ row: 1, col: 1, value: 'from a worker' }] }];

describe('the desktop XLSX workbook writer', () => {
    it('writes on a worker thread the bytes the in-process writer writes, and leaves the input intact', async () => {
        const { port, paths, fallbacks } = writer();
        const input = raw.slice();
        const bytes = await port.write(xlsx_workbook_write_job(input, worksheets));
        expect(paths).toEqual(['worker']);
        expect(fallbacks).toEqual([]);
        expect(Buffer.from(bytes).equals(Buffer.from(write_xlsx_workbook_cell_edits(raw, worksheets)))).toBe(true);
        expect(Buffer.from(input).equals(Buffer.from(raw))).toBe(true);
    });

    it('rejects with the writer\'s own error, without retrying in-process', async () => {
        const { port, paths, fallbacks } = writer();
        await expect(port.write(xlsx_workbook_write_job(new Uint8Array([1, 2, 3]), worksheets)))
            .rejects.toThrow('Not a valid .xlsx file');
        expect(paths).toEqual(['worker']);
        expect(fallbacks).toEqual([]);
    });

    it('writes in-process, and says so, when the worker cannot start', async () => {
        const { port, paths, fallbacks } = writer({ worker_path: join(out_dir, 'missing-worker.js') });
        const bytes = await port.write(xlsx_workbook_write_job(raw, worksheets));
        expect(paths).toEqual(['fallback']);
        expect(fallbacks).toHaveLength(1);
        expect(Buffer.from(bytes).equals(Buffer.from(write_xlsx_workbook_cell_edits(raw, worksheets)))).toBe(true);
    });

    it('writes a small package in-process without starting a worker', async () => {
        const { port, paths } = writer({ worker_path: join(out_dir, 'missing-worker.js'), min_worker_bytes: raw.byteLength + 1 });
        await port.write(xlsx_workbook_write_job(raw, worksheets));
        expect(paths).toEqual(['inProcess']);
    });
});
