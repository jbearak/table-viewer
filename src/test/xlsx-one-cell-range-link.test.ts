// @vitest-environment jsdom
import '../webview/glide-data-grid/test/vitest.setup';
import { pack_row_page } from '../row-page-codec';
import React, { act } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RowWindow } from '../data-source/interface';
import { XlsxDataSource } from '../data-source/xlsx-source';
import { CompactSelection } from '../webview/glide-data-grid';
import { ZipPackage } from '../zip-package';
import { write_xlsx_workbook_cell_edits } from '../xlsx-package';
import { replay_grid_links } from '../webview/cut-links';

// A hyperlink whose ref is a one-cell range (`B4:B4`) is the same one cell
// Excel reads `B4` as. When the sheet has no `<c r="B4">`, the link's
// `display` attribute is the cell's text, whichever way the ref is spelled.

const ctx = vi.hoisted(() => ({
    props: null as null | Record<string, any>,
    warnings: [] as string[],
    read: null as null | ((start: number, count: number) => RowWindow['rows']),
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
                    rows: pack_row_page(rows),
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
        // The text the grid paints for the cell: its rich-text lines, not the
        // copy text. Poll for the loaded row rather than trusting one tick.
        const painted = () => {
            const content = ctx.props!.getCellContent([1, 3]);
            return content.kind === 'custom' && content.data?.kind === 'rich-text'
                ? content.data.lines.map((line: { text: string }[]) => line.map((run) => run.text).join('')).join('\n')
                : undefined;
        };
        for (let attempt = 0; attempt < 50 && painted() !== LABEL; attempt += 1) {
            await act(async () => { await Promise.resolve(); });
        }
        expect(painted()).toBe(LABEL);
        expect(ctx.props!.getCellContent([1, 3]).data.hyperlink)
            .toEqual({ kind: 'internal', location: 'Inventory!A1', tooltip: 'Inventory' });

        const copied = new Map<string, string>();
        fireEvent.copy(window, { clipboardData: { types: [], setData: (type: string, value: string) => copied.set(type, value) } });
        expect(copied.get('text/plain')?.split('\t')[0]).toBe(LABEL);
        expect(ctx.warnings).toEqual([]);
    });
});

describe('Save of a cell whose links are spelled more than one way', () => {
    const SHEET = '/xl/worksheets/sheet1.xml';
    const link = (ref: string, display?: string, location = 'Inventory!A1') =>
        `<hyperlink ref="${ref}"${location === '' ? '' : ` location="${location}"`}`
        + `${display === undefined ? '' : ` display="${display}"`}/>`;
    const book = (links: string, b4 = ''): Uint8Array => {
        const zip = ZipPackage.open(fs.readFileSync(path.join(__dirname, 'fixtures', 'basic.xlsx')));
        const xml = Buffer.from(zip.read(SHEET)!).toString('utf8');
        const row = b4 === '' ? '' : `<row r="4">${b4}</row>`;
        zip.replace(SHEET, Buffer.from(xml.replace(
            '</sheetData>', `${row}</sheetData><hyperlinks>${links}</hyperlinks>`,
        ), 'utf8'));
        return zip.write();
    };
    const elements = (bytes: Uint8Array) =>
        Buffer.from(ZipPackage.open(bytes).read(SHEET)!).toString('utf8').match(/<hyperlink [^>]*\/>/g) ?? [];
    const cell_at = async (bytes: Uint8Array, column = 1) =>
        (await XlsxDataSource.create(bytes)).read_rows(0, 3, 1).rows[0]?.[column];
    const link_edit = (bytes: Uint8Array, next: { kind: 'internal'; location: string } | null) =>
        write_xlsx_workbook_cell_edits(bytes, [{ sheetIndex: 0, edits: [], link_edits: [{ row: 3, col: 1, link: next }] }]);
    const people = { kind: 'internal' as const, location: 'People!A1' };

    it.each([
        ['B4 then B4:B4', link('B4', 'first') + link('B4:B4', 'second', 'Inventory!A2'), 'first'],
        ['B4:B4 then B4', link('B4:B4', 'first') + link('B4', 'second', 'Inventory!A2'), 'first'],
        ['a first link with no display', link('B4') + link('B4:B4', 'second', 'Inventory!A2'), ''],
        ['a first element the reader skips', link('B4:B4', 'hidden', '') + link('B4', 'visible'), 'visible'],
    ])('replacing the link keeps the text the cell shows, with %s', async (_name, links, shown) => {
        const before = book(links);
        expect((await cell_at(before))?.formatted).toBe(shown);
        const after = link_edit(before, people);
        expect(elements(after)).toEqual([
            `<hyperlink ref="B4" location="People!A1"${shown === '' ? '' : ` display="${shown}"`}/>`,
        ]);
        expect(await cell_at(after)).toMatchObject({ formatted: shown, hyperlink: people });
    });

    it.each([
        ['B4 then B4:B4', link('B4', 'first') + link('B4:B4', 'second'), 'first'],
        ['B4:B4 then B4', link('B4:B4', 'first') + link('B4', 'second'), 'first'],
        ['a first element the reader skips', link('B4:B4', 'hidden', '') + link('B4', 'visible'), 'visible'],
    ])('removing the link keeps the text the cell showed, with %s', async (_name, links, shown) => {
        const before = book(links);
        expect((await cell_at(before))?.formatted).toBe(shown);
        const after = link_edit(before, null);
        expect(elements(after)).toEqual([]);
        const cell = await cell_at(after);
        expect(cell?.formatted).toBe(shown);
        expect(cell?.hyperlink).toBeUndefined();
    });

    // A label-only link whose `r:id` the reader can't resolve shows nothing,
    // but its `display` is still the only stored copy of the cell's label.
    const unresolved = '<hyperlink ref="B4:B4" r:id="rId7" display="Recoverable label"/>';
    const with_rels = (bytes: Uint8Array, rels: string | null): Uint8Array => {
        if (rels === null) return bytes;
        const zip = ZipPackage.open(bytes);
        zip.add('/xl/worksheets/_rels/sheet1.xml.rels', Buffer.from(rels, 'utf8'));
        return zip.write();
    };
    it.each([
        ['clearing', 'a missing rels part', null],
        ['clearing', 'a malformed rels part', '<UnexpectedRoot/>'],
        ['replacing', 'a missing rels part', null],
        ['replacing', 'a malformed rels part', '<UnexpectedRoot/>'],
    ] as const)('%s a link it can\'t resolve keeps its label, with %s', async (operation, _name, rels) => {
        const before = with_rels(book(unresolved), rels);
        if (operation === 'clearing') {
            const cleared = link_edit(before, null);
            expect(elements(cleared)).toEqual([]);
            expect((await cell_at(cleared))?.raw).toBe('Recoverable label');
        } else {
            const replaced = link_edit(before, people);
            expect(elements(replaced)).toEqual([
                '<hyperlink ref="B4" location="People!A1" display="Recoverable label"/>',
            ]);
            expect(await cell_at(replaced)).toMatchObject({ raw: 'Recoverable label', hyperlink: people });
        }
    });

    it('lets a link it shows decide the label over one it can\'t resolve', async () => {
        const before = book(unresolved + link('B4', undefined, 'Inventory!A2'));
        expect((await cell_at(before))?.formatted ?? '').toBe('');
        expect(elements(link_edit(before, people))).toEqual(['<hyperlink ref="B4" location="People!A1"/>']);
        const cleared = link_edit(before, null);
        expect(elements(cleared)).toEqual([]);
        expect((await cell_at(cleared))?.raw ?? '').toBe('');
    });

    it.each(['B4', 'B4:B4'])('a link spelled %s over a stored value shows the value and the link', async (ref) => {
        const bytes = book(link(ref, LABEL), '<c r="B4"><v>7</v></c>');
        expect(await cell_at(bytes)).toMatchObject({
            formatted: '7', hyperlink: { kind: 'internal', location: 'Inventory!A1' },
        });
    });

    it.each(['B4', 'B4:B4'])('a Cut moves a link spelled %s with its label', async (ref) => {
        const after = write_xlsx_workbook_cell_edits(book(link(ref, LABEL)), [{
            sheetIndex: 0,
            edits: [
                { row: 3, col: 1, value: '', valueEditOrder: 1 },
                { row: 3, col: 3, value: LABEL, valueEditOrder: 1, movedFrom: { row: 3, col: 1, order: 1 } },
            ],
        }]);
        expect(elements(after)).toEqual([`<hyperlink ref="D4" location="Inventory!A1" display="${LABEL}"/>`]);
        expect(await cell_at(after, 3)).toMatchObject({
            raw: LABEL, hyperlink: { kind: 'internal', location: 'Inventory!A1' },
        });
        const source = await cell_at(after, 1);
        expect(source?.raw ?? '').toBe('');
        expect(source?.hyperlink).toBeUndefined();
    });

    // Known gap, as for `B4` (pre-existing): the grid opens the cell's own
    // link while Cut and Save treat a later multi-cell range over the cell as
    // the one that applies, so a Cut moves a link the grid never showed.
    it.fails.each(['B4', 'B4:B4'])('the grid shows the link a Cut moves when %s precedes B4:C4', async (ref) => {
        const bytes = book(link(ref, LABEL) + link('B4:C4', 'Wide', 'Inventory!A2'));
        const source = await XlsxDataSource.create(bytes);
        const read = (row: number, column: number) => source.read_rows(0, row, 1).rows[0]?.[column];
        const moved = replay_grid_links(
            {}, [{ sheetIndex: 0, sourceRow: 3, sourceColumn: 1, destinationRow: 3, destinationColumn: 3 }],
            0, source.meta().sheets[0].rowCount, read, source.meta().sheets[0].hyperlinkRanges,
        );
        expect(moved.get('3:3')).toEqual(read(3, 1)?.hyperlink);
    });
});
