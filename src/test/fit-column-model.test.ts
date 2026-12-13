import { describe, it, expect } from 'vitest';
import {
    canvas_font,
    fit_column_width,
    fit_column_widths,
    measurable_from_rendered,
    MIN_COLUMN_WIDTH,
    COLUMN_PADDING,
    type MeasurableCell,
} from '../webview/fit-column-model';
import type { RenderedCell } from '../data-source/interface';
import { MAX_AUTO_FIT_COLUMN_WIDTH_PX } from '../webview/grid-model';

const cell = (text: string, bold = false, italic = false): MeasurableCell => ({
    text,
    bold,
    italic,
});

// Fake measure: 10px per character, +50px when bold (heavier glyphs), italic
// free. Scaled so realistic strings clear MIN_COLUMN_WIDTH and the max+padding
// path is genuinely exercised without a real canvas.
const fake_measure = (c: MeasurableCell): number =>
    c.text.length * 10 + (c.bold ? 50 : 0);

describe('canvas_font', () => {
    it('emits just size + family for a plain cell', () => {
        expect(canvas_font(false, false, 'Menlo')).toBe('13px Menlo');
    });

    it('prefixes the 600 weight for bold', () => {
        expect(canvas_font(true, false, 'Menlo')).toBe('600 13px Menlo');
    });

    it('prefixes italic for italic', () => {
        expect(canvas_font(false, true, 'Menlo')).toBe('italic 13px Menlo');
    });

    it('combines italic then weight for bold + italic', () => {
        expect(canvas_font(true, true, 'Menlo')).toBe('italic 600 13px Menlo');
    });

    it('honours a custom font size', () => {
        expect(canvas_font(false, false, 'Arial', 11)).toBe('11px Arial');
    });
});

describe('fit_column_width', () => {
    it('returns the minimum width for an empty column', () => {
        expect(fit_column_width([], fake_measure)).toBe(MIN_COLUMN_WIDTH);
    });

    it('takes the widest cell plus padding', () => {
        // "wide-ish text" = 13 chars → 130 + COLUMN_PADDING.
        const out = fit_column_width(
            [cell('short'), cell('wide-ish text'), cell('mid')],
            fake_measure,
        );
        expect(out).toBe(130 + COLUMN_PADDING);
    });

    it('fits multiline cells to their widest visual line', () => {
        const out = fit_column_width(
            [cell('first line\r\nthis line is widest\nlast')],
            fake_measure,
        );
        expect(out).toBe('this line is widest'.length * 10 + COLUMN_PADDING);
    });

    it('fits LF, CRLF, and bare CR breaks to the same width (#202)', () => {
        const expected = fit_column_width(
            [cell('short\nthe widest line here')],
            fake_measure,
        );
        expect(expected).toBe('the widest line here'.length * 10 + COLUMN_PADDING);
        expect(fit_column_width([cell('short\r\nthe widest line here')], fake_measure)).toBe(expected);
        expect(fit_column_width([cell('short\rthe widest line here')], fake_measure)).toBe(expected);
    });

    it('never measures a CR as part of a visual line', () => {
        // Both lines are 9 chars; a CR surviving the split would make the
        // first measure 10 fake characters and inflate the fit.
        const out = fit_column_width(
            [cell('123456789\r\n987654321')],
            fake_measure,
        );
        expect(out).toBe(9 * 10 + COLUMN_PADDING);
    });

    it('measures bold cells at their heavier width', () => {
        // bold "abcd" → 40 + 50 = 90, beats plain "abcdef" → 60.
        const out = fit_column_width(
            [cell('abcdef'), cell('abcd', true)],
            fake_measure,
        );
        expect(out).toBe(90 + COLUMN_PADDING);
    });

    it('never drops below the minimum even for tiny content', () => {
        expect(fit_column_width([cell('x')], fake_measure)).toBe(MIN_COLUMN_WIDTH);
    });

    it('honours custom min and padding', () => {
        expect(fit_column_width([cell('abcde')], fake_measure, 0, 2)).toBe(52);
    });

    it('never exceeds the auto-fit maximum column width', () => {
        expect(fit_column_width([cell('x'.repeat(1000))], fake_measure))
            .toBe(MAX_AUTO_FIT_COLUMN_WIDTH_PX);
    });

    it('normalizes a custom maximum below the minimum', () => {
        expect(fit_column_width([cell('wide')], fake_measure, 40, 16, 20)).toBe(40);
    });

    describe('a column with a line as wide as the column can be', () => {
        // Canvas measureText shapes every character it is given: 2,000
        // sampled rows of 30,000 characters took 274-735 ms per column in
        // Electron's Chromium. Once one whole line fills the column, nothing
        // after it can widen it.
        function counting(measure: (c: MeasurableCell) => number = fake_measure) {
            const measured: string[] = [];
            return {
                measured,
                measure: (c: MeasurableCell) => {
                    measured.push(c.text);
                    return measure(c);
                },
            };
        }

        it('stops measuring once one whole line fills the column', () => {
            const { measured, measure } = counting();
            const long = 'x'.repeat(30_000);
            const cells = [cell('abc'), ...Array.from({ length: 2000 }, () => cell(long))];
            expect(fit_column_width(cells, measure)).toBe(MAX_AUTO_FIT_COLUMN_WIDTH_PX);
            // The line before it, then that one line, whole.
            expect(measured).toEqual(['abc', long]);
        });

        it('stops after a rich cell whose line fills the column', () => {
            const { measured, measure } = counting();
            const long = 'x'.repeat(30_000);
            const rich: MeasurableCell = {
                ...cell('a' + long),
                runs: [{ text: 'a', style: { bold: true } }, { text: long }],
            };
            expect(fit_column_width([rich, cell(long), cell(long)], measure))
                .toBe(MAX_AUTO_FIT_COLUMN_WIDTH_PX);
            expect(measured).toEqual(['a', long]);
        });

        it('stops inside a styled multiline cell once one of its lines fills the column', () => {
            const { measured, measure } = counting();
            const long = 'x'.repeat(30_000);
            // Line 1: 'a' (bold) + long; then three more long lines.
            const rich: MeasurableCell = {
                ...cell(`a${long}\n${long}\n${long}\n${long}`),
                runs: [
                    { text: 'a', style: { bold: true } },
                    { text: `${long}\n${long}` },
                    { text: `\n${long}\n${long}`, style: { italic: true } },
                ],
            };
            expect(fit_column_width([rich], measure)).toBe(MAX_AUTO_FIT_COLUMN_WIDTH_PX);
            // The first line's two segments, and nothing after it.
            expect(measured).toEqual(['a', long]);
        });

        it('fits a long line to its whole width, which a start of it can exceed', () => {
            // A start cut inside an emoji ZWJ sequence draws its pieces as
            // separate glyphs, wider than the joined one (Electron: 786 px for
            // a start, 770 px for the whole line). Modeled: the joined
            // sequence is one 10 px glyph, each piece of it 10 px alone.
            const joined = '\u{1F469}\u200d\u2764\ufe0f\u200d\u{1F469}';
            const shaped = (c: MeasurableCell) => {
                const pieces = c.text.split(joined);
                let width = (pieces.length - 1) * 10;
                for (const piece of pieces) {
                    for (const char of piece) {
                        if (char === 'x') width += 10;
                        else if (/[\u{1F469}\u2764]/u.test(char)) width += 10;
                    }
                }
                return width;
            };
            // 77 x (770 px), zero-width spaces, then the sequence across the
            // 256th code unit: a start there is 790 px, the line 780 px.
            const text = 'x'.repeat(77) + '\u200b'.repeat(175) + joined;
            expect(shaped(cell(text.slice(0, 256)))).toBe(790);
            expect(shaped(cell(text))).toBe(780);
            expect(fit_column_width([cell(text)], shaped)).toBe(780 + COLUMN_PADDING);
        });

        it('measures every line that does not fill the column', () => {
            const narrow = (c: MeasurableCell) => c.text.replace(/\u200b/g, '').length * 10;
            const { measured, measure } = counting(narrow);
            // Zero-width characters first: no start of it reaches the maximum.
            const text = '\u200b'.repeat(29_990) + 'abcdefghij';
            expect(fit_column_width([cell(text), cell('abc')], measure)).toBe(100 + COLUMN_PADDING);
            expect(measured).toEqual([text, 'abc']);
        });
    });
});

describe('fit_column_widths', () => {
    it('fits each column independently across the sampled rows', () => {
        const sample: (MeasurableCell | null)[][] = [
            [cell('a'), cell('longer value')],
            [cell('bb'), cell('x')],
        ];
        const out = fit_column_widths(sample, [0, 1], fake_measure);
        expect(out).toEqual({
            0: MIN_COLUMN_WIDTH, // widest is "bb" (20px) → below min
            1: 'longer value'.length * 10 + COLUMN_PADDING,
        });
    });

    it('skips null cells and still fits the rest of the column', () => {
        const sample: (MeasurableCell | null)[][] = [
            [null, cell('present')],
            [cell('abc'), null],
        ];
        const out = fit_column_widths(sample, [0, 1], fake_measure);
        expect(out[1]).toBe('present'.length * 10 + COLUMN_PADDING);
    });

    it('gives a column with no sampled content the minimum width', () => {
        const sample: (MeasurableCell | null)[][] = [[cell('a'), null]];
        const out = fit_column_widths(sample, [0, 1], fake_measure);
        expect(out[1]).toBe(MIN_COLUMN_WIDTH);
    });

    it('returns an entry for every requested source column', () => {
        const out = fit_column_widths([[cell('a')]], [0, 1, 2], fake_measure);
        expect(Object.keys(out).sort()).toEqual(['0', '1', '2']);
    });

    it('measures visible source columns and returns source-keyed widths', () => {
        const measured: string[] = [];
        const measure = (value: MeasurableCell) => {
            measured.push(value.text);
            return fake_measure(value);
        };
        const out = fit_column_widths(
            [[cell('a'), cell('hidden widest value'), cell('visible c')]],
            [0, 2],
            measure,
        );
        expect(Object.keys(out).sort()).toEqual(['0', '2']);
        expect(measured).toEqual(['a', 'visible c']);
        expect(out[2]).toBe('visible c'.length * 10 + COLUMN_PADDING);
    });

    it('returns no widths when all columns are hidden', () => {
        expect(fit_column_widths([[cell('a')]], [], fake_measure)).toEqual({});
    });

    it('returns capped widths for persistence', () => {
        expect(fit_column_widths([[cell('x'.repeat(1000))]], [0], fake_measure))
            .toEqual({ 0: MAX_AUTO_FIT_COLUMN_WIDTH_PX });
    });
});

describe('measurable_from_rendered', () => {
    const rendered = (over: Partial<RenderedCell>): RenderedCell => ({
        raw: '1000',
        formatted: '$1,000',
        bold: true,
        italic: true,
        ...over,
    });

    it('passes through null', () => {
        expect(measurable_from_rendered(null, true)).toBeNull();
    });

    it('measures the formatted text + styles when formatting is on', () => {
        expect(measurable_from_rendered(rendered({}), true)).toEqual({
            text: '$1,000',
            bold: true,
            italic: true,
        });
    });

    it('measures the raw text and drops styles when formatting is off', () => {
        expect(measurable_from_rendered(rendered({}), false)).toEqual({
            text: '1000',
            bold: false,
            italic: false,
        });
    });

    it('treats a null raw value as empty text', () => {
        expect(
            measurable_from_rendered(rendered({ raw: null }), false),
        ).toEqual({ text: '', bold: false, italic: false });
    });
});

describe('rich-run measurement', () => {
    it('measures each segment with its own style and sums per line', () => {
        // 'ab' plain (20) + 'cd' bold (20 + 50) = 90; padding 16 → 106.
        const width = fit_column_width(
            [{
                text: 'abcd',
                bold: false,
                italic: false,
                runs: [{ text: 'ab' }, { text: 'cd', style: { bold: true } }],
            }],
            fake_measure,
        );
        expect(width).toBe(90 + 16);
    });

    it('takes the widest visual line of a multi-line rich cell', () => {
        // The run styles the whole cell, so both lines are bold.
        // Line 1: 'longer' = 60 + 50 = 110; line 2: 'x' = 10 + 50 = 60.
        const width = fit_column_width(
            [{
                text: 'longer\nx',
                bold: false,
                italic: false,
                runs: [{ text: 'longer\nx', style: { bold: true } }],
            }],
            fake_measure,
        );
        expect(width).toBe(110 + 16);
    });

    it('measurable_from_rendered hands runs over only with formatting on', () => {
        const cell: RenderedCell = {
            raw: 'ab',
            formatted: 'ab',
            bold: false,
            italic: false,
            richText: { runs: [{ text: 'a' }, { text: 'b', style: { bold: true } }] },
        };
        expect(measurable_from_rendered(cell, true)?.runs).toEqual(cell.richText!.runs);
        expect(measurable_from_rendered(cell, false)?.runs).toBeUndefined();
    });
});
