import { describe, it, expect } from 'vitest';
import {
    cell_edit_base,
    cell_edit_text,
    cell_edits_equal,
    cell_effective_rich_text,
    cell_whole_style,
    edit_display_text,
    literal_cell_edit,
    literal_equals_intent,
    parse_cell_edit,
    parse_committed_edit,
} from '../cell-edit-model';
import {
    decode_stored_per_file_state,
    dirty_entries_equal,
    dirty_entry_with_known_file_kind,
    dirty_entry_with_observed_file_base,
    is_strict_wire_dirty_entry,
    is_wire_csv_save_rejection,
    stored_kind_change_detail,
    unconfirmed_stored_kind_detail,
    sanitized_dirty_entry,
    sanitized_wire_dirty_entry,
    sanitized_wire_save_maps,
    sanitized_wire_string_record,
    stringify_stored_per_file_state,
    type PerFileState,
} from '../types';

describe('cell_whole_style', () => {
    it('is undefined for a plain cell and sparse otherwise', () => {
        expect(cell_whole_style({ raw: 'x' })).toBeUndefined();
        expect(cell_whole_style({ raw: 'x', bold: true, underline: true }))
            .toEqual({ bold: true, underline: true });
    });
});

describe('cell_edit_text', () => {
    it('plain syntax is the raw text verbatim, markup and all', () => {
        expect(cell_edit_text({ raw: 'a *b*' }, 'plain')).toBe('a *b*');
        expect(cell_edit_text({ raw: null }, 'plain')).toBe('');
    });

    it('markdown syntax serializes the effective rich content', () => {
        expect(cell_edit_text({
            raw: 'plain bold',
            richText: { runs: [{ text: 'plain ' }, { text: 'bold', style: { bold: true } }] },
        }, 'markdown')).toBe('plain **bold**');
        // Whole-cell style without runs: the raw text under the cell font.
        expect(cell_edit_text({ raw: 'shout', bold: true }, 'markdown')).toBe('**shout**');
        // A plain cell's markdown is its text with literals escaped.
        expect(cell_edit_text({ raw: '2*3' }, 'markdown')).toBe('2\\*3');
    });

    it.each(['=', '=1+2', '=2*3*4', '\\=x', '\\\\=x'])('shows the literal prefix of %j verbatim', (raw) => {
        const opened = cell_edit_text({ raw }, 'markdown');
        expect(opened).toBe(raw.replaceAll('*', '\\*'));
        const parsed = parse_cell_edit(opened, 'markdown', literal_equals_intent({ raw }));
        expect(parsed).toEqual(cell_edit_base({ raw }));
        expect(parsed.text).toBe(raw);
        expect(edit_display_text(parsed, 'markdown')).toBe(opened);
        expect(cell_edit_text({ raw }, 'plain')).toBe(raw);
        expect(parse_cell_edit(raw, 'plain')).toEqual({ text: raw });
    });

    it('uses a formula as the edit text and conflict base', () => {
        const cell = { raw: '58.5', formula: '=E5*F5' };
        expect(cell_edit_text(cell, 'markdown')).toBe('=E5*F5');
        expect(cell_edit_base(cell)).toEqual({ text: '=E5*F5', formula: true });
        expect(parse_cell_edit('=E5*F5', 'markdown')).toEqual({ text: '=E5*F5' });
    });
});

describe('parse_cell_edit / cell_edits_equal', () => {
    it('plain edits carry no rich side', () => {
        expect(parse_cell_edit('**not bold**', 'plain')).toEqual({ text: '**not bold**' });
    });

    it('markdown edits parse to a plain projection plus runs when styled', () => {
        const parsed = parse_cell_edit('a **b**', 'markdown');
        expect(parsed.text).toBe('a b');
        expect(parsed.rich).toEqual({
            runs: [{ text: 'a ' }, { text: 'b', style: { bold: true } }],
        });
        // Unstyled markdown input stays plain-shaped.
        expect(parse_cell_edit('a \\*b\\*', 'markdown')).toEqual({ text: 'a *b*' });
    });

    it('a typed Windows path keeps its backslashes, and opens as typed', () => {
        for (const path of ['C:\\Reports\\May.xlsx', '\\\\server\\share\\f.xlsx', 'DOMAIN\\user']) {
            expect(parse_cell_edit(path, 'markdown')).toEqual({ text: path });
            expect(cell_edit_text({ raw: path }, 'markdown')).toBe(path);
        }
    });

    it('retyping a cell\'s own content compares equal; a formatting-only change does not', () => {
        const cell = {
            raw: 'plain bold',
            richText: { runs: [{ text: 'plain ' }, { text: 'bold', style: { bold: true as const } }] },
        };
        const base = cell_edit_base(cell);
        // The canonical spelling reverts…
        expect(cell_edits_equal(parse_cell_edit('plain **bold**', 'markdown'), base)).toBe(true);
        // …deleting the markup is an edit even though the text is unchanged…
        expect(cell_edits_equal(parse_cell_edit('plain bold', 'markdown'), base)).toBe(false);
        // …and so is adding markup to a plain cell.
        expect(cell_edits_equal(
            parse_cell_edit('**x**', 'markdown'),
            cell_edit_base({ raw: 'x' }),
        )).toBe(false);
    });
});

describe('edit_display_text', () => {
    it('re-derives markdown from a stored edit\'s runs, plain text otherwise', () => {
        expect(edit_display_text({
            text: 'a b',
            rich: { runs: [{ text: 'a ' }, { text: 'b', style: { italic: true } }] },
        }, 'markdown')).toBe('a *b*');
        expect(edit_display_text({ text: '2*3' }, 'markdown')).toBe('2\\*3');
        expect(edit_display_text({ text: '2*3' }, 'plain')).toBe('2*3');
    });
});

describe('literal_cell_edit', () => {
    it.each([
        'Budget *draft* v2',
        '**bold** and __under__',
        'a_b_c * x ~~y~~ `code` \\ back\\slash',
        '[link](https://example.com) <u>tag</u>',
        '',
    ])('commits %j as exactly that text', (text) => {
        expect(parse_committed_edit(text, 'markdown', true)).toEqual({ text });
    });

    it('keeps formula-looking text a string with explicit plain runs', () => {
        expect(literal_cell_edit('=1+1', 'markdown')).toEqual({ text: '=1+1', rich: { runs: [{ text: '=1+1' }] } });
        // Plain syntax has no formulas to avoid.
        expect(literal_cell_edit('=1+1', 'plain')).toEqual({ text: '=1+1' });
        // Without the literal mark, the editor reads markup and formulas.
        expect(parse_committed_edit('=1+1', 'markdown')).toEqual({ text: '=1+1' });
    });
});

describe('cell_effective_rich_text', () => {
    it('prefers the cell\'s resolved runs over the whole-cell style', () => {
        const runs = { runs: [{ text: 'x', style: { bold: true as const } }] };
        expect(cell_effective_rich_text({ raw: 'x', italic: true, richText: runs })).toBe(runs);
        expect(cell_effective_rich_text({ raw: 'x', italic: true })).toEqual({
            runs: [{ text: 'x', style: { italic: true } }],
        });
    });
});

describe('dirty_entries_equal', () => {
    const bold = { runs: [{ text: 'x', style: { bold: true as const } }] };
    it('a formatting-only difference is a difference', () => {
        expect(dirty_entries_equal(
            { value: 'x', base: 'x' },
            { value: 'x', base: 'x', valueRuns: bold },
        )).toBe(false);
        expect(dirty_entries_equal(
            { value: 'x', base: 'x', valueRuns: bold },
            { value: 'x', base: 'x', valueRuns: { runs: [{ text: 'x', style: { bold: true } }] } },
        )).toBe(true);
    });

    it('includes the latest observed file side in durable identity', () => {
        expect(dirty_entries_equal(
            { value: 'mine', base: 'old', observedBase: { value: 'current' } },
            { value: 'mine', base: 'old', observedBase: { value: 'current' } },
        )).toBe(true);
        expect(dirty_entries_equal(
            { value: 'mine', base: 'old', observedBase: { value: 'current' } },
            { value: 'mine', base: 'old', observedBase: { value: 'newer' } },
        )).toBe(false);
    });
});

describe('sanitized_dirty_entry', () => {
    it('keeps a run side whose text equals the plain side and drops one that does not', () => {
        const good = { runs: [{ text: 'ab', style: { bold: true as const } }] };
        const evil = { runs: [{ text: 'DIFFERENT', style: { bold: true as const } }] };
        expect(sanitized_dirty_entry({ value: 'ab', base: 'c', valueRuns: good }))
            .toEqual({ value: 'ab', base: 'c', valueRuns: good });
        // Runs spelling different text would smuggle a value past base
        // validation and the string-typed writers — dropped, plain text kept.
        expect(sanitized_dirty_entry({ value: 'ab', base: 'c', valueRuns: evil }))
            .toEqual({ value: 'ab', base: 'c' });
        expect(sanitized_dirty_entry({ value: 'ab', base: 'c', valueRuns: 'junk' }))
            .toEqual({ value: 'ab', base: 'c' });
    });

    it('keeps the link dimension only as a valid pair', () => {
        const link = { kind: 'external' as const, target: 'https://a.test/' };
        const base = { value: 'x', base: 'x' };
        // Both sides present and each a valid hyperlink or null: kept whole.
        expect(sanitized_dirty_entry({ ...base, link, baseLink: null }))
            .toEqual({ ...base, link, baseLink: null });
        expect(sanitized_dirty_entry({ ...base, link: null, baseLink: link }))
            .toEqual({ ...base, link: null, baseLink: link });
        // A change with no recorded base could never be conflict-checked, and a
        // base with no change says nothing — dropped whole either way, which
        // leaves the cell's existing link untouched on save.
        expect(sanitized_dirty_entry({ ...base, link })).toEqual(base);
        expect(sanitized_dirty_entry({ ...base, baseLink: link })).toEqual(base);
        // Malformed on either side drops the pair, not just the bad half.
        expect(sanitized_dirty_entry({ ...base, link: { kind: 'external' }, baseLink: null }))
            .toEqual(base);
        expect(sanitized_dirty_entry({ ...base, link, baseLink: 'junk' })).toEqual(base);
        expect(sanitized_dirty_entry({ ...base, link: { kind: 'nope', target: 'x' }, baseLink: null }))
            .toEqual(base);
    });

    it('keeps a valid observed file side and drops malformed observations', () => {
        const observed = {
            value: 'now',
            runs: { runs: [{ text: 'now', style: { italic: true as const } }] },
        };
        const base = { value: 'mine', base: 'then' };
        expect(sanitized_dirty_entry({ ...base, observedBase: observed }))
            .toEqual({ ...base, observedBase: observed });
        expect(sanitized_dirty_entry({
            ...base,
            observedBase: { value: 'now', runs: { runs: [{ text: 'different' }] } },
        })).toEqual(base);
    });
});

describe('stored kinds on dirty entries', () => {
    it('keeps an observed kind as the base kind when the observed side becomes the base', () => {
        const link = { kind: 'external' as const, target: 'https://example.com/' };
        // The user acknowledged the text "73", then put the value back to it
        // with a link still pending: the observation matches the new base.
        expect(dirty_entry_with_observed_file_base(
            { value: '73', base: '73', link, baseLink: null },
            { value: '73', kind: 't', link: null },
        )).toEqual({ value: '73', base: '73', baseKind: 't', link, baseLink: null });
        // A base that already knows its kind keeps it, and still records a different observed one.
        expect(dirty_entry_with_observed_file_base(
            { value: '', base: '42', baseKind: 'n' },
            { value: '42', kind: 't' },
        )).toEqual({ value: '', base: '42', baseKind: 'n', observedBase: { value: '42', kind: 't' } });
        // A kindless observation adds nothing.
        expect(dirty_entry_with_observed_file_base({ value: '', base: '42' }, { value: '42' }))
            .toEqual({ value: '', base: '42' });
    });


    it('keeps a valid stored kind and drops anything else', () => {
        expect(sanitized_wire_dirty_entry({
            value: '', base: '42', baseKind: 'n', observedBase: { value: '42', kind: 't' },
        })).toEqual({ value: '', base: '42', baseKind: 'n', observedBase: { value: '42', kind: 't' } });
        expect(sanitized_wire_dirty_entry({
            value: '', base: '42', baseKind: 'number', observedBase: { value: '42', kind: 7 },
        })).toEqual({ value: '', base: '42', observedBase: { value: '42' } });
        expect(is_strict_wire_dirty_entry({ value: '', base: '42', baseKind: 'n' })).toBe(true);
        expect(is_strict_wire_dirty_entry({ value: '', base: '42', baseKind: 'z' })).toBe(false);
        expect(is_strict_wire_dirty_entry({
            value: '', base: '42', observedBase: { value: '42', kind: 'q' },
        })).toBe(false);
    });

    it('names a type change for the conflict notice', () => {
        expect(stored_kind_change_detail({ baseKind: 'n' }, { kind: 't' }))
            .toBe('Type changed in the file (number → text).');
        expect(stored_kind_change_detail({ baseKind: 'n' }, { kind: 'n' })).toBeUndefined();
        expect(stored_kind_change_detail({}, { kind: 't' })).toBeUndefined();
        expect(stored_kind_change_detail({ baseKind: 'n' }, undefined)).toBeUndefined();
    });

    it('gives a reason for a conflict whose file side shows nothing that changed', () => {
        const reason = 'Table Viewer can\'t confirm this cell\'s stored type after another change to the file. Check it, then Save again.';
        expect(unconfirmed_stored_kind_detail({ base: '42', baseKind: 'n' }, { value: '42', kind: 'n' })).toBe(reason);
        expect(unconfirmed_stored_kind_detail({ base: '42' }, { value: '42', kind: 't' })).toBe(reason);
        // Something it can name, or no kind read: not this line.
        expect(unconfirmed_stored_kind_detail({ base: '42', baseKind: 'n' }, { value: '42', kind: 't' })).toBeUndefined();
        expect(unconfirmed_stored_kind_detail({ base: '42' }, { value: '43', kind: 'n' })).toBeUndefined();
        expect(unconfirmed_stored_kind_detail({ base: '42' }, { value: '42' })).toBeUndefined();
        expect(unconfirmed_stored_kind_detail({ base: '42' }, undefined)).toBeUndefined();
    });

    it('marks a kind-only file change, and only one both sides know', () => {
        const entry = { value: '', base: '42', baseKind: 'n' as const };
        expect(dirty_entry_with_observed_file_base(entry, { value: '42', kind: 't' }).observedBase)
            .toEqual({ value: '42', kind: 't' });
        expect(dirty_entry_with_observed_file_base(entry, { value: '42', kind: 'n' }).observedBase)
            .toBeUndefined();
        // The renderer's own observations carry no kind.
        expect(dirty_entry_with_observed_file_base(entry, { value: '42' }).observedBase).toBeUndefined();
        // An entry recorded without a kind adopts the host's.
        expect(dirty_entry_with_observed_file_base({ value: '', base: '42' }, { value: '42', kind: 't' })
            .observedBase).toBeUndefined();
        expect(dirty_entries_equal(entry, { value: '', base: '42' })).toBe(false);
    });
});

describe('sanitized_wire_dirty_entry', () => {
    it('drops entries that are not two-string records instead of throwing', () => {
        for (const bad of [null, undefined, 'text', 42, [], { value: 'x' }, { value: 1, base: 'y' }]) {
            expect(sanitized_wire_dirty_entry(bad)).toBeUndefined();
        }
    });

    it('defers to the sanitizer for well-shaped entries', () => {
        const good = { runs: [{ text: 'ab', style: { bold: true as const } }] };
        expect(sanitized_wire_dirty_entry({ value: 'ab', base: 'c', valueRuns: good }))
            .toEqual({ value: 'ab', base: 'c', valueRuns: good });
        expect(sanitized_wire_dirty_entry({ value: 'ab', base: 'c', valueRuns: 'junk' }))
            .toEqual({ value: 'ab', base: 'c' });
    });

    it('carries a valid link pair across the wire and drops a malformed one', () => {
        const link = { kind: 'external' as const, target: 'https://a.test/' };
        expect(sanitized_wire_dirty_entry({ value: 'x', base: 'x', link, baseLink: null }))
            .toEqual({ value: 'x', base: 'x', link, baseLink: null });
        expect(sanitized_wire_dirty_entry({ value: 'x', base: 'x', link: 'junk', baseLink: null }))
            .toEqual({ value: 'x', base: 'x' });
    });

    it('carries the observed file side across the wire', () => {
        expect(sanitized_wire_dirty_entry({
            value: 'mine',
            base: 'then',
            observedBase: { value: 'now' },
        })).toEqual({
            value: 'mine',
            base: 'then',
            observedBase: { value: 'now' },
        });
    });

    it('bounds canonical cut provenance at the wire', () => {
        expect(sanitized_wire_dirty_entry({
            value: 'x', base: 'y', movedFrom: { row: 4, col: 3, order: 1 },
        })).toEqual({ value: 'x', base: 'y', movedFrom: { row: 4, col: 3, order: 1 } });
        expect(sanitized_wire_dirty_entry({
            value: 'x', base: 'y', movedFrom: { row: -1, col: 3, order: 1 },
        })).toBeUndefined();
    });
});

describe('sanitized_wire_save_maps', () => {
    it('preserves an own __proto__ key in the generic null-prototype record', () => {
        const input = Object.create(null) as Record<string, unknown>;
        input['__proto__'] = 'saved';

        const record = sanitized_wire_string_record(input);

        expect(record).toBeDefined();
        expect(Object.getPrototypeOf(record)).toBeNull();
        expect(Object.prototype.hasOwnProperty.call(record, '__proto__')).toBe(true);
        expect(record!['__proto__']).toBe('saved');
    });

    it.each(['__proto__', '01:0', '0:9007199254740993'])(
        'rejects the noncanonical cell key %s',
        (key) => {
            expect(sanitized_wire_save_maps(
                { [key]: 'saved' },
                { [key]: { value: 'saved', base: 'base' } },
            )).toBeUndefined();
        },
    );
});

describe('is_wire_csv_save_rejection', () => {
    it('accepts current file sides for the rejected keys', () => {
        expect(is_wire_csv_save_rejection({
            reason: 'baseMismatch',
            worksheetOperationIndex: 0,
            keys: ['0:0'],
            observedBases: { '0:0': { value: 'now' } },
        })).toBe(true);
    });

    it('rejects observations for other keys or removed rows', () => {
        expect(is_wire_csv_save_rejection({
            reason: 'baseMismatch',
            worksheetOperationIndex: 0,
            keys: ['0:0'],
            observedBases: { '1:0': { value: 'now' } },
        })).toBe(false);
        expect(is_wire_csv_save_rejection({
            reason: 'rowsRemoved',
            worksheetOperationIndex: 0,
            keys: ['0:0'],
            observedBases: { '0:0': { value: 'now' } },
        })).toBe(false);
    });
});

describe('durable pendingEdits metadata', () => {
    const pending = (state: unknown) =>
        (decode_stored_per_file_state(state as object) as PerFileState).pendingEdits;

    it('round-trips a rich entry', () => {
        const entry = {
            value: 'a b',
            base: 'a b',
            valueRuns: { runs: [{ text: 'a ' }, { text: 'b', style: { bold: true } }] },
        };
        const decoded = pending({ pendingEdits: [{ cells: { '0:0': entry } }] });
        expect(decoded?.[0]?.cells['0:0']).toEqual(entry);
    });

    it('rejects runs whose text disagrees with the plain side', () => {
        expect(() => pending({
            pendingEdits: [{
                cells: {
                    '0:0': {
                        value: 'a b',
                        base: 'a b',
                        valueRuns: { runs: [{ text: 'SMUGGLED', style: { bold: true } }] },
                    },
                },
            }],
        })).toThrow();
    });

    it('rejects malformed run structures', () => {
        expect(() => pending({
            pendingEdits: [{
                cells: { '0:0': { value: 'x', base: 'x', valueRuns: { runs: 'nope' } } },
            }],
        })).toThrow();
    });

    it('round-trips the original and latest observed file sides', () => {
        const entry = {
            value: 'mine',
            base: 'then',
            observedBase: {
                value: 'now',
                runs: { runs: [{ text: 'now', style: { underline: true } }] },
            },
        };
        const decoded = pending({ pendingEdits: [{ cells: { '0:0': entry } }] });
        expect(decoded?.[0]?.cells['0:0']).toEqual(entry);
    });

    it('persists equal-value write intent with both file-side observations', () => {
        const entry = {
            value: 'A',
            base: 'A',
            observedBase: { value: 'C' },
            writeValue: true as const,
        };
        const encoded = stringify_stored_per_file_state({
            pendingEdits: [{ cells: { '0:0': entry } }],
        });
        const decoded = pending(JSON.parse(encoded));
        expect(decoded?.[0]?.cells['0:0']).toEqual(entry);
    });

    it('rejects an observed run side whose text does not match its value', () => {
        expect(() => pending({
            pendingEdits: [{
                cells: {
                    '0:0': {
                        value: 'mine',
                        base: 'then',
                        observedBase: {
                            value: 'now',
                            runs: { runs: [{ text: 'not now' }] },
                        },
                    },
                },
            }],
        })).toThrow();
    });
});

describe('dirty_entry_with_known_file_kind', () => {
    const known = { value: '42', kind: 't' as const };

    it('gives a kindless entry the kind as its base kind when the base is that text', () => {
        expect(dirty_entry_with_known_file_kind({ value: '81', base: '42' }, known))
            .toEqual({ value: '81', base: '42', baseKind: 't' });
    });

    it('records the kind on the file side, keeping a different base kind intact', () => {
        expect(dirty_entry_with_known_file_kind({ value: '81', base: '42', baseKind: 'n' }, known))
            .toEqual({ value: '81', base: '42', baseKind: 'n', observedBase: { value: '42', kind: 't' } });
    });

    it('leaves an entry over other text, one with its own observed kind, or no known kind alone', () => {
        const other = { value: '81', base: '73' };
        expect(dirty_entry_with_known_file_kind(other, known)).toBe(other);
        const own = { value: '81', base: '42', observedBase: { value: '42', kind: 'b' as const } };
        expect(dirty_entry_with_known_file_kind(own, known)).toBe(own);
        const plain = { value: '81', base: '42' };
        expect(dirty_entry_with_known_file_kind(plain, undefined)).toBe(plain);
        expect(dirty_entry_with_known_file_kind(plain, { value: '42' })).toBe(plain);
    });
});
