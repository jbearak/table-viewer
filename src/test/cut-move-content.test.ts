import { describe, expect, it } from 'vitest';
import { cut_move_origin, without_move_content, type DirtyEntry } from '../webview/use-editing';
import { rich_text_from_plain } from '../cell-content';
import {
    dirty_entries_equal,
    is_strict_wire_dirty_entry,
    move_provenance_equal,
    sanitized_wire_dirty_entry,
} from '../types';
import {
    dirty_entry_from_overlay_state,
    overlay_state_from_dirty_entry,
    overlay_states_equal,
} from '../webview/history-cell-state-model';
import {
    cell_overlay_state_from_wire,
    wire_overlay_from_cell_overlay_state,
} from '../webview/history-replay-wire-model';
import { entry_from_wire_overlay } from '../history-replay-durable-model';
import { history_replay_proposal_digest, sanitized_wire_cell_overlay_state } from '../history-replay-protocol';
import { copied_literal } from '../webview/grid-copy-model';
import { own_pending_row_cells } from '../pending-changes';
import type { EditableSourceCell } from '../cell-edit-model';
import { build_source_from_buffer } from '../data-source/from-buffer';
import { build_fixture_xlsx } from './helpers/xlsx-structure-fixture';

const cells: Record<string, EditableSourceCell> = {
    '1:1': { raw: 'Approved Rejected', richText: { runs: [{ text: 'Approved', style: { strikethrough: true } }, { text: ' Rejected' }] } },
    '1:2': { raw: 'Budget *draft* v2' },
    '1:3': { raw: '=1+1' },
    '1:4': { raw: 42, bold: true },
    '1:5': { raw: 3, formula: '=1+2' },
};
const get_cell = (row: number, col: number): EditableSourceCell | undefined => cells[`${row}:${col}`];
const from = (col: number) => ({ source_row: 1, source_col: col });

describe('cut_move_origin', () => {
    it('names a clean source and moves its value as the grid holds it', () => {
        expect(cut_move_origin(new Map(), from(1), get_cell, 'markdown')).toEqual({
            content: { row: 1, col: 1 },
            parsed: { text: 'Approved Rejected', rich: cells['1:1'].richText },
            // The cell's formatting moves with it: here, none.
            format: {},
        });
        // Literal Markdown characters stay literal.
        expect(cut_move_origin(new Map(), from(2), get_cell, 'markdown')?.parsed)
            .toEqual({ text: 'Budget *draft* v2' });
        // A stored string that reads like a formula stays text.
        expect(cut_move_origin(new Map(), from(3), get_cell, 'markdown')?.parsed)
            .toEqual({ text: '=1+1', rich: rich_text_from_plain('=1+1') });
    });

    it('keeps the clipboard reading for numbers and formulas', () => {
        expect(cut_move_origin(new Map(), from(4), get_cell, 'markdown'))
            .toEqual({ content: { row: 1, col: 4 }, format: { bold: true } });
        expect(cut_move_origin(new Map(), from(5), get_cell, 'markdown')).toEqual({ content: { row: 1, col: 5 }, format: {} });
        expect(cut_move_origin(new Map(), from(1), get_cell, 'plain')).toEqual({ content: { row: 1, col: 1 } });
    });

    it('forwards an earlier cut\'s record, and names nothing once the source was written', () => {
        const forwarded: DirtyEntry = {
            value: 'Approved Rejected', base: 'x',
            movedFrom: { row: 9, col: 9, order: 1, content: { row: 9, col: 9 } },
        };
        expect(cut_move_origin(new Map([['1:1', forwarded]]), from(1), get_cell, 'markdown'))
            .toEqual({ content: { row: 9, col: 9 }, parsed: { text: 'Approved Rejected' }, format: {} });
        // The formatting an earlier cut brought moves on with it.
        const formatted: DirtyEntry = {
            ...forwarded,
            movedFrom: { ...forwarded.movedFrom!, format: { numberFormat: { code: '0.00%' }, italic: true } },
        };
        expect(cut_move_origin(new Map([['1:1', formatted]]), from(1), get_cell, 'markdown')?.format)
            .toEqual({ numberFormat: { code: '0.00%' }, italic: true });
        const typed: DirtyEntry = { value: 'typed', base: 'Approved Rejected' };
        // A pending value moves as the grid holds it, but isn't a stored one.
        expect(cut_move_origin(new Map([['1:1', typed]]), from(1), get_cell, 'markdown'))
            .toEqual({ content: null, parsed: { text: 'typed' }, format: {} });
        const written_after_cut: DirtyEntry = { ...forwarded, movedFrom: { row: 9, col: 9, order: 1, content: null } };
        expect(cut_move_origin(new Map([['1:1', written_after_cut]]), from(1), get_cell, 'markdown'))
            .toEqual({ content: null, parsed: { text: 'Approved Rejected' }, format: {} });
        // A blank pending value moves only its formatting; one an earlier cut left still moves.
        const blank: DirtyEntry = { value: '', base: 'Approved Rejected' };
        expect(cut_move_origin(new Map([['1:1', blank]]), from(1), get_cell, 'markdown'))
            .toEqual({ content: null, format: {} });
        expect(cut_move_origin(new Map([['1:1', blank]]), from(1), get_cell, 'plain')).toBeUndefined();
        const blank_moved: DirtyEntry = { ...blank, movedFrom: { row: 9, col: 9, order: 1, content: { row: 9, col: 9 } } };
        expect(cut_move_origin(new Map([['1:1', blank_moved]]), from(1), get_cell, 'markdown'))
            .toEqual({ content: { row: 9, col: 9 }, parsed: { text: '' }, format: {} });
        // A cut took the cell's formatting away, then it was written again:
        // the next cut of it moves the default, not the loaded cell's own.
        const away: DirtyEntry = {
            value: 'Approved Rejected', base: '',
            movedFrom: { row: 1, col: 4, order: 1, content: { row: 1, col: 4 }, format: { bold: true } },
        };
        expect(cut_move_origin(new Map([['5:5', away], ['1:4', { value: '7', base: '42' }]]), from(4), get_cell, 'markdown'))
            .toEqual({ content: null, parsed: { text: '7' }, format: {} });
        // A cut that brought formatting there since wins over that removal.
        const back: DirtyEntry = {
            value: '7', base: '42',
            movedFrom: { row: 9, col: 9, order: 2, content: null, format: { italic: true } },
        };
        expect(cut_move_origin(new Map([['5:5', away], ['1:4', back]]), from(4), get_cell, 'markdown')?.format)
            .toEqual({ italic: true });
        // A source in a Pending Row was never saved.
        expect(cut_move_origin(new Map(), {
            ...from(1), row_identity: { kind: 'pending', pendingRowId: 'p1' },
        }, get_cell, 'markdown')).toBeUndefined();
    });
});

describe('cut_move_origin on cells as the row loader gives them', () => {
    it('moves a bold number as the clipboard reads it, and bold text with its runs', async () => {
        // Style 1 is bold. The loader hands the number over as text '30'.
        const source = await build_source_from_buffer(build_fixture_xlsx({
            sheets: [{
                name: 'Sheet1',
                body: '<sheetData><row r="1"><c r="A1" s="1"><v>30</v></c>'
                    + '<c r="B1" s="1" t="inlineStr"><is><t>x</t></is></c></row></sheetData>',
            }],
        }), 'bold.xlsx');
        const row = source.read_rows(0, 0, 1).rows[0] as unknown as EditableSourceCell[];
        const loaded = (_row: number, col: number): EditableSourceCell | undefined => row[col];
        expect(cut_move_origin(new Map(), { source_row: 0, source_col: 0 }, loaded, 'markdown'))
            .toEqual({ content: { row: 0, col: 0 }, format: { bold: true } });
        expect(cut_move_origin(new Map(), { source_row: 0, source_col: 1 }, loaded, 'markdown')?.parsed)
            .toMatchObject({ text: 'x', rich: { runs: [{ text: 'x', style: { bold: true } }] } });
    });
});

describe('movedFrom.content persistence', () => {
    const moved = { row: 1, col: 1, order: 3, content: { row: 1, col: 1 } };

    it('survives the wire and draft validators and counts in move equality', () => {
        expect(sanitized_wire_dirty_entry({ value: 'a', base: 'b', movedFrom: moved })?.movedFrom).toEqual(moved);
        expect(own_pending_row_cells({ 0: { value: 'a', movedFrom: moved } })[0].movedFrom).toEqual(moved);
        expect(move_provenance_equal(moved, without_move_content(moved))).toBe(false);
        expect(without_move_content(moved)).toEqual({ row: 1, col: 1, order: 3, content: null });
        // Null (written over) survives validation and differs from absent (a legacy move).
        const cleared = without_move_content(moved);
        expect(sanitized_wire_dirty_entry({ value: 'a', base: 'b', movedFrom: cleared })?.movedFrom).toEqual(cleared);
        expect(own_pending_row_cells({ 0: { value: 'a', movedFrom: cleared } })[0].movedFrom).toEqual(cleared);
        expect(move_provenance_equal(cleared, { row: 1, col: 1, order: 3 })).toBe(false);
    });
});

describe('a pasted string\'s text kind (valueKind)', () => {
    const kept = { value: '1e3', base: '', formattingKnown: true as const, valueKind: 't' as const };
    const typed = { value: '1e3', base: '', formattingKnown: true as const };

    it('survives the wire and draft validators and counts in equality', () => {
        expect(is_strict_wire_dirty_entry(kept)).toBe(true);
        expect(is_strict_wire_dirty_entry({ ...kept, valueKind: 'n' })).toBe(false);
        expect(sanitized_wire_dirty_entry(kept)?.valueKind).toBe('t');
        expect(sanitized_wire_dirty_entry({ ...kept, valueKind: 'n' })?.valueKind).toBeUndefined();
        expect(dirty_entries_equal(kept, typed)).toBe(false);
    });

    it('survives history, the replay wire and durable history, and counts in their equality', () => {
        const overlay = overlay_state_from_dirty_entry(kept);
        expect(dirty_entry_from_overlay_state(overlay).valueKind).toBe('t');
        expect(overlay_states_equal(overlay, overlay_state_from_dirty_entry(typed))).toBe(false);
        const wire = sanitized_wire_cell_overlay_state(
            JSON.parse(JSON.stringify(wire_overlay_from_cell_overlay_state(overlay))),
        )!;
        expect(dirty_entry_from_overlay_state(cell_overlay_state_from_wire(wire) as never).valueKind).toBe('t');
        expect(entry_from_wire_overlay(wire)).toMatchObject({ kind: 'entry', entry: { valueKind: 't' } });
        const digest = (entry: typeof typed) => history_replay_proposal_digest({
            cells: [{ ordinal: 0, entry }], highlights: [],
        } as never);
        expect(digest(kept)).not.toBe(digest(typed));
    });

    it('marks a copy of the pasted string a string', () => {
        expect(copied_literal(undefined, kept)).toBe('string');
        expect(copied_literal(undefined, typed)).toBe(true);
    });
});

describe('a cut\'s moved formatting (movedFrom.format)', () => {
    const format = { numberFormat: { code: '0.00%' }, bold: true as const };
    const moved = { row: 1, col: 1, order: 3, content: { row: 1, col: 1 }, format };
    const entry = { value: '0.5', base: '', formattingKnown: true as const, movedFrom: moved };

    it('survives the wire and draft validators, and counts in move equality', () => {
        expect(sanitized_wire_dirty_entry(entry)?.movedFrom?.format).toEqual(format);
        expect(is_strict_wire_dirty_entry(entry)).toBe(true);
        for (const bad of [{ fill: true }, { bold: 1 }, { numberFormat: { code: 7 } }, { numberFormat: { code: 'x', extra: 1 } }]) {
            expect(is_strict_wire_dirty_entry({ ...entry, movedFrom: { ...moved, format: bad } })).toBe(false);
        }
        expect(move_provenance_equal(moved, { ...moved, format: { bold: true } })).toBe(false);
        expect(move_provenance_equal(moved, { ...moved, format: { ...format } })).toBe(true);
        // Kept when the value is written over: the cell keeps that formatting.
        expect(without_move_content(moved).format).toEqual(format);
    });

    it('survives history and the replay wire', () => {
        const overlay = overlay_state_from_dirty_entry(entry);
        expect(dirty_entry_from_overlay_state(overlay).movedFrom?.format).toEqual(format);
        const wire = sanitized_wire_cell_overlay_state(
            JSON.parse(JSON.stringify(wire_overlay_from_cell_overlay_state(overlay))),
        )!;
        expect(entry_from_wire_overlay(wire)).toMatchObject({ kind: 'entry', entry: { movedFrom: { format } } });
        const digest = (movedFrom: typeof moved | Omit<typeof moved, 'format'>) => history_replay_proposal_digest({
            cells: [{ ordinal: 0, entry: { ...entry, movedFrom } }], highlights: [],
        } as never);
        const { format: _format, ...unformatted } = moved;
        expect(digest(moved)).not.toBe(digest(unformatted));
    });
});

describe('an earlier cut\'s own format flag (movedFrom.previous[].format)', () => {
    const step = { sourceRow: 1, sourceCol: 1, destinationRow: 2, destinationCol: 2, order: 1 };
    const moved = (format?: true) => ({ row: 3, col: 3, order: 2, format: {}, previous: [{ ...step, ...(format ? { format } : {}) }] });

    it('survives the wire validator and counts in move equality', () => {
        expect(sanitized_wire_dirty_entry({ value: 'a', base: 'b', movedFrom: moved(true) })?.movedFrom?.previous?.[0]?.format).toBe(true);
        expect(sanitized_wire_dirty_entry({ value: 'a', base: 'b', movedFrom: moved() })?.movedFrom?.previous?.[0]?.format).toBeUndefined();
        expect(is_strict_wire_dirty_entry({ value: 'a', base: 'b', movedFrom: { ...moved(), previous: [{ ...step, format: 1 }] } })).toBe(false);
        expect(move_provenance_equal(moved(true), moved())).toBe(false);
    });
});
