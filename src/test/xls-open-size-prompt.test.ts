import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { attach_viewer, profile_for } from '../viewer-controller';
import { XlsDataSource } from '../data-source/xls-source';
import { estimate_xls_open_bytes, parse_xls_streaming } from '../parse-xls';
import { FileSizeLimitExceededError } from '../spreadsheet-safety';
import type { HostMessage } from '../types';
import { with_in_memory_authority_transactions } from '../state-authority';
import { versioned_state_store } from './helpers/versioned-state-store';
import {
    biff8_workbook,
    biff_record,
    blank_cell,
    dense_mulrk_workbook,
    dimension,
    label_cell,
    merge_cells,
    mulrk_cells,
    number_cell,
    number_format,
    shared_string_cell,
    shared_strings,
    xf,
} from './helpers/biff8-workbook';
import { fake_viewer_host } from './mocks/host-ports';
import * as vscode_mock from './mocks/vscode';

const MIB = 1024 * 1024;

// 400 rows of 255 numbers: a 0.6 MB file whose 102,000 cells take far more
// than 1 MiB to open.
const DENSE = dense_mulrk_workbook(400, 255);
const SMALL = biff8_workbook([], [{ name: 'Sheet1', records: [dimension(1, 1), number_cell(0, 0, 1)] }]);

function open_xls(path: string, bytes: Buffer) {
    vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
    vscode_mock.__setReadFileImplementation(async () => new Uint8Array(bytes));
    const panel = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'table');
    const controller = attach_viewer(
        panel as unknown as Parameters<typeof attach_viewer>[0],
        vscode_mock.Uri.file(path) as unknown as vscode.Uri,
        with_in_memory_authority_transactions(versioned_state_store().store),
        profile_for(path, fake_viewer_host.config),
        fake_viewer_host,
        { requestClose: () => panel.dispose() },
    );
    panel.onDidDispose(() => controller.dispose());
    return panel;
}

function initial_row_counts(panel: { __messages: unknown[] }): number[] {
    return (panel.__messages as HostMessage[]).flatMap((message) =>
        message.type === 'workbookSnapshot' && message.snapshot.presentation === 'initial'
            ? [message.snapshot.meta.sheets[0].rowCount]
            : []);
}

function refresh_row_counts(panel: { __messages: unknown[] }): number[] {
    return (panel.__messages as HostMessage[]).flatMap((message) =>
        message.type === 'workbookSnapshot' && message.snapshot.presentation === 'refresh'
            ? [message.snapshot.meta.sheets[0].rowCount]
            : []);
}

beforeEach(() => {
    for (const panel of vscode_mock.__getPanels()) panel.dispose();
    vi.restoreAllMocks();
    vscode_mock.__reset();
});

describe('an .xls whose cells pass the file-size limit in memory', () => {
    it('is estimated from its records, before any cell is read', () => {
        expect(DENSE.byteLength).toBeLessThan(MIB);
        let refused: unknown;
        try {
            parse_xls_streaming(DENSE, { maxOpenBytes: MIB });
        } catch (error) {
            refused = error;
        }
        expect(refused).toBeInstanceOf(FileSizeLimitExceededError);
        const { actualBytes, limitBytes, estimatedOpenBytes } = refused as FileSizeLimitExceededError;
        expect({ actualBytes, limitBytes }).toEqual({ actualBytes: DENSE.byteLength, limitBytes: MIB });
        expect(estimatedOpenBytes).toBe(estimate_xls_open_bytes(DENSE));
        expect(parse_xls_streaming(DENSE).sheets[0].rowCount).toBe(400);
        expect(parse_xls_streaming(SMALL, { maxOpenBytes: MIB }).sheets[0].rowCount).toBe(1);
    });

    it('prices repeated numbers far below distinct ones', () => {
        // 102,000 numbers, each in its own store slot, at 12 + 17 bytes;
        // whatever is left over is the Workbook stream and distinct numbers.
        const cells = 400 * 255 * (12 + 17);
        const repeated = estimate_xls_open_bytes(DENSE) - cells;
        expect(repeated).toBeGreaterThan(0);
        // 7 distinct values, and the stream, which is smaller than the file.
        expect(repeated).toBeLessThan(DENSE.byteLength + 7 * 170 * 2);
        const all_distinct = dense_mulrk_workbook(400, 255, (r, c) => r * 255 + c);
        const distinct = estimate_xls_open_bytes(all_distinct) - cells - all_distinct.byteLength;
        // 102,000 distinct numbers at 170 bytes, counted by a sketch to a few percent.
        expect(distinct).toBeGreaterThan(102_000 * 170 * 0.9);
        expect(distinct).toBeLessThan(102_000 * 170 * 1.1);
    });

    it('prices a number once per number format it is shown in, at its formatted length', () => {
        // 200 rows of one number each, shown in 64 columns of 64 custom
        // formats, each adding 200 literal characters: 12,800 distinct texts.
        const sheet = (formats: number) => {
            const globals = Array.from({ length: 64 }, (_unused, col) => [
                number_format(164 + col, `0"${String(col).padStart(3, '0')}${'a'.repeat(197)}"`),
                xf(0, 164 + (col % formats)),
            ]).flat();
            const records = [dimension(200, 64)];
            for (let row = 0; row < 200; row++) {
                const record = mulrk_cells(row, 0, Array(64).fill(row));
                for (let col = 0; col < 64; col++) record.writeUInt16LE(col, 8 + 6 * col);
                records.push(record);
            }
            return biff8_workbook(globals, [{ name: 'Sheet1', records }]);
        };
        const cells = 200 * 64 * (12 + 17);
        const many = estimate_xls_open_bytes(sheet(64)) - cells;
        const one = estimate_xls_open_bytes(sheet(1)) - cells;
        // 12,800 texts of about 202 characters, each at 170 bytes plus its length.
        expect(many).toBeGreaterThan(12_800 * (170 + 200) * 0.9);
        expect(many).toBeLessThan(12_800 * (170 + 205) * 1.1 + sheet(64).byteLength);
        // Under one format, the 200 numbers are 200 texts.
        expect(one).toBeLessThan(200 * (170 + 205) * 1.1 + sheet(1).byteLength);
    });

    it('counts numbers a file chose to collide under an unsalted hash as distinct', () => {
        // 50,000 distinct numbers whose low words cancel the sketch's hash as
        // it was before it was salted, so that every one hashed alike.
        const mix32 = (value: number) => {
            let h = value;
            h ^= h >>> 16;
            h = Math.imul(h, 0x85EBCA6B);
            h ^= h >>> 13;
            h = Math.imul(h, 0xC2B2AE35);
            h ^= h >>> 16;
            return h >>> 0;
        };
        const numbers = (gamed: boolean) => {
            const f64 = new Float64Array(1);
            const u32 = new Uint32Array(f64.buffer);
            const records = [dimension(200, 250)];
            for (let i = 0; i < 50_000; i++) {
                u32[1] = 0x3FF00000 + i;
                // No XF records, so every cell's format key is -1.
                u32[0] = gamed ? (0x1234567 ^ mix32(u32[1] ^ mix32(-1 ^ 0x9E3779B9))) >>> 0 : mix32(i * 7919 + 1);
                records.push(number_cell(Math.floor(i / 250), i % 250, f64[0]));
            }
            return biff8_workbook([], [{ name: 'Sheet1', records }]);
        };
        const honest = estimate_xls_open_bytes(numbers(false));
        const gamed = estimate_xls_open_bytes(numbers(true));
        // 50,000 distinct numbers at 170 bytes and more each.
        expect(honest).toBeGreaterThan(50_000 * 170);
        expect(gamed).toBeGreaterThan(honest * 0.9);
        expect(gamed).toBeLessThan(honest * 1.1);
    });

    it('refuses a sheet it cannot open before asking about its memory', () => {
        const refusal = (records: Buffer[]) => {
            try {
                parse_xls_streaming(biff8_workbook([], [{ name: 'Sheet1', records }]), { maxOpenBytes: 1 });
            } catch (error) {
                return error;
            }
            return undefined;
        };
        const cells = Array.from({ length: 100 }, (_unused, row) => mulrk_cells(row, 0, Array(200).fill(row)));
        const too_tall = refusal([dimension(2_000_000, 200), ...cells]);
        expect(too_tall).not.toBeInstanceOf(FileSizeLimitExceededError);
        expect((too_tall as Error).message).toMatch(/too many rows/);
        const too_merged = refusal([
            dimension(100, 200), ...cells,
            ...Array.from({ length: 11 }, (_unused, block) => merge_cells(Array.from({ length: 1000 }, (_unused2, i) =>
                [block * 1000 + i, block * 1000 + i, 0, 1] as const))),
        ]);
        expect(too_merged).not.toBeInstanceOf(FileSizeLimitExceededError);
        expect((too_merged as Error).message).toMatch(/too many merged ranges/);
    });

    it('prices each shared string a sheet shows once, for its entry in that sheet\'s text pool', () => {
        const strings = shared_strings(Array.from({ length: 2000 }, (_unused, i) => `s${i}`));
        const sheet = (index: (row: number) => number) => ({
            name: 'Sheet',
            records: [dimension(2000, 1), ...Array.from({ length: 2000 }, (_unused, row) => shared_string_cell(row, 0, index(row)))],
        });
        const one_string = estimate_xls_open_bytes(biff8_workbook([strings], [sheet(() => 0)]));
        const all_strings = estimate_xls_open_bytes(biff8_workbook([strings], [sheet((row) => row)]));
        // The files differ only in which strings the cells show.
        expect(all_strings - one_string).toBe(1999 * 100);
        // A second sheet showing them pools them again; an index past the
        // table shows "" and pools nothing.
        const two_sheets = estimate_xls_open_bytes(biff8_workbook([strings], [sheet((row) => row), sheet((row) => row)]));
        const one_and_empty = estimate_xls_open_bytes(biff8_workbook([strings], [sheet((row) => row), sheet((row) => 5000 + row)]));
        expect(two_sheets - one_and_empty).toBe(2000 * 100);
    });

    it('prices each LABEL\'s text for its entry in the text pool', () => {
        const sheet = (cell: (row: number) => Buffer) => biff8_workbook([], [{
            name: 'Sheet',
            records: [dimension(2000, 1), ...Array.from({ length: 2000 }, (_unused, row) => cell(row))],
        }]);
        // An empty LABEL is 3 bytes longer than a BLANK: those bytes in the
        // stream, its 9 bytes of record text at 3 each, and its pool entry.
        expect(estimate_xls_open_bytes(sheet((row) => label_cell(row, 0, '')))
            - estimate_xls_open_bytes(sheet((row) => blank_cell(row, 0))))
            .toBe(2000 * (3 + 3 * 9 + 100));
    });

    it('prices a MULRK\'s cells in its CONTINUE records, those inside the sheet as distinct', () => {
        // One MULRK of 200 equal numbers, the last 100 in a CONTINUE record,
        // and the same MULRK whole (what a 65,536-cell MULRK does at 1,369).
        const data = mulrk_cells(0, 0, Array(200).fill(1)).subarray(4);
        const split = [biff_record(0x00BD, data.subarray(0, 4 + 6 * 100)), biff_record(0x003C, data.subarray(4 + 6 * 100))];
        const whole = [biff_record(0x00BD, data)];
        const workbook = (cols: number, records: Buffer[]) =>
            biff8_workbook([], [{ name: 'Sheet1', records: [dimension(1, cols), ...records] }]);
        const parsed = new XlsDataSource(workbook(200, split));
        expect(parsed.read_rows(0, 0, 1).rows[0].map((cell) => cell?.raw)).toEqual(Array(200).fill('1'));
        // The record's own bytes hold 99 whole cells before the 2 bytes a
        // MULRK ends with; the other 101 are not sampled, so each is priced
        // as a distinct number with its text (180). The split adds a header.
        expect(estimate_xls_open_bytes(workbook(200, split)) - estimate_xls_open_bytes(workbook(200, whole)))
            .toBe(101 * 180 + 4);
        // Past the sheet's 100 columns they are dropped when it is filled:
        // of the 101, only the one in column 99 is priced.
        expect(estimate_xls_open_bytes(workbook(100, split)) - estimate_xls_open_bytes(workbook(100, whole)))
            .toBe(180 + 4);
    });

    it('prices the store slots of a sheet whose DIMENSION is missing from its cells', () => {
        const rows = Array.from({ length: 200 }, (_unused, row) => mulrk_cells(row, 0, Array(255).fill(row)));
        const declared = estimate_xls_open_bytes(biff8_workbook([], [{ name: 'Sheet1', records: [dimension(200, 255), ...rows] }]));
        const missing = estimate_xls_open_bytes(biff8_workbook([], [{ name: 'Sheet1', records: rows }]));
        const zeroed = estimate_xls_open_bytes(biff8_workbook([], [{ name: 'Sheet1', records: [dimension(0, 0), ...rows] }]));
        // Only the DIMENSION record's own bytes and table entry differ, not 51,000 slots.
        expect(Math.abs(declared - missing)).toBeLessThan(100);
        expect(zeroed).toBe(declared);
    });

    it('prices each record the scan keeps, as an empty BLANK costs no cell', () => {
        const blanks = (count: number) => biff8_workbook([], [{ name: 'Sheet1', records: [
            dimension(1, 1), number_cell(0, 0, 1), ...Array.from({ length: count }, () => biff_record(0x0201, Buffer.alloc(0))),
        ] }]);
        // Each: its 4 bytes in the stream, and 16 in the record table.
        expect(estimate_xls_open_bytes(blanks(5000)) - estimate_xls_open_bytes(blanks(0))).toBe(5000 * (4 + 16));
    });

    it('does not ask about a 31 MB sheet of repeated numbers at the default limit', () => {
        // 5.1 M cells of 20,254 values: it opens in about 0.5 s at +250 MB.
        const sheet = dense_mulrk_workbook(20_000, 255, (r, c) => (r + c) % 100_000);
        expect(sheet.byteLength).toBeGreaterThan(30e6);
        expect(estimate_xls_open_bytes(sheet)).toBeLessThan(256 * MIB);
    });

    it('asks with the large-file prompt, once, and opens when the user confirms', async () => {
        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 1);
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage')
            .mockResolvedValue('Open Anyway' as never);
        const panel = open_xls('/tmp/dense-confirmed.xls', DENSE);

        await panel.__receive({ type: 'ready' });
        await vi.waitFor(() => expect(initial_row_counts(panel)).toEqual([400]));

        expect(warning).toHaveBeenCalledOnce();
        expect(warning).toHaveBeenCalledWith(
            'This file exceeds the configured threshold for file size or estimated memory.',
            expect.objectContaining({
                modal: true,
                detail: expect.stringMatching(
                    /^The file is 0\.\d MiB, but opening it may take up to about \d+(\.\d)? MiB of memory\. Table Viewer is configured to ask before opening files larger than 1 MiB\./,
                ),
            }),
            'Open Anyway',
            'Change Limit',
        );
    });

    it('reloads an admitted file without asking until its estimate passes twice the admitted one', async () => {
        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 1);
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage')
            .mockResolvedValue('Open Anyway' as never);
        // Every file is under 1 MiB on disk; only the estimate asks.
        const [admitted, grown, doubled] = [200, 300, 500].map((rows) => dense_mulrk_workbook(rows, 255));
        expect(doubled.byteLength).toBeLessThan(MIB);
        const estimate = (sheet: Buffer) => estimate_xls_open_bytes(sheet) / estimate_xls_open_bytes(admitted);
        expect(estimate(grown)).toBeGreaterThan(1.4);
        expect(estimate(grown)).toBeLessThan(1.6);
        expect(estimate(doubled)).toBeGreaterThan(2.4);
        expect(estimate(doubled)).toBeLessThan(2.6);

        const panel = open_xls('/tmp/dense-reloaded.xls', admitted);
        await panel.__receive({ type: 'ready' });
        await vi.waitFor(() => expect(initial_row_counts(panel)).toEqual([200]));
        expect(warning).toHaveBeenCalledOnce();

        const change_to = async (sheet: Buffer, mtime: number, rows: number) => {
            vscode_mock.__setStatImplementation(async () => ({ size: sheet.byteLength, mtime }));
            vscode_mock.__setReadFileImplementation(async () => new Uint8Array(sheet));
            await vscode_mock.__getWatchers()[0].__fireChange();
            await vi.waitFor(() => expect(refresh_row_counts(panel)).toContain(rows));
        };
        await change_to(grown, 2, 300);
        expect(warning).toHaveBeenCalledOnce();

        await change_to(doubled, 3, 500);
        expect(warning).toHaveBeenCalledTimes(2);
        expect(warning).toHaveBeenLastCalledWith(
            'This file exceeds the configured threshold for file size or estimated memory.',
            expect.objectContaining({
                detail: expect.stringContaining('but opening it may take up to about'),
            }),
            'Open Anyway',
            'Change Limit',
        );
    });

    it('keeps an .xls admitted for its file size from asking about its estimate', async () => {
        // Admitted past a 0.25 MiB limit on its size, the file's estimate was
        // never checked; it is taken on the admitted open, so the reload at
        // the same size does not ask about it.
        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 0.25);
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage')
            .mockResolvedValue('Open Anyway' as never);
        const panel = open_xls('/tmp/dense-size-admitted.xls', DENSE);
        await panel.__receive({ type: 'ready' });
        await vi.waitFor(() => expect(initial_row_counts(panel)).toEqual([400]));
        expect(warning).toHaveBeenCalledOnce();
        expect(warning.mock.calls[0][1]).toMatchObject({
            detail: expect.not.stringContaining('but opening it'),
        });

        const same_size = dense_mulrk_workbook(401, 255);
        vscode_mock.__setStatImplementation(async () => ({ size: same_size.byteLength, mtime: 2 }));
        vscode_mock.__setReadFileImplementation(async () => new Uint8Array(same_size));
        await vscode_mock.__getWatchers()[0].__fireChange();
        await vi.waitFor(() => expect(refresh_row_counts(panel)).toContain(401));
        expect(warning).toHaveBeenCalledOnce();
    });

    it('asks again when the file is replaced by one over twice as large while the dialog is open', async () => {
        const before = dense_mulrk_workbook(400, 255);
        const replacement = dense_mulrk_workbook(1700, 255);
        expect(estimate_xls_open_bytes(replacement)).toBeGreaterThan(4 * estimate_xls_open_bytes(before));
        let bytes = before;
        let mtime = 1;
        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 0.5);
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime }));
        vscode_mock.__setReadFileImplementation(async () => new Uint8Array(bytes));
        let confirm!: (choice: 'openAnyway') => void;
        const dialog = vi.spyOn(fake_viewer_host.ui, 'show_file_size_limit_dialog')
            .mockImplementationOnce(() => new Promise((resolve) => { confirm = resolve; }))
            .mockResolvedValue('openAnyway');
        const panel = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'table');
        const path = '/tmp/dense-replaced.xls';
        const controller = attach_viewer(
            panel as unknown as Parameters<typeof attach_viewer>[0],
            vscode_mock.Uri.file(path) as unknown as vscode.Uri,
            with_in_memory_authority_transactions(versioned_state_store().store),
            profile_for(path, fake_viewer_host.config),
            fake_viewer_host,
            { requestClose: () => panel.dispose() },
        );
        panel.onDidDispose(() => controller.dispose());
        const ready = panel.__receive({ type: 'ready' });
        await vi.waitFor(() => expect(dialog).toHaveBeenCalledOnce());
        expect(dialog.mock.calls[0][0].actualBytes).toBe(before.byteLength);

        // Replaced after the dialog appeared, before Open Anyway.
        bytes = replacement;
        mtime = 2;
        confirm('openAnyway');
        await ready;
        await vi.waitFor(() => expect(initial_row_counts(panel)).toEqual([1700]));
        // The replacement was not what the user admitted, so it asked about it.
        expect(dialog).toHaveBeenCalledTimes(2);
        // Its size, over twice the admitted file's, is what asked.
        expect(dialog.mock.calls[1][0].actualBytes).toBe(replacement.byteLength);

        // What was adopted is admitted: a same-size reload does not ask.
        bytes = dense_mulrk_workbook(1700, 255, (row, col) => (row + col) % 5);
        expect(bytes.byteLength).toBe(replacement.byteLength);
        mtime = 3;
        await vscode_mock.__getWatchers()[0].__fireChange();
        await vi.waitFor(() => expect(refresh_row_counts(panel)).toContain(1700));
        expect(dialog).toHaveBeenCalledTimes(2);
    });

    it('compares against an original the Open Anyway covers instead of degrading', async () => {
        // Both sides pass a 1 MiB limit in memory; the original is a little smaller.
        const modified = DENSE;
        const original = dense_mulrk_workbook(380, 255, (r, c) => (r + c + 1) % 7);
        const side = (resource: unknown) => (String((resource as { fsPath?: string }).fsPath ?? resource)
            .includes('original') ? original : modified);
        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 1);
        vscode_mock.__setStatImplementation(async (resource) => ({ size: side(resource).byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async (resource) => new Uint8Array(side(resource)));
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage')
            .mockResolvedValue('Open Anyway' as never);
        const panel = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'table');
        const path = '/tmp/compare-modified.xls';
        const controller = attach_viewer(
            panel as unknown as Parameters<typeof attach_viewer>[0],
            vscode_mock.Uri.file(path) as unknown as vscode.Uri,
            with_in_memory_authority_transactions(versioned_state_store().store),
            profile_for(path, fake_viewer_host.config),
            fake_viewer_host,
            {
                requestClose: () => panel.dispose(),
                compare: { originalUri: vscode_mock.Uri.file('/tmp/compare-original.xls') as unknown as vscode.Uri },
            },
        );
        panel.onDidDispose(() => controller.dispose());
        await panel.__receive({ type: 'ready' });
        await vi.waitFor(() => expect(initial_row_counts(panel)).toEqual([400]));

        // One prompt, for the modified side; no "Table compare is unavailable".
        expect(warning).toHaveBeenCalledOnce();
        const snapshot = (panel.__messages as HostMessage[]).find((message) =>
            message.type === 'workbookSnapshot' && message.snapshot.presentation === 'initial');
        expect(snapshot?.type === 'workbookSnapshot' && snapshot.snapshot.configuration.gitCompare)
            .toMatchObject({ pairings: [{ status: 'matched' }] });
    });

    // Two files of one size: 7 repeated numbers, and 102,000 distinct ones
    // with over five times the estimate.
    const REPEATED = dense_mulrk_workbook(400, 255);
    const DISTINCT = dense_mulrk_workbook(400, 255, (r, c) => r * 255 + c);

    it('asks about the memory of a replacement for a file admitted only for its size', async () => {
        expect(DISTINCT.byteLength).toBe(REPEATED.byteLength);
        expect(estimate_xls_open_bytes(DISTINCT)).toBeGreaterThan(5 * estimate_xls_open_bytes(REPEATED));
        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 0.5);
        let confirm!: (choice: 'openAnyway') => void;
        const dialog = vi.spyOn(fake_viewer_host.ui, 'show_file_size_limit_dialog')
            .mockImplementationOnce(() => new Promise((resolve) => { confirm = resolve; }))
            .mockResolvedValue('openAnyway');
        const panel = open_xls('/tmp/size-admitted-replaced.xls', REPEATED);
        const ready = panel.__receive({ type: 'ready' });
        await vi.waitFor(() => expect(dialog).toHaveBeenCalledOnce());
        // Asked about the file's size; its memory was never estimated.
        expect(dialog.mock.calls[0][0].estimatedOpenBytes).toBeUndefined();

        // Replaced by a same-size file while the dialog was open.
        vscode_mock.__setStatImplementation(async () => ({ size: DISTINCT.byteLength, mtime: 2 }));
        vscode_mock.__setReadFileImplementation(async () => new Uint8Array(DISTINCT));
        confirm('openAnyway');
        await ready;
        await vi.waitFor(() => expect(initial_row_counts(panel)).toEqual([400]));
        expect(dialog).toHaveBeenCalledTimes(2);
        expect(dialog.mock.calls[1][0].estimatedOpenBytes).toBe(estimate_xls_open_bytes(DISTINCT));
    });

    it('checks the memory of a Compare original when the file was admitted only for its size', async () => {
        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 0.5);
        const side = (resource: unknown) => (String((resource as { fsPath?: string }).fsPath ?? resource)
            .includes('original') ? DISTINCT : REPEATED);
        vscode_mock.__setStatImplementation(async (resource) => ({ size: side(resource).byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async (resource) => new Uint8Array(side(resource)));
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage')
            .mockResolvedValue('Open Anyway' as never);
        const panel = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'table');
        const path = '/tmp/size-admitted-modified.xls';
        const controller = attach_viewer(
            panel as unknown as Parameters<typeof attach_viewer>[0],
            vscode_mock.Uri.file(path) as unknown as vscode.Uri,
            with_in_memory_authority_transactions(versioned_state_store().store),
            profile_for(path, fake_viewer_host.config),
            fake_viewer_host,
            {
                requestClose: () => panel.dispose(),
                compare: { originalUri: vscode_mock.Uri.file('/tmp/size-admitted-original.xls') as unknown as vscode.Uri },
            },
        );
        panel.onDidDispose(() => controller.dispose());
        await panel.__receive({ type: 'ready' });
        await vi.waitFor(() => expect(initial_row_counts(panel)).toEqual([400]));

        // Asked once, about the modified file's size; the original's memory,
        // which that did not admit, is past the limit, so it degrades.
        expect(warning.mock.calls[0][1]).toMatchObject({ detail: expect.not.stringContaining('but opening it') });
        expect(warning.mock.calls.map(([message]) => message)).toContain(
            'Table compare is unavailable: the original version could not be loaded. '
            + 'Showing the file without change highlighting.',
        );
        const snapshot = (panel.__messages as HostMessage[]).find((message) =>
            message.type === 'workbookSnapshot' && message.snapshot.presentation === 'initial');
        expect(snapshot?.type === 'workbookSnapshot' && snapshot.snapshot.configuration.gitCompare).toBeUndefined();
    });

    it('closes without opening when the user cancels', async () => {
        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 1);
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage')
            .mockResolvedValue(undefined as never);
        const panel = open_xls('/tmp/dense-cancelled.xls', DENSE);

        await panel.__receive({ type: 'ready' });
        await vi.waitFor(() => expect(panel.__disposeCount).toBe(1));

        expect(warning).toHaveBeenCalledOnce();
        expect(initial_row_counts(panel)).toEqual([]);
    });

    it('opens without asking when its cells fit, or the limit is the default', async () => {
        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 1);
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage');
        const small = open_xls('/tmp/small.xls', SMALL);
        await small.__receive({ type: 'ready' });
        await vi.waitFor(() => expect(initial_row_counts(small)).toEqual([1]));

        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 256);
        const dense = open_xls('/tmp/dense-default.xls', DENSE);
        await dense.__receive({ type: 'ready' });
        await vi.waitFor(() => expect(initial_row_counts(dense)).toEqual([400]));

        expect(warning).not.toHaveBeenCalled();
    });
});
