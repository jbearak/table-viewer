// A workbook write as a job another thread can run: the job must survive
// structured clone, and the controller must stay correct across the wait.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { simulate_process_restart_for_tests } from '../viewer-controller';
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
            expect(Buffer.from(run_xlsx_workbook_write_job(job)).equals(Buffer.from(expected))).toBe(true);
        },
    );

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

    it('refuses a structure callback, which cannot cross a thread', () => {
        expect(() => xlsx_workbook_write_job(new Uint8Array(), [], {
            structure: { anchors: [], worksheets: [], onRestructured: () => {} },
        })).toThrow('callback');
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
