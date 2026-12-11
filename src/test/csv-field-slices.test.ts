// The CSV row splitters build each field from slices of the decoded text.
// These tests hold them to the character-at-a-time parsers they replaced,
// which are kept here verbatim as the oracle.
import { describe, it, expect } from 'vitest';
import { split_csv_raw_fields, split_csv_rows } from '../data-source/line-index';
import { split_csv_selected_columns } from '../data-source/csv-source';

function oracle_rows(text: string, delimiter: string, raw: boolean): string[][] {
    const rows: string[][] = [];
    const fields: string[] = [];
    let field = '';
    let in_quotes = false;
    let field_start = true;
    let row_dirty = false;
    const n = text.length;
    const end_row = () => {
        fields.push(field);
        rows.push(fields.slice());
        fields.length = 0;
        field = '';
        field_start = true;
        row_dirty = false;
    };
    for (let i = 0; i < n; i++) {
        const ch = text[i];
        if (in_quotes) {
            if (ch === '"') {
                if (i + 1 < n && text[i + 1] === '"') {
                    field += raw ? '""' : '"';
                    i++;
                    continue;
                }
                in_quotes = false;
                if (raw) field += '"';
                continue;
            }
            field += ch;
            continue;
        }
        if (ch === '"' && field_start) {
            if (raw) field += '"';
            in_quotes = true;
            field_start = false;
            row_dirty = true;
            continue;
        }
        if (ch === delimiter) {
            fields.push(field);
            field = '';
            field_start = true;
            row_dirty = true;
            continue;
        }
        if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && i + 1 < n && text[i + 1] === '\n') i++;
            end_row();
            continue;
        }
        field += ch;
        field_start = false;
        row_dirty = true;
    }
    if (row_dirty) {
        fields.push(field);
        rows.push(fields.slice());
    }
    return rows;
}

function oracle_selected(text: string, delimiter: string, column_indices: readonly number[]): string[][] {
    const requested_positions = new Map<number, number[]>();
    for (let position = 0; position < column_indices.length; position++) {
        const column = column_indices[position];
        const positions = requested_positions.get(column);
        if (positions) positions.push(position);
        else requested_positions.set(column, [position]);
    }
    const rows: string[][] = [];
    let selected = new Array<string>(column_indices.length).fill('');
    let field = '';
    let field_index = 0;
    let requested = requested_positions.get(0);
    let in_quotes = false;
    let field_start = true;
    let row_dirty = false;
    const end_field = () => {
        if (requested) {
            for (const position of requested) selected[position] = field;
        }
        field = '';
        field_index += 1;
        requested = requested_positions.get(field_index);
        field_start = true;
    };
    const end_row = () => {
        end_field();
        rows.push(selected);
        selected = new Array<string>(column_indices.length).fill('');
        field_index = 0;
        requested = requested_positions.get(0);
        row_dirty = false;
    };
    for (let index = 0; index < text.length; index++) {
        const character = text[index];
        if (in_quotes) {
            if (character === '"') {
                if (index + 1 < text.length && text[index + 1] === '"') {
                    if (requested) field += '"';
                    index += 1;
                    continue;
                }
                in_quotes = false;
                continue;
            }
            if (requested) field += character;
            continue;
        }
        if (character === '"' && field_start) {
            in_quotes = true;
            field_start = false;
            row_dirty = true;
            continue;
        }
        if (character === delimiter) {
            end_field();
            row_dirty = true;
            continue;
        }
        if (character === '\n' || character === '\r') {
            if (character === '\r' && index + 1 < text.length && text[index + 1] === '\n') {
                index += 1;
            }
            end_row();
            continue;
        }
        if (requested) field += character;
        field_start = false;
        row_dirty = true;
    }
    if (row_dirty) end_row();
    return rows;
}

/** mulberry32: a small seeded PRNG, so a failure reproduces. */
function prng(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const REPRESENTATIVE = [
    '',
    'a',
    'a,b,c',
    'a,b,c\n',
    'a,b,c\r\nd,e,f\r\n',
    'a,b\rc,d\r',
    'a,,c\n,,\n',
    'a,b,\n',
    '"quoted","with ""doubled"" quotes",plain\n',
    '"embedded\nnewline","embedded\r\ncrlf","embedded,comma"\n',
    'stray"quote,mid"dle,"closed"after\n',
    '"unterminated,field\nstill open',
    '""\n"",""\n',
    '"a""",b\n"""",c',
    'é,😀,"ü\n"\n',
    '\n\n\r\n',
];

describe('CSV fields built from slices', () => {
    it('match the character-at-a-time parse on representative inputs', () => {
        for (const delimiter of [',', '\t', ';']) {
            for (const sample of REPRESENTATIVE) {
                const text = sample.replace(/,/g, delimiter);
                expect(split_csv_rows(text, delimiter)).toEqual(oracle_rows(text, delimiter, false));
                expect(split_csv_raw_fields(text, delimiter))
                    .toEqual(oracle_rows(text, delimiter, true)[0] ?? ['']);
                for (const columns of [[0], [2, 0], [1, 1], [5], []]) {
                    expect(split_csv_selected_columns(text, delimiter, columns))
                        .toEqual(oracle_selected(text, delimiter, columns));
                }
            }
        }
    });

    it('match the character-at-a-time parse on random inputs', () => {
        const random = prng(0x5eed);
        const alphabet = ['a', 'b', 'é', '😀', ' ', ',', '\t', '"', '""', '\n', '\r', '\r\n'];
        for (let trial = 0; trial < 20_000; trial++) {
            let text = '';
            const length = Math.floor(random() * 16);
            for (let i = 0; i < length; i++) text += alphabet[Math.floor(random() * alphabet.length)];
            const delimiter = random() < 0.5 ? ',' : '\t';
            const columns = Array.from(
                { length: Math.floor(random() * 4) },
                () => Math.floor(random() * 4),
            );
            const context = JSON.stringify({ text, delimiter, columns });
            expect(split_csv_rows(text, delimiter), context).toEqual(oracle_rows(text, delimiter, false));
            expect(split_csv_raw_fields(text, delimiter), context)
                .toEqual(oracle_rows(text, delimiter, true)[0] ?? ['']);
            expect(split_csv_selected_columns(text, delimiter, columns), context)
                .toEqual(oracle_selected(text, delimiter, columns));
        }
    });

    it('keep a long quoted field whole', () => {
        const body = 'x'.repeat(100_000);
        const text = `"${body}""${body}",tail\n`;
        expect(split_csv_rows(text, ',')).toEqual([[`${body}"${body}`, 'tail']]);
        expect(split_csv_selected_columns(text, ',', [0])).toEqual([[`${body}"${body}`]]);
    });
});
