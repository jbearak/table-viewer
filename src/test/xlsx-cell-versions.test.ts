import { describe, expect, it, vi } from 'vitest';
import { expand_cell_bases, pack_cell_bases, save_message_bases } from '../cell-basis';
import { validate_version_directory } from '../cell-version-pages';
import { XlsxCellVersions, capture_written_cells, version_keys } from '../xlsx-cell-versions';
import * as codec from '../xlsx-stored-cell';
import * as receipt from '../stored-cell-receipt';
import type { StoredCellWrite } from '../stored-cell';
import { build_fixture_xlsx } from './helpers/xlsx-structure-fixture';
import { xlsx_stored_cells, write_xlsx_workbook_cell_edits } from '../xlsx-package';
import { make_dirty_entry, type SheetPendingEditCells } from '../types';
import { MAX_PENDING_USER_CHANGES_ENCODED_BYTES, pending_cells_ordinary_bytes } from '../pending-changes';

const workbook = (code = '0%') => build_fixture_xlsx({
    numberFormats: [code],
    sheets: [{ name: 'Data', body: '<sheetData><row r="1">'
        + '<c r="A1" t="e"><v>#DIV/0!</v></c><c r="B1" s="4"><v>0.5</v></c>'
        + '<c r="C1"><v>9007199254740993</v></c><c r="D1" s="1"/>'
        + '</row></sheetData>' }],
});

describe('host-owned XLSX cell versions', () => {
    it('transports one basis per batch without changing the in-memory lifecycle or guessing a mixed basis', () => {
        const a = { base: '1', value: '2', baseDigest: 'a'.repeat(64) };
        const b = { ...a, baseDigest: 'b'.repeat(64) };
        const dirtyEdits = { '0:0': a, '0:1': a, '0:2': a };
        const message = {
            type: 'saveResult', success: true,
            lifecycle: { state: 'succeeded', revision: 1, operation: {
                editSessionId: 'edit', saveRequestId: 'save',
                worksheets: [{ sheetIndex: 0, edits: { '0:0': '2', '0:1': '2', '0:2': '2' }, dirtyEdits }],
            } },
        } as const;
        const wire = save_message_bases(message, 'pack');
        expect(JSON.stringify(wire).split(a.baseDigest)).toHaveLength(2);
        expect(save_message_bases(structuredClone(wire), 'expand')).toEqual(message);
        expect(a.baseDigest).toEqual('a'.repeat(64));
        const mixed = { ...dirtyEdits, '0:2': b };
        expect(pack_cell_bases(mixed)).toEqual({ cells: mixed });
        expect(expand_cell_bases(mixed, a.baseDigest)).toBeUndefined();
        expect(expand_cell_bases({}, 'invalid')).toBeUndefined();
    });

    it('charges exactly the stored revision bytes for shared and mixed bases', () => {
        const a = { base: '1', value: '2', baseDigest: 'a'.repeat(64) };
        const b = { ...a, baseDigest: 'b'.repeat(64) };
        const number = { ...a, value: '0.3333333333333333', formattingKnown: true, copiedNumber: true } as const;
        const cases: SheetPendingEditCells[] = [
            { '0:0': number },
            { '0:0': number, '0:1': number },
            { '0:0': { ...number, writeValue: true }, '0:1': { ...number, writeValue: true } },
            { '0:0': a, '0:1': number, '0:2': { ...a, value: number.value, copiedNumber: true } },
            { '0:0': number, '0:1': a, '0:2': b },
            { '0:0': a },
            { '0:0': a, '0:1': a, '0:2': a },
            { '0:0': a, '0:1': a, '0:2': b },
            { '0:0': a, '0:1': { base: '', value: '3' } },
            { '0:0': '3', '0:1': a },
        ];
        for (const cells of cases) {
            const packed = pack_cell_bases(cells);
            expect(expand_cell_bases(packed.cells, packed.baseDigest)).toEqual(cells);
            const size = Buffer.byteLength(JSON.stringify(packed)) - '{"cells":}'.length;
            expect(pending_cells_ordinary_bytes(cells, size)).toBe(size);
            expect(() => pending_cells_ordinary_bytes(cells, size - 1)).toThrow(/encoded-byte/);
        }
    });

    it('can replace 100,000 populated cells with unrounded numbers and restore their types', () => {
        const baseDigest = 'a'.repeat(64);
        const common = { base: '0.123456789012345', baseDigest, formattingKnown: true } as const;
        const entries = [
            { ...common, value: '0.3333333333333333', copiedNumber: true },
            { ...common, value: '0.333333333333333' },
            { ...common, value: '0.3333333333333333', valueKind: 't' },
            { ...common, value: '0.3333333333333333' },
            { ...common, value: common.base, writeValue: true },
            { ...common, value: common.base, writeValue: true, valueKind: 't' },
            { ...common, base: '0.3333333333333333', value: '0.3333333333333333', copiedNumber: true, writeValue: true },
        ] as const;
        const cells: SheetPendingEditCells = {};
        for (let i = 0; i < 100_000; i++) cells[i + ':0'] = entries[i % entries.length]!;
        const bytes = pending_cells_ordinary_bytes(cells, MAX_PENDING_USER_CHANGES_ENCODED_BYTES);
        const packed = pack_cell_bases(cells);
        expect(Buffer.byteLength(JSON.stringify(packed)) - '{"cells":}'.length).toBe(bytes);
        const decoded = expand_cell_bases(packed.cells, packed.baseDigest);
        entries.forEach((entry, i) => expect(decoded?.[i + ':0']).toEqual(entry));
        const conflict = { ...packed.cells['0:0'] as object, formattingKnown: true };
        expect(expand_cell_bases({ '0:0': conflict }, baseDigest)).toBeUndefined();
        expect(expand_cell_bases({ '0:0': { value: '1', base: '2', k: 6 } }, baseDigest)).toBeUndefined();
    });

    it.each([undefined, 'b'.repeat(64)])('charges the packed ordinary cells beside a restore with basis %s', (baseDigest) => {
        const edit = { base: '1', value: '2', baseDigest: 'a'.repeat(64) };
        const restore = make_dirty_entry('3', '4', undefined, undefined, undefined, undefined, {
            baseDigest, storedValue: { value: '3', cell: { v: '3' } },
        });
        const cells = { '0:0': edit, '0:1': restore, '0:2': edit };
        const packed = pack_cell_bases(cells);
        expect(packed.baseDigest).toBe(edit.baseDigest);
        expect(expand_cell_bases(packed.cells, packed.baseDigest)).toEqual(cells);
        // Restore entries are charged to a separate budget in full.
        const size = Buffer.byteLength(JSON.stringify(packed)) - '{"cells":}'.length
            - Buffer.byteLength(JSON.stringify({ '0:1': restore })) + 1;
        expect(pending_cells_ordinary_bytes(cells, size)).toBe(size);
        expect(() => pending_cells_ordinary_bytes(cells, size - 1)).toThrow(/encoded-byte/);
    });

    it('commits the verified file cell, including the difference between absent and a styled blank', () => {
        const source = workbook();
        const versions = new XlsxCellVersions();
        const snapshot = versions.capture(source, 0, ['0:0', '0:1', '0:2', '0:3', '0:4']);
        expect(versions.get(snapshot.get('0:0')!)).toEqual({ t: 'e', v: '#DIV/0!' });
        expect(versions.get(snapshot.get('0:1')!)).toEqual({ s: 4, v: '0.5' });
        expect(versions.get(snapshot.get('0:2')!)).toEqual({ v: '9007199254740993' });
        expect(versions.get(snapshot.get('0:3')!)).toEqual({ s: 1 });
        expect(versions.get(snapshot.get('0:4')!)).toBeNull();
        expect(new XlsxCellVersions().get(snapshot.get('0:0')!)).toBeUndefined();
        expect(versions.capture(source, 0, ['0:2']).get('0:2')).toEqual(snapshot.get('0:2'));
        expect(versions.size).toBe(5);
        expect(versions.capture(workbook('0.00'), 0, ['0:1']).get('0:1')).not.toEqual(snapshot.get('0:1'));
    });

    it('counts requested cells past the remaining worker capacity without sending their keys', () => {
        const edit = make_dirty_entry('9', '1');
        const sheet = {
            sheetIndex: 1, edits: { '0:0': '9', '0:1': '9' },
            dirtyEdits: { '0:0': edit, '0:1': edit },
        };
        expect(version_keys(sheet, undefined, 1)).toEqual({ sheetIndex: 1, keys: ['0:0'], total: 2 });
        expect(version_keys(sheet, new Set(['0:1']), 0)).toEqual({ sheetIndex: 1, keys: [], total: 1 });
    });

    it('bounds decoding before both revision maps or every copy origin are materialized', () => {
        const keys = Array.from({ length: 100 }, (_, row) => row + ':0');
        const raw = build_fixture_xlsx({
            sharedStrings: ['x'.repeat(1000)],
            sheets: [{ name: 'Data', body: '<sheetData>' + keys.map((_, row) =>
                `<row r="${row + 1}"><c r="A${row + 1}" t="s"><v>0</v></c></row>`).join('') + '</sheetData>' }],
        });
        const parse = vi.spyOn(codec, 'parse_stored_cell');
        const fits = vi.spyOn(receipt, 'stored_cell_receipt_fits').mockImplementation((_, bytes) => bytes <= 10_000);
        try {
            let written: readonly StoredCellWrite[] = [];
            capture_written_cells(raw, raw, [{ sheetIndex: 0, keys }], (_sheet, cells) => { written = cells; });
            expect(written).toHaveLength(2);
            expect(parse.mock.calls.length).toBeLessThanOrEqual(6);
            expect(written[0]!.before!.si).toBe(written[1]!.before!.si);
            parse.mockClear();
            const copy = new XlsxCellVersions().capture(raw, 0, keys);
            expect(copy.size).toBeGreaterThan(0);
            expect(copy.size).toBeLessThan(5);
            expect(parse.mock.calls.length).toBeLessThanOrEqual(5);
        } finally {
            parse.mockRestore();
            fits.mockRestore();
        }
    });

    it('leaves space for the next Copy when the reference would exceed the reply budget', () => {
        const versions = new XlsxCellVersions(500);
        const raw = workbook();
        const fits = vi.spyOn(receipt, 'stored_cell_receipt_fits')
            .mockReturnValueOnce(true).mockReturnValueOnce(false);
        try {
            expect(versions.capture(raw, 0, ['0:0']).size).toBe(0);
            expect(versions.size).toBe(0);
            expect(versions.capture(raw, 0, ['0:1']).size).toBe(1);
        } finally {
            fits.mockRestore();
        }
    });

    it('keeps a recovered draft readable beside a full clipboard and admits it after pruning', () => {
        const raw = workbook();
        const owner = new XlsxCellVersions();
        const cell = owner.pin(raw, { t: 'e', v: '#DIV/0!' });
        const recovered = owner.durable({ pendingEdits: [{ sheetName: 'Data', cells: {
            '0:0': { value: '#DIV/0!', base: '1', storedValue: { value: '#DIV/0!', cell } },
        } }] });
        const peer = new XlsxCellVersions(500);
        const clipboard = peer.pin(raw, { v: '12' });
        expect(() => peer.observe(recovered)).not.toThrow();
        expect(peer.get(clipboard)).toEqual({ v: '12' });
        expect(peer.get(cell)).toEqual({ t: 'e', v: '#DIV/0!' });
        expect(peer.durable(recovered)).toEqual(recovered);
        peer.retain(new Set([cell.version]));
        expect(peer.get(cell)).toEqual({ t: 'e', v: '#DIV/0!' });
        expect(peer.size).toBe(1);
    });

    it('keeps complete earlier pairs when a later value exceeds the host budget', () => {
        const raw = workbook();
        const versions = new XlsxCellVersions(750);
        const sheet = {
            sheetIndex: 0, edits: { '0:0': '1', '0:1': '2' },
            dirtyEdits: { '0:0': make_dirty_entry('1', '0'), '0:1': make_dirty_entry('2', '3') },
        };
        const result = versions.changes(raw, raw, sheet, sheet, 2, [
            { sourceRow: 0, sourceColumn: 0, before: { v: '0' }, after: { v: '1' } },
            { sourceRow: 0, sourceColumn: 1, before: { v: '3' }, after: { v: '2' } },
        ], { count: 0, bytes: 0 });
        expect(result.writes?.cells).toHaveLength(1);
        expect(result.unavailable).toBe(1);
        expect(versions.size).toBe(2);
        expect(versions.capture(raw, 0, ['0:1']).size).toBe(0);
        const keep = versions.pin(raw, { v: '0' });
        versions.retain(new Set([keep.version]));
        expect(versions.get(keep)).toEqual({ v: '0' });
        expect(versions.capture(raw, 0, ['0:1']).size).toBe(1);
    });

    it('charges only complete pairs that are actually returned to history', () => {
        const raw = workbook();
        const sheet = {
            sheetIndex: 0, edits: { '0:0': '1', '0:1': '2' },
            dirtyEdits: { '0:0': make_dirty_entry('1', '0'), '0:1': make_dirty_entry('2', '3') },
        };
        const versions = new XlsxCellVersions(750);
        const small = { sourceRow: 0, sourceColumn: 1, before: { v: '3' }, after: { v: '2' } };
        const large = { ...small, sourceColumn: 0, before: { v: '0'.repeat(100) }, after: { v: '1'.repeat(100) } };
        const run = (writes: StoredCellWrite[], count = 0) => versions.changes(
            raw, raw, sheet, sheet, writes.length, writes, { count, bytes: 0 },
        );
        expect(run([small], receipt.MAX_STORED_CELL_RECEIPT_CELLS).unavailable).toBe(1);
        expect(versions.size).toBe(0);
        expect(run([large, small]).writes?.cells.map(cell => cell.sourceColumn)).toEqual([1]);
        expect(versions.size).toBe(2);
        expect(run([small]).unavailable).toBe(0);
    });

    it('rejects a draft with a missing, unrelated or changed backing record', () => {
        const versions = new XlsxCellVersions();
        const cell = versions.pin(workbook(), { t: 'e', v: '#DIV/0!' });
        const pendingEdits = [{ sheetName: 'Data', cells: {
            '0:0': { value: '#DIV/0!', base: '0', storedValue: { value: '#DIV/0!', cell } },
        } }];
        const draft = versions.durable({ pendingEdits });
        expect(() => validate_version_directory(draft)).not.toThrow();
        expect(() => validate_version_directory({ pendingEdits })).toThrow();
        expect(() => validate_version_directory({ ...draft, pendingEdits: [] })).toThrow();
        const wrong = structuredClone(draft);
        const entry = wrong.pendingEdits![0]!.cells['0:0']!;
        Object.assign((entry as typeof pendingEdits[0]['cells']['0:0']).storedValue.cell, { kind: 't' });
        expect(() => validate_version_directory(wrong)).toThrow();
        const changed = draft.cellVersionPages![0]!.replace('#DIV/0!', '#N/A');
        expect(() => validate_version_directory({ ...draft, cellVersionPages: [changed] })).toThrow();
    });

    it('keeps a restored value pinned across a later edit, a copy and a draft restart', () => {
        const versions = new XlsxCellVersions();
        const before = workbook();
        const after = write_xlsx_workbook_cell_edits(before, [{ sheetIndex: 0, edits: [{ row: 0, col: 2, value: '123' }] }]);
        const cell = versions.capture(before, 0, ['0:2']).get('0:2')!;
        const over = versions.capture(after, 0, ['0:2']).get('0:2')!;
        const value = '9007199254740992';
        const cells = {
            '0:2': make_dirty_entry(value, '123', undefined, undefined, undefined, undefined, { storedValue: { value, cell, over } }),
            '0:3': make_dirty_entry(value, '', undefined, undefined, undefined, undefined, { storedValue: { value, cell } }),
        };
        const pages = versions.pages_for([{ cells }]);
        const restored = new XlsxCellVersions();
        restored.observe({ cellVersionPages: pages });
        expect(restored.size).toBe(2);
        const result = write_xlsx_workbook_cell_edits(after, [{ sheetIndex: 0, edits: [2, 3].map(col => ({
            row: 0, col, value, stored: restored.get(cell)!,
        })) }]);
        const current = xlsx_stored_cells(result, 0, [[0, 2], [0, 3]]);
        expect(current.get('0:2')).toEqual({ v: '9007199254740993' });
        expect(current.get('0:3')).toEqual(current.get('0:2'));
        restored.retain(new Set([cell.version]));
        expect(restored.size).toBe(1);
        expect(restored.get(over)).toBeUndefined();
        expect(() => restored.pages_for([{ cells }])).toThrow();
    });
});
