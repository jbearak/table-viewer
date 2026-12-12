import { describe, it, expect } from 'vitest';
import { decode_xml, get_attr, remove_attr, replace_attr_value } from '../ooxml-xml';
import {
    find_first_element,
    ignorable_end,
    ignorable_ranges,
    index_of_bytes,
    scan_cells,
    scan_rows,
    xml_character_data,
} from '../ooxml-worksheet-scan';

describe('decode_xml', () => {
    it('expands each reference once, including ampersands written as numbers', () => {
        expect(decode_xml('R&#38;amp;D &#x26;amp; &amp;#60; &#38;lt;')).toBe('R&amp;D &amp; &#60; &lt;');
        expect(get_attr('<c x="R&#38;amp;D"/>', 'x')).toBe('R&amp;D');
        expect(decode_xml('&lt;&gt;&quot;&apos;&amp;&#65;&#x1f603;&#x110000;&other;'))
            .toBe('<>"\'&A😃&#x110000;&other;');
    });

    it('normalizes line ends before expanding references and leaves CDATA literal', () => {
        const xml = Buffer.from('R&#38;amp;D\r\n&#13;<![CDATA[&amp;\r]]>');
        expect(xml_character_data(xml, 0, xml.length)).toBe('R&amp;D\n\r&amp;\n');
    });
});

describe('get_attr', () => {
    it('reads a double-quoted attribute', () => {
        expect(get_attr('<c r="A1">', 'r')).toBe('A1');
    });

    it('reads a single-quoted attribute', () => {
        expect(get_attr("<c r='A1'>", 'r')).toBe('A1');
    });

    it('allows XML whitespace around the equals sign', () => {
        expect(get_attr('<c r = "A1">', 'r')).toBe('A1');
    });

    it('ignores attribute-shaped text inside a double-quoted value', () => {
        expect(get_attr('<c note="text containing r=\'Z99\'" r="A1">', 'r')).toBe('A1');
    });

    it('ignores attribute-shaped text inside a single-quoted value', () => {
        expect(get_attr('<c note=\'has r="Z99" inside\' r="A1">', 'r')).toBe('A1');
    });

    it('recognizes any XML whitespace after the element name', () => {
        expect(get_attr('<c\nr="A1"\ns="7">', 'r')).toBe('A1');
    });

    it('decodes entities in the attribute value', () => {
        expect(get_attr('<c r="A&#49;">', 'r')).toBe('A1');
    });

    it('does not confuse a prefixed attribute with an unqualified one', () => {
        expect(get_attr('<c vendor:r="A1">', 'r')).toBeNull();
    });
});

describe('remove_attr', () => {
    it('removes the exact attribute in either quote form', () => {
        expect(remove_attr('<row vendor:spans="9:9" spans = \'1:1\' r="1">', 'spans'))
            .toBe('<row vendor:spans="9:9" r="1">');
    });
});


describe('replace_attr_value', () => {
    it('encodes the new text for the attribute\'s own delimiter', () => {
        const single = replace_attr_value(`<hyperlink ref='A1' location='&apos;Old&apos;!A3'/>`, 'location', "'Data Set'!A2");
        expect(single).toBe(`<hyperlink ref='A1' location='&apos;Data Set&apos;!A2'/>`);
        expect(get_attr(single, 'location')).toBe("'Data Set'!A2");
        const double = replace_attr_value('<a v="x" w="1"/>', 'v', 'say "hi" & \'bye\' <now>');
        expect(double).toBe(`<a v="say &quot;hi&quot; &amp; 'bye' &lt;now&gt;" w="1"/>`);
        expect(get_attr(double, 'v')).toBe('say "hi" & \'bye\' <now>');
    });
});

describe('worksheet element bounds', () => {
    it('keeps repeated unterminated child lookups inside each cell span', () => {
        const count = 10_000;
        const cases = [
            { fragment: '<f></c>', finalClose: '</f>' },
            { fragment: '<!--<f></c>', finalClose: '-->' },
            { fragment: '<![CDATA[<f></c>', finalClose: ']]>' },
            { fragment: '<?<f></c>', finalClose: '?>' },
        ];

        for (const { fragment, finalClose } of cases) {
            const xml = Buffer.from(fragment.repeat(count) + finalClose, 'utf8');
            for (let index = 0; index < count; index += 1) {
                const start = index * fragment.length;
                expect(find_first_element(xml, 'f', start, start + fragment.length)).toBeNull();
            }
        }
    });

    it('keeps repeated row and cell scans inside their requested spans', () => {
        const count = 10_000;
        const rowCases = [
            { fragment: '<x/>', finalClose: '<row r="1"/>' },
            { fragment: '<row r="1"', finalClose: '>' },
            { fragment: '<row r="1">', finalClose: '</row>' },
        ];
        for (const { fragment, finalClose } of rowCases) {
            const xml = Buffer.from(fragment.repeat(count) + finalClose, 'utf8');
            for (let index = 0; index < count; index += 1) {
                const start = index * fragment.length;
                expect(scan_rows(xml, start, start + fragment.length).size).toBe(0);
            }
        }

        const cellFragment = '<c r="A1"';
        const cells = Buffer.from(cellFragment.repeat(count) + '>', 'utf8');
        for (let index = 0; index < count; index += 1) {
            const start = index * cellFragment.length;
            expect(scan_cells(cells, start, start + cellFragment.length).size).toBe(0);
        }
    });

    it('retains ranges rather than opener-shaped text inside CDATA', () => {
        const nestedOpeners = '<![CDATA['.repeat(100_000);
        const xml = Buffer.from(`<![CDATA[${nestedOpeners}]]><f>1</f>`, 'utf8');
        const close = xml.indexOf(']]>') + 3;

        const ranges = ignorable_ranges(xml, 0, xml.length);
        expect(ranges.length).toBe(1);
        expect(ignorable_end(ranges, 0)).toBe(close);
        expect(find_first_element(xml, 'f')).toMatchObject({ start: close });
    });

    it('finds the same matches and ranges as a naive search over random bounded fragments', () => {
        const naive_index = (xml: Uint8Array, needle: string, from: number, to: number): number => {
            for (let at = from; at + needle.length <= to; at++) {
                let match = true;
                for (let i = 0; i < needle.length; i++) {
                    if (xml[at + i] !== needle.charCodeAt(i)) { match = false; break; }
                }
                if (match) return at;
            }
            return -1;
        };
        const naive_ranges = (xml: Uint8Array, from: number, to: number): Array<[number, number]> => {
            const pairs = [['<!--', '-->'], ['<![CDATA[', ']]>'], ['<?', '?>']] as const;
            const out: Array<[number, number]> = [];
            let resume = from;
            while (resume < to) {
                let best: { start: number; open: string; close: string } | undefined;
                for (const [open, close] of pairs) {
                    const start = naive_index(xml, open, resume, to);
                    if (start !== -1 && (!best || start < best.start)) best = { start, open, close };
                }
                if (!best) break;
                const close_start = naive_index(xml, best.close, best.start + best.open.length, to);
                const end = close_start === -1 ? to : Math.min(to, close_start + best.close.length);
                const previous = out[out.length - 1];
                if (previous && (best.start <= previous[1]
                    || naive_index(xml, '<', previous[1], best.start) === -1)) {
                    previous[1] = end;
                } else {
                    out.push([best.start, end]);
                }
                resume = end;
            }
            return out;
        };
        const tokens = ['<!--', '-->', '<![CDATA[', ']]>', '<?', '?>', '<!', '<', '!', '?', '-', ']', '<row>', 'x',
            '????', '!!!!', '<c r="A1"><v>1</v></c>'.repeat(3)];
        let seed = 0x2545f491;
        const random = (limit: number): number => {
            seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
            return (seed >>> 8) % limit;
        };
        for (let sample = 0; sample < 5_000; sample++) {
            let text = '';
            const count = random(24);
            for (let i = 0; i < count; i++) text += tokens[random(tokens.length)];
            const xml = Buffer.from(text, 'utf8');
            const from = random(xml.length + 1);
            const to = from + random(xml.length - from + 1);
            for (const needle of ['<!--', '-->', '?', '</c', '<row']) {
                expect(index_of_bytes(xml, needle, from, to), `${needle} in ${JSON.stringify(text)} [${from}, ${to})`)
                    .toBe(naive_index(xml, needle, from, to));
            }
            const ranges = ignorable_ranges(xml, from, to);
            const actual: Array<[number, number]> = [];
            for (let i = 0; i < ranges.length; i++) actual.push([ranges.start_at(i), ranges.end_at(i)]);
            expect(actual, `${JSON.stringify(text)} [${from}, ${to})`).toEqual(naive_ranges(xml, from, to));
        }
    });

    it('finds a token at every offset around the JS search prefix', () => {
        for (const needle of ['?', '</c']) {
            for (let offset = 0; offset < 300; offset++) {
                const text = `${'x'.repeat(offset)}${needle}xx`;
                const outer = Buffer.from(`<<<${text}<<<`, 'ascii');
                // A plain view at a nonzero byteOffset, as CFB hands the scanner.
                const xml = offset % 2 === 0
                    ? Buffer.from(text, 'ascii')
                    : new Uint8Array(outer.buffer, outer.byteOffset + 3, text.length);
                const end = offset + needle.length;
                for (const from of [0, 1, offset, offset + 1]) {
                    const expected = from <= offset ? offset : -1;
                    expect(index_of_bytes(xml, needle, from), `${needle} ${offset} ${from}`).toBe(expected);
                    expect(index_of_bytes(xml, needle, from, end), `${needle} ${offset} ${from} end`).toBe(expected);
                    expect(index_of_bytes(xml, needle, from, end - 1)).toBe(-1);
                }
            }
        }
    });

    it('coalesces dense adjacent ignored ranges', () => {
        const comments = '<!---->'.repeat(100_000);
        const xml = Buffer.from(`${comments}<f>1</f>`, 'utf8');
        const ranges = ignorable_ranges(xml, 0, xml.length);

        expect(ranges.length).toBe(1);
        expect(ignorable_end(ranges, 0)).toBe(comments.length);
        expect(find_first_element(xml, 'f')).toMatchObject({ start: comments.length });
    });

    it('does not scan a row that closes beyond sheetData', () => {
        const source = '<worksheet><sheetData><row r="1"></sheetData>'
            + '<c r="A1"><v>outside</v></c></row></worksheet>';
        const xml = Buffer.from(source, 'utf8');
        const sheet_data = find_first_element(xml, 'sheetData')!;
        const coordinates: string[] = [];

        const rows = scan_rows(xml, sheet_data.inner_start, sheet_data.inner_end, {
            on_coordinate: (row, col) => coordinates.push(`${row}:${col}`),
        });

        expect(rows.size).toBe(0);
        expect(coordinates).toEqual([]);
    });

    it('reports valid, missing, and invalid cell references with start offsets', () => {
        const source = '<worksheet><sheetData><row r="1">'
            + '<c/><c r="A0"/><c r="XFD1048576"/>'
            + '</row></sheetData></worksheet>';
        const xml = Buffer.from(source, 'utf8');
        const sheet_data = find_first_element(xml, 'sheetData')!;
        const references: unknown[] = [];
        const coordinates: string[] = [];

        scan_rows(xml, sheet_data.inner_start, sheet_data.inner_end, {
            on_reference: (reference) => references.push(reference),
            on_coordinate: (row, col) => coordinates.push(`${row}:${col}`),
        });

        expect(references).toEqual([
            { kind: 'missing', start: xml.indexOf('<c/>') },
            { kind: 'invalid', reference: 'A0', start: xml.indexOf('<c r="A0"') },
            {
                kind: 'valid',
                row: 1_048_575,
                col: 16_383,
                start: xml.indexOf('<c r="XFD1048576"'),
            },
        ]);
        expect(coordinates).toEqual(['1048575:16383']);
    });

    it('reports true UTF-8 byte offsets after non-ASCII text', () => {
        const source = '<worksheet><note>café</note><sheetData>'
            + '<row r="1"><c r="A1"><v>1</v></c></row>'
            + '</sheetData></worksheet>';
        const xml = Buffer.from(source, 'utf8');
        const sheet_data = find_first_element(xml, 'sheetData')!;
        let cell_start = -1;

        scan_rows(xml, sheet_data.inner_start, sheet_data.inner_end, {
            on_reference: (reference) => { cell_start = reference.start; },
        });

        expect(cell_start).toBe(xml.indexOf('<c r="A1"'));
        expect(cell_start).toBeGreaterThan(source.indexOf('<c r="A1"'));
    });
});
