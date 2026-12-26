import { describe, expect, it } from 'vitest';
import {
    find_matcher,
    is_find_hotkey,
    scan_for_match,
    type FindPosition,
    type FindScanInput,
} from '../webview/find-model';

/** A grid of text whose cells are read `per_read` at a time, recording the spans asked for. */
function grid(rows: string[][], overrides: Partial<FindScanInput> = {}, per_read = Infinity) {
    const spans: [FindPosition, FindPosition][] = [];
    const column_count = rows[0]?.length ?? 0;
    const input: FindScanInput = {
        start: undefined,
        direction: 1,
        inclusive: true,
        row_count: rows.length,
        column_count,
        matches: find_matcher('x', 'en-US')!,
        read_span: async (from, to) => {
            spans.push([from, to]);
            const direction = overrides.direction ?? 1;
            const cell = (index: number) => ({ row: Math.floor(index / column_count), column: index % column_count });
            const first = from.row * column_count + from.column;
            const last = to.row * column_count + to.column;
            const count = Math.min(per_read, (last - first) * direction + 1);
            const cells = Array.from({ length: count }, (_, i) => cell(first + i * direction));
            return {
                candidates: cells.map((position) => ({
                    position, text: () => rows[position.row]![position.column]!,
                })),
                reached: cells.at(-1)!,
            };
        },
        is_stale: () => false,
        yield_to_ui: async () => {},
        ...overrides,
    };
    return { input, spans };
}

describe('find_matcher', () => {
    it('matches a case-insensitive substring', () => {
        const matches = find_matcher('ROn', 'en-US')!;
        expect(matches('Toronto')).toBe(true);
        expect(matches('Paris')).toBe(false);
    });

    it('matches nothing for an empty query, and never an empty cell', () => {
        expect(find_matcher('', 'en-US')).toBeUndefined();
        expect(find_matcher(' ', 'en-US')!('')).toBe(false);
        expect(find_matcher(' ', 'en-US')!('a b')).toBe(true);
    });
});

describe('scan_for_match', () => {
    const rows = [
        ['a', 'x1', 'b'],
        ['c', 'd', 'x2'],
        ['x3', 'e', 'f'],
    ];

    it('walks row-major from the start, inclusive when typing', async () => {
        const { input } = grid(rows, { start: { row: 0, column: 1 } });
        expect(await scan_for_match(input)).toEqual({
            kind: 'match',
            position: { row: 0, column: 1 },
        });
    });

    it('starts one cell past the active cell for Enter', async () => {
        const { input } = grid(rows, { start: { row: 0, column: 1 }, inclusive: false });
        expect(await scan_for_match(input)).toEqual({
            kind: 'match',
            position: { row: 1, column: 2 },
        });
    });

    it('wraps forward past the end', async () => {
        const { input } = grid(rows, { start: { row: 2, column: 0 }, inclusive: false });
        expect(await scan_for_match(input)).toEqual({
            kind: 'match',
            position: { row: 0, column: 1 },
        });
    });

    it('walks backward and wraps past the start', async () => {
        const { input } = grid(rows, {
            start: { row: 1, column: 2 },
            inclusive: false,
            direction: -1,
        });
        expect(await scan_for_match(input)).toEqual({
            kind: 'match',
            position: { row: 0, column: 1 },
        });
        const wrap = grid(rows, { start: { row: 0, column: 1 }, inclusive: false, direction: -1 });
        expect(await scan_for_match(wrap.input)).toEqual({
            kind: 'match',
            position: { row: 2, column: 0 },
        });
    });

    it('finds the only match when it is the start cell after a full lap', async () => {
        const only = [['a', 'x'], ['b', 'c']];
        const { input } = grid(only, { start: { row: 0, column: 1 }, inclusive: false });
        expect(await scan_for_match(input)).toEqual({
            kind: 'match',
            position: { row: 0, column: 1 },
        });
    });

    it('starts at the top-left with no active cell or one outside the grid', async () => {
        for (const start of [undefined, { row: 9, column: 0 }]) {
            const { input } = grid(rows, { start, inclusive: false });
            expect(await scan_for_match(input)).toEqual({
                kind: 'match',
                position: { row: 0, column: 1 },
            });
        }
    });

    it('covers every cell once before it reports none', async () => {
        const { input, spans } = grid(rows, { matches: find_matcher('zzz', 'en-US')!, start: { row: 1, column: 1 } });
        expect(await scan_for_match(input)).toEqual({ kind: 'none' });
        expect(spans).toEqual([
            [{ row: 1, column: 1 }, { row: 2, column: 2 }],
            [{ row: 0, column: 0 }, { row: 1, column: 0 }],
        ]);
        const back = grid(rows, { matches: find_matcher('zzz', 'en-US')!, start: { row: 0, column: 0 }, direction: -1 });
        expect(await scan_for_match(back.input)).toEqual({ kind: 'none' });
        expect(back.spans).toEqual([
            [{ row: 0, column: 0 }, { row: 0, column: 0 }],
            [{ row: 2, column: 2 }, { row: 0, column: 1 }],
        ]);
    });

    it('asks on from where a partial answer ends', async () => {
        const { input, spans } = grid(rows, { matches: find_matcher('x3', 'en-US')!, start: { row: 0, column: 1 } }, 4);
        expect(await scan_for_match(input)).toEqual({ kind: 'match', position: { row: 2, column: 0 } });
        expect(spans.map(([from]) => from)).toEqual([{ row: 0, column: 1 }, { row: 1, column: 2 }]);
    });

    it('refuses an answer outside the span it asked for, which would never end', async () => {
        const { input } = grid(rows, {
            start: { row: 1, column: 0 },
            read_span: async () => ({ candidates: [], reached: { row: 0, column: 0 } }),
        });
        await expect(scan_for_match(input)).rejects.toThrow(RangeError);
    });

    it('reports none on an empty grid without reading', async () => {
        const { input, spans } = grid([]);
        expect(await scan_for_match(input)).toEqual({ kind: 'none' });
        expect(spans).toEqual([]);
    });

    it('stops without a verdict when a span cannot be read', async () => {
        const { input } = grid(rows, { read_span: async () => undefined });
        expect(await scan_for_match(input)).toEqual({ kind: 'stopped' });
    });

    it('stops once stale, after a read and after a yield, asking nothing more', async () => {
        let stale = false;
        const read = grid(rows, { matches: find_matcher('zzz', 'en-US')!, is_stale: () => stale }, 1);
        const read_span = read.input.read_span;
        expect(await scan_for_match({
            ...read.input,
            read_span: async (from, to) => { stale = true; return read_span(from, to); },
        })).toEqual({ kind: 'stopped' });
        expect(read.spans).toHaveLength(1);
        stale = false;
        const yielded = grid(rows, {
            is_stale: () => stale,
            matches: find_matcher('x3', 'en-US')!,
            yield_every: 2,
            yield_to_ui: async () => { stale = true; },
        });
        expect(await scan_for_match(yielded.input)).toEqual({ kind: 'stopped' });
    });
});

describe('is_find_hotkey', () => {
    const key = (overrides: Partial<Parameters<typeof is_find_hotkey>[0]>) => ({
        key: 'f',
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        ...overrides,
    });

    it('accepts Cmd+F and Ctrl+F', () => {
        expect(is_find_hotkey(key({ metaKey: true }))).toBe(true);
        expect(is_find_hotkey(key({ ctrlKey: true, key: 'F' }))).toBe(true);
    });

    it('rejects other chords', () => {
        expect(is_find_hotkey(key({}))).toBe(false);
        expect(is_find_hotkey(key({ metaKey: true, ctrlKey: true }))).toBe(false);
        expect(is_find_hotkey(key({ metaKey: true, altKey: true }))).toBe(false);
        expect(is_find_hotkey(key({ metaKey: true, shiftKey: true }))).toBe(false);
        expect(is_find_hotkey(key({ metaKey: true, key: 'g' }))).toBe(false);
    });
});
