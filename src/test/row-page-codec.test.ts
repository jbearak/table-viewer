import * as v8 from 'node:v8';
import * as vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
    DEFERRED_COMPARISON_IDENTITY,
    DEFERRED_FILTER_IDENTITY,
    type RenderedCell,
} from '../data-source/interface';
import { BuiltCells, open_row_page, pack_row_page, type PackedRowPage } from '../row-page-codec';
import { page_cells } from './helpers/row-page';

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;

type StringKeys = Exclude<keyof RenderedCell, symbol>;

/**
 * Two values of every field a cell can carry. A field added to the cell fails
 * the typecheck here until it is listed, and then the round trips below.
 */
const FIELD_VALUES: { readonly [Key in StringKeys]-?: readonly NonNullable<RenderedCell[Key]>[] } = {
    raw: ['3.14159', 'a much longer value\twith "quotes"\n'],
    formatted: ['3.14', 'shown'],
    formula: ['=A1*2', '=SUM(B1:B9)'],
    formulaResultPending: [true],
    numericRaw: [45_078.25, -1e-300],
    bold: [true, false],
    italic: [true, false],
    rawType: ['number', 'date'],
    copyRawNumber: [true, false],
    comparisonKey: ['stata:missing:.a', 'long:'.repeat(40)],
    filterKey: ['filter-1', 'filter-2'],
    rawByteLength: [70_000, 90_000],
    underline: [true, false],
    strikethrough: [true, false],
    richText: [
        { runs: [{ text: 'a ', style: { bold: true } }, { text: 'b' }] },
        { runs: [{ text: 'a ' }, { text: 'b', style: { italic: true } }] },
    ],
    hyperlink: [
        { kind: 'external', target: 'https://example.com/', tooltip: 'site' },
        { kind: 'external', target: 'https://example.com/' },
    ],
    hyperlinkRangeOffset: [1, 2],
    numberFormat: [{ code: '0.00' }, { code: '0.00', date1904: true }],
    xlsxIsoDate: [true],
};

const plain: RenderedCell = { raw: 'x', formatted: 'x', bold: false, italic: false };
const cell = (text: string): RenderedCell => ({ ...plain, raw: text, formatted: text, rawType: 'string' });

/** Every value of every field, each on a cell of its own, twice over, then all of them on one cell. */
const every_field: RenderedCell[] = [
    ...[0, 1].flatMap(() => Object.entries(FIELD_VALUES).flatMap(([name, values]) =>
        (values as readonly unknown[]).map((value) => ({ ...plain, [name]: value })))),
    Object.fromEntries(Object.entries(FIELD_VALUES).map(([name, values]) => [name, values[0]])) as unknown as RenderedCell,
];

/**
 * A message as VS Code's webview carries it (serializeWebviewMessage): JSON, with
 * each typed array's buffer beside it as bytes and rebuilt on the other side.
 */
function through_vscode(value: unknown): { value: unknown; bytes: number } {
    const buffers: ArrayBuffer[] = [];
    const kinds: Record<string, new (buffer: ArrayBuffer) => unknown> = { Uint8Array, Uint16Array, Uint32Array, Float64Array };
    const json = JSON.stringify(value, (_key, item: unknown) => {
        if (!ArrayBuffer.isView(item)) return item;
        buffers.push(new Uint8Array(item.buffer).slice(item.byteOffset, item.byteOffset + item.byteLength).buffer);
        return { $buffer: buffers.length - 1, kind: item.constructor.name };
    });
    return {
        value: JSON.parse(json, (_key, item) => item?.$buffer === undefined ? item : new kinds[item.kind](buffers[item.$buffer])),
        bytes: Buffer.byteLength(json) + buffers.reduce((total, buffer) => total + buffer.byteLength, 0),
    };
}

const TRANSPORTS: readonly (readonly [string, (value: unknown) => unknown])[] = [
    ['as packed', (value) => value],
    ['structured clone (desktop)', (value) => structuredClone(value)],
    ['JSON with buffers (VS Code)', (value) => through_vscode(value).value],
];

describe.each(TRANSPORTS)('a row page carried %s', (_name, carry) => {
    const round_trip = (rows: readonly (readonly (RenderedCell | null)[])[]) => page_cells(carry(pack_row_page(rows)));

    it('keeps every field of every cell', () => {
        const rows = [every_field, [...every_field].reverse()];
        expect(round_trip(rows)).toStrictEqual(rows);
    });

    it('tells null cells, null raws and empty texts apart', () => {
        const rows = [
            [null, { ...plain, raw: null, formatted: '' }, { ...plain, raw: '', formatted: '' }],
            [{ ...plain, raw: null, formatted: 'NA' }, { ...plain, raw: '0', formatted: '' }, null],
            [{ ...plain, formula: '' }, { ...plain, numericRaw: 0 }, plain],
        ];
        expect(round_trip(rows)).toStrictEqual(rows);
    });

    it('keeps text whole across cell borders', () => {
        // A pair of surrogates split between two cells, controls, and lengths past one and two bytes.
        const texts = ['\ud83d', '\ude00', '\ud83d\ude00', '\0\x01"\\\u2028', 'é', '中', 'x'.repeat(255), 'y'.repeat(256), 'z'.repeat(70_000)];
        const rows = [texts.map(cell), [...texts].reverse().map(cell)];
        expect(round_trip(rows)).toStrictEqual(rows);
    });

    it('keeps rows of different widths, empty rows and an empty page', () => {
        const rows = [[cell('a')], [], [null, null, cell('b')], []];
        expect(round_trip(rows)).toStrictEqual(rows);
        expect(round_trip([])).toStrictEqual([]);
    });

    it.each([1, 7, 64, 1_000])('keeps text packed in strings of at most %i characters', (most) => {
        const texts = ['', 'a', 'bc', 'x'.repeat(7), '', 'é中', 'y'.repeat(70), '\ud83d\ude00', 'z'.repeat(63), 'w'.repeat(64), ''];
        const rows = Array.from({ length: 30 }, (_, r) => texts.map((_text, c): RenderedCell | null => (
            (r + c) % 11 === 0 ? null : { ...cell(texts[(3 * r + c) % texts.length]), formula: texts[(r + 5 * c) % texts.length] }
        )));
        const packed = pack_row_page(rows, most);
        for (const { texts: joined } of [packed.raw, packed.formula!]) {
            expect(joined.length).toBeGreaterThan(1);
            // Only a cell longer than that is in a longer one, alone.
            expect(joined.every((text) => text.length <= most || texts.includes(text))).toBe(true);
        }
        expect(page_cells(carry(packed))).toStrictEqual(rows);
    });

    it('keeps more kinds of cell than one byte counts', () => {
        const rows = [Array.from({ length: 700 }, (_, i) => ({ ...cell('v'), numberFormat: { code: `0.${i % 350}` } }))];
        expect(round_trip(rows)).toStrictEqual(rows);
    });
});

describe('pack_row_page', () => {
    it('leaves out symbol-keyed identities, undefined fields and holes', () => {
        const identity = { cachedKey: () => undefined, resolveKey: async () => 'k' };
        const rows = [[
            { ...plain, [DEFERRED_COMPARISON_IDENTITY]: identity, [DEFERRED_FILTER_IDENTITY]: identity, underline: undefined },
            undefined as unknown as null,
        ]];
        const packed = pack_row_page(rows);
        expect(page_cells(structuredClone(packed))).toStrictEqual([[plain, null]]);
    });

    it('does not take a cell for the kind of one with more or fewer fields', () => {
        const rows = [
            [{ ...plain, underline: true }], [plain], [{ ...plain, underline: true }],
            [{ ...plain, numberFormat: { code: '0', date1904: true as const } }], [{ ...plain, numberFormat: { code: '0' } }],
        ];
        expect(page_cells(pack_row_page(rows))).toStrictEqual(rows);
    });

    it('posts a wide page without an object a cell', () => {
        const rows = Array.from({ length: 13 }, (_, r) => Array.from({ length: 5_000 }, (_, c) => cell(`${r}:${c}`)));
        const packed = pack_row_page(rows);
        expect(packed.kinds).toHaveLength(2);
        expect(packed.formatted).toBeUndefined();
        // Ten characters of text and two bytes of arrays a cell, or less.
        expect(through_vscode(packed).bytes).toBeLessThan(65_000 * 12);
        expect(through_vscode(packed).bytes * 6).toBeLessThan(Buffer.byteLength(JSON.stringify(rows)));
    });
});

describe('open_row_page', () => {
    it('refuses a page any part of which is missing, cut short or at odds with the rest', () => {
        const rows = [[cell('one'), { ...plain, raw: '2', formatted: 'two', formula: '=1+1', numericRaw: 2 }, null]];
        const good = pack_row_page(rows);
        expect(open_row_page(good)).toBeDefined();
        expect(good.raw.texts).toEqual(['one2']);
        const number_kind = good.kinds.length - 1;
        const damaged: Record<string, unknown> = {
            'not a page': undefined,
            'null': null,
            'rows of cells': rows,
            'no widths': { ...good, widths: undefined },
            'plain widths': { ...good, widths: [3] },
            'a width too many': { ...good, widths: new Uint8Array([3, 1]) },
            'a short width': { ...good, widths: new Uint8Array([2]) },
            'no kinds': { ...good, kinds: undefined },
            'a hole in the kinds': { ...good, kinds: [good.kinds[0], , good.kinds[2]] },
            'a kind that is not one': { ...good, kinds: [good.kinds[0], 7, good.kinds[2]] },
            'a kind without fields': { ...good, kinds: [good.kinds[0], { has: 1 }, good.kinds[2]] },
            'too few kinds': { ...good, kinds: good.kinds.slice(0, 2) },
            'too few cells': { ...good, cellKinds: good.cellKinds.slice(0, 2) },
            'no raw text': { ...good, raw: undefined },
            'raw text cut short': { ...good, raw: { ...good.raw, texts: ['one'] } },
            'too much raw text': { ...good, raw: { ...good.raw, texts: ['one2!'] } },
            'a raw text too many': { ...good, raw: { ...good.raw, texts: ['one2', ''] } },
            'raw texts cut within a cell': { ...good, raw: { ...good.raw, texts: ['on', 'e2'] } },
            'an empty raw text between two': { ...good, raw: { ...good.raw, texts: ['one', '', '2'] } },
            'no raw texts': { ...good, raw: { ...good.raw, texts: [] } },
            'too few raw lengths': { ...good, raw: { ...good.raw, lengths: good.raw.lengths.slice(0, 2) } },
            'text that is not a string': { ...good, raw: { ...good.raw, texts: [4] } },
            'texts that are not a list': { ...good, raw: { ...good.raw, texts: 'one2' } },
            'no formatted text': { ...good, formatted: undefined },
            'formatted text cut short': { ...good, formatted: { ...good.formatted!, texts: ['tw'] } },
            'no formulas': { ...good, formula: undefined },
            'no numbers': { ...good, numbers: undefined },
            'a number too few': { ...good, numbers: { ...good.numbers!, values: new Float64Array() } },
            'a number too many': { ...good, numbers: { cells: new Uint32Array([1, 2]), values: new Float64Array(2) } },
            "another cell's number": { ...good, numbers: { ...good.numbers!, cells: new Uint32Array([0]) } },
            'numbers in a plain list': { ...good, numbers: { cells: [1], values: [2] } },
            'a number no cell has': { ...good, kinds: good.kinds.map((kind, i) => i === number_kind ? { ...kind!, has: 7 } : kind) },
        };
        expect(Object.keys(damaged).filter((name) => open_row_page(damaged[name]) !== undefined)).toEqual([]);
    });

    it('answers undefined past the end of a row', () => {
        const [row, next] = open_row_page(pack_row_page([[cell('a')], [cell('b'), null]]))!;
        expect([row.cell(-1), row.cell(1), next.cell(2)]).toEqual([undefined, undefined, undefined]);
        expect(next.cell(1)).toBeNull();
    });

    it('gives the same object for a cell read again, across more cells than a screen shows', () => {
        // The caches of laid-out rich and wrapped cells are keyed by it.
        const wide = Array.from({ length: 100 }, () => Array.from({ length: 200 }, (_, c) => cell(`c${c}`)));
        const rows = open_row_page(pack_row_page(wide))!;
        const screen = () => rows.slice(0, 60).flatMap((row) => Array.from({ length: 80 }, (_, c) => row.cell(c)));
        const first = screen();
        expect(screen().every((read, i) => read === first[i])).toBe(true);
        // Whichever columns are hidden between two of them.
        const [row] = rows;
        const ends = [row.cell(0), row.cell(128)];
        expect([row.cell(0), row.cell(128)].every((read, i) => read === ends[i])).toBe(true);
    });

    it('lets go of the columns a row on screen was scrolled past', () => {
        const [row] = open_row_page(pack_row_page([Array.from({ length: 40_000 }, (_, c) => cell(`c${c}`))]))!;
        const first = row.cell(0);
        for (let c = 1; c < 40_000; c++) row.cell(c);
        const { cells, before } = (row as unknown as { kept: { cells: Map<number, unknown>; before: Map<number, unknown> } }).kept;
        expect(cells.size + before.size).toBeLessThanOrEqual(2 * 8_192);
        expect(row.cell(0)).toEqual(first);
        expect(row.cell(0)).not.toBe(first);
    });

    it.each([
        ['as many as a few screens show', '', 30_000, 8_192],
        ['fewer when their texts are long', 'x'.repeat(2_000), 9_000, 2_048],
    ])('keeps %s, whatever reads them', (_which, text, count, turn) => {
        const built = new BuiltCells();
        const pages = Array.from({ length: count / 1_000 }, () => open_row_page(
            pack_row_page(Array.from({ length: 10 }, () => Array.from({ length: 100 }, (_, c) => cell(`${c} ${text}`)))), built)!);
        const rows = pages.flat();
        const screen = rows.splice(0, 10);
        const painted = screen.map((row) => row.cell(0));
        const read = rows.map((row) => {
            // Painting goes on during a pass over every cell.
            for (const shown of screen) shown.cell(0);
            return Array.from({ length: 100 }, (_, c) => row.cell(c));
        });
        expect(screen.map((row) => row.cell(0)).every((shown, i) => shown === painted[i])).toBe(true);
        const kept = rows.flatMap((row) => {
            const { cells, before } = (row as unknown as { kept: { cells: Map<number, unknown>; before: Map<number, unknown> } }).kept;
            return [...cells.values(), ...before.values()];
        });
        expect(kept.length).toBeGreaterThanOrEqual(turn - screen.length);
        expect(kept.length).toBeLessThanOrEqual(2 * turn);
        expect(kept.at(-1)).toBe(read.at(-1)![99]);
    });

    it('keeps no cell that is only looked at', () => {
        const [row] = open_row_page(pack_row_page([Array.from({ length: 200 }, (_, c) => cell(`c${c}`))]))!;
        const kept = row.cell(1);
        expect(row.peek(129)).toEqual(cell('c129'));
        expect(row.peek(129)).not.toBe(row.peek(129));
        expect(row.cell(1)).toBe(kept);
        expect([row.peek(-1), row.peek(200)]).toEqual([undefined, undefined]);
    });

    it('builds only the cells that are read', () => {
        const packed = pack_row_page(Array.from({ length: 13 }, () => Array.from({ length: 5_000 }, (_, c) => cell(`c${c}`))));
        // Building a cell reads its kind's fields; opening the page checks each kind's once.
        let built = 0;
        const counted: PackedRowPage = {
            ...packed,
            kinds: packed.kinds.map((kind) => kind && {
                has: kind.has,
                get fields() { built += 1; return kind.fields; },
            }),
        };
        const rows = open_row_page(counted)!;
        const opening = built;
        for (const row of rows) for (let c = 0; c < 10; c++) row.cell(c);
        expect(opening).toBe(1);
        expect(built - opening).toBe(130);
    });

    it('gives a cell text of its own, not a piece that holds the page', () => {
        const used = () => {
            gc();
            gc();
            return process.memoryUsage().heapUsed;
        };
        // One cell kept from each of 30 pages of 1 MB, as edits keep their bases.
        const kept: (string | null | undefined)[] = [];
        const before = used();
        for (let page = 0; page < 30; page++) {
            const packed = structuredClone(pack_row_page([[
                cell(`the kept cell of page ${page}`), cell(String(page).padEnd(1_000_000, 'x')),
            ]]));
            kept.push(open_row_page(packed)![0].cell(0)?.raw);
        }
        const held = used() - before;
        expect(kept[29]).toBe('the kept cell of page 29');
        expect(held).toBeLessThan(5_000_000);
    });
});
