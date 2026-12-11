// Saving a CSV/TSV writes untouched rows back from their parsed text, so a
// file whose bytes don't survive that round trip is refused rather than
// silently rewritten: text after a closing quote, an Excel `sep=` line naming
// another separator, and seven-bit ISO-2022-JP text. A UTF-8 byte-order mark
// is kept.
import { describe, expect, it } from 'vitest';
import { build_csv_source, plan_csv_save, type SavePlanInput } from '../viewer-controller';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

async function attempt(
    bytes: Uint8Array,
    file_path: string,
    edits: Record<string, string>,
): Promise<{ written: Uint8Array } | { refused: string }> {
    const source = await build_csv_source(bytes, file_path);
    const input: SavePlanInput = {
        source,
        file_path,
        worksheets: [{ sheet_index: 0, edits, wanted_bases: new Set(Object.keys(edits)) }],
    };
    try {
        return { written: plan_csv_save(input).produce(bytes) as Uint8Array };
    } catch (error) {
        return { refused: (error as Error).message };
    }
}

const text_of = (result: { written: Uint8Array } | { refused: string }): string => {
    if (!('written' in result)) throw new Error(`refused: ${result.refused}`);
    return decoder.decode(result.written);
};

const QUOTES_REFUSED = { refused: expect.stringContaining('a field has text after its closing quote') };

describe('saving a delimited file with text after a closing quote', () => {
    it('refuses a TSV whose field starts with a quoted word', async () => {
        // Read as `Hello she said`; a save would drop the quotes from row 0.
        const tsv = 'id\ttext\n1\t"Hello" she said\n2\tplain\n';
        expect(await attempt(encoder.encode(tsv), '/tmp/r.tsv', { '1:1': 'edited' }))
            .toEqual(QUOTES_REFUSED);
    });

    it('refuses a semicolon-separated CSV whose first field is quoted', async () => {
        const csv = 'name;city;qty\n"Smith; John";Paris;1\nplain;Nice;3\n';
        expect(await attempt(encoder.encode(csv), '/tmp/r.csv', { '1:0': 'plain;Nice;4' }))
            .toEqual(QUOTES_REFUSED);
    });

    it('sees it past the displayed row limit', async () => {
        const csv = `id\n${'1\n'.repeat(5)}"a"b\n`;
        const source = await build_csv_source(encoder.encode(csv), '/tmp/r.csv', 2);
        expect(source.textAfterClosingQuote).toBe(true);
    });

    it('still saves a quote after other text, and JSON in a TSV field', async () => {
        expect(text_of(await attempt(encoder.encode('id,size\n1,12" ruler\n'), '/tmp/r.csv', { '0:0': '2' })))
            .toBe('id,size\n2,"12"" ruler"\n');
        for (const json of ['{"a":1,"b":2}', '{"text":"done;"}', '["a;",";b"]']) {
            expect(text_of(await attempt(encoder.encode(`id\tjson\n1\t${json}\n`), '/tmp/r.tsv', { '0:0': '2' })), json)
                .toBe(`id\tjson\n2\t"${json.replace(/"/g, '""')}"\n`);
        }
    });

    it('saves a typed quoted word, and saves again after reopening', async () => {
        const first = await attempt(encoder.encode('id,note\n1,x\n'), '/tmp/r.csv', { '0:1': '"Hello" she said' });
        expect(text_of(first)).toBe('id,note\n1,"""Hello"" she said"\n');
        const reopened = (first as { written: Uint8Array }).written;
        expect((await build_csv_source(reopened, '/tmp/r.csv')).textAfterClosingQuote).toBe(false);
        expect(text_of(await attempt(reopened, '/tmp/r.csv', { '0:0': '2' })))
            .toBe('id,note\n2,"""Hello"" she said"\n');
    });
});

describe('saving a delimited file whose first line declares another separator', () => {
    it('refuses an Excel `sep=;` CSV, with or without a byte-order mark', async () => {
        const csv = 'sep=;\nAccount;Note\nA;Reviewed\nB;"Agreed; send to payroll"\n';
        for (const bytes of [encoder.encode(csv), Uint8Array.from([0xef, 0xbb, 0xbf, ...encoder.encode(csv)])]) {
            expect(await attempt(bytes, '/tmp/r.csv', { '1:0': 'A;Approved' }))
                .toEqual({ refused: expect.stringContaining('its first line says it is separated by ";"') });
        }
        expect(await attempt(encoder.encode('sep=,\r\na,b\r\n1,2\r\n'), '/tmp/r.tsv', { '0:0': 'x' }))
            .toEqual({ refused: expect.stringContaining('separated by ","') });
    });

    it('still saves a file whose `sep=` line names its own delimiter', async () => {
        expect(text_of(await attempt(encoder.encode('sep=,\na,b\n1,2\n'), '/tmp/r.csv', { '1:0': '3' })))
            .toBe('sep=,\na,b\n3,2\n');
        expect(text_of(await attempt(encoder.encode('sep=\t\na\tb\n1\t2\n'), '/tmp/r.tsv', { '1:0': '3' })))
            .toBe('sep=\t\na\tb\n3\t2\n');
    });
});

describe('saving a delimited file holding ESC bytes', () => {
    // `あおぞら銀行` in ISO-2022-JP: its second byte of `あ` is 0x22, a `"`.
    const iso_2022_jp = Uint8Array.from([
        ...encoder.encode('Bank,Count\r\nA,20\r\n'),
        0x1b, 0x24, 0x42, 0x24, 0x22, 0x24, 0x2a, 0x24, 0x3e, 0x24, 0x69, 0x36, 0x64, 0x39, 0x54,
        0x1b, 0x28, 0x42,
        ...encoder.encode(',30\r\n'),
    ]);

    it('refuses an ISO-2022-JP CSV', async () => {
        expect(await attempt(iso_2022_jp, '/tmp/r.csv', { '0:1': '21' }))
            .toEqual({ refused: expect.stringContaining('ESC bytes, as ISO-2022-JP text does') });
    });

    it('refuses an edit that writes an ESC into a clean file', async () => {
        expect(await attempt(encoder.encode('id,note\n1,x\n'), '/tmp/r.csv', { '0:1': 'a\u001bb' }))
            .toEqual({ refused: expect.stringContaining('edited cell contains an ESC character') });
    });
});

describe('saving a delimited file with a UTF-8 byte-order mark', () => {
    it('keeps the mark', async () => {
        const bytes = Uint8Array.from([0xef, 0xbb, 0xbf, ...encoder.encode('name,city\nZoë,Paris\n')]);
        const result = await attempt(bytes, '/tmp/r.csv', { '0:1': 'Lyon' });
        expect(text_of(result)).toBe('﻿name,city\nZoë,Lyon\n');
    });

    it('writes none for a file without one', async () => {
        const result = await attempt(encoder.encode('name,city\nZoë,Paris\n'), '/tmp/r.csv', { '0:1': 'Lyon' });
        expect(text_of(result)).toBe('name,city\nZoë,Lyon\n');
    });
});
