import { describe, it, expect } from 'vitest';
import {
    decode_stored_per_file_state,
    has_any_pending_edits,
    pending_changes_for_sheet,
    pending_edits_for_sheet,
    reconcile_pending_edit_sheets,
    sheet_index_with_pending_edits,
    stringify_stored_per_file_state,
    with_pending_changes_for_sheet,
    with_pending_edits_for_sheet,
    worksheet_identity_key,
} from '../types';
import type { PerFileState } from '../types';
import { has_parked_pending_drafts } from '../viewer-controller';
import {
    MAX_PENDING_CHANGES_ENCODED_BYTES,
    own_pending_formula_reference_bases,
    own_pending_structural_changes,
} from '../pending-changes';

const entry = (value: string, base = '') => ({ value, base });

const structural_changes = (createdOrder = 1) => ({
    formatTemplates: [{ id: 'plain', format: { kind: 'none' as const } }],
    appendedRows: [{
        id: 'pending-row-1',
        cells: { 0: { value: 'new', valueEditOrder: createdOrder + 1 } },
        formatTemplateId: 'plain',
        createdOrder,
    }],
    tailRemovals: [],
});

/** Decode and narrow to the modern arm; `StoredPerFileState`'s legacy arm has no such leaf. */
function decoded_edits(value: unknown): PerFileState['pendingEdits'] {
    return (decode_stored_per_file_state(value) as PerFileState).pendingEdits;
}

describe('decode_stored_per_file_state — pendingEdits migration', () => {
    it('migrates a legacy flat map to slot 0 with no sheet name', () => {
        // Only CSV was ever editable and CSV is single-sheet, so slot 0 *is* the
        // sheet. No name is recorded because none was ever knowable.
        const decoded = decoded_edits({
            pendingEdits: { '0:0': entry('x'), '3:1': 'y' },
        });
        expect(decoded).toEqual([
            { cells: { '0:0': entry('x'), '3:1': 'y' } },
        ]);
    });

    it('drops an empty legacy map', () => {
        expect(decoded_edits({ pendingEdits: {} })).toBeUndefined();
    });

    it('accepts the worksheet-scoped array shape', () => {
        const decoded = decoded_edits({
            pendingEdits: [
                { sheetName: 'Sales', cells: { '0:0': entry('a') } },
                undefined,
                { sheetName: 'Costs', cells: { '2:1': entry('b') } },
            ],
        });
        expect(decoded).toHaveLength(3);
        expect(decoded![0]!.sheetName).toBe('Sales');
        expect(decoded![1]).toBeUndefined();
        expect(decoded![2]!.sheetName).toBe('Costs');
    });

    it('trims trailing empty slots so the array cannot grow monotonically', () => {
        const decoded = decoded_edits({
            pendingEdits: [{ cells: { '0:0': entry('a') } }, undefined, { cells: {} }],
        });
        expect(decoded).toHaveLength(1);
    });

    it('drops the leaf when no slot holds anything', () => {
        const decoded = decoded_edits({
            pendingEdits: [undefined, { cells: {} }],
        });
        expect(decoded).toBeUndefined();
    });

    it('rejects malformed slots rather than silently dropping edits', () => {
        expect(() => decode_stored_per_file_state({ pendingEdits: [{ cells: 5 }] })).toThrow();
        expect(() => decode_stored_per_file_state({ pendingEdits: [{ cells: { bad: entry('x') } }] })).toThrow();
        expect(() => decode_stored_per_file_state({
            pendingEdits: [{ sheetName: 7, cells: { '0:0': entry('x') } }],
        })).toThrow();
        expect(() => decode_stored_per_file_state({
            pendingEdits: [{ worksheetId: 7, cells: { '0:0': entry('x') } }],
        })).toThrow();
        expect(() => decode_stored_per_file_state({
            pendingEdits: [{ cells: { '0:0': { value: 'x' } } }],
        })).toThrow();
    });

    it('validates formula move metadata in durable pending edits', () => {
        const valid = {
            value: 'moved',
            base: 'old',
            observedBase: { value: 'current' },
            movedFrom: { row: 4, col: 3, order: 9 },
            valueEditOrder: 10,
        };
        expect(decoded_edits({ pendingEdits: { '1:2': valid } }))
            .toEqual([{ cells: { '1:2': valid } }]);

        for (const metadata of [
            { movedFrom: { row: -1, col: 3, order: 9 } },
            { movedFrom: { row: 1, col: 3, order: 9, previous: [{ order: 1 }] } },
            { valueEditOrder: -1 },
            { valueEditOrder: 1.5 },
        ]) {
            expect(() => decoded_edits({
                pendingEdits: { '1:2': { ...entry('moved', 'old'), ...metadata } },
            })).toThrow();
        }
    });

    it('holds durable link sides to the lifecycle pairing rules', () => {
        const link = { kind: 'external', target: 'https://example.com/' };
        const valid = {
            ...entry('x', 'y'),
            link,
            baseLink: null,
            observedBase: { value: 'y', link: null },
        };
        expect(decoded_edits({ pendingEdits: { '1:2': valid } }))
            .toEqual([{ cells: { '1:2': valid } }]);
        for (const malformed of [
            { ...entry('x', 'y'), link },
            { ...entry('x', 'y'), link: { kind: 'external' }, baseLink: null },
            { ...entry('x', 'y'), link, baseLink: null, observedBase: { value: 'y' } },
            { ...entry('x', 'y'), observedBase: { value: 'y', link: null } },
        ]) {
            expect(() => decoded_edits({ pendingEdits: { '1:2': malformed } })).toThrow();
        }
    });

    it('rebases exhausted edit orders across worksheets and reserves zero', () => {
        const decoded = decoded_edits({
            pendingEdits: [
                {
                    sheetName: 'Formulas',
                    cells: {
                        '0:0': { value: '=Data!A1', base: '' },
                        '0:1': {
                            value: '=Data!A1',
                            base: '',
                            valueEditOrder: Number.MAX_SAFE_INTEGER - 1,
                        },
                        '0:2': { value: '=Data!A1', base: '', valueEditOrder: 0 },
                    },
                },
                {
                    sheetName: 'Data',
                    cells: {
                        '0:1': {
                            value: 'moved',
                            base: 'other',
                            valueEditOrder: Number.MAX_SAFE_INTEGER,
                            movedFrom: {
                                row: 0,
                                col: 0,
                                order: Number.MAX_SAFE_INTEGER,
                                previous: [{
                                    sourceRow: 0,
                                    sourceCol: 2,
                                    destinationRow: 0,
                                    destinationCol: 0,
                                    order: Number.MAX_SAFE_INTEGER - 2,
                                }],
                            },
                        },
                    },
                },
            ],
        });

        expect(decoded?.[0]?.cells['0:0']).not.toHaveProperty('valueEditOrder');
        expect(decoded?.[0]?.cells['0:1']).toMatchObject({ valueEditOrder: 2 });
        expect(decoded?.[0]?.cells['0:2']).toMatchObject({ valueEditOrder: 0 });
        expect(decoded?.[1]?.cells['0:1']).toMatchObject({
            valueEditOrder: 3,
            movedFrom: {
                order: 3,
                previous: [{ order: 1 }],
            },
        });
    });

    it('round-trips through the persisted wrapper', () => {
        // What actually goes to disk. The list is wrapped so `json_type` stays
        // 'object' and the CHECK v0.8.0 installed on existing databases still
        // passes — see `stringify_stored_per_file_state`.
        const state = {
            activeSheetIndex: 2,
            pendingEdits: [{
                sheetName: 'S',
                worksheetId: worksheet_identity_key('7', 'S'),
                cells: { '1:2': entry('v', 'b') },
            }],
        };
        const json = stringify_stored_per_file_state(state as never);
        expect(JSON.parse(json).pendingEdits).toEqual({ version: 1, sheets: state.pendingEdits });
        expect(decode_stored_per_file_state(JSON.parse(json))).toEqual(state);
    });

    it('round-trips a blank appended row without manufacturing a cell edit', () => {
        const state = {
            pendingEdits: [{
                sheetName: 'S',
                cells: {},
                ...structural_changes(),
            }],
        };
        const json = stringify_stored_per_file_state(state as never);
        expect(decode_stored_per_file_state(JSON.parse(json))).toEqual({
            pendingEdits: [{
                sheetName: 'S',
                cells: {},
                formatTemplates: state.pendingEdits[0].formatTemplates,
                appendedRows: state.pendingEdits[0].appendedRows,
            }],
        });
    });

    it('rebases exhausted edit orders inside appended rows', () => {
        const decoded = decoded_edits({
            pendingEdits: [{
                cells: {},
                ...structural_changes(Number.MAX_SAFE_INTEGER - 1),
            }],
        });
        expect(decoded?.[0]?.appendedRows?.[0]).toMatchObject({
            createdOrder: 1,
            cells: { 0: { valueEditOrder: 2 } },
        });
    });

    it('leaves a state with no pending edits unwrapped', () => {
        expect(stringify_stored_per_file_state({ activeSheetIndex: 1 } as never))
            .toBe('{"activeSheetIndex":1}');
    });

    it('drops an empty pending-edits leaf rather than wrapping it', () => {
        // The durable row's `has_pending_edits` column comes from
        // `has_any_pending_edits`, which is false for all of these — while the leaf
        // itself was still written, and the CHECK constraint pairing the two
        // rejected the row outright.
        for (const pendingEdits of [[], [undefined], [{ sheetName: 'S', cells: {} }]]) {
            const json = stringify_stored_per_file_state({ activeSheetIndex: 1, pendingEdits } as never);
            expect(JSON.parse(json), JSON.stringify(pendingEdits)).toEqual({ activeSheetIndex: 1 });
        }
    });

    it('rejects a wrapper carrying anything but the sheet list', () => {
        // The wrapper is told from a legacy flat map by its `sheets` key, so it has
        // to be exactly that and nothing else — otherwise a malformed leaf could be
        // read as a wrapper and silently lose the rest of its contents.
        expect(() => decode_stored_per_file_state({ pendingEdits: { sheets: {} } })).toThrow();
        // Versions 1 and 2 are the only envelopes; only version 2 may carry a
        // rekey intent.
        expect(() => decode_stored_per_file_state({
            pendingEdits: { version: 3, sheets: [{ cells: { '0:0': entry('x') } }] },
        })).toThrow();
        expect(() => decode_stored_per_file_state({
            pendingEdits: { version: 1, sheets: [], rekeyIntent: {} },
        })).toThrow();
        expect(() => decode_stored_per_file_state({
            pendingEdits: { version: 2, sheets: [], extra: true },
        })).toThrow();
        expect(() => decode_stored_per_file_state({
            pendingEdits: { sheets: [{ cells: { '0:0': entry('x') } }], '0:0': entry('y') },
        })).toThrow();
    });

    it('round-trips a decoded array unchanged', () => {
        const once = decoded_edits({
            pendingEdits: [{ sheetName: 'S', cells: { '1:2': entry('v', 'b') } }],
        });
        expect(decoded_edits({ pendingEdits: once })).toEqual(once);
    });
});

describe('pending_edits_for_sheet', () => {
    const state: PerFileState['pendingEdits'] = [
        { sheetName: 'A', cells: { '0:0': entry('a') } },
        undefined,
        { sheetName: 'C', cells: { '1:1': entry('c') } },
    ];

    it('reads the addressed sheet only', () => {
        expect(pending_edits_for_sheet(state, 0)).toEqual({ '0:0': entry('a') });
        expect(pending_edits_for_sheet(state, 2)).toEqual({ '1:1': entry('c') });
    });

    it('returns undefined for an empty, absent or out-of-range slot', () => {
        expect(pending_edits_for_sheet(state, 1)).toBeUndefined();
        expect(pending_edits_for_sheet(state, 9)).toBeUndefined();
        expect(pending_edits_for_sheet(undefined, 0)).toBeUndefined();
    });

    it('does not fall back to a matching name when a slot has a different ID', () => {
        const identified: PerFileState['pendingEdits'] = [{
            sheetName: 'Data',
            worksheetId: 'old',
            cells: { '0:0': entry('draft') },
        }];
        expect(pending_edits_for_sheet(identified, 0, 'Data', 'new')).toBeUndefined();
        expect(pending_edits_for_sheet(identified, 0, 'Renamed', 'old'))
            .toEqual({ '0:0': entry('draft') });
    });
});

describe('pending_changes_for_sheet', () => {
    it('returns a structural-only slot through the same worksheet identity guard', () => {
        const pending: PerFileState['pendingEdits'] = [{
            sheetName: 'Data',
            worksheetId: '9',
            cells: {},
            ...structural_changes(),
        }];
        expect(pending_changes_for_sheet(pending, 0, 'Renamed', '9')?.appendedRows)
            .toHaveLength(1);
        expect(pending_changes_for_sheet(pending, 0, 'Data', 'replacement'))
            .toBeUndefined();
        expect(pending_edits_for_sheet(pending, 0, 'Renamed', '9')).toBeUndefined();
    });
});

describe('sheet_index_with_pending_edits', () => {
    it('skips an ID-tagged draft parked over a replacement worksheet', () => {
        const pending: PerFileState['pendingEdits'] = [{
            sheetName: 'Data',
            worksheetId: 'old',
            cells: { '0:0': entry('draft') },
        }];

        expect(sheet_index_with_pending_edits(pending, [{
            name: 'Data',
            worksheetId: 'new',
        }])).toBeUndefined();
        expect(sheet_index_with_pending_edits(pending, [{
            name: 'Renamed',
            worksheetId: 'old',
        }])).toBe(0);
    });
});

describe('with_pending_edits_for_sheet', () => {
    it('writes a slot without disturbing its neighbours', () => {
        const before: PerFileState['pendingEdits'] = [
            { sheetName: 'A', cells: { '0:0': entry('a') } },
            { sheetName: 'B', cells: { '1:0': entry('b') } },
        ];
        const after = with_pending_edits_for_sheet(before, 1, { '2:0': entry('B2') }, 'B');
        // The neighbouring sheet's unsaved work is the thing most at risk here.
        expect(pending_edits_for_sheet(after, 0)).toEqual({ '0:0': entry('a') });
        expect(pending_edits_for_sheet(after, 1)).toEqual({ '2:0': entry('B2') });
    });

    it('clears one sheet of cell changes and leaves the rest', () => {
        const before: PerFileState['pendingEdits'] = [
            { sheetName: 'A', cells: { '0:0': entry('a') } },
            { sheetName: 'B', cells: { '1:0': entry('b') } },
        ];
        const after = with_pending_edits_for_sheet(before, 0, undefined);
        expect(pending_edits_for_sheet(after, 0)).toBeUndefined();
        expect(pending_edits_for_sheet(after, 1)).toEqual({ '1:0': entry('b') });
    });

    it('grows the array to reach a later sheet', () => {
        const after = with_pending_edits_for_sheet(undefined, 3, { '0:0': entry('x') }, 'D');
        expect(after).toHaveLength(4);
        expect(pending_edits_for_sheet(after, 3)).toEqual({ '0:0': entry('x') });
    });

    it('drops the leaf entirely once the last edits are cleared', () => {
        const before: PerFileState['pendingEdits'] = [{ sheetName: 'A', cells: { '0:0': entry('a') } }];
        expect(with_pending_edits_for_sheet(before, 0, undefined)).toBeUndefined();
        expect(with_pending_edits_for_sheet(before, 0, {})).toBeUndefined();
    });

    it('records the sheet name when given one', () => {
        const after = with_pending_edits_for_sheet(undefined, 0, { '0:0': entry('x') }, 'Sales');
        expect(after![0]!.sheetName).toBe('Sales');
    });

    it('omits the name when none is supplied, matching legacy slots', () => {
        const after = with_pending_edits_for_sheet(undefined, 0, { '0:0': entry('x') });
        expect(after![0]).toEqual({ cells: { '0:0': entry('x') } });
    });

    it('preserves structural changes when a legacy cell publisher replaces its map', () => {
        const before: PerFileState['pendingEdits'] = [{
            sheetName: 'S',
            cells: { '0:0': entry('old') },
            ...structural_changes(),
        }];
        const after = with_pending_edits_for_sheet(before, 0, { '1:0': entry('new') }, 'S');
        expect(after?.[0]).toMatchObject({
            cells: { '1:0': entry('new') },
            appendedRows: [{ id: 'pending-row-1' }],
        });
    });
});

describe('with_pending_changes_for_sheet', () => {
    it('replaces the complete Pending Changes slot', () => {
        const before: PerFileState['pendingEdits'] = [{
            sheetName: 'S',
            cells: { '0:0': entry('old') },
            ...structural_changes(),
        }];
        const after = with_pending_changes_for_sheet(before, 0, {
            cells: {},
            ...structural_changes(20),
        }, 'S');
        expect(after?.[0]?.cells).toEqual({});
        expect(after?.[0]?.appendedRows?.[0]?.createdOrder).toBe(20);
    });

    it('clears a structural-only slot without touching its neighbour', () => {
        const before: PerFileState['pendingEdits'] = [{
            sheetName: 'S', cells: {}, ...structural_changes(),
        }, {
            sheetName: 'Other', cells: { '0:0': entry('kept') },
        }];
        const after = with_pending_changes_for_sheet(before, 0, undefined, 'S');
        expect(pending_changes_for_sheet(after, 0, 'S')).toBeUndefined();
        expect(pending_edits_for_sheet(after, 1, 'Other')).toEqual({ '0:0': entry('kept') });
    });
});

describe('has_any_pending_edits', () => {
    it('reports across all sheets, not just the first', () => {
        expect(has_any_pending_edits(undefined)).toBe(false);
        expect(has_any_pending_edits([])).toBe(false);
        expect(has_any_pending_edits([undefined, { cells: {} }])).toBe(false);
        expect(has_any_pending_edits([undefined, { cells: { '0:0': entry('x') } }])).toBe(true);
        expect(has_any_pending_edits([{ cells: {}, ...structural_changes() }])).toBe(true);
    });
});

describe('reconcile_pending_edit_sheets', () => {
    it('follows the same worksheet ID through a rename', () => {
        const pending: PerFileState['pendingEdits'] = [{
            sheetName: 'Before',
            worksheetId: '9',
            cells: { '0:0': entry('draft') },
        }];
        const after = reconcile_pending_edit_sheets(pending, [{
            name: 'After',
            worksheetId: '9',
        }]);

        expect(pending_edits_for_sheet(after, 0, 'After', '9'))
            .toEqual({ '0:0': entry('draft') });
    });

    it('does not give a recreated same-name worksheet the old ID draft', () => {
        const pending: PerFileState['pendingEdits'] = [{
            sheetName: 'Data',
            worksheetId: 'old',
            cells: { '0:0': entry('draft') },
        }];
        const after = reconcile_pending_edit_sheets(pending, [{
            name: 'Data',
            worksheetId: 'new',
        }]);

        expect(pending_edits_for_sheet(after, 0, 'Data', 'new')).toBeUndefined();
        expect(JSON.stringify(after)).toContain('draft');
    });

    it('keeps slots whose name still matches its position', () => {
        const pending: PerFileState['pendingEdits'] = [
            { sheetName: 'A', cells: { '0:0': entry('a') } },
            { sheetName: 'B', cells: { '0:0': entry('b') } },
        ];
        expect(reconcile_pending_edit_sheets(pending, ['A', 'B'])).toBe(pending);
    });

    it('follows a sheet that moved, rather than editing the wrong worksheet', () => {
        // The workbook was reordered in Excel between sessions. Honouring slot 0
        // by position would apply Sales' draft to Costs, keyed to rows that mean
        // something else there; names are unique, so it moves instead.
        const pending: PerFileState['pendingEdits'] = [
            { sheetName: 'Sales', cells: { '0:0': entry('a') } },
            { sheetName: 'Costs', cells: { '0:0': entry('b') } },
        ];
        const after = reconcile_pending_edit_sheets(pending, ['Costs', 'Sales']);
        expect(pending_edits_for_sheet(after, 0)).toEqual({ '0:0': entry('b') });
        expect(pending_edits_for_sheet(after, 1)).toEqual({ '0:0': entry('a') });
    });

    it('parks a draft whose name the workbook no longer has', () => {
        // A deleted worksheet and a *renamed* one are indistinguishable here: both
        // are a tag that no longer resolves. Dropping the slot therefore deleted
        // unsaved work every time someone renamed a sheet in Excel with the file
        // open — durably, so renaming it back recovered nothing. Parked at its own
        // index instead: visible and dismissable, the recoverable way to be wrong.
        const pending: PerFileState['pendingEdits'] = [
            { sheetName: 'A', cells: { '0:0': entry('a') } },
            { sheetName: 'B', cells: { '0:0': entry('b') } },
        ];
        const after = reconcile_pending_edit_sheets(pending, ['A', 'Renamed']);
        expect(pending_edits_for_sheet(after, 0)).toEqual({ '0:0': entry('a') });
        expect(pending_edits_for_sheet(after, 1)).toEqual({ '0:0': entry('b') });
        expect(after?.[1]?.sheetName).toBe('B');
    });

    it('moves a draft to a sheet that shifted position', () => {
        // A sheet inserted ahead of the edited one — the common reorder, and the
        // one where dropping the draft would lose work for no reason.
        const pending: PerFileState['pendingEdits'] = [
            undefined,
            { sheetName: 'Sales', cells: { '0:0': entry('a') } },
        ];
        const after = reconcile_pending_edit_sheets(pending, ['New', 'Extra', 'Sales']);
        expect(pending_edits_for_sheet(after, 1)).toBeUndefined();
        expect(pending_edits_for_sheet(after, 2)).toEqual({ '0:0': entry('a') });
    });

    it('keeps unnamed legacy slots, which are single-sheet CSV by construction', () => {
        const pending: PerFileState['pendingEdits'] = [{ cells: { '0:0': entry('a') } }];
        expect(reconcile_pending_edit_sheets(pending, ['Anything'])).toBe(pending);
    });

    it('keeps a slot past the end of a workbook that lost sheets', () => {
        // Same reason as above: the workbook shrinking does not distinguish a
        // deletion from a rename, and the slot beyond the last sheet is still the
        // user's unsaved work. It stays until they discard it.
        const pending: PerFileState['pendingEdits'] = [
            { sheetName: 'A', cells: { '0:0': entry('a') } },
            { sheetName: 'B', cells: { '0:0': entry('b') } },
        ];
        const after = reconcile_pending_edit_sheets(pending, ['A']);
        expect(after).toHaveLength(2);
        expect(pending_edits_for_sheet(after, 1)).toEqual({ '0:0': entry('b') });
    });

    it('keeps both drafts when two slots ended up tagged with one name', () => {
        // Names are unique within a workbook, but slots are written over time: a
        // sheet renamed externally onto a name another slot already recorded leaves
        // two tags alike until the next write. Assigning both to the same position
        // deleted the loser's unsaved work outright, which is the one outcome this
        // whole reconciliation exists to avoid.
        const pending: PerFileState['pendingEdits'] = [
            { sheetName: 'Inventory', cells: { '0:0': entry('first') } },
            { sheetName: 'Inventory', cells: { '0:0': entry('second') } },
        ];
        const after = reconcile_pending_edit_sheets(pending, ['People', 'Inventory']);
        const kept = (after ?? []).map((slot) => slot?.cells?.['0:0']);
        expect(kept).toEqual(
            expect.arrayContaining([entry('first'), entry('second')]),
        );
    });

    it('settles duplicate tags instead of shuffling them on every write', () => {
        // Reconciliation runs on every durable write, so its output is its own next
        // input. With three slots claiming one name it used to hand the position to
        // a different one each pass and displace the incumbent, so the drafts rotated
        // through the array forever and no slot index ever meant anything stable.
        const pending: PerFileState['pendingEdits'] = [
            { sheetName: 'Inventory', cells: { '0:0': entry('first') } },
            { sheetName: 'Inventory', cells: { '0:0': entry('second') } },
            { sheetName: 'Inventory', cells: { '0:0': entry('third') } },
        ];
        const names = ['People', 'Inventory', 'Spare'];
        const once = reconcile_pending_edit_sheets(pending, names);
        const layout = (slots: PerFileState['pendingEdits']) =>
            (slots ?? []).map((slot) => JSON.stringify(slot?.cells?.['0:0']));
        expect(layout(once)).toEqual(
            expect.arrayContaining(
                ['first', 'second', 'third'].map((v) => JSON.stringify(entry(v))),
            ),
        );
        let settled = once;
        for (let pass = 0; pass < 4; pass++) {
            settled = reconcile_pending_edit_sheets(settled, names);
            expect(layout(settled)).toEqual(layout(once));
        }
    });

    it('does not let a duplicate-tag loser take an index another sheet is entitled to', () => {
        // A loser has no more claim on a position than a parked slot does. Placing
        // it as soon as it lost let it settle on an index a worksheet processed
        // later had a right to: `Costs` is entitled to 1, and found it taken.
        const pending: PerFileState['pendingEdits'] = [
            { sheetName: 'Inventory', cells: { '0:0': entry('inv-a') } },
            { sheetName: 'Inventory', cells: { '0:0': entry('inv-b') } },
            { sheetName: 'Costs', cells: { '0:0': entry('costs') } },
        ];
        const after = reconcile_pending_edit_sheets(pending, ['Inventory', 'Costs', 'Spare']);
        expect(pending_edits_for_sheet(after, 1, 'Costs')).toEqual({ '0:0': entry('costs') });
        // And the displaced duplicate is kept, not deleted.
        expect(JSON.stringify(after)).toContain('inv-b');
    });

    it('does not let an untagged legacy slot outrank a sheet entitled to its index', () => {
        // An untagged slot is a draft written before slots carried names: it holds
        // its index by assumption only. Seating those before the named claimants let
        // assumption beat entitlement — `Data` moved externally from 1 to 0, found 0
        // already taken by the legacy slot, and was pushed aside, so opening `Data`
        // showed a foreign draft while its own was invisible.
        const pending: PerFileState['pendingEdits'] = [
            { cells: { '0:0': entry('legacy') } },
            { sheetName: 'Data', cells: { '0:0': entry('data') } },
        ];
        const after = reconcile_pending_edit_sheets(pending, ['Data', 'Other']);
        expect(pending_edits_for_sheet(after, 0, 'Data')).toEqual({ '0:0': entry('data') });
        // The legacy draft is kept, not deleted — just no longer in the way.
        expect(JSON.stringify(after)).toContain('legacy');
    });

    it('passes an absent leaf through', () => {
        expect(reconcile_pending_edit_sheets(undefined, ['A'])).toBeUndefined();
    });
});

// openpyxl and pandas write `sheetId` as the sheet's position + 1, so after
// they reorder or insert a sheet, each ID names a different worksheet. The
// reader's identity is the sheetId and the name together (see parse-xlsx).
describe('sheetId renumbered by another writer', () => {
    const id = worksheet_identity_key;
    const reordered = [
        { name: 'Costs', worksheetId: id('1', 'Costs') },
        { name: 'Sales', worksheetId: id('2', 'Sales') },
    ];

    it('does not attach a durable draft to the sheet that took its ID after a reorder', () => {
        const pending: PerFileState['pendingEdits'] = [{
            sheetName: 'Sales',
            worksheetId: id('1', 'Sales'),
            cells: { '1:0': entry('Feb', 'Jan') },
        }];
        const reconciled = reconcile_pending_edit_sheets(pending, reordered);
        reordered.forEach((sheet, index) => {
            expect(pending_changes_for_sheet(reconciled, index, sheet.name, sheet.worksheetId))
                .toBeUndefined();
        });
        expect(JSON.stringify(reconciled)).toContain('Feb');
    });

    it('does not shift durable drafts onto other sheets when a sheet is inserted in front', () => {
        const pending: PerFileState['pendingEdits'] = [
            { sheetName: 'Sales', worksheetId: id('1', 'Sales'), cells: { '1:0': entry('sales draft', 'Jan') } },
            { sheetName: 'Costs', worksheetId: id('2', 'Costs'), cells: { '1:0': entry('costs draft', 'Jan') } },
        ];
        const regenerated = [
            { name: 'New', worksheetId: id('1', 'New') },
            { name: 'Sales', worksheetId: id('2', 'Sales') },
            { name: 'Costs', worksheetId: id('3', 'Costs') },
        ];
        const reconciled = reconcile_pending_edit_sheets(pending, regenerated);
        regenerated.forEach((sheet, index) => {
            expect(pending_changes_for_sheet(reconciled, index, sheet.name, sheet.worksheetId))
                .toBeUndefined();
        });
        expect(sheet_index_with_pending_edits(reconciled, regenerated)).toBeUndefined();
        expect(JSON.stringify(reconciled)).toContain('sales draft');
        expect(JSON.stringify(reconciled)).toContain('costs draft');
    });
});

describe('drafts stored before worksheet identity carried the name', () => {
    it('migrates a bare sheetId to the sheetId-and-name identity on decode', () => {
        const basis = {
            targetSheetIndex: 1,
            targetSheetName: 'Costs',
            targetWorksheetId: '2',
            provisionalStartRow: 3,
            provisionalRowCount: 1,
        };
        const decoded = decoded_edits({
            pendingEdits: [{
                sheetName: 'Sales',
                worksheetId: '1',
                cells: { '1:0': { ...entry('=Costs!A4', 'Jan'), formulaReferenceBases: [basis] } },
            }],
        });
        expect(decoded![0]!.worksheetId).toBe(worksheet_identity_key('1', 'Sales'));
        const cell = decoded![0]!.cells['1:0'] as { formulaReferenceBases?: unknown };
        expect(cell.formulaReferenceBases).toEqual([{
            ...basis,
            targetWorksheetId: worksheet_identity_key('2', 'Costs'),
        }]);
    });

    it('migrates formulas in Pending Column cells', () => {
        const decoded = decoded_edits({
            pendingEdits: {
                version: 2,
                sheets: [{
                    sheetName: 'Sales',
                    worksheetId: '1',
                    cells: {},
                    columnLayout: {
                        columns: [{ kind: 'source', sourceColumn: 0 }, { kind: 'pending', pendingColumnId: 'col' }],
                        removedSourceColumns: [],
                        discardedPendingColumns: [],
                    },
                    pendingColumns: [{
                        id: 'col',
                        header: 'New',
                        cells: {
                            's:1': {
                                value: '=Costs!A1',
                                formulaReferenceBases: [{
                                    targetSheetIndex: 1,
                                    targetSheetName: 'Costs',
                                    targetWorksheetId: '2',
                                    provisionalStartRow: 3,
                                    provisionalRowCount: 1,
                                }],
                            },
                        },
                        format: { kind: 'none' },
                        createdOrder: 1,
                    }],
                }],
            },
        });
        const cell = decoded![0]!.pendingColumns![0].cells['s:1'];
        expect(cell.formulaReferenceBases?.[0].targetWorksheetId)
            .toBe(worksheet_identity_key('2', 'Costs'));
    });

    it('keeps a draft readable that fit the size bound before its identity grew', () => {
        const name = 'N'.repeat(200);
        const slot = (value: string) => ({
            sheetName: name,
            worksheetId: '1',
            cells: { '1:0': entry(value, 'b') },
            rowLayout: { runs: [{ kind: 'source', start: 0, count: 3 }], removedSourceRows: [], discardedPendingRows: [] },
        });
        const fixed = JSON.stringify(slot('')).length;
        const stored = slot('x'.repeat(MAX_PENDING_CHANGES_ENCODED_BYTES - fixed - 50));
        expect(JSON.stringify(stored).length).toBeLessThan(MAX_PENDING_CHANGES_ENCODED_BYTES);
        const decoded = decoded_edits({ pendingEdits: { version: 2, sheets: [stored] } });
        expect(decoded![0]!.cells['1:0']).toEqual(stored.cells['1:0']);
        // The decoded draft is one the rest of the state machinery accepts:
        // it validates, serializes, and reads back the same.
        expect(() => own_pending_structural_changes(decoded![0]!)).not.toThrow();
        const json = stringify_stored_per_file_state({ pendingEdits: decoded } as never);
        expect(decoded_edits(JSON.parse(json))).toEqual(decoded);
    });

    it('parks a near-bound draft whose formula identities would not fit, as stored', () => {
        const name = 'N'.repeat(200);
        const target = 'T'.repeat(400);
        const slot = (value: string) => ({
            sheetName: name,
            worksheetId: '1',
            cells: {
                '1:0': entry(value, 'b'),
                '2:0': {
                    ...entry(`='${target}'!A1`, 'b'),
                    formulaReferenceBases: [{
                        targetSheetIndex: 1,
                        targetSheetName: target,
                        targetWorksheetId: '2',
                        provisionalStartRow: 3,
                        provisionalRowCount: 1,
                    }],
                },
            },
            rowLayout: { runs: [{ kind: 'source', start: 0, count: 3 }], removedSourceRows: [], discardedPendingRows: [] },
        });
        const fixed = JSON.stringify(slot('')).length;
        const stored = slot('x'.repeat(MAX_PENDING_CHANGES_ENCODED_BYTES - fixed - 300));
        const decoded = decoded_edits({ pendingEdits: { version: 2, sheets: [stored] } });
        // Migrating only the slot's own identity would leave its formulas naming
        // bare sheetIds; the whole draft stays as stored instead, and parks.
        expect(decoded![0]!.worksheetId).toBe('1');
        expect(decoded![0]!.cells).toEqual(stored.cells);
        expect(() => own_pending_structural_changes(decoded![0]!)).not.toThrow();
    });

    it('accepts the identity of a sheet whose name is as long as a name may be', () => {
        const name = 'N'.repeat(32_767);
        expect(own_pending_formula_reference_bases([{
            targetSheetIndex: 0,
            targetSheetName: name,
            targetWorksheetId: worksheet_identity_key('1', name),
            provisionalStartRow: 1,
            provisionalRowCount: 1,
        }])).toBeDefined();
    });

    it('leaves a current identity alone', () => {
        const decoded = decoded_edits({
            pendingEdits: [{
                sheetName: 'Sales',
                worksheetId: worksheet_identity_key('1', 'Sales'),
                cells: { '1:0': entry('Feb', 'Jan') },
            }],
        });
        expect(decoded![0]!.worksheetId).toBe(worksheet_identity_key('1', 'Sales'));
    });

    it('migrates the worksheet a stored Formula Anchor names', () => {
        const decoded = decoded_edits({
            pendingEdits: [{
                sheetName: 'Sales',
                worksheetId: '1',
                cells: {
                    '1:0': {
                        ...entry('=Costs!A1', 'Jan'),
                        formulaAnchors: {
                            references: [{
                                start: 1,
                                end: 9,
                                worksheet: { sheetIndex: 1, sheetName: 'Costs', worksheetId: '2' },
                                corners: [{ row: { kind: 'fixed', row: 1 } }],
                            }],
                        },
                    },
                },
            }],
        });
        const cell = decoded![0]!.cells['1:0'] as { formulaAnchors?: { references: Array<{ worksheet?: unknown }> } };
        expect(cell.formulaAnchors?.references[0].worksheet).toEqual({
            sheetIndex: 1,
            sheetName: 'Costs',
            worksheetId: worksheet_identity_key('2', 'Costs'),
        });
    });
});

describe('has_parked_pending_drafts', () => {
    const id = worksheet_identity_key;
    const sheets = [{ name: 'People', worksheetId: id('1', 'People') }, { name: 'Inventory', worksheetId: id('2', 'Inventory') }];

    it('counts a draft tagged for a worksheet the workbook lacks', () => {
        expect(has_parked_pending_drafts([
            { sheetName: 'Gone', worksheetId: id('9', 'Gone'), cells: { '1:0': entry('x') } },
        ], sheets)).toBe(true);
    });

    it('does not count a displaced duplicate tagged for a live worksheet', () => {
        expect(has_parked_pending_drafts([
            { sheetName: 'Inventory', cells: { '1:0': entry('loser') } },
            { sheetName: 'Inventory', cells: { '1:0': entry('winner') } },
        ], sheets)).toBe(false);
    });

    it('does not count seated or untagged single-sheet drafts', () => {
        expect(has_parked_pending_drafts([{ sheetName: 'Sheet1', cells: { '0:0': entry('x') } }], [{ name: 'Sheet1' }]))
            .toBe(false);
        expect(has_parked_pending_drafts([{ cells: { '0:0': entry('x') } }], [{ name: 'Sheet1' }])).toBe(false);
    });

    it('judges nothing parked when no sheets are known', () => {
        expect(has_parked_pending_drafts([
            { sheetName: 'Gone', worksheetId: id('9', 'Gone'), cells: { '1:0': entry('x') } },
        ], [])).toBe(false);
    });
});
