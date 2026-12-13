// @vitest-environment jsdom
import '../webview/glide-data-grid/test/vitest.setup';
import React, { act } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { XlsxDataSource } from '../data-source/xlsx-source';
import { CompactSelection } from '../webview/glide-data-grid';
import { ZipPackage } from '../zip-package';

// A hyperlink whose ref is a one-cell range (`B4:B4`) is the same one cell
// Excel reads `B4` as. When the sheet has no `<c r="B4">`, the link's
// `display` attribute is the cell's text, whichever way the ref is spelled.

const ctx = vi.hoisted(() => ({
    props: null as null | Record<string, any>,
    warnings: [] as string[],
    read: null as null | ((start: number, count: number) => unknown[]),
}));
vi.mock('../webview/glide-data-grid/common/resize-detector', () => ({
    useResizeDetector: () => ({ ref: undefined, width: 900, height: 540 }),
}));
vi.mock('../webview/glide-data-grid', async (real) => {
    const lib = await real<typeof import('../webview/glide-data-grid')>();
    const R = await import('react');
    return {
        ...lib,
        DataEditor: R.forwardRef((props: Record<string, any>, ref) => {
            ctx.props = props;
            return R.createElement(lib.DataEditor as any, { ...props, ref });
        }),
    };
});

const LABEL = 'Go to inventory';

function workbook(ref: string, options: { merge?: boolean; sheet?: 1 | 2 } = {}): Uint8Array {
    const zip = ZipPackage.open(fs.readFileSync(path.join(__dirname, 'fixtures', 'basic.xlsx')));
    const part = `/xl/worksheets/sheet${options.sheet ?? 1}.xml`;
    const xml = Buffer.from(zip.read(part)!).toString('utf8');
    expect(xml).not.toContain('<c r="B4"');
    const merge = options.merge ? '<mergeCells count="1"><mergeCell ref="B4:C4"/></mergeCells>' : '';
    zip.replace(part, Buffer.from(xml.replace(
        '</sheetData>',
        `</sheetData>${merge}<hyperlinks><hyperlink ref="${ref}" location="Inventory!A1"`
            + ` display="${LABEL}" tooltip="Inventory"/></hyperlinks>`,
    ), 'utf8'));
    return zip.write();
}

const SPELLINGS: ReadonlyArray<[string, string, { merge?: boolean; sheet?: 1 | 2 }]> = [
    ['plain B4 (control)', 'B4', {}],
    ['B4:B4', 'B4:B4', {}],
    ['lowercase b4:b4', 'b4:b4', {}],
    ['absolute $B$4:$B$4', '$B$4:$B$4', {}],
    ['mixed case b4:B4', 'b4:B4', {}],
    ['zero-padded B04:B04', 'B04:B04', {}],
    ['merged anchor B4:B4 of B4:C4', 'B4:B4', { merge: true }],
    ['B4:B4 on the second sheet', 'B4:B4', { sheet: 2 }],
];

describe('a one-cell link spelled as a range', () => {
    it.each(SPELLINGS)('reads %s as the link\'s label and link', async (_name, ref, options) => {
        const source = await XlsxDataSource.create(workbook(ref, options));
        const sheet = (options.sheet ?? 1) - 1;
        expect(source.warnings).toEqual([]);
        expect(source.meta().sheets[sheet].rowCount).toBe(4);
        // The link reserves rows only on the sheet that owns it.
        expect(source.meta().sheets[1 - sheet].rowCount).toBe(3);
        const cell = source.read_rows(sheet, 3, 1).rows[0]?.[1];
        expect(cell?.raw).toBe(LABEL);
        expect(cell?.hyperlink).toEqual({ kind: 'internal', location: 'Inventory!A1', tooltip: 'Inventory' });
    });

    it('leaves a multi-cell range sparse', async () => {
        const source = await XlsxDataSource.create(workbook('B4:C4'));
        const row = source.read_rows(0, 0, 4).rows[3];
        expect(row?.[1]?.raw ?? null).toBeNull();
        expect(row?.[1]?.hyperlink).toBeUndefined();
        expect(row?.[2]?.raw ?? null).toBeNull();
    });
});

describe('the grid shows and copies a one-cell range link\'s label', () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as any).__tableViewerHostBridge = {
        postMessage(message: any) {
            if (message.type === 'showWarning') ctx.warnings.push(message.message);
            if (message.type !== 'requestRows') return;
            const rows = ctx.read!(message.startRow, message.count);
            queueMicrotask(() => window.dispatchEvent(new MessageEvent('message', {
                data: {
                    ...message,
                    type: 'rowData',
                    rows,
                    sourceRows: rows.map((_, i) => i + message.startRow),
                },
            })));
        },
    };
    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        ctx.warnings = [];
        ctx.props = null;
    });

    it.each(SPELLINGS)('%s', async (_name, ref, options) => {
        const { GridShell } = await import('../webview/grid-shell');
        Element.prototype.scrollTo = vi.fn();
        Element.prototype.scrollBy = vi.fn();
        Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => {}) } });

        const source = await XlsxDataSource.create(workbook(ref, options));
        const sheet_index = (options.sheet ?? 1) - 1;
        const sheet_meta = source.meta().sheets[sheet_index];
        ctx.read = (start, count) => source.read_rows(sheet_index, start, count).rows;
        const columns = Array.from({ length: sheet_meta.columnCount }, (_, i) => i);
        const ui = render(React.createElement(GridShell as any, {
            sheet_meta,
            sheet_index,
            row_count: sheet_meta.rowCount,
            generation: 1,
            source_generation: 1,
            show_formatting: true,
            edit_activation_id: 0,
            edit_syntax: 'markdown',
            column_projection: { visible_to_source: columns, source_to_visible: columns, hidden_count: 0 },
            column_widths: { 0: 100, 1: 150, 2: 200 },
            on_columns_resized: vi.fn(),
            row_heights: {},
            on_row_resize: vi.fn(),
            merges: sheet_meta.merges,
        }));
        const canvas = ui.getByTestId('data-grid-canvas');
        vi.spyOn(document, 'activeElement', 'get').mockImplementation(() => canvas);

        await act(async () => ctx.props!.onVisibleRegionChanged({ x: 0, y: 0, width: 2, height: 16 }));
        await act(async () => ctx.props!.onGridSelectionChange({
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: { cell: [1, 3], range: { x: 1, y: 3, width: 1, height: 1 }, rangeStack: [] },
        }));
        // Poll for the loaded row rather than trusting one tick.
        const shown = () => {
            const content = ctx.props!.getCellContent([1, 3]);
            return content.displayData ?? content.copyData ?? content.data?.text;
        };
        for (let attempt = 0; attempt < 50 && shown() !== LABEL; attempt += 1) {
            await act(async () => { await Promise.resolve(); });
        }
        expect(shown()).toBe(LABEL);

        const copied = new Map<string, string>();
        fireEvent.copy(window, { clipboardData: { types: [], setData: (type: string, value: string) => copied.set(type, value) } });
        expect(copied.get('text/plain')?.split('\t')[0]).toBe(LABEL);
        expect(ctx.warnings).toEqual([]);
    });
});
