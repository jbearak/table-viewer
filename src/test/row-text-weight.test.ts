import { describe, expect, it } from 'vitest';
import { pack_row_page } from '../row-page-codec';
import { page_cells } from './helpers/row-page';
import { build_fixture_xlsx } from './helpers/xlsx-structure-fixture';
import { build_source_from_buffer } from '../data-source/from-buffer';
import { MAX_ROW_TEXT_BYTES, RowTextWeights, rendered_cell_weight, text_units, TextUnitMemo } from '../data-source/row-text-weight';
import { ViewerPanelCore } from '../panel-core';
import { snapshot_configuration, snapshot_meta, type WorkbookSnapshotCompare } from '../viewer-snapshot';
import { build_csv_source } from '../viewer-controller';
import { RowLoader } from '../webview/row-loader';

function letters(column: number): string {
    let text = '';
    for (let n = column + 1; n > 0; n = Math.floor((n - 1) / 26)) text = String.fromCharCode(65 + ((n - 1) % 26)) + text;
    return text;
}

/** `rows` x `columns` cells all pointing at one shared string. */
function shared(rows: number, columns: number, text: string): Uint8Array {
    let body = '<sheetData>';
    for (let r = 1; r <= rows; r++) {
        body += `<row r="${r}">`;
        for (let c = 0; c < columns; c++) body += `<c r="${letters(c)}${r}" t="s"><v>0</v></c>`;
        body += '</row>';
    }
    return build_fixture_xlsx({ sheets: [{ name: 'S', body: `${body}</sheetData>` }], sharedStrings: [text] });
}

async function page_size(bytes: Uint8Array): Promise<{ estimate: number | undefined; page: number }> {
    const source = await build_source_from_buffer(bytes, 'repeat.xlsx');
    try {
        const sheet = source.meta().sheets[0];
        const loader = new RowLoader(() => {}, () => {});
        loader.configure(0, sheet.rowCount, 1, true, sheet.columnCount, sheet.estimatedRowBytes);
        return { estimate: sheet.estimatedRowBytes, page: loader.effective_page_size };
    } finally {
        source.close();
    }
}

describe('row text weight', () => {
    it('leaves ordinary sheets paged as before', async () => {
        expect(await page_size(shared(300, 20, 'a short label'))).toEqual({ estimate: undefined, page: 100 });
    });

    it('sizes pages so repeated long shared strings stay within a page budget', async () => {
        const long = 'x'.repeat(32_767);
        // Six rows of ten such cells fit 8 MiB, seven do not.
        expect((await page_size(shared(200, 10, long))).page).toBe(6);
        // One row of fifty does: one row per page.
        expect((await page_size(shared(200, 50, long))).page).toBe(1);
        // Heavier than a page on its own: the estimate is the row itself.
        const wide = await page_size(shared(20, 256, long));
        expect(wide.page).toBe(1);
        expect(wide.estimate).toBe(256 * rendered_cell_weight({ raw: long, formatted: long, bold: false, italic: false }));
    });

    it('opens a row too heavy to show, and never posts it', async () => {
        const bytes = shared(2, 256, 'y'.repeat(100_000));
        const source = await build_source_from_buffer(bytes, 'repeat.xlsx');
        const posted: any[] = [];
        const core = new ViewerPanelCore({ webview: { postMessage: async (m: unknown) => { posted.push(m); return true; } } } as any, source);
        try {
            // Withheld rows still get one-row pages, without a budget of their own size.
            expect(source.meta().sheets[0].estimatedRowBytes).toBe(8 * 1024 * 1024 + 1);
            expect((source as { warnings?: string[] }).warnings).toContain(
                'Sheet "S": rows 1, 2 hold too much text to show and are shown empty.',
            );
            await core.handle_message({ type: 'requestRows', sheetIndex: 0, startRow: 0, count: 1, requestId: 'r', generation: (core as any)._generation } as any);
            const rows = posted.find((m) => m.type === 'rowData');
            expect(rows).toMatchObject({ startRow: 0, rows: pack_row_page([]), sourceRows: [] });
        } finally {
            source.close();
        }
    });

    it('counts a sparse sheet\'s blank rows as the blank cells the grid is sent', async () => {
        let body = '<sheetData>';
        for (const r of [1, 50, 99]) {
            body += `<row r="${r}">`;
            for (let c = 0; c < 256; c++) body += `<c r="${letters(c)}${r}" t="s"><v>0</v></c>`;
            body += '</row>';
        }
        body += '<row r="300"><c r="A300"><v>1</v></c></row></sheetData>';
        const bytes = build_fixture_xlsx({ sheets: [{ name: 'S', body }], sharedStrings: ['x'.repeat(2_340)] });
        const { estimate } = await page_size(bytes);
        // Three text rows alone fit a page; with 97 blank rows of 256 cells they do not.
        expect(estimate).toBeDefined();
    });

    it('posts a row within Excel\'s limits, and cuts long header names', async () => {
        const legal = shared(3, 256, 'q'.repeat(32_767));
        const source = await build_source_from_buffer(legal, 'repeat.xlsx', { excelHeaderOverrides: { S: 'on' } });
        const posted: any[] = [];
        const core = new ViewerPanelCore({ webview: { postMessage: async (m: unknown) => { posted.push(m); return true; } } } as any, source);
        try {
            await core.handle_message({ type: 'requestRows', sheetIndex: 0, startRow: 0, count: 1, requestId: 'r', generation: (core as any)._generation } as any);
            expect(page_cells(posted.find((m) => m.type === 'rowData').rows)).toHaveLength(1);
        } finally {
            source.close();
        }
        // Sixteen names of 40,000 characters pass the 512K limit; eight do not.
        const long = await build_source_from_buffer(shared(3, 16, 'h'.repeat(40_000)), 'repeat.xlsx', { excelHeaderOverrides: { S: 'on' } });
        try {
            // The source keeps full names for Compare and append checks;
            // the snapshot the webview gets carries them cut, and marked.
            const sheet = long.meta().sheets[0];
            expect(sheet.columnNames?.[0]).toHaveLength(40_000);
            const sent = snapshot_meta(long.meta()).sheets[0];
            expect(sent.columnNames?.[0]).toHaveLength(1_024);
            expect(sent.columnHeaderEditTexts?.[0]).toHaveLength(1_024);
            expect(sent).toMatchObject({ columnNamesShortened: true, columnHeaderEditTextsShortened: true });
            // Fewer long headers are left whole.
            const eight = await build_source_from_buffer(shared(3, 8, 'h'.repeat(40_000)), 'repeat.xlsx', { excelHeaderOverrides: { S: 'on' } });
            expect(snapshot_meta(eight.meta())).toBe(eight.meta());
            eight.close();
            // Delimited headers are file text and are never cut.
            const csv = await build_csv_source(Buffer.from(`${Array.from({ length: 20 }, () => 'n'.repeat(40_000)).join(',')}\n1\n`), 'h.csv');
            expect(snapshot_meta(csv.meta())).toBe(csv.meta());
            csv.close();
            // Compare keeps promoted names but not the header capability.
            const { excelFirstRowHeader: _dropped, ...compared } = long.meta().sheets[0];
            const compared_meta = { ...long.meta(), sheets: [compared] };
            expect(snapshot_meta(compared_meta).sheets[0].columnNames?.[0]).toHaveLength(1_024);
            // Compare: shortened current names mark the sheet too long to compare by text.
            const changes = (count: number) => Array.from({ length: count }, (_, col) => ({ col, base: 'b'.repeat(40_000) }));
            const compare = { gitCompare: { pairings: [], sheetStatuses: [], changedColumnNames: [changes(2)] } as unknown as WorkbookSnapshotCompare };
            expect(snapshot_configuration(compare, compared_meta).gitCompare).toMatchObject({
                changedColumnNames: [[{ col: 0, base: '' }, { col: 1, base: '' }]],
                changedColumnNamesTooLong: [true],
            });
            // So do long original names over short current ones, sheet by sheet.
            const short_meta = { sheets: [{ name: 'S', rowCount: 1, columnCount: 16, columnNames: Array(16).fill('n') }] } as any;
            const spread = { gitCompare: { pairings: [], sheetStatuses: [], changedColumnNames: [changes(16), changes(8)] } as unknown as WorkbookSnapshotCompare };
            expect(snapshot_configuration(spread, short_meta).gitCompare).toMatchObject({
                changedColumnNamesTooLong: [true, false],
            });
            expect(snapshot_configuration(spread, short_meta).gitCompare?.changedColumnNames[1][0].base).toHaveLength(40_000);
            const whole = { gitCompare: { pairings: [], sheetStatuses: [], changedColumnNames: [changes(8)] } as unknown as WorkbookSnapshotCompare };
            expect(snapshot_configuration(whole, short_meta)).toBe(whole);
        } finally {
            long.close();
        }
    });

    it('sends a heavy last row of a sheet asked for as a page, and gives a withheld row a one-row page, not its own budget', async () => {
        const field = 'c'.repeat(30_000);
        const csv = Buffer.from(`h\n${Array.from({ length: 800 }, () => field).join(',')}\n`, 'utf8');
        const source = await build_csv_source(csv, 'wide.csv');
        const posted: any[] = [];
        const core = new ViewerPanelCore({ webview: { postMessage: async (m: unknown) => { posted.push(m); return true; } } } as any, source);
        try {
            await core.handle_message({ type: 'requestRows', sheetIndex: 0, startRow: 0, count: 100, requestId: 'r', generation: (core as any)._generation } as any);
            expect(page_cells(posted.find((m) => m.type === 'rowData').rows)).toHaveLength(1);
        } finally {
            source.close();
        }
        const weights = new RowTextWeights(3);
        for (let column = 0; column < 256; column++) weights.add(0, { raw: 'w'.repeat(100_000), formatted: '', bold: false, italic: false });
        weights.add(1, { raw: 'small', formatted: 'small', bold: false, italic: false });
        expect(weights.withheld()).toEqual([0]);
        expect(weights.finish(100)).toBe(8 * 1024 * 1024 + 1);
    });

    it('names one withheld row in the singular', async () => {
        let body = '<sheetData>';
        for (const r of [1, 2, 3]) {
            body += `<row r="${r}">`;
            const columns = r === 3 ? 256 : 1;
            for (let c = 0; c < columns; c++) body += `<c r="${letters(c)}${r}" t="s"><v>0</v></c>`;
            body += '</row>';
        }
        const bytes = build_fixture_xlsx({ sheets: [{ name: 'S', body: `${body}</sheetData>` }], sharedStrings: ['y'.repeat(100_000)] });
        const source = await build_source_from_buffer(bytes, 'one.xlsx', { excelHeaderOverrides: { S: 'off' } });
        try {
            expect((source as { warnings?: string[] }).warnings).toContain(
                'Sheet "S": row 3 holds too much text to show and is shown empty.',
            );
        } finally {
            source.close();
        }
    });

    it('withholds a row made heavy by runs or links rather than by its text', () => {
        const weights = new RowTextWeights(2);
        const runs = Array.from({ length: 32_767 }, () => ({ text: 'r' }));
        const cell = { raw: 'r'.repeat(32_767), formatted: '', bold: false, italic: false, richText: { runs } };
        for (let column = 0; column < 256; column++) weights.add(0, cell);
        weights.add(1, { raw: 'ok', formatted: 'ok', bold: false, italic: false,
            hyperlink: { kind: 'external', target: 'h'.repeat(1_000) } });
        expect(weights.withheld()).toEqual([0]);
    });

    it('bounds any page whatever order its rows come in', () => {
        const weights = new RowTextWeights(1000);
        const cell = { raw: 'z'.repeat(1_000_000), formatted: '', bold: false, italic: false };
        // Thirty heavy rows scattered among light ones.
        for (let row = 0; row < 1000; row += 33) weights.add(row, cell);
        const estimate = weights.finish(100)!;
        const page = Math.floor(8 * 1024 * 1024 / estimate);
        expect(page * rendered_cell_weight(cell)).toBeLessThanOrEqual(8 * 1024 * 1024);
        expect((page + 1) * rendered_cell_weight(cell)).toBeGreaterThan(8 * 1024 * 1024);
    });

    it('counts rich text runs, formulas and links', () => {
        const plain = rendered_cell_weight({ raw: 'ab', formatted: 'ab', bold: false, italic: false });
        expect(rendered_cell_weight({
            raw: 'ab', formatted: 'ab', bold: false, italic: false, formula: '=A1',
            richText: { runs: [{ text: 'a' }, { text: 'b' }] },
            hyperlink: { kind: 'external', target: 'https://x', tooltip: 'tip' },
        })).toBe(plain + 2 * 3 + 2 * 64 + 2 * 2 + 2 * (9 + 3));
        expect(rendered_cell_weight(null)).toBe(8);
    });

    it('charges what JSON escapes as six characters, and nothing else extra', () => {
        expect(text_units('plain text')).toBe(10);
        // Short escapes, quotes, CJK and surrogate pairs stay one unit a code unit.
        expect(text_units('\b\t\n\f\r"\\漢😀')).toBe(10);
        expect(text_units('\u0001\u001f\u000b')).toBe(18);
        // Lone surrogates, either half.
        expect(text_units('\ud800x\udc00')).toBe(13);
        const memo = new TextUnitMemo();
        const long = '\u0001'.repeat(1_000);
        expect(text_units(long, memo)).toBe(6_000);
        expect(text_units(long, memo)).toBe(6_000);
        expect(text_units(`${long}x`, memo)).toBe(6_001);
    });

    it('keeps a page of control characters within the page budget as posted JSON', async () => {
        const bytes = shared(20, 8, '_x0001_'.repeat(32_767));
        const source = await build_source_from_buffer(bytes, 'control.xlsx', { excelHeaderOverrides: { S: 'off' } });
        const posted: any[] = [];
        const core = new ViewerPanelCore({ webview: { postMessage: async (m: unknown) => { posted.push(m); return true; } } } as any, source);
        try {
            const sheet = source.meta().sheets[0];
            const loader = new RowLoader(() => {}, () => {});
            loader.configure(0, sheet.rowCount, 1, true, sheet.columnCount, sheet.estimatedRowBytes);
            const count = loader.effective_page_size;
            await core.handle_message({ type: 'requestRows', sheetIndex: 0, startRow: 0, count, requestId: 'r', generation: (core as any)._generation } as any);
            const message = posted.find((m) => m.type === 'rowData');
            expect(page_cells(message.rows)).toHaveLength(count);
            expect(JSON.stringify(message).length).toBeLessThanOrEqual(8 * 1024 * 1024);
        } finally {
            source.close();
        }
    });

    it('tells a withheld row from one not loaded yet', () => {
        const posted: { startRow: number; requestId: string }[] = [];
        const loader = new RowLoader((message: any) => posted.push(message), () => {});
        loader.configure(0, 5, 1, true, 3, 8 * 1024 * 1024 + 1);
        expect(loader.effective_page_size).toBe(1);
        loader.ensure_row_intervals([{ start: 1, end: 2 }]);
        const reply = (start: number, rows: null[][], source_rows: number[]) => loader.on_row_data({
            type: 'rowData', sheetIndex: 0, startRow: start, rows: pack_row_page(rows), sourceRows: source_rows,
            requestId: posted.find((message) => message.startRow === start)!.requestId, generation: 1,
        } as never);
        // The host withholds row 1 (an empty one-row page) and sends row 2.
        expect(reply(1, [], [])).toBe(true);
        expect(reply(2, [[null, null, null]], [2])).toBe(true);
        expect(loader.is_row_withheld(1)).toBe(true);
        expect(loader.is_row_withheld(2)).toBe(false);
        expect(loader.is_row_withheld(3)).toBe(false);
    });
});
