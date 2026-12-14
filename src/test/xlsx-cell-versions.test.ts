import { describe, expect, it } from 'vitest';
import { expand_cell_bases, pack_cell_bases, save_message_bases } from '../cell-basis';
import { validate_version_directory } from '../cell-version-pages';
import { XlsxCellVersions } from '../xlsx-cell-versions';
import { build_fixture_xlsx } from './helpers/xlsx-structure-fixture';
import { xlsx_stored_cells, write_xlsx_workbook_cell_edits } from '../xlsx-package';
import { make_dirty_entry } from '../types';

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
        expect(versions.capture(raw, 0, ['0:1'], 'copy').size).toBe(0);
        const keep = versions.pin(raw, { v: '0' });
        versions.retain(new Set([keep.version]));
        expect(versions.get(keep)).toEqual({ v: '0' });
        expect(versions.capture(raw, 0, ['0:1'], 'copy').size).toBe(1);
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
        restored.install(pages);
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
