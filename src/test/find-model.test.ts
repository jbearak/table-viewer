import { describe, expect, it } from 'vitest';
import {
    find_matcher,
    is_find_hotkey,
    MAX_REPAGE_RETRIES,
    scan_for_match,
    type FindChunk,
    type FindScanInput,
} from '../webview/find-model';

/** A grid of text, chunked every `chunk_rows` rows, recording loads. */
function grid(rows: string[][], overrides: Partial<FindScanInput> = {}) {
    const loads: FindChunk[] = [];
    const released: FindChunk[] = [];
    const chunk_rows = 2;
    const input: FindScanInput = {
        start: undefined,
        direction: 1,
        inclusive: true,
        row_count: rows.length,
        column_count: rows[0]?.length ?? 0,
        matches: find_matcher('x')!,
        plan_chunk: (row, direction) => direction === 1
            ? { start: row, end: row + chunk_rows - 1 }
            : { start: row - chunk_rows + 1, end: row },
        load_chunk: async (chunk) => {
            loads.push(chunk);
            return () => released.push(chunk);
        },
        text_at: ({ row, column }) => rows[row]![column]!,
        is_stale: () => false,
        yield_to_ui: async () => {},
        ...overrides,
    };
    return { input, loads, released };
}

describe('find_matcher', () => {
    it('matches a case-insensitive substring', () => {
        const matches = find_matcher('ROn')!;
        expect(matches('Toronto')).toBe(true);
        expect(matches('Paris')).toBe(false);
    });

    it('matches nothing for an empty query, and never an empty cell', () => {
        expect(find_matcher('')).toBeUndefined();
        expect(find_matcher(' ')!('')).toBe(false);
        expect(find_matcher(' ')!('a b')).toBe(true);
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

    it('reports none after reading every cell, loading each chunk once and releasing it', async () => {
        const { input, loads, released } = grid(rows, { matches: find_matcher('zzz')! });
        expect(await scan_for_match(input)).toEqual({ kind: 'none' });
        expect(loads).toEqual([{ start: 0, end: 1 }, { start: 2, end: 2 }]);
        expect(released).toEqual(loads);
    });

    it('reports none on an empty grid without loading', async () => {
        const { input, loads } = grid([], { column_count: 3 });
        expect(await scan_for_match(input)).toEqual({ kind: 'none' });
        expect(loads).toEqual([]);
    });

    it('stops without a verdict when a chunk fails to load', async () => {
        const { input } = grid(rows, {
            matches: find_matcher('zzz')!,
            load_chunk: async (chunk) => chunk.start === 0 ? () => {} : false,
        });
        expect(await scan_for_match(input)).toEqual({ kind: 'stopped' });
    });

    it('stops at the next await once stale, loading no further chunk', async () => {
        let stale = false;
        const { input, loads, released } = grid(rows, {
            matches: find_matcher('zzz')!,
            yield_every: 1,
            yield_to_ui: async () => {
                stale = true;
            },
            is_stale: () => stale,
        });
        expect(await scan_for_match(input)).toEqual({ kind: 'stopped' });
        expect(loads).toEqual([{ start: 0, end: 1 }]);
        expect(released).toEqual(loads);
    });

    it('keeps walking when the planner returns a chunk without the row', async () => {
        const { input } = grid(rows, { plan_chunk: () => ({ start: 0, end: 0 }) });
        expect(await scan_for_match(input)).toEqual({
            kind: 'match',
            position: { row: 0, column: 1 },
        });
        const later = grid(rows, {
            plan_chunk: () => ({ start: 0, end: 0 }),
            matches: find_matcher('x3')!,
        });
        expect(await scan_for_match(later.input)).toEqual({
            kind: 'match',
            position: { row: 2, column: 0 },
        });
    });
});

describe('scan_for_match across a repage', () => {
    it('reloads a chunk whose rows were dropped during a yield, and still finds the match', async () => {
        // Sol's plan-review probe: the pages go between two reads of one chunk.
        let resident = false;
        let revision = 0;
        let loads = 0;
        const result = await scan_for_match({
            start: undefined,
            direction: 1,
            inclusive: true,
            row_count: 100,
            column_count: 300,
            matches: (text) => text === 'match',
            plan_chunk: () => ({ start: 0, end: 99 }),
            load_chunk: async () => {
                loads += 1;
                resident = true;
                return () => {};
            },
            paging_revision: () => revision,
            text_at: ({ row, column }) => {
                if (!resident) throw new Error('read a dropped row');
                return row === 70 && column === 0 ? 'match' : '';
            },
            is_stale: () => false,
            yield_to_ui: async () => {
                if (revision === 0) {
                    resident = false;
                    revision += 1;
                }
            },
        });
        expect(result).toEqual({ kind: 'match', position: { row: 70, column: 0 } });
        expect(loads).toBe(2);
    });

    it('plans a chunk again when its load reports the pages shrank', async () => {
        const { input } = grid([['a'], ['b'], ['c'], ['d'], ['x']]);
        // Chunks of four rows until the pages shrink, then of two.
        let rows_per_chunk = 4;
        const attempts: FindChunk[] = [];
        const result = await scan_for_match({
            ...input,
            plan_chunk: (row) => ({ start: row, end: row + rows_per_chunk - 1 }),
            load_chunk: async (chunk) => {
                attempts.push(chunk);
                if (attempts.length === 1) {
                    rows_per_chunk = 2;
                    return 'repaged';
                }
                return () => {};
            },
        });
        expect(result).toEqual({ kind: 'match', position: { row: 4, column: 0 } });
        // The retry is planned again at the smaller size, not the old chunk reused.
        expect(attempts.slice(0, 2)).toEqual([{ start: 0, end: 3 }, { start: 0, end: 1 }]);
    });

    it('repages as often as a pass needs, so long as each chunk then loads', async () => {
        // Rows that grow heavier down the sheet: every chunk's first load is
        // cut short by smaller pages, many more times than the cap.
        const rows = Array.from({ length: 2 * (MAX_REPAGE_RETRIES + 4) }, (_, i) => [i === 2 * (MAX_REPAGE_RETRIES + 3) + 1 ? 'x' : 'a']);
        const { input } = grid(rows);
        const attempts: FindChunk[] = [];
        const tried = new Set<number>();
        let repaged = 0;
        const result = await scan_for_match({
            ...input,
            // Two rows a chunk until a chunk's load is cut short, then one.
            plan_chunk: (row) => ({ start: row, end: Math.min(rows.length - 1, row + (tried.has(row) ? 0 : 1)) }),
            load_chunk: async (chunk) => {
                attempts.push(chunk);
                if (!tried.has(chunk.start)) {
                    tried.add(chunk.start);
                    repaged += 1;
                    return 'repaged';
                }
                return () => {};
            },
        });
        expect(result).toEqual({ kind: 'match', position: { row: rows.length - 1, column: 0 } });
        expect(repaged).toBeGreaterThan(MAX_REPAGE_RETRIES);
        // Each retry loads a chunk planned at the smaller size.
        for (let i = 1; i < attempts.length; i++) {
            // A one-row chunk (the last row) has no smaller size to retry at.
            if (attempts[i].start !== attempts[i - 1].start || attempts[i - 1].end === attempts[i - 1].start) continue;
            expect(attempts[i].end - attempts[i].start).toBeLessThan(attempts[i - 1].end - attempts[i - 1].start);
        }
    });

    it('stops rather than spin when the pages keep shrinking', async () => {
        const { input } = grid([['a'], ['x']]);
        let calls = 0;
        const result = await scan_for_match({
            ...input,
            load_chunk: async () => {
                calls += 1;
                return 'repaged';
            },
        });
        expect(result).toEqual({ kind: 'stopped' });
        expect(calls).toBe(MAX_REPAGE_RETRIES + 1);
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
