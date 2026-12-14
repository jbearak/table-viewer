import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { content_digest } from '../../src/content-digest';
import { XlsxCellVersions } from '../../src/xlsx-cell-versions';
import { run_in_worker } from '../../src/xlsx-worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_REPEATED_CARRY_BYTES, write_xlsx_workbook_cell_edits } from '../../src/xlsx-package';
import {
    run_xlsx_workbook_write_job,
    xlsx_workbook_write_job,
    type XlsxWorkbookWriteJob,
} from '../../src/xlsx-workbook-write-job';
import type { CsvDirtyEntry } from '../../src/types';
import { build_fixture_xlsx } from '../../src/test/helpers/xlsx-structure-fixture';
import { open_xlsx } from '../../src/test/helpers/xlsx-viewer';
import { fake_viewer_host } from '../../src/test/mocks/host-ports';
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
        entryPoints: [join(__dirname, '..', '..', 'src', 'xlsx-workbook-write-worker.ts')],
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

function writer(options: {
    worker_path?: string;
    min_worker_bytes?: number;
    resource_limits?: { maxOldGenerationSizeMb: number; maxYoungGenerationSizeMb: number };
} = {}) {
    const paths: XlsxWorkbookWritePath[] = [];
    const fallbacks: unknown[] = [];
    const port = create_worker_xlsx_workbook_writer({
        worker_path: options.worker_path ?? worker_path,
        min_worker_bytes: options.min_worker_bytes ?? 0,
        on_fallback: (error) => fallbacks.push(error),
        on_write: (path) => paths.push(path),
        ...(options.resource_limits ? { resource_limits: options.resource_limits } : {}),
    });
    return { port, paths, fallbacks };
}

const raw = new Uint8Array(readFileSync(FIXTURE));
const worksheets = [{ sheetIndex: 0, edits: [{ row: 1, col: 1, value: 'from a worker' }] }];

describe('the desktop XLSX workbook writer', () => {
    it('captures an exact cell for Copy on a worker only from the requested physical revision', async () => {
        const book = build_fixture_xlsx({ sheets: [{ name: 'Data', body:
            '<sheetData><row r="1"><c r="A1" s="2"><v>0.01230</v></c></row></sheetData>',
        }] });
        const keys = new Set(['0:0']);
        const job = { raw: book, sheet: 0, keys, digest: content_digest(book) };
        const capture = await run_in_worker(worker_path, job);
        const host = new XlsxCellVersions();
        const cells = host.accept_copy(capture);
        expect(cells.get('0:0')).toMatchObject({ kind: 'n' });
        expect(host.get(cells.get('0:0')!)).toEqual({ s: 2, v: '0.01230' });
        const outdated = await run_in_worker(worker_path, { ...job, digest: content_digest(raw) });
        expect(host.accept_copy(outdated).size).toBe(0);
        expect(host.size).toBe(1);
        const tight = new XlsxCellVersions(1);
        expect(tight.accept_copy(capture).size).toBe(0);
        expect(tight.size).toBe(0);
    });

    it('writes on a worker thread the bytes the in-process writer writes, and leaves the input intact', async () => {
        const { port, paths, fallbacks } = writer();
        const input = raw.slice();
        const { bytes } = await port.write(xlsx_workbook_write_job(input, worksheets));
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

    it('rejects when the worker runs out of memory, without retrying in-process', async () => {
        const { port, paths, fallbacks } = writer({ resource_limits: { maxOldGenerationSizeMb: 4, maxYoungGenerationSizeMb: 1 } });
        const large = new Uint8Array(readFileSync(join(__dirname, '..', '..', 'src', 'test', 'fixtures', 'undesa_pd_2024_wcu_country_data_survey-based.xlsx')));
        await expect(port.write(xlsx_workbook_write_job(large, [{ sheetIndex: 3, edits: [{ row: 1, col: 1, value: 'x' }] }])))
            .rejects.toMatchObject({
                code: 'ERR_WORKER_OUT_OF_MEMORY',
                message: 'There is not enough memory to save this workbook.',
            });
        expect(paths).toEqual([]);
        expect(fallbacks).toEqual([]);
    }, 60_000);

    it('writes in-process, and says so, when the worker cannot start', async () => {
        const { port, paths, fallbacks } = writer({ worker_path: join(out_dir, 'missing-worker.js') });
        const { bytes } = await port.write(xlsx_workbook_write_job(raw, worksheets));
        expect(paths).toEqual(['fallback']);
        expect(fallbacks).toHaveLength(1);
        expect(Buffer.from(bytes).equals(Buffer.from(write_xlsx_workbook_cell_edits(raw, worksheets)))).toBe(true);
    });

    it('gives back the Save\'s receipt and the cells written as values together, across the worker', async () => {
        // A cut of one 20 KB stored cell to more destinations than the carry
        // budget holds: the job a Save sends its writer, recorded, then asked
        // for the receipt too (`captureStoredCells`).
        const size = 20_000;
        const over = Math.ceil(MAX_REPEATED_CARRY_BYTES / size) + 2;
        const body = Array.from({ length: over + 1 }, (_, index) => `<row r="${index + 1}">${index === 0
            ? `<c r="A1" t="inlineStr"><is><t>x</t><rPh sb="0" eb="1"><t>${'y'.repeat(size)}</t></rPh></is></c>`
            : ''}<c r="D${index + 1}"><v>0</v></c></row>`).join('');
        let recorded: XlsxWorkbookWriteJob | undefined;
        const viewer = await open_xlsx(build_fixture_xlsx({ sheets: [{ name: 'Data', body: `<sheetData>${body}</sheetData>` }] }), {
            state: { excelFirstRowHeaders: { Data: 'off' } },
            host: { ...fake_viewer_host, xlsxWorkbookWriter: { async write(job) {
                recorded = structuredClone(job);
                return run_xlsx_workbook_write_job(structuredClone(job));
            } } },
        });
        try {
            const cells: Record<string, CsvDirtyEntry> = {};
            for (let index = 0; index < over; index += 1) {
                cells[`${index + 1}:1`] = {
                    value: 'x', base: '', movedFrom: { row: index + 1, col: 0, order: 0, content: { row: 0, col: 0 } },
                };
            }
            expect(await viewer.save([{ sheetIndex: 0, cells }])).toMatchObject({ success: true });
        } finally {
            viewer.dispose();
        }
        const job: XlsxWorkbookWriteJob = {
            ...recorded!,
            captureStoredCells: true,
            storedCellKeys: [{ sheetIndex: 0, keys: ['1:1', '2:1'] }],
        };
        const { port, paths } = writer();
        const output = await port.write(job);
        expect(paths).toEqual(['worker']);
        const in_process = run_xlsx_workbook_write_job(structuredClone(job));
        expect(output.cellsAsValues).toBeDefined();
        expect(output.cellsAsValues).toEqual(in_process.cellsAsValues);
        expect(output.storedCells?.[0]?.cells.map((cell) => [cell.sourceRow, cell.sourceColumn])).toEqual([[1, 1], [2, 1]]);
        expect(output.storedCells).toEqual(in_process.storedCells);
        expect(Buffer.from(output.bytes).equals(Buffer.from(in_process.bytes))).toBe(true);
    }, 120_000);

    it('writes a small package in-process without starting a worker', async () => {
        const { port, paths } = writer({ worker_path: join(out_dir, 'missing-worker.js'), min_worker_bytes: raw.byteLength + 1 });
        await port.write(xlsx_workbook_write_job(raw, worksheets));
        expect(paths).toEqual(['inProcess']);
    });
});
