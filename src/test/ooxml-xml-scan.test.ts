import { describe, expect, it, vi } from 'vitest';
import { iter_elements, iter_elements_markup } from '../ooxml-xml';

function close_searches(scan: () => void): number {
    const index_of = vi.spyOn(String.prototype, 'indexOf');
    try {
        scan();
        return index_of.mock.calls.filter(([needle]) => needle === '</si>').length;
    } finally {
        index_of.mockRestore();
    }
}

describe('element scans over unclosed elements', () => {
    // Each unclosed <si> used to search the rest of the part for </si>, so a
    // part of n of them cost n full scans.
    const unclosed = '<sst>' + '<si><t>x</t>'.repeat(2_000) + '</sst>';

    it('iter_elements searches for the missing close once', () => {
        const seen: string[] = [];
        expect(close_searches(() => iter_elements(unclosed, 'si', (_open, inner) => seen.push(inner))))
            .toBeLessThanOrEqual(1);
        expect(seen).toEqual([]);
    });

    it('iter_elements_markup searches for the missing close once', () => {
        const seen: string[] = [];
        const with_comment = `<!-- c -->${unclosed}`;
        expect(close_searches(() => iter_elements_markup(with_comment, 'si', (_open, inner) => seen.push(inner))))
            .toBeLessThanOrEqual(1);
        expect(seen).toEqual([]);
    });

    it('still yields every closed element before the first unclosed one', () => {
        const seen: string[] = [];
        iter_elements('<si>a</si><si/><si>b</si><si>c', 'si', (_open, inner) => seen.push(inner));
        expect(seen).toEqual(['a', '', 'b']);
    });
});
