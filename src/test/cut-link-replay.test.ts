import { describe, expect, it } from 'vitest';
import { tail_link_roots } from '../webview/formula-grid-impact';
import {
    LinkReplayLimitError,
    replay_cell_links,
    replay_rectangle_links,
    subtract_cell,
    type CutLinkMove,
    type LinkRectangle,
} from '../cut-link-replay';

/** `A1` → 0-based row and column. */
function at(ref: string): { row: number; col: number } {
    const match = /^([A-Z]+)(\d+)$/.exec(ref)!;
    let col = 0;
    for (const letter of match[1]) col = col * 26 + letter.charCodeAt(0) - 64;
    return { row: Number(match[2]) - 1, col: col - 1 };
}

function name(row: number, col: number): string {
    let letters = '';
    for (let n = col + 1; n > 0; n = Math.floor((n - 1) / 26)) {
        letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
    }
    return `${letters}${row + 1}`;
}

function move(order: number, from: string, to: string): CutLinkMove {
    const source = at(from);
    const destination = at(to);
    return {
        order,
        sourceRow: source.row,
        sourceColumn: source.col,
        destinationRow: destination.row,
        destinationColumn: destination.col,
    };
}

function area(ref: string): LinkRectangle {
    const [first, last = first] = ref.split(':');
    const a = at(first);
    const b = at(last);
    return { firstRow: a.row, lastRow: b.row, firstColumn: a.col, lastColumn: b.col };
}

function area_text(rect: LinkRectangle): string {
    const first = name(rect.firstRow, rect.firstColumn);
    return rect.firstRow === rect.lastRow && rect.firstColumn === rect.lastColumn
        ? first
        : `${first}:${name(rect.lastRow, rect.lastColumn)}`;
}

/** The cell replay over single-cell links named by letter, as `{cell: link}`. */
function cells(
    links: Record<string, string>,
    moves: readonly (CutLinkMove & { link?: string | null | 'unknown' })[],
): Record<string, string | null | 'unknown'> {
    const replayed = replay_cell_links<string>(moves, (row, col) => links[name(row, col)] ?? null);
    return Object.fromEntries([...replayed].map(([key, link]) => {
        const [row, col] = key.split(':').map(Number);
        return [name(row, col), link];
    }));
}

/** The rectangle replay of `{ref: link}` elements, as `link: refs` lines. */
function rectangles(
    links: ReadonlyArray<[string, string]>,
    moves: readonly CutLinkMove[],
): string[] {
    const replayed = replay_rectangle_links(
        links.map(([ref]) => ({ rects: [area(ref)] })),
        moves,
    );
    return replayed.links.map((link) =>
        `${links[link.origin][1]}${link.placed ? '+' : ''}: ${link.rects.map(area_text).join(',')}`);
}

describe('cut link replay', () => {
    it('subtracts a cell from a rectangle as up to four rectangles', () => {
        expect(subtract_cell([area('A1:C3')], at('B2').row, at('B2').col).map(area_text).sort())
            .toEqual(['A1:C1', 'A2', 'A3:C3', 'C2']);
        expect(subtract_cell([area('A1:A5')], at('A3').row, at('A3').col).map(area_text))
            .toEqual(['A1:A2', 'A4:A5']);
        expect(subtract_cell([area('A1')], 0, 0)).toEqual([]);
        expect(subtract_cell([area('A1:B1')], 5, 5).map(area_text)).toEqual(['A1:B1']);
    });

    it('follows a chain of cuts', () => {
        expect(cells({ A1: 'x' }, [move(1, 'A1', 'C3'), move(2, 'C3', 'E5')]))
            .toEqual({ A1: null, C3: null, E5: 'x' });
        expect(rectangles([['A1', 'x']], [move(1, 'A1', 'C3'), move(2, 'C3', 'E5')]))
            .toEqual(['x: ', 'x+: E5']);
    });

    it('ends a round trip back on its first cell', () => {
        expect(cells({ A1: 'x' }, [move(1, 'A1', 'C3'), move(2, 'C3', 'A1')]))
            .toEqual({ A1: 'x', C3: null });
    });

    it('moves an overlapping block cut one row down', () => {
        expect(cells({ A1: 'a', A2: 'b', A3: 'c' }, [
            move(1, 'A1', 'A2'), move(1, 'A2', 'A3'), move(1, 'A3', 'A4'),
        ])).toEqual({ A1: null, A2: 'a', A3: 'b', A4: 'c' });
        expect(rectangles([['A1', 'a'], ['A2', 'b'], ['A3', 'c']], [
            move(1, 'A1', 'A2'), move(1, 'A2', 'A3'), move(1, 'A3', 'A4'),
        ])).toEqual(['a: ', 'b: ', 'c: ', 'a+: A2', 'b+: A3', 'c+: A4']);
    });

    it('resolves by gesture order, not by following move records', () => {
        // A1→B1, C1→A1, B1→D1: A1 shows C1's link and D1 A1's original link.
        expect(cells({ A1: 'a', C1: 'c' }, [
            move(1, 'A1', 'B1'), move(2, 'C1', 'A1'), move(3, 'B1', 'D1'),
        ])).toEqual({ A1: 'c', B1: null, C1: null, D1: 'a' });
        // Given out of order, the same.
        expect(cells({ A1: 'a', C1: 'c' }, [
            move(3, 'B1', 'D1'), move(1, 'A1', 'B1'), move(2, 'C1', 'A1'),
        ])).toEqual({ A1: 'c', B1: null, C1: null, D1: 'a' });
        // A1→C3, C3→E5, B2→C3: E5 shows A1's link.
        expect(cells({ A1: 'a', B2: 'b' }, [
            move(1, 'A1', 'C3'), move(2, 'C3', 'E5'), move(3, 'B2', 'C3'),
        ])).toEqual({ A1: null, B2: null, C3: 'b', E5: 'a' });
    });

    it('takes a recorded moved link over the replayed one', () => {
        expect(cells({ A1: 'a' }, [{ ...move(1, 'A1', 'B1'), link: 'recorded' }]))
            .toEqual({ A1: null, B1: 'recorded' });
        expect(cells({ A1: 'a' }, [{ ...move(1, 'A1', 'B1'), link: null }]))
            .toEqual({ A1: null, B1: null });
        expect(cells({ A1: 'a' }, [{ ...move(1, 'A1', 'B1'), link: 'unknown' }]))
            .toEqual({ A1: null, B1: 'unknown' });
    });

    it('drops a paste back onto its own cell', () => {
        expect(cells({ A1: 'a' }, [move(1, 'A1', 'A1')])).toEqual({});
        expect(rectangles([['A1:A5', 'r']], [move(1, 'A3', 'A3')])).toEqual(['r: A1:A5']);
        expect(replay_rectangle_links([{ rects: [area('A1:A5')] }], [move(1, 'A3', 'A3')]).touched)
            .toBe(false);
    });

    it('splits a ranged link around a cut cell', () => {
        expect(rectangles([['A1:A5', 'r']], [move(1, 'A3', 'C3')]))
            .toEqual(['r: A1:A2,A4:A5', 'r+: C3']);
        // Overwriting a cell inside the range removes that cell from it.
        expect(rectangles([['A1:A5', 'r'], ['C1', 'c']], [move(1, 'C1', 'A2')]))
            .toEqual(['r: A1,A3:A5', 'c: ', 'c+: A2']);
        expect(rectangles([['A1:C3', 'r']], [move(1, 'E5', 'B2')]))
            .toEqual(['r: A1:C1,A2,C2,A3:C3']);
    });

    it('takes the last element where two cover one cell', () => {
        expect(rectangles([['A1', 'first'], ['A1', 'second']], [move(1, 'A1', 'B1')]))
            .toEqual(['first: ', 'second: ', 'second+: B1']);
    });

    it('agrees with the cell replay on single-cell links', () => {
        const cases: Array<[Record<string, string>, CutLinkMove[]]> = [
            [{ A1: 'a' }, [move(1, 'A1', 'C3'), move(2, 'C3', 'E5')]],
            [{ A1: 'a' }, [move(1, 'A1', 'C3'), move(2, 'C3', 'A1')]],
            [{ A1: 'a', A2: 'b', A3: 'c' }, [move(1, 'A1', 'A2'), move(1, 'A2', 'A3'), move(1, 'A3', 'A4')]],
            [{ A1: 'a', C1: 'c' }, [move(1, 'A1', 'B1'), move(2, 'C1', 'A1'), move(3, 'B1', 'D1')]],
            [{ A1: 'a', B2: 'b' }, [move(1, 'A1', 'C3'), move(2, 'C3', 'E5'), move(3, 'B2', 'C3')]],
        ];
        for (const [links, moves] of cases) {
            const entries = Object.entries(links);
            const replayed = replay_rectangle_links(entries.map(([ref]) => ({ rects: [area(ref)] })), moves);
            const by_rect: Record<string, string> = {};
            for (const link of replayed.links) {
                for (const rect of link.rects) by_rect[area_text(rect)] = entries[link.origin][1];
            }
            const by_cell = cells(links, moves);
            const expected = { ...links };
            for (const [cell, link] of Object.entries(by_cell)) {
                if (link === null) delete expected[cell];
                else expected[cell] = link as string;
            }
            expect(by_rect).toEqual(expected);
        }
    });
});

it('indexes disjoint ranged links instead of testing each one per cut', () => {
    let reads = 0;
    const count = 2000;
    const links = Array.from({ length: count }, (_, row) => ({ rects: [{
        get firstRow() { reads++; return row; }, lastRow: row, firstColumn: 0, lastColumn: 1,
    }] }));
    const moves = links.map((_, row) => ({
        sourceRow: row, destinationRow: row, sourceColumn: 1, destinationColumn: 2,
    }));
    const result = replay_rectangle_links(links, moves);
    expect(result.links).toHaveLength(2 * count);
    expect(reads).toBeLessThan(count * 200);
});

it('stops at the first excess finished fragment without rescanning earlier holes', () => {
    let reads = 0;
    const rect = { get firstRow() { reads++; return 0; }, lastRow: 999_999, firstColumn: 0, lastColumn: 0 };
    const moves = Array.from({ length: 10_000 }, (_, row) => ({
        sourceRow: row, sourceColumn: 1, destinationRow: 2 * row + 1, destinationColumn: 0,
    }));
    expect(() => replay_rectangle_links([{ rects: [rect] }], moves, count => {
        if (count > 100) throw new Error('link limit');
    })).toThrow('link limit');
    expect(reads).toBeLessThan(1000);
});

it('splits out-of-order holes and adjacent cells without charging temporary fragments', () => {
    const result = replay_rectangle_links([{ rects: [area('A1:D4')] }], [
        move(1, 'E1', 'D2'), move(2, 'G1', 'B2'), move(3, 'H1', 'C2'), move(4, 'F1', 'A2'),
        move(5, 'E2', 'B4'), move(6, 'F2', 'B4'),
    ], count => expect(count).toBeLessThanOrEqual(4));
    expect(result.links[0].rects.map(area_text)).toEqual(['A1:D1', 'A3:D3', 'A4', 'C4:D4']);
});

it('probes only one column path for cuts in a gap between tall links', () => {
    for (const n of [1024, 2048]) {
        const links = Array.from({ length: n }, (_, i) => {
            const col = i % 2 ? n / 2 + 2 + (i >> 1) : i >> 1;
            return { rects: [{ firstRow: i, lastRow: 99_999, firstColumn: col, lastColumn: col }] };
        });
        const moves = links.map((_, i) => ({
            sourceRow: n + i, destinationRow: n + i, sourceColumn: n / 2, destinationColumn: n / 2 + 1,
        }));
        const stats = { visits: 0 };
        expect(replay_rectangle_links(links, moves, undefined, stats).touched).toBe(false);
        expect(stats.visits).toBe(2 * n * 15);
    }
});

it('visits stacked links once per block cut, not once per cell', () => {
    const n = 2000;
    const stacked = Array.from({ length: n }, () => ({ rects: [area(`A1:A${n}`)] }));
    const down = Array.from({ length: n }, (_, row) => ({
        sourceRow: row, destinationRow: row, sourceColumn: 0, destinationColumn: 5,
    }));
    const tall = { visits: 0 };
    const saved = replay_rectangle_links(stacked, down, undefined, tall);
    expect(saved.links.filter(l => !l.placed).every(l => l.rects.length === 0)).toBe(true);
    expect(saved.links.filter(l => l.placed).every(l => l.origin === n - 1)).toBe(true);
    // 15 tree nodes per hole, then each link once: not n * n.
    expect(tall.visits).toBe(2 * n * 15 + n);

    const wide = Array.from({ length: n }, () => ({ rects: [area('A1:XFD1')] }));
    const across = Array.from({ length: 16_383 }, (_, i) => ({
        sourceRow: 0, destinationRow: 2, sourceColumn: i + 1, destinationColumn: i + 1,
    }));
    const row = { visits: 0 };
    const kept = replay_rectangle_links(wide, across, undefined, row);
    expect(kept.links.filter(l => !l.placed).every(l => l.rects.map(area_text).join() === 'A1')).toBe(true);
    expect(row.visits).toBe(2 * 16_383 * 15 + n);
});

it('bounds overlapping link visits in the preview, never on Save', () => {
    const link = { kind: 'internal' as const, location: 'S!B1' };
    const ranges = Array.from({ length: 1200 }, () => ({ ...area('A1:A1000'), link }));
    // Every other row also cuts column C, so no two rows have the same
    // holes and each stacked link is visited once per row.
    const moves = Array.from({ length: 1000 }, (_, row) => ({
        sheetIndex: 0, sourceRow: row, destinationRow: row, sourceColumn: 0, destinationColumn: 5,
    }));
    const striped = [...moves, ...moves.filter((_, row) => row % 2 === 0).map(move => ({
        ...move, sourceColumn: 2, destinationColumn: 6,
    }))];
    const elements = ranges.map(box => ({ rects: [box] }));
    // Save finishes: every stacked link leaves column A, the last one moves.
    const saved = replay_rectangle_links(elements, striped);
    expect(saved.links.filter(l => !l.placed).every(l => l.rects.length === 0)).toBe(true);
    expect(saved.links.filter(l => l.placed)).toHaveLength(1000);
    expect(saved.links.filter(l => l.placed).every(l => l.origin === 1199)).toBe(true);
    // Rows that empty the links emit no fragments, so only the visit bound stops the preview.
    const stats = { visits: 0 };
    expect(() => replay_rectangle_links(elements, striped, undefined, stats, true))
        .toThrow(LinkReplayLimitError);
    expect(stats.visits).toBeGreaterThan(1_000_000);
    expect(stats.visits).toBeLessThan(1_100_000);
    // The bounded sheet loses only its own remnants.
    const sheets = [{ hyperlinkRanges: ranges }, { hyperlinkRanges: [{ ...area('A1:B1'), link }] }];
    const other = { sheetIndex: 1, sourceRow: 0, sourceColumn: 1, destinationRow: 0, destinationColumn: 5 };
    expect(tail_link_roots(sheets, [], [...striped, other])).toEqual([
        { sheetIndex: 1, row: 0, column: 0 },
        { sheetIndex: 1, row: 0, column: 5 },
    ]);
    // Scattered cuts reach the worksheet link limit before the visit limit.
    expect(tail_link_roots(sheets, [], moves.filter((_, i) => i < 120 && i % 2 === 1))).toEqual([]);
});
