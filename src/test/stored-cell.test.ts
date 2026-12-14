// The stored-cell shape a Save receipt carries (`stored-cell.ts`): what each
// side of the wire accepts, how the host writes it back, and how the webview
// lets a person save a restore the file no longer agrees with.

import { describe, expect, it } from 'vitest';
import { own_stored_cell, own_stored_cell_restore, stored_cell_reads_as, stored_cells_equal, type StoredCell } from '../stored-cell';
import {
    MAX_STORED_CELL_RECEIPT_BYTES,
    MAX_STORED_CELL_RECEIPT_CELLS,
    own_saved_stored_cells,
    stored_cell_receipt_fits,
    stored_cell_writes_for,
} from '../stored-cell-receipt';
import { copy_dirty_entry, make_dirty_entry } from '../types';
import { create_edit_session_store } from '../webview/edit-session-store';
import { parse_stored_cell, stored_cell_xml } from '../xlsx-stored-cell';

const no_shared = () => undefined;

describe('own_stored_cell', () => {
    it.each<[string, unknown]>([
        ['an unknown type', { t: 'x', v: '1' }],
        ['a plain cell whose value is not a number', { v: '12abc' }],
        ['an error that is not an error literal', { t: 'e', v: 'oops' }],
        ['a boolean other than 0 or 1', { t: 'b', v: '2' }],
        ['a shared string without its item', { t: 's', v: '0' }],
        ['an inline string with a value', { t: 'inlineStr', v: '1', is: [] }],
        ['a string item on a number', { is: [{ n: 't', c: ['a'] }] }],
        ['an element a string item cannot hold', { t: 'inlineStr', is: [{ n: 'script', c: ['a'] }] }],
        ['text outside a <t>', { t: 'inlineStr', is: [{ n: 'r', c: ['a'] }] }],
        ['an attribute name that is not one', { t: 'inlineStr', is: [{ n: 't', a: [['a"b', 'x']], c: ['a'] }] }],
        ['a style that is not an index', { s: -1, v: '1' }],
        ['an unknown field', { v: '1', r: 'A1' }],
        ['a namespace declaration', { t: 'inlineStr', is: [{ n: 't', a: [['xmlns', 'urn:x']], c: ['a'] }] }],
        ['a prefixed namespace declaration', { t: 'inlineStr', is: [{ n: 't', a: [['xmlns:x', 'urn:x']], c: ['a'] }] }],
        ['an attribute its element does not define', { t: 'inlineStr', is: [{ n: 'r', a: [['val', '1']], c: [{ n: 't', c: ['a'] }] }] }],
        ['cell metadata record 0', { v: '1', cm: '0' }],
        ['value metadata record 0', { v: '1', vm: '0' }],
        ['more than a cell could hold, shared or not', {
            t: 'inlineStr', is: Array.from({ length: 8 }, () => ({ n: 'r', c: [{ n: 't', c: ['x'.repeat(1 << 20)] }] })),
        }],
    ])('refuses %s', (_name, value) => {
        expect(own_stored_cell(value)).toBeUndefined();
    });

    it('keeps text past a cell\'s 32,767 characters whole: it is the file\'s own', () => {
        const long = 'y'.repeat(40_000);
        expect(own_stored_cell({ t: 'inlineStr', is: [{ n: 't', c: [long] }] })?.is).toEqual([{ n: 't', c: [long] }]);
        expect(own_stored_cell({ t: 'inlineStr', is: [{ n: 'r', c: [
            { n: 'rPr', c: [{ n: 'color', a: [['rgb', 'FFFF0000']] }, { n: 'sz', a: [['val', '11']] }] },
            { n: 't', a: [['xml:space', 'preserve']], c: ['a'] },
        ] }] })).toBeDefined();
    });

    it('refuses a restore of other text than its own', () => {
        const cell = { v: '1' };
        expect(own_stored_cell_restore({ value: '1', cell })).toEqual({ value: '1', cell });
        expect(make_dirty_entry('2', 'abc', undefined, undefined, undefined, undefined, {
            storedValue: { value: '1', cell },
        }).storedValue).toBeUndefined();
    });
});

describe('stored_cell_reads_as', () => {
    // As the workbook's formats show a number: style 4 a date, others the number.
    const reader = {
        shown_number: (style: number, number: number) => style === 4
            ? { text: `date ${number}`, date: true }
            : { text: String(number), date: false },
    };

    it('reads a number as the workbook shows it, when the workbook can be read', () => {
        expect(stored_cell_reads_as({ s: 4, v: '45078' }, 'date 45078', reader)).toBe(true);
        expect(stored_cell_reads_as({ s: 4, v: '45078' }, '45078', reader)).toBe(false);
        expect(stored_cell_reads_as({ s: 5, v: '5' }, 'SKU123', reader)).toBe(false);
        expect(stored_cell_reads_as({ s: 5, v: '1e3' }, '1000', reader)).toBe(true);
        expect(stored_cell_reads_as({ s: 5, v: '1000' }, '1e3', reader)).toBe(true);
    });

    it('leaves a styled number to the workbook check, without the workbook', () => {
        expect(stored_cell_reads_as({ s: 5, v: '5' }, 'SKU123')).toBe(true);
        expect(stored_cell_reads_as({ v: '5' }, 'SKU123')).toBe(false);
    });
});

describe('stored_cell_xml', () => {
    it('re-encodes every field, so nothing in a stored cell writes markup of its own', () => {
        const xml = stored_cell_xml('A1', {
            t: 'inlineStr',
            is: [{ n: 't', a: [['xml:space', 'preserve']], c: ['</t></is></c><c r="B1"><v>9</v>'] }],
        }, '');
        expect(xml).toBe('<c r="A1" t="inlineStr"><is><t xml:space="preserve">&lt;/t&gt;&lt;/is&gt;&lt;/c&gt;&lt;c r="B1"&gt;&lt;v&gt;9&lt;/v&gt;</t></is></c>');
        expect(() => stored_cell_xml('A1', { t: 'str', f: 'A1', v: '<' } as StoredCell, 'x:'))
            .not.toThrow();
        expect(() => stored_cell_xml('A1', { t: 'e', v: '</v>' } as StoredCell, '')).toThrow();
    });

    it.each([
        '<c r="A1" s="2" t="s"><v>3</v></c>',
        '<c r="A1"><v>9007199254740993</v></c>',
        '<c r="A1" t="inlineStr"><is><r><rPr><b/><color rgb="FFFF0000"/></rPr><t>a</t></r><r><t xml:space="preserve"> b_x005F_x0041_</t></r></is></c>',
        '<c r="A1" t="str"><f>"x"&amp;B1</f><v>x0</v></c>',
        '<c r="A1" s="1"/>',
    ])('writes back exactly what it read: %s', (xml) => {
        const open = /^<c[^>]*?\/?>/.exec(xml)![0];
        const inner = open.endsWith('/>') ? '' : xml.slice(open.length, -'</c>'.length);
        const cell = parse_stored_cell(open, 'c', inner, () => [{ n: 't', c: ['shared'] }]);
        expect(cell).toBeDefined();
        expect(stored_cell_xml('A1', cell!, '')).toBe(xml);
    });

    it.each([
        ['a shared formula', '<c r="A1">', '<f t="shared" si="0">B1</f><v>1</v>'],
        ['an attribute it does not know', '<c r="A1" foo="1">', '<v>1</v>'],
        ['a comment', '<c r="A1">', '<v>1</v><!-- note -->'],
        ['an element of another prefix', '<c r="A1">', '<x:v>1</x:v>'],
        ['an extension list', '<c r="A1">', '<v>1</v><extLst/>'],
    ])('reads %s as a cell it cannot describe exactly', (_name, open, inner) => {
        expect(parse_stored_cell(open, 'c', inner, no_shared)).toBeUndefined();
    });

    it('reads and writes a prefixed worksheet\'s cells in its own prefix', () => {
        const cell = parse_stored_cell('<x:c r="A1" t="inlineStr">', 'x:c', '<x:is><x:t>a</x:t></x:is>', no_shared)!;
        expect(cell).toEqual({ t: 'inlineStr', is: [{ n: 't', c: ['a'] }] });
        expect(stored_cell_xml('A1', cell, 'x:')).toBe('<x:c r="A1" t="inlineStr"><x:is><x:t>a</x:t></x:is></x:c>');
    });

    it('compares formula cells without their cached results when asked', () => {
        const left: StoredCell = { f: 'B1+1', v: '1' };
        const right: StoredCell = { f: 'B1+1' };
        expect(stored_cells_equal(left, right)).toBe(false);
        expect(stored_cells_equal(left, right, { ignore_formula_cache: true })).toBe(true);
        expect(stored_cells_equal({ v: '1' }, {}, { ignore_formula_cache: true })).toBe(false);
    });
});

describe('own_saved_stored_cells', () => {
    it('owns a receipt and finds a worksheet\'s writes by cell key', () => {
        const receipt = own_saved_stored_cells([{
            sheetIndex: 0,
            sheetName: 'Data',
            cells: [{ sourceRow: 2, sourceColumn: 1, before: { t: 'e', v: '#N/A' }, after: null }],
        }]);
        expect(stored_cell_writes_for(receipt, { sheetIndex: 3, sheetName: 'Data' })?.get('2:1'))
            .toEqual({ sourceRow: 2, sourceColumn: 1, before: { t: 'e', v: '#N/A' }, after: null });
        expect(stored_cell_writes_for(receipt, { sheetIndex: 0, sheetName: 'Other' })).toBeUndefined();
    });

    it('refuses a receipt with any invalid cell', () => {
        expect(own_saved_stored_cells([{ sheetIndex: 0, cells: [{ sourceRow: 0, sourceColumn: 0, before: { t: 'e', v: 'x' } }] }]))
            .toBeUndefined();
        expect(own_saved_stored_cells([{ sheetIndex: 0, cells: [{ sourceRow: -1, sourceColumn: 0 }] }])).toBeUndefined();
        expect(own_saved_stored_cells({})).toBeUndefined();
    });

    it('bounds a receipt by one history action\'s cells and bytes', () => {
        expect(stored_cell_receipt_fits(MAX_STORED_CELL_RECEIPT_CELLS, MAX_STORED_CELL_RECEIPT_BYTES)).toBe(true);
        expect(stored_cell_receipt_fits(MAX_STORED_CELL_RECEIPT_CELLS + 1, 0)).toBe(false);
        expect(stored_cell_receipt_fits(1, MAX_STORED_CELL_RECEIPT_BYTES + 1)).toBe(false);
    });
});

describe('a restore the file no longer agrees with', () => {
    const restore = { value: '9007199254740992', cell: { v: '9007199254740993' }, over: { t: 'inlineStr' as const, is: [{ n: 't', c: ['abc'] }] } };

    it('is dropped with any change to the value it restores', () => {
        const entry = make_dirty_entry(restore.value, 'abc', undefined, undefined, undefined, undefined, { storedValue: restore });
        expect(entry.storedValue).toEqual(restore);
        expect(copy_dirty_entry(entry, { observedBase: { value: 'abc', kind: 't' } }).storedValue).toEqual(restore);
        expect(copy_dirty_entry(entry, { value: '1' }).storedValue).toBeUndefined();
        expect(copy_dirty_entry(entry, { valueRuns: { runs: [{ text: restore.value, style: { bold: true } }] } }).storedValue)
            .toBeUndefined();
    });

    it('waits for the person to see the conflict, then saves over whatever the file stores', () => {
        const store = create_edit_session_store({ session_id: 's' }, {
            '0:0': make_dirty_entry(restore.value, 'abc', undefined, undefined, undefined, undefined, { storedValue: restore }),
        });
        // The host's read of the conflict: the same text, stored otherwise.
        store.observe_file_bases('s', new Map([['0:0', { value: 'abc', kind: 't' as const }]]), { read_by_host: true });
        expect(store.get('0:0')).toMatchObject({ fileKindUnknown: true, storedValue: { value: restore.value, cell: restore.cell } });
        expect(store.get('0:0')!.storedValue!.over).toBeUndefined();
        // Saving again acknowledges it: the restore stays, with nothing left to find.
        store.acknowledge_reported_kinds('s');
        expect(store.get('0:0')!.fileKindUnknown).toBeUndefined();
        expect(store.get('0:0')!.storedValue).toEqual({ value: restore.value, cell: restore.cell });
    });

    it('keeps its expectation when the renderer only observes the same text', () => {
        const store = create_edit_session_store({ session_id: 's' }, {
            '0:0': make_dirty_entry(restore.value, 'abc', undefined, undefined, undefined, undefined, { storedValue: restore }),
        });
        store.observe_file_bases('s', new Map([['0:0', { value: 'abc' }]]));
        expect(store.get('0:0')!.storedValue).toEqual(restore);
    });
});
