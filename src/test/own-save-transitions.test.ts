import { describe, expect, it } from 'vitest';
import {
    chain_leaves_cells,
    create_own_save_transitions,
    own_save_transition,
} from '../webview/own-save-transitions';

describe('the Saves this window made', () => {
    it('chains Saves from one file to another, and only through Saves it saw', () => {
        const transitions = create_own_save_transitions();
        transitions.record({ before: 'a', after: 'b', written: new Map([[0, new Set(['1:1'])]]) });
        transitions.record({ before: 'b', after: 'c', written: new Map([[1, new Set(['0:0'])]]) });
        expect(transitions.chain('c', 'c')).toEqual([]);
        expect(transitions.chain('a', 'c')?.map((hop) => hop.after)).toEqual(['b', 'c']);
        expect(transitions.chain('x', 'c')).toBeUndefined();
        expect(transitions.chain('a', undefined)).toBeUndefined();
        const chain = transitions.chain('a', 'c')!;
        expect(chain_leaves_cells(chain, 0, ['0:0', '2:2'])).toBe(true);
        expect(chain_leaves_cells(chain, 0, ['1:1'])).toBe(false);
        expect(chain_leaves_cells(chain, 1, ['0:0'])).toBe(false);
    });

    it('records a Save by the cells its receipt says it changed, only when that lists all it rewrote', () => {
        const sheet = (exact: boolean) => ({
            sheetIndex: 0, sheetName: 'Data', exact, styles: [], read: true,
            changed: [{ row: 3, col: 0, before: { s: 0, v: '1' }, after: { s: 0, v: '2' } }],
        });
        const saved = [{ sheetIndex: 0, sheetName: 'Data' }];
        const index_of = (target: { sheetIndex?: number }) => target.sheetIndex;
        const transition = own_save_transition({ before: 'a', after: 'b', worksheets: [sheet(true)] }, saved, index_of);
        expect(transition).toEqual({ before: 'a', after: 'b', written: new Map([[0, new Set(['3:0'])]]) });
        // A cut or renamed column rewrote formulas it does not list.
        expect(own_save_transition({ before: 'a', after: 'b', worksheets: [sheet(false)] }, saved, index_of)).toBeUndefined();
        // A worksheet the Save wrote that the receipt leaves out.
        expect(own_save_transition({ before: 'a', after: 'b', worksheets: [sheet(true)] },
            [...saved, { sheetIndex: 1, sheetName: 'Other' }], index_of)).toBeUndefined();
        expect(own_save_transition(undefined, saved, index_of)).toBeUndefined();
    });
});
