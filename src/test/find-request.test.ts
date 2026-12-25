import { describe, expect, it } from 'vitest';
import { EMPTY_PENDING_STRUCTURAL_CHANGES, own_pending_structural_changes } from '../pending-changes';
import { candidates_between, ChangedFindCells, find_row_runs, rows_between } from '../webview/find-request';
import { create_pending_row_projection, type PendingRowProjectionInput } from '../webview/pending-row-projection';

const plain = { id: 'plain', format: { kind: 'none' as const } };
const row = (id: string, createdOrder: number, origin?: 'insert') => ({
    id, cells: { 0: { value: id } }, formatTemplateId: 'plain', createdOrder, ...(origin === undefined ? {} : { origin }),
});
const projection = (over: Partial<PendingRowProjectionInput>) => create_pending_row_projection({
    sourceDisplayRowCount: 8,
    sourceRowAt: (display_row) => display_row,
    displayRowForSource: (source_row) => source_row,
    sourceRowCount: 8,
    changes: EMPTY_PENDING_STRUCTURAL_CHANGES,
    ...over,
});

describe('find_row_runs', () => {
    it('is one run for a sheet without row changes', () => {
        expect(find_row_runs(projection({}))).toEqual({ packed: [0, 0, 8], own_rows: [] });
    });

    it('leaves the window its appended rows, and rows removed at the end where they were', () => {
        const changes = own_pending_structural_changes({
            ...EMPTY_PENDING_STRUCTURAL_CHANGES,
            formatTemplates: [plain],
            appendedRows: [row('a', 1)],
            tailRemovals: [{
                appendHistoryId: 'removed',
                sourceRow: 7,
                savedFingerprint: 'f',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }],
        });
        // A sorted view shows the removed row, source row 7, at display row 2.
        const { packed, own_rows } = find_row_runs(projection({ changes, removedSourceDisplayRows: [2] }));
        expect(packed).toEqual([0, 0, 2, 2, 3, 5]);
        // The appended row takes the removed one's place in the file.
        expect(own_rows).toEqual([7]);
    });

    it('follows moved and inserted rows, with the rows above the header first', () => {
        const changes = own_pending_structural_changes({
            ...EMPTY_PENDING_STRUCTURAL_CHANGES,
            formatTemplates: [plain],
            appendedRows: [row('i', 1, 'insert'), row('a', 2)],
            rowLayout: {
                runs: [
                    { kind: 'source', start: 5, count: 3 },
                    { kind: 'pending', ids: ['i'] },
                    { kind: 'source', start: 2, count: 3 },
                ],
                removedSourceRows: [{ start: 3, count: 1 }],
                discardedPendingRows: [],
            },
            structuralBasis: {
                kind: 'xlsx', worksheetPartDigest: 'w', sharedStringsDigest: null, stylesDigest: null,
                workbookDigest: 'b', sourceRowCount: 8, sourceColumnCount: 1,
            },
        });
        // Header Row at source row 1: row 0 stays above, and the display has no row 1.
        const { packed, own_rows } = find_row_runs(projection({
            changes, sourceDisplayRowCount: 7, bodyStart: 2, bodyViewTransformed: false,
        }));
        // Moved up: source rows 5-7. The removed row, 3, stays in its place.
        expect(packed).toEqual([0, 0, 1, 1, 4, 3, 5, 1, 1, 6, 2, 1, 7, 3, 1]);
        expect(own_rows).toEqual([4, 8]);
        // Every grid row is in exactly one of the two.
        const covered = [...own_rows];
        for (let i = 0; i < packed.length; i += 3) {
            for (let at = 0; at < packed[i + 2]; at += 1) covered.push(packed[i] + at);
        }
        expect(covered.sort((left, right) => left - right)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    });
});

describe('ChangedFindCells', () => {
    it('names shown cells by grid column, a run of rows once, and leaves out hidden columns', () => {
        // Source column 2 is shown first, column 1 is hidden, and grid column 1 is an unsaved one.
        const changed = new ChangedFindCells([2, undefined, 0]);
        changed.add_keys(['4:0', '5:0', '6:0', '9:0', '4:1']);
        changed.add(3, 2, 500);
        changed.add_displayed(1, 7);
        expect(changed.packed()).toEqual([2, 4, 6, 2, 9, 9, 0, 3, 500, 1, 7, 7]);
    });
});

describe('candidates_between', () => {
    const cells = (direction: 1 | -1, from: [number, number], reached: [number, number], found: [number, number][]) => (
        [...candidates_between({
            from: { row: from[0], column: from[1] },
            reached: { row: reached[0], column: reached[1] },
            direction,
            column_count: 2,
            found: found.map(([at, column]) => ({ position: { row: at, column }, text: () => 'host' })),
            own_rows: [2, 3, 6],
            own_text: ({ row: at, column }) => `own ${at}:${column}`,
        })].map(({ position, text }) => `${position.row}:${position.column} ${text().split(' ')[0]}`)
    );

    it('walks the host\'s cells and the window\'s rows together, either way, no further than the answer', () => {
        expect(cells(1, [0, 1], [6, 0], [[1, 0], [4, 1], [5, 0]])).toEqual([
            '1:0 host', '2:0 own', '2:1 own', '3:0 own', '3:1 own', '4:1 host', '5:0 host', '6:0 own',
        ]);
        expect(cells(-1, [6, 0], [2, 1], [[5, 0], [4, 1]])).toEqual([
            '6:0 own', '5:0 host', '4:1 host', '3:1 own', '3:0 own', '2:1 own',
        ]);
        expect(cells(1, [3, 1], [3, 1], [])).toEqual(['3:1 own']);
    });

    it('takes the window\'s rows of a span from a sorted list', () => {
        expect([...rows_between([1, 4, 9], 2, 9)]).toEqual([4, 9]);
        expect([...rows_between([1, 4, 9], 8, 0)]).toEqual([4, 1]);
        expect([...rows_between([], 0, 9)]).toEqual([]);
    });
});
