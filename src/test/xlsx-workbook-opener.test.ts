import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { XlsxDataSource } from '../data-source/xlsx-source';
import { observe_xlsx_structure } from '../xlsx-structural-observation';
import {
    create_worker_xlsx_workbook_opener,
    is_xlsx_open_out_of_memory,
    type WorkerXlsxWorkbookOpenerOptions,
} from '../xlsx-workbook-opener';
import { build_fixture_xlsx, cell, row } from './helpers/xlsx-structure-fixture';

const threads = vi.hoisted(() => ({ started: 0, live: 0, most: 0, parses: 0 }));
vi.mock('node:worker_threads', async (original) => {
    const real = await original<typeof import('node:worker_threads')>();
    class CountedWorker extends real.Worker {
        constructor(...args: ConstructorParameters<typeof real.Worker>) {
            super(...args);
            threads.started += 1;
            threads.live += 1;
            threads.most = Math.max(threads.most, threads.live);
        }
        override postMessage(message: unknown): void {
            if ('structure' in (message as object)) threads.parses += 1;
            super.postMessage(message);
        }
        override terminate(): Promise<number> {
            threads.live -= 1;
            return super.terminate();
        }
    }
    return { ...real, Worker: CountedWorker };
});

const FIXTURES = join(__dirname, 'fixtures');
const LARGE = 'undesa_pd_2024_wcu_country_data_survey-based.xlsx';
let out_dir: string;
let worker_path: string;

beforeAll(async () => {
    out_dir = mkdtempSync(join(tmpdir(), 'table-viewer-xlsx-open-'));
    // Built as desktop/build.mjs builds it.
    await build({
        entryPoints: [join(__dirname, '..', 'xlsx-workbook-open-worker.ts')],
        bundle: true,
        platform: 'node',
        format: 'cjs',
        target: 'es2022',
        outdir: out_dir,
        logLevel: 'silent',
    });
    worker_path = join(out_dir, 'xlsx-workbook-open-worker.js');
}, 60_000);

afterAll(() => rmSync(out_dir, { recursive: true, force: true }));
beforeEach(() => { Object.assign(threads, { started: 0, live: 0, most: 0, parses: 0 }); });

function opener(options: Partial<WorkerXlsxWorkbookOpenerOptions> = {}) {
    const fallbacks: unknown[] = [];
    const port = create_worker_xlsx_workbook_opener({
        worker_path, min_worker_bytes: 0, on_fallback: (error) => fallbacks.push(error), ...options,
    });
    return { port, fallbacks };
}

/** A worker that runs `body` with the job as `job` and the port as `port`. */
function scripted(name: string, body: string): string {
    const path = join(out_dir, name);
    writeFileSync(path, `const port = require('node:worker_threads').parentPort; port.once('message', (job) => { ${body} });`);
    return path;
}

const fixture = (name: string) => new Uint8Array(readFileSync(join(FIXTURES, name)));
const workbook = (text = 'one') => build_fixture_xlsx({
    sheets: [{ name: 'Data', body: `<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${text}</t></is></c></row></sheetData>` }],
});

function expect_same_source(actual: XlsxDataSource, expected: XlsxDataSource): void {
    expect(actual.meta()).toEqual(expected.meta());
    expect(actual.warnings).toEqual(expected.warnings);
    expected.meta().sheets.forEach((sheet, index) => {
        expect(actual.populated_canonical_rows(index)).toEqual(expected.populated_canonical_rows(index));
        for (let row = 0; row < sheet.rowCount; row += 500) {
            expect(actual.read_rows(index, row, 500)).toStrictEqual(expected.read_rows(index, row, 500));
        }
        if (sheet.columnCount > 0) {
            const last = [sheet.columnCount - 1];
            expect(actual.read_columns(index, 0, 50, last)).toStrictEqual(expected.read_columns(index, 0, 50, last));
        }
    });
    expect(actual.append_style_dependency_fingerprint([0, null], 0))
        .toBe(expected.append_style_dependency_fingerprint([0, null], 0));
}

describe('the XLSX workbook opener', () => {
    const fixtures = (readdirSync(FIXTURES, { recursive: true }) as string[]).filter((name) => name.endsWith('.xlsx'));

    it.each(fixtures)('reads %s on a worker as the calling thread would', async (name) => {
        const raw = fixture(name);
        const input = raw.slice();
        const { port, fallbacks } = opener();
        let on_main: XlsxDataSource;
        try {
            on_main = await XlsxDataSource.create(raw);
        } catch (error) {
            await expect(port.open({ raw: input, structure: true })).rejects.toThrow((error as Error).message);
            return;
        }
        const { source, structure } = await port.open({ raw: input, structure: true });
        expect(threads.started).toBe(1);
        expect(fallbacks).toEqual([]);
        expect(Buffer.from(input).equals(Buffer.from(raw))).toBe(true);
        expect_same_source(source, on_main);
        expect(structure).toEqual(observe_xlsx_structure(raw));
    }, 60_000);

    it.each<[string, () => Uint8Array]>([
        ['bytes that are no package', () => new Uint8Array([1, 2, 3])],
        ['too many sheets', () => build_fixture_xlsx({
            sheets: Array.from({ length: 65 }, (_, index) => ({ name: `S${index}`, body: '<sheetData/>' })),
        })],
        ['too many columns', () => build_fixture_xlsx({
            sheets: [{ name: 'Wide', body: '<sheetData><row r="1"><c r="IW1"><v>1</v></c></row></sheetData>' }],
        })],
        ['too many merges', () => build_fixture_xlsx({
            sheets: [{ name: 'Merged', body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>'
                + `<mergeCells>${Array.from({ length: 10_001 }, (_, row) => `<mergeCell ref="A${row + 2}:B${row + 2}"/>`).join('')}</mergeCells>` }],
        })],
        ['too many cells', () => build_fixture_xlsx({
            sheets: Array.from({ length: 60 }, (_, index) => ({ name: `S${index}`, body:
                '<sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="1048576"><c r="IV1048576"><v>1</v></c></row></sheetData>' })),
        })],
    ])('refuses %s in the same words, and does not parse it again', async (_name, bytes) => {
        const raw = bytes();
        const message = await XlsxDataSource.create(raw).then(() => undefined, (error: Error) => error.message);
        expect(message).toBeDefined();
        const { port, fallbacks } = opener();
        await expect(port.open({ raw, structure: true })).rejects.toThrow(new Error(message));
        expect(fallbacks).toEqual([]);
    });

    it('gives back the warning for a row that holds too much text to show', async () => {
        const cells = Array.from({ length: 200 }, (_, column) => {
            const letters = column < 26 ? String.fromCharCode(65 + column)
                : String.fromCharCode(64 + Math.floor(column / 26)) + String.fromCharCode(65 + column % 26);
            return `<c r="${letters}1" t="s"><v>0</v></c>`;
        }).join('');
        const raw = build_fixture_xlsx({
            sheets: [{ name: 'Heavy', body: `<sheetData><row r="1">${cells}</row></sheetData>` }],
            sharedStrings: ['h'.repeat(60_000)],
        });
        const { source } = await opener().port.open({ raw, structure: false });
        expect(source.warnings).toEqual((await XlsxDataSource.create(raw)).warnings);
        expect(source.warnings).toEqual([expect.stringContaining('holds too much text to show')]);
    });

    it('parses a small workbook on the calling thread', async () => {
        const { port } = opener({ min_worker_bytes: undefined });
        const on_worker = vi.fn();
        expect(await port.open({ raw: workbook(), structure: true }, { on_worker })).not.toHaveProperty('structure');
        expect(threads.started).toBe(0);
        expect(on_worker).not.toHaveBeenCalled();
    });

    it('goes by what the parts inflate to, not by the file\'s size', async () => {
        const raw = workbook('x'.repeat(2 * 1024 * 1024));
        expect(raw.byteLength).toBeLessThan(64 * 1024);
        const on_worker = vi.fn();
        await opener({ min_worker_bytes: undefined }).port.open({ raw, structure: false }, { on_worker });
        expect(threads.started).toBe(1);
        expect(on_worker).toHaveBeenCalledOnce();
    });

    it.each([
        ['cannot start', () => join(out_dir, 'missing-worker.js')],
        ['throws', () => scripted('throws.js', 'throw new Error("boom")')],
        ['exits without an answer', () => scripted('exits.js', 'process.exit(3)')],
    ])('parses on the calling thread, and says so, when the worker %s', async (_name, path) => {
        const { port, fallbacks } = opener({ worker_path: path() });
        const { source } = await port.open({ raw: workbook('kept'), structure: true });
        expect(fallbacks).toHaveLength(1);
        expect(source.read_rows(0, 0, 1).rows[0]![0]).toMatchObject({ raw: 'kept' });
    });

    it('reports running out of memory, without parsing on the calling thread', async () => {
        const { port, fallbacks } = opener({ resource_limits: { maxOldGenerationSizeMb: 4, maxYoungGenerationSizeMb: 1 } });
        const error: unknown = await port.open({ raw: fixture(LARGE), structure: true }).catch((thrown: unknown) => thrown);
        expect(error).toMatchObject({ message: 'There is not enough memory to open this workbook.' });
        expect(is_xlsx_open_out_of_memory(error)).toBe(true);
        expect(fallbacks).toEqual([]);
    }, 60_000);

    it('stops the worker when the load is cancelled, and lets the next open run', async () => {
        const silent = opener({ worker_path: scripted('silent.js', 'setInterval(() => {}, 1000)') });
        const cancel = new AbortController();
        const started = new Promise<void>((resolve) => {
            void silent.port.open({ raw: workbook(), structure: false }, { signal: cancel.signal, on_worker: resolve })
                .catch(() => {});
        });
        await started;
        await vi.waitFor(() => expect(threads.live).toBe(1));
        const waiting = new AbortController();
        const second = silent.port.open({ raw: workbook(), structure: false }, { signal: waiting.signal });
        waiting.abort();
        cancel.abort();
        await expect(second).rejects.toBe(waiting.signal.reason);
        expect(threads).toMatchObject({ started: 1, live: 0 });
        expect(silent.fallbacks).toEqual([]);
    });

    describe('sending first rows ahead', () => {
        const ROWS = 700;
        const long_workbook = (last = '') => build_fixture_xlsx({ sheets: [{ name: 'Data', body: `<dimension ref="A1:A${ROWS}"/><sheetData>${
            Array.from({ length: ROWS - 1 }, (_, index) => row(index + 1, [cell(`A${index + 1}`, index + 1)])).join('')
        }<row r="${ROWS}">${last}<c r="A${ROWS}"><v>1</v></c></row></sheetData>` }] });
        const ahead = (options: Partial<WorkerXlsxWorkbookOpenerOptions> = {}) => opener({ min_first_rows_bytes: 0, ...options });

        it('gives them before the workbook, and says they hold', async () => {
            const order: string[] = [];
            const { port, fallbacks } = ahead();
            const raw = long_workbook();
            const opened = await port.open({ raw, structure: true, firstRowsOf: 0 }, { on_first_rows: ({ source, rows }) => {
                order.push('first');
                expect(source.populated_canonical_rows(0)).toHaveLength(rows);
                expect(rows).toBe(501);
            } });
            order.push('whole');
            expect(order).toEqual(['first', 'whole']);
            expect(opened.firstRowsKept).toBe(true);
            expect(opened.structure).toEqual(observe_xlsx_structure(raw));
            expect_same_source(opened.source, await XlsxDataSource.create(raw));
            expect(threads).toMatchObject({ started: 2, live: 0, most: 1, parses: 1 });
            expect(fallbacks).toEqual([]);
        });

        it.each<[string, Uint8Array, number | undefined, Partial<WorkerXlsxWorkbookOpenerOptions>]>([
            ['of a workbook that opens quickly', long_workbook(), 0, { min_first_rows_bytes: undefined }],
            ['of a sheet that must be read whole', workbook(), 0, {}],
            ['when not asked for', long_workbook(), undefined, {}],
        ])('gives none %s', async (_name, raw, firstRowsOf, options) => {
            const on_first_rows = vi.fn();
            const opened = await ahead(options).port.open(
                { raw, structure: false, ...(firstRowsOf === undefined ? {} : { firstRowsOf }) }, { on_first_rows });
            expect(on_first_rows).not.toHaveBeenCalled();
            expect(opened).not.toHaveProperty('firstRowsKept');
            expect_same_source(opened.source, await XlsxDataSource.create(raw));
        });

        it('says they do not hold when a cell further down replaces one of them', async () => {
            const raw = long_workbook('<c r="A2"><v>99</v></c>');
            const on_first_rows = vi.fn();
            const opened = await ahead().port.open({ raw, structure: false, firstRowsOf: 0 }, { on_first_rows });
            expect(on_first_rows).toHaveBeenCalledOnce();
            expect(opened).not.toHaveProperty('firstRowsKept');
            expect(opened.source.read_rows(0, 1, 1).rows[0]![0]!.raw).toBe('99');
        });

        /** A worker whose parse goes on until it is stopped, and whose sheets must all be read whole. */
        const never_done = () => scripted('never-done.js',
            `if ('structure' in job) setInterval(() => {}, 1000); else port.postMessage({});`);

        it('reads them while an earlier workbook parses, but parses only after it', async () => {
            const { port } = ahead({ worker_path: never_done() });
            const cancel = [new AbortController(), new AbortController()];
            const [earlier, later] = cancel.map(({ signal }) => port.open(
                { raw: workbook(), structure: false, firstRowsOf: 0 }, { signal, on_first_rows: () => {} },
            ).catch(() => 'stopped'));
            // Both have read theirs, and only the first parses.
            await vi.waitFor(() => expect(threads).toMatchObject({ started: 3, live: 1 }));
            expect(threads.parses).toBe(1);
            cancel[0]!.abort();
            expect(await earlier).toBe('stopped');
            await vi.waitFor(() => expect(threads).toMatchObject({ parses: 2, live: 1 }));
            cancel[1]!.abort();
            expect(await later).toBe('stopped');
        });

        it('never runs more than two workers, however many workbooks open at once', async () => {
            const { port, fallbacks } = ahead();
            const raw = long_workbook();
            const on_first_rows = vi.fn();
            const opened = await Promise.all(Array.from({ length: 10 }, () => port.open(
                { raw, structure: false, firstRowsOf: 0 }, { on_first_rows })));
            expect(opened.map(({ firstRowsKept }) => firstRowsKept)).toEqual(Array(10).fill(true));
            expect(on_first_rows).toHaveBeenCalledTimes(10);
            expect(threads).toMatchObject({ started: 20, live: 0, parses: 10 });
            expect(threads.most).toBeLessThanOrEqual(2);
            expect(fallbacks).toEqual([]);
        });

        it('keeps the others waiting for a parse when one of them is cancelled', async () => {
            const { port } = ahead({ worker_path: never_done() });
            const cancel = [0, 1, 2].map(() => new AbortController());
            const opens = cancel.map(({ signal }) => port.open(
                { raw: workbook(), structure: false, firstRowsOf: 0 }, { signal, on_first_rows: () => {} },
            ).catch(() => 'stopped'));
            await vi.waitFor(() => expect(threads).toMatchObject({ started: 4, live: 1, parses: 1 }));
            cancel[1]!.abort();
            await new Promise((resolve) => setImmediate(resolve));
            expect(threads).toMatchObject({ started: 4, live: 1, parses: 1 });
            // The one cancelled never starts; the last follows the first.
            cancel[0]!.abort();
            await vi.waitFor(() => expect(threads).toMatchObject({ started: 5, live: 1, parses: 2 }));
            cancel[2]!.abort();
            expect(await Promise.all(opens)).toEqual(['stopped', 'stopped', 'stopped']);
        });

        it('stops for a cancel between the first rows and the workbook', async () => {
            const { port, fallbacks } = ahead();
            const cancel = new AbortController();
            const open = port.open({ raw: long_workbook(), structure: false, firstRowsOf: 0 },
                { signal: cancel.signal, on_first_rows: () => cancel.abort() });
            await expect(open).rejects.toMatchObject({ name: 'AbortError' });
            expect(threads).toMatchObject({ started: 1, live: 0 });
            expect(fallbacks).toEqual([]);
        });

        it('opens the workbook as usual when they cannot be read', async () => {
            const { port, fallbacks } = ahead({ worker_path: scripted('no-first-rows.js',
                `if (!('structure' in job)) process.exit(3); port.postMessage({ ok: false, message: 'parsed' });`) });
            const on_first_rows = vi.fn();
            await expect(port.open({ raw: workbook(), structure: false, firstRowsOf: 0 }, { on_first_rows }))
                .rejects.toThrow('parsed');
            expect(on_first_rows).not.toHaveBeenCalled();
            expect(fallbacks).toEqual([]);
        });

        it('parses on the calling thread when the worker dies after them, and does not say they hold', async () => {
            const { port, fallbacks } = ahead({ worker_path: scripted('dies.js',
                `if ('structure' in job) throw new Error('boom'); require(${JSON.stringify(worker_path)}); port.emit('message', job);`) });
            const raw = long_workbook();
            const on_first_rows = vi.fn();
            const opened = await port.open({ raw, structure: true, firstRowsOf: 0 }, { on_first_rows });
            expect(on_first_rows).toHaveBeenCalledOnce();
            expect(fallbacks).toHaveLength(1);
            expect(opened).not.toHaveProperty('firstRowsKept');
            expect_same_source(opened.source, await XlsxDataSource.create(raw));
        });
    });

    it('lets go at once of one cancelled while it waits, and keeps the others waiting', async () => {
        const { port } = opener({ worker_path: scripted('waited-for.js', 'setInterval(() => {}, 1000)') });
        const cancel = [0, 1, 2].map(() => new AbortController());
        const opens = cancel.map(({ signal }) => port.open({ raw: workbook(), structure: false }, { signal }).catch(() => 'stopped'));
        await vi.waitFor(() => expect(threads).toMatchObject({ started: 1, live: 1 }));
        cancel[1]!.abort();
        // The first is still parsing, and still the only one.
        expect(await opens[1]).toBe('stopped');
        await new Promise((resolve) => setImmediate(resolve));
        expect(threads).toMatchObject({ started: 1, live: 1 });
        cancel[0]!.abort();
        await vi.waitFor(() => expect(threads).toMatchObject({ started: 2, live: 1 }));
        cancel[2]!.abort();
        expect(await Promise.all(opens)).toEqual(['stopped', 'stopped', 'stopped']);
        expect(threads.most).toBe(1);
    });

    it('parses one workbook at a time', async () => {
        const { port } = opener();
        const opened = await Promise.all(['a', 'b', 'c'].map((text) => port.open({ raw: workbook(text), structure: false })));
        expect(opened.map(({ source }) => source.read_rows(0, 0, 1).rows[0]![0]!.raw)).toEqual(['a', 'b', 'c']);
        expect(threads).toMatchObject({ started: 3, live: 0, most: 1 });
    });
});
