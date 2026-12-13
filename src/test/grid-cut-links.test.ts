import { describe, expect, it } from 'vitest';
import { capture_cut_links, replay_grid_links, visible_link } from '../webview/cut-links';

describe('links moved in the grid', () => {
    const link = { kind: 'external' as const, target: 'mailto:example@example.com' };
    const first = { sheetIndex: 0, order: 1, sourceRow: 0, sourceColumn: 0, destinationRow: 1, destinationColumn: 0 };
    const next = { ...first, order: 2, sourceRow: 1, destinationRow: 2 };

    it('follows a chain through page eviction, undo and redo, without changing other sheets', () => {
        const store = {};
        capture_cut_links(store, 1, [{ row: 0, col: 0 }], new Map(), 3, () => ({ hyperlink: link }));
        const read = () => undefined;
        const one = replay_grid_links(store, [first], 0, 3, read);
        capture_cut_links(store, 2, [{ row: 1, col: 0 }], one, 3, read);
        const both = replay_grid_links(store, [next, first], 0, 3, read);
        expect([...both]).toEqual([['0:0', null], ['1:0', null], ['2:0', link]]);
        expect(replay_grid_links(store, [first], 0, 3, read)).toEqual(one);
        expect(replay_grid_links(store, [first, next], 0, 3, read)).toEqual(both);
        expect(replay_grid_links(store, [first], 1, 3, read).size).toBe(0);
        expect(visible_link(null, link)).toBeUndefined();
        expect(visible_link(undefined, null, link)).toBeUndefined();
    });

    it('indexes ranged links for capture and replay and respects the source link offset', () => {
        const n = 1000;
        let reads = 0;
        const ranges = Array.from({ length: n }, (_, row) => ({
            get firstRow() { reads++; return row; }, lastRow: row, firstColumn: 0, lastColumn: 2,
            link: { kind: 'internal' as const, location: `S!A${row + 1}` },
        }));
        ranges.push({ ...ranges[0], firstRow: 1, lastRow: n / 2, link: { kind: 'internal', location: 'S!Z1' } });
        const sources = Array.from({ length: n }, (_, i) => ({ row: n - 1 - i, col: 1 }));
        const moves = sources.map(({ row }) => ({ ...first, sourceRow: row, sourceColumn: 1, destinationRow: row }));
        const read = (row: number) => ({ hyperlink: link, hyperlinkRangeOffset: row === 2 ? n + 1 : 0 });
        const store = {};
        capture_cut_links(store, 1, sources, new Map(), n, read, ranges);
        const captured = replay_grid_links(store, moves, 0, n, () => undefined);
        const replayed = replay_grid_links({}, moves, 0, n, read, ranges);
        expect(captured).toEqual(replayed);
        expect(replayed.get('0:0')).toEqual(ranges[0].link);
        expect(replayed.get('1:0')).toEqual(ranges[n].link);
        expect(replayed.get('2:0')).toEqual(link);
        expect(replayed.get('501:0')).toEqual(ranges[501].link);
        expect(reads).toBeLessThan(100 * n);
    });

    it('distinguishes a new row replacing a removed one from an unloaded source in an older draft', () => {
        const store = {};
        expect(replay_grid_links(store, [next], 0, 1, () => ({ hyperlink: link })).get('2:0')).toBeNull();
        capture_cut_links(store, 2, [{ row: 1, col: 0 }], new Map(), 3, () => undefined);
        expect(replay_grid_links(store, [next], 0, 3, () => ({ hyperlink: link })).get('2:0')).toEqual(link);
        const unknown = replay_grid_links(store, [next], 0, 3, () => undefined).get('2:0');
        expect(unknown).toBe('unknown');
        expect(visible_link(undefined, unknown, link)).toBeUndefined();
        expect(visible_link(link, unknown)).toEqual(link);
    });
});
