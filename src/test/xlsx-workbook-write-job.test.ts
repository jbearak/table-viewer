// A workbook write as a job another thread can run: the job must survive
// structured clone, and the controller must stay correct across the wait.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { profile_for, simulate_process_restart_for_tests } from '../viewer-controller';
import { current_structural_basis } from '../structural-editing-capability';
import { observe_xlsx_structure } from '../xlsx-structural-observation';
import { content_digest } from '../content-digest';
import type { PendingAppendedRow } from '../pending-changes';
import type { ViewerHost } from '../host-ports';
import type { PerFileState, WorksheetPendingEdits } from '../types';
import { write_xlsx_workbook_cell_edits, XlsxStructuralRefusalError } from '../xlsx-package';
import {
    run_xlsx_workbook_write_job,
    xlsx_workbook_write_error,
    xlsx_workbook_write_failure,
    xlsx_workbook_write_job,
    type XlsxWorkbookWriteJob,
} from '../xlsx-workbook-write-job';
import { capture_written_cells } from '../xlsx-cell-versions';
import { ZipPackage } from '../zip-package';
import { build_fixture_xlsx, cell, representative_workbook, row } from './helpers/xlsx-structure-fixture';
import { open_xlsx, part_text, with_parts, type OpenXlsx } from './helpers/xlsx-viewer';
import { fake_viewer_host } from './mocks/host-ports';
import * as vscode_mock from './mocks/vscode';

afterEach(() => {
    for (const panel of vscode_mock.__getPanels()) panel.dispose();
    vi.restoreAllMocks();
    vscode_mock.__reset();
    simulate_process_restart_for_tests();
});

const FIXTURES = join(__dirname, 'fixtures');
const HEADER_ON: PerFileState = { excelFirstRowHeaders: { Data: 'on' } };

/** A host whose writer runs each job as a worker thread receives it: cloned, after a wait. */
function cloning_host(before_write?: (job: XlsxWorkbookWriteJob) => Promise<void> | void) {
    const jobs: XlsxWorkbookWriteJob[] = [];
    const host: ViewerHost = {
        ...fake_viewer_host,
        xlsxWorkbookWriter: {
            async write(job) {
                jobs.push(job);
                await before_write?.(job);
                await new Promise((resolve) => setImmediate(resolve));
                return run_xlsx_workbook_write_job(structuredClone(job));
            },
        },
    };
    return { host, jobs };
}

describe('an XLSX workbook write job', () => {
    it.each(readdirSync(FIXTURES).filter((name) => name.endsWith('.xlsx')))(
        'writes %s the same after structured clone',
        (name) => {
            const raw = new Uint8Array(readFileSync(join(FIXTURES, name)));
            const worksheets = [{
                sheetIndex: 0,
                edits: [{ row: 0, col: 0, value: 'edited' }, { row: 3, col: 2, value: '42' }],
                link_edits: [{ row: 1, col: 0, link: { kind: 'external' as const, target: 'https://example.com/' } }],
            }];
            const expected = write_xlsx_workbook_cell_edits(raw, worksheets);
            const job = structuredClone(xlsx_workbook_write_job(raw, worksheets));
            expect(Buffer.from(run_xlsx_workbook_write_job(job).bytes).equals(Buffer.from(expected))).toBe(true);
        },
        // The UN DESA workbook takes ~1 s alone and passed 5 s on a loaded CI runner.
        60_000,
    );

    describe('its stored cells before and after', () => {
        /** The parts a job inflated from the package it was given or the one it wrote. */
        function run_counting_reads(job: XlsxWorkbookWriteJob) {
            const reads: string[] = [];
            const read = ZipPackage.prototype.read;
            const spy = vi.spyOn(ZipPackage.prototype, 'read').mockImplementation(function (this: ZipPackage, path) {
                reads.push(path);
                return read.call(this, path);
            });
            try {
                return { output: run_xlsx_workbook_write_job(job), sheet_reads: reads.filter((path) => path === '/xl/worksheets/sheet1.xml').length };
            } finally {
                spy.mockRestore();
            }
        }

        const raw = build_fixture_xlsx({
            sharedStrings: ['shared', 'other'],
            sheets: [{ name: 'Data', body: '<sheetData>'
                + '<row r="1"><c r="A1" t="s"><v>1</v></c><c r="B1" s="2"><v>0.5</v></c><c r="C1"><f>B1*2</f><v>1</v></c></row>'
                // A file may name one cell twice; the last one shows.
                + '<row r="2"><c r="A2"><v>1</v></c><c r="A2" s="1"><v>2</v></c></row>'
                + '</sheetData>' }],
        });
        const job = (
            edits: XlsxWorkbookWriteJob['worksheets'][number]['edits'],
            keys: readonly string[],
            worksheet: Partial<XlsxWorkbookWriteJob['worksheets'][number]> = {},
        ): XlsxWorkbookWriteJob => ({
            raw,
            worksheets: [{ sheetIndex: 0, edits, ...worksheet }],
            captureStoredCells: 'revisions',
            storedCellKeys: [{ sheetIndex: 0, keys }],
        });
        /** The same cells, read from the two files. */
        const scanned = (output: { readonly bytes: Uint8Array }, keys: readonly string[]) => {
            const sheets: unknown[] = [];
            capture_written_cells(raw, output.bytes, [{ sheetIndex: 0, keys }], (sheetIndex, cells) => sheets.push({ sheetIndex, cells }));
            return sheets;
        };

        it('come from the write itself, without another read of the worksheet', () => {
            const edits = [
                { row: 0, col: 0, value: 'typed' },
                { row: 0, col: 1, value: '75%' },
                { row: 0, col: 2, value: '' },
                { row: 0, col: 5, value: '=A1' },
                { row: 7, col: 0, value: 'x' },
            ];
            const keys = edits.map(({ row, col }) => `${row}:${col}`);
            const { output, sheet_reads } = run_counting_reads(job(edits, keys));
            expect(sheet_reads).toBe(1);
            expect(output.storedCells).toEqual(scanned(output, keys));
            expect(output.storedCells![0]!.cells[0]).toMatchObject({ before: { t: 's', v: '1', si: [{ n: 't', c: ['other'] }] } });
            expect(output.storedCells![0]!.cells[4]).toMatchObject({ before: null });
        });

        it('name the element that shows after a cell stored twice loses its last one', () => {
            const { output } = run_counting_reads(job([{ row: 1, col: 0, value: '', restore_absence: true }], ['1:0']));
            expect(output.storedCells).toEqual(scanned(output, ['1:0']));
            expect(output.storedCells![0]!.cells[0]).toMatchObject({ before: { s: 1, v: '2' }, after: { v: '1' } });
        });

        it('name it however the file spells it', () => {
            const spelled = build_fixture_xlsx({
                sheets: [{ name: 'Data', body: '<sheetData><row r="1"><c r="A1" t="s"><v>1</v></c ><c r="A1"><v>2</v></c></row></sheetData>' }],
                sharedStrings: ['zero', 'one'],
            });
            const output = run_xlsx_workbook_write_job({ ...job([{ row: 0, col: 0, value: '', restore_absence: true }], ['0:0']), raw: spelled });
            expect(output.storedCells![0]!.cells[0]).toMatchObject({ before: { v: '2' }, after: { t: 's', si: [{ n: 't', c: ['one'] }] } });
        });

        it.each<[string, XlsxWorkbookWriteJob['worksheets'][number]['edits'], readonly string[], Partial<XlsxWorkbookWriteJob['worksheets'][number]>]>([
            ['a cell this write did not touch', [{ row: 0, col: 1, value: '1' }], ['0:1', '0:0'], {}],
            ['a cut', [
                { row: 0, col: 1, value: '' },
                { row: 4, col: 1, value: '0.5', movedFrom: { row: 0, col: 1 } },
            ], ['0:2'], {}],
            ['a link edit', [{ row: 0, col: 1, value: '1' }], ['0:1', '3:0'], {
                link_edits: [{ row: 3, col: 0, link: { kind: 'external', target: 'https://example.com/' } }],
            }],
            ['a removed row', [{ row: 0, col: 1, value: '1' }], ['0:1'], {
                row_changes: { sourceRowCount: 2, removeRows: [1], appendRows: [] },
            }],
        ])('are read from both files when the write also makes or is asked for %s', (_name, edits, keys, worksheet) => {
            const { output, sheet_reads } = run_counting_reads(job(edits, keys, worksheet));
            expect(sheet_reads).toBeGreaterThan(1);
            expect(output.storedCells).toEqual(scanned(output, keys));
        });
    });

    it('rebuilds a structural refusal with its worksheet, and any other error with its message', () => {
        const refusal = xlsx_workbook_write_error(structuredClone(xlsx_workbook_write_failure(
            new XlsxStructuralRefusalError('no', 2),
        )));
        expect(refusal).toBeInstanceOf(XlsxStructuralRefusalError);
        expect(refusal).toMatchObject({ message: 'no', sheetIndex: 2 });
        const other = xlsx_workbook_write_error(structuredClone(xlsx_workbook_write_failure(new TypeError('bad'))));
        expect(other).not.toBeInstanceOf(XlsxStructuralRefusalError);
        expect(other.message).toBe('bad');
    });
});

describe('a save whose workbook is written off the controller thread', () => {
    function removal(viewer: OpenXlsx): Partial<WorksheetPendingEdits> {
        return {
            rowLayout: {
                runs: [{ kind: 'source', start: 1, count: 6 }],
                removedSourceRows: [{ start: 2, count: 1 }],
                discardedPendingRows: [],
            },
            structuralBasis: viewer.basis(0),
        };
    }

    async function saved_bytes(
        host: ViewerHost | undefined,
        save: (viewer: OpenXlsx) => Parameters<OpenXlsx['save']>[0],
        raw: Uint8Array,
        state?: PerFileState,
    ) {
        const viewer = await open_xlsx(raw, { ...(state === undefined ? {} : { state }), ...(host ? { host } : {}) });
        const result = await viewer.save(save(viewer));
        const bytes = viewer.file.bytes;
        viewer.dispose();
        return { result, bytes, writes: viewer.file.writes.length };
    }

    it.each([
        ['a cell edit whose dependents lose their cached results', (_viewer: OpenXlsx) => [
            { sheetIndex: 0, cells: { '3:1': { value: '70', base: '7' } } },
        ]],
        ['a row delete with a cell edit', (viewer: OpenXlsx) => [
            { sheetIndex: 0, structural: removal(viewer), cells: { '3:1': { value: '70', base: '7' } } },
        ]],
    ])('writes the same bytes as an in-process save: %s', async (_name, save) => {
        const raw = representative_workbook({ calcChain: true });
        const in_process = await saved_bytes(undefined, save, raw, HEADER_ON);
        vscode_mock.__reset();
        simulate_process_restart_for_tests();
        const { host, jobs } = cloning_host();
        const off_thread = await saved_bytes(host, save, raw, HEADER_ON);
        expect(jobs).toHaveLength(1);
        expect(off_thread.result).toMatchObject({ success: true });
        expect(in_process.result).toMatchObject({ success: true });
        expect(Buffer.from(off_thread.bytes).equals(Buffer.from(in_process.bytes))).toBe(true);
        expect(Buffer.from(off_thread.bytes).equals(Buffer.from(raw))).toBe(false);
    });

    it('writes the same bytes as an in-process save: an inserted row, an appended row, and a cell edit', async () => {
        const raw = representative_workbook({ calcChain: true });
        const run = async (host: ViewerHost | undefined) => {
            const viewer = await open_xlsx(raw, { state: HEADER_ON, ...(host ? { host } : {}) });
            const insert = await viewer.insert({ requestId: 'insert', anchor: 4, side: 'after' });
            await viewer.settle('insert', true);
            const append = await viewer.append('append', 1);
            await viewer.settle('append', true);
            const rows: PendingAppendedRow[] = [
                {
                    id: insert.rowIds![0]!,
                    origin: 'insert',
                    cells: { 0: { value: 'Grape' }, 1: { value: '4' } },
                    formatTemplateId: insert.formatTemplate!.id,
                    createdOrder: 1,
                },
                {
                    id: append.rowIds![0]!,
                    cells: { 0: { value: 'Kiwi' } },
                    formatTemplateId: append.formatTemplate!.id,
                    createdOrder: 2,
                },
            ];
            const result = await viewer.save([{
                sheetIndex: 0,
                structural: {
                    formatTemplates: [insert.formatTemplate!, append.formatTemplate!]
                        .filter((template, index, all) => all.findIndex((other) => other.id === template.id) === index),
                    appendedRows: rows,
                    appendBasis: append.appendBasis!,
                    rowLayout: {
                        runs: [
                            { kind: 'source', start: 1, count: 4 },
                            { kind: 'pending', ids: [insert.rowIds![0]!] },
                            { kind: 'source', start: 5, count: 2 },
                        ],
                        removedSourceRows: [],
                        discardedPendingRows: [],
                    },
                    structuralBasis: viewer.basis(0),
                },
                cells: { '3:1': { value: '70', base: '7' } },
            }]);
            const bytes = viewer.file.bytes;
            viewer.dispose();
            return { result, bytes };
        };
        const in_process = await run(undefined);
        vscode_mock.__reset();
        simulate_process_restart_for_tests();
        const { host, jobs } = cloning_host();
        const off_thread = await run(host);
        expect(jobs).toHaveLength(1);
        expect(jobs[0]!.structure?.worksheets[0]?.insertedRowFormats.size).toBe(1);
        expect(jobs[0]!.structure?.worksheets[0]?.appendedRowFormats).toHaveLength(1);
        expect(off_thread.result).toMatchObject({ success: true });
        expect(in_process.result).toMatchObject({ success: true });
        expect(Buffer.from(off_thread.bytes).equals(Buffer.from(in_process.bytes))).toBe(true);
    });

    it('writes the same bytes as an in-process plan: inserted columns with their formats', async () => {
        const raw = representative_workbook();
        const path = '/tmp/pending-columns.xlsx';
        const profile = profile_for(path);
        const source = await profile.build_source(raw, path, HEADER_ON);
        const basis = current_structural_basis(
            'xlsx',
            { digest: content_digest(raw), xlsxStructure: observe_xlsx_structure(raw) },
            source.meta().sheets[0]!,
            0,
        )!;
        const { host, jobs } = cloning_host();
        const plan = (writer?: ViewerHost['xlsxWorkbookWriter']) => profile.plan_save!({
            source,
            file_path: path,
            ...(writer ? { xlsx_workbook_writer: writer } : {}),
            worksheets: [{
                sheet_index: 0,
                edits: {},
                wanted_bases: new Set(),
                dirty_edits: {},
                structural_changes: {
                    formatTemplates: [],
                    appendedRows: [],
                    tailRemovals: [],
                    conflicts: [],
                    columnLayout: {
                        columns: [
                            { kind: 'source', sourceColumn: 0 },
                            { kind: 'source', sourceColumn: 1 },
                            { kind: 'pending', pendingColumnId: 'col-a' },
                            { kind: 'source', sourceColumn: 2 },
                            { kind: 'source', sourceColumn: 3 },
                            { kind: 'source', sourceColumn: 4 },
                            { kind: 'source', sourceColumn: 5 },
                            { kind: 'pending', pendingColumnId: 'col-b' },
                        ],
                        removedSourceColumns: [],
                        discardedPendingColumns: [],
                    },
                    pendingColumns: [
                        { id: 'col-a', header: 'Discount', cells: { 's:2': { value: '0.1' } }, format: { kind: 'source', sourceColumn: 1 }, createdOrder: 1 },
                        { id: 'col-b', header: 'Note', cells: { 's:1': { value: 'first' } }, format: { kind: 'default' }, createdOrder: 2 },
                    ],
                    structuralBasis: basis,
                },
            }],
        });
        const in_process = plan().produce(raw) as Uint8Array;
        const off_thread = await plan(host.xlsxWorkbookWriter).produce(raw);
        source.close();
        expect(jobs).toHaveLength(1);
        expect(jobs[0]!.structure?.worksheets[0]?.insertedColumnFormats.size).toBe(2);
        expect(Buffer.from(off_thread).equals(Buffer.from(in_process))).toBe(true);
        expect(Buffer.from(in_process).equals(Buffer.from(raw))).toBe(false);
    });

    it('reports a refusal from the writer as the in-process save does', async () => {
        const body_rows = Array.from({ length: 200 }, (_, index) => row(index + 2, [cell(`A${index + 2}`, index)]));
        const raw = build_fixture_xlsx({
            sheets: [
                {
                    name: 'Data',
                    body: `<sheetData>${row(1, [cell('A1', 'n')])}${body_rows.join('')}</sheetData>`
                        + '<conditionalFormatting sqref="A2:A201"><cfRule type="expression" dxfId="0" priority="1"><formula>Other!$B2&gt;0</formula></cfRule></conditionalFormatting>',
                },
                { name: 'Other', body: `<sheetData>${row(1, [cell('B1', 1)])}</sheetData>` },
            ],
        });
        const { host, jobs } = cloning_host();
        const viewer = await open_xlsx(raw, { host });
        const removed = Array.from({ length: 70 }, (_, index) => ({ start: 2 + index * 2, count: 1 }));
        const result = await viewer.save([{
            sheetIndex: 0,
            structural: {
                rowLayout: { runs: [{ kind: 'source', start: 0, count: 201 }], removedSourceRows: removed, discardedPendingRows: [] },
                structuralBasis: viewer.basis(0),
            },
        }]);
        expect(jobs).toHaveLength(1);
        expect(result).toMatchObject({
            success: false,
            rejection: {
                reason: 'structuralConflict',
                structuralReason: 'unsupportedStructure',
                worksheetOperationIndex: 0,
                message: "Can't save these row and column changes: they would split the conditional formatting on Data!A2:A131 into more than 64 rules.",
            },
        });
        expect(viewer.file.writes).toHaveLength(0);
    });

    it('refuses to write when the file changes while the workbook is written', async () => {
        const raw = representative_workbook();
        let viewer!: OpenXlsx;
        const { host } = cloning_host(() => {
            viewer.file.bytes = new Uint8Array([...raw, 0]);
            viewer.file.mtime += 1;
        });
        viewer = await open_xlsx(raw, { host, state: HEADER_ON });
        const result = await viewer.save([{ sheetIndex: 0, cells: { '3:1': { value: '70', base: '7' } } }]);
        expect(result).toMatchObject({ success: false });
        expect(viewer.file.writes).toHaveLength(0);
        expect(viewer.warning).toHaveBeenCalledWith(
            'The file changed before the save could finish. No pending edits were written; try saving again.',
        );
    });

    it('refuses to write over bytes a refresh adopted while the workbook was written, even at the same size and time', async () => {
        const raw = representative_workbook();
        const other = with_parts(raw, { 'xl/worksheets/sheet2.xml': part_text(raw, 'xl/worksheets/sheet2.xml')!.replace('</sheetData>', '<row r="40"><c r="A40"><v>1</v></c></row></sheetData>') });
        let viewer!: OpenXlsx;
        const snapshots = () => viewer.messages().filter((message) => message.type === 'workbookSnapshot').length;
        const { host } = cloning_host(async () => {
            // Same stat as before: only a content check can tell.
            vscode_mock.__setStatImplementation(async () => ({ size: raw.length, mtime: 1 }));
            viewer.file.bytes = other;
            const before = snapshots();
            void vscode_mock.__getWatchers()[0]!.__fireChange();
            await vi.waitFor(() => expect(snapshots()).toBeGreaterThan(before), { timeout: 10_000, interval: 5 });
        });
        viewer = await open_xlsx(raw, { host, state: HEADER_ON });
        const result = await viewer.save([{ sheetIndex: 0, cells: { '3:1': { value: '70', base: '7' } } }]);
        expect(result).toMatchObject({ success: false });
        expect(viewer.file.writes).toHaveLength(0);
        expect(viewer.file.bytes).toBe(other);
    });

    it('refuses a header change while the workbook is written, so the save\'s authority holds', async () => {
        const raw = representative_workbook();
        let viewer!: OpenXlsx;
        const snapshots = () => viewer.messages().filter((message) => message.type === 'workbookSnapshot') as unknown as {
            snapshot: { generation: number; sourceGeneration: number };
        }[];
        const { host } = cloning_host(async () => {
            const basis = snapshots().at(-1)!.snapshot;
            await vscode_mock.__getPanels()[0]!.__receive({
                type: 'setExcelFirstRowHeader',
                sheetIndex: 0,
                sheetName: 'Data',
                enabled: false,
                requestId: 'header-off',
                generation: basis.generation,
                sourceGeneration: basis.sourceGeneration,
            });
        });
        viewer = await open_xlsx(raw, { host, state: HEADER_ON });
        const result = await viewer.save([{ sheetIndex: 0, cells: { '3:1': { value: '70', base: '7' } } }]);
        expect(result).toMatchObject({ success: true });
        expect(viewer.file.writes).toHaveLength(1);
        expect(viewer.durable().excelFirstRowHeaders).toEqual({ Data: 'on' });
        expect(JSON.stringify(viewer.messages())).toContain('Wait for the save to finish before changing the header row.');
    });

    it('writes nothing when the viewer closes while the workbook is written', async () => {
        const raw = representative_workbook();
        let viewer!: OpenXlsx;
        const { host, jobs } = cloning_host(() => viewer.dispose());
        viewer = await open_xlsx(raw, { host, state: HEADER_ON });
        await viewer.save([{ sheetIndex: 0, cells: { '3:1': { value: '70', base: '7' } } }]).catch(() => undefined);
        expect(jobs).toHaveLength(1);
        expect(viewer.file.writes).toHaveLength(0);
    });

    it('shows a writer failure as a failed save', async () => {
        const raw = representative_workbook();
        const error = vi.spyOn(vscode_mock.window, 'showErrorMessage');
        const viewer = await open_xlsx(raw, {
            state: HEADER_ON,
            host: { ...fake_viewer_host, xlsxWorkbookWriter: { write: async () => { throw new Error('boom'); } } },
        });
        const result = await viewer.save([{ sheetIndex: 0, cells: { '3:1': { value: '70', base: '7' } } }]);
        expect(result).toMatchObject({ success: false });
        expect(viewer.file.writes).toHaveLength(0);
        expect(error).toHaveBeenCalledWith('Failed to save: boom');
        expect(part_text(viewer.file.bytes, 'xl/worksheets/sheet1.xml')).toBe(part_text(raw, 'xl/worksheets/sheet1.xml'));
    });
});
