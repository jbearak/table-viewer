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
