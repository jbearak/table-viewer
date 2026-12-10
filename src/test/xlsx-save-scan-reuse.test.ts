import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const scan_counts = vi.hoisted(() => ({
    worksheetRoots: 0,
    styleSections: 0,
    rowScans: 0,
    formulaWalks: 0,
}));

vi.mock('../ooxml-worksheet-scan', async (import_original) => {
    const original = await import_original<typeof import('../ooxml-worksheet-scan')>();
    return {
        ...original,
        find_first_element_by_local_name: (
            ...args: Parameters<typeof original.find_first_element_by_local_name>
        ) => {
            if (args[1] === 'worksheet') scan_counts.worksheetRoots += 1;
            return original.find_first_element_by_local_name(...args);
        },
        scan_rows: (...args: Parameters<typeof original.scan_rows>) => {
            scan_counts.rowScans += 1;
            return original.scan_rows(...args);
        },
        // A whole-document `<f` walk starts at byte 0, whether it counts
        // formulas or reads grouped-formula tags.
        indexOf_live: (...args: Parameters<typeof original.indexOf_live>) => {
            if (args[1] === '<f' && args[2] === 0) scan_counts.formulaWalks += 1;
            return original.indexOf_live(...args);
        },
        live_tags: (...args: Parameters<typeof original.live_tags>) => {
            if (args[1] === 'f' && args[2] === 0) scan_counts.formulaWalks += 1;
            return original.live_tags(...args);
        },
    };
});

vi.mock('../ooxml-xml', async (import_original) => {
    const original = await import_original<typeof import('../ooxml-xml')>();
    const style_sections = new Set([
        'cellXfs', 'fonts', 'fills', 'borders', 'cellStyleXfs', 'numFmts',
    ]);
    return {
        ...original,
        get_text: (...args: Parameters<typeof original.get_text>) => {
            if (style_sections.has(args[1])) scan_counts.styleSections += 1;
            return original.get_text(...args);
        },
        find_element_section: (...args: Parameters<typeof original.find_element_section>) => {
            if (style_sections.has(args[1])) scan_counts.styleSections += 1;
            return original.find_element_section(...args);
        },
    };
});

import {
    formula_count,
    formula_tag_summary,
    update_formula_cached_values,
} from '../xlsx-cell-write';
import { apply_worksheet_edits } from '../ooxml-surgery/worksheet-edit';
import { OoxmlRefusalError } from '../ooxml-refusal';
import { apply_hyperlink_edits } from '../xlsx-hyperlink-write';
import { capture_xlsx_append_row_format } from '../xlsx-package';

const SPREADSHEET_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

function worksheet(rows: string): Buffer {
    return Buffer.from(`<worksheet xmlns="${SPREADSHEET_NS}"><dimension ref="A1:B2"/>`
        + `<sheetData>${rows}</sheetData></worksheet>`);
}

const FORMULA_ROWS = '<row r="1"><c r="A1"><f>B1*2</f><v>4</v></c><c r="B1"><v>2</v></c></row>'
    + '<row r="2"><c r="A2"><f>A1+1</f><v>5</v></c><c r="B2"><v>7</v></c></row>';

function save(
    worksheet_xml: Uint8Array,
    invalidations: readonly { row: number; column: number }[],
) {
    return apply_worksheet_edits({
        worksheet_xml,
        relationships_xml: null,
        cell_edits: [{ row: 0, col: 1, value: '3' }],
        write_options: {
            datemode: 0,
            is_date_style: () => false,
            formula_result_invalidations: invalidations,
        },
    });
}

describe('OOXML save scan reuse', () => {
    beforeEach(() => {
        scan_counts.worksheetRoots = 0;
        scan_counts.styleSections = 0;
        scan_counts.rowScans = 0;
        scan_counts.formulaWalks = 0;
    });

    it('validates a planned cache rewrite in its measuring scan', () => {
        const out = save(worksheet(FORMULA_ROWS), [{ row: 0, column: 0 }, { row: 1, column: 0 }]);

        const text = Buffer.from(out.worksheet_xml).toString();
        expect(text).toContain('<c r="A1"><f>B1*2</f></c>');
        expect(text).toContain('<c r="A2"><f>A1+1</f></c>');
        // Source: validation with measuring, then writing. Rewritten bytes:
        // validation with the edit's cell capture.
        expect(scan_counts.rowScans).toBe(3);
    });

    it('keeps prototype methods on caller write options', () => {
        class WriteOptions {
            readonly datemode = 0 as const;
            readonly formula_result_invalidations = [];
            is_date_style(): boolean {
                return false;
            }
        }

        const out = apply_worksheet_edits({
            worksheet_xml: worksheet(FORMULA_ROWS),
            relationships_xml: null,
            cell_edits: [{ row: 0, col: 1, value: '2024-01-02' }],
            write_options: new WriteOptions(),
        });

        // HEAD before the fix copied the options and lost `is_date_style`.
        expect(Buffer.from(out.worksheet_xml).toString()).toContain('2024-01-02');
    });

    it('still refuses an implied cell after a planned cache rewrite target', () => {
        const rows = `${FORMULA_ROWS}<row r="3"><c><v>1</v></c></row>`;

        expect(() => save(worksheet(rows), [{ row: 0, column: 0 }]))
            .toThrow(OoxmlRefusalError);
    });

    it('lets a refusal win over a failure preparing the planned rewrite', () => {
        const rows = `${FORMULA_ROWS}<row r="3"><c><v>1</v></c></row>`;
        const write_options = {
            datemode: 0 as const,
            is_date_style: () => false,
            formula_result_invalidations: [{ row: 0, column: 0 }],
            get formula_result_updates(): never {
                throw new Error('updates unavailable');
            },
        };
        const edit = (xml: Uint8Array) => apply_worksheet_edits({
            worksheet_xml: xml,
            relationships_xml: null,
            cell_edits: [{ row: 0, col: 1, value: '3' }],
            write_options,
        });

        expect(() => edit(worksheet(rows))).toThrow(OoxmlRefusalError);
        expect(() => edit(worksheet(FORMULA_ROWS))).toThrow('updates unavailable');
    });

    it('walks a formula-free source for <f> once and skips the output count', () => {
        const out = save(worksheet('<row r="1"><c r="A1"><v>1</v></c></row>'), []);

        expect(out.formula_removed).toBe(false);
        expect(scan_counts.formulaWalks).toBe(1);
    });

    it('shares the source <f> walk between grouped lookup and the formula count', () => {
        const out = apply_worksheet_edits({
            worksheet_xml: worksheet(FORMULA_ROWS),
            relationships_xml: null,
            cell_edits: [{ row: 0, col: 0, value: '5' }],
            write_options: {
                datemode: 0,
                is_date_style: () => false,
                formula_result_invalidations: [],
            },
        });

        expect(out.formula_removed).toBe(true);
        expect(out.calculation_chain_stale).toBe(true);
        // One walk of the source, one of the output.
        expect(scan_counts.formulaWalks).toBe(2);
    });

    const shared_a = { kind: 'shared', start_row: 0, start_col: 0, end_row: 2, end_col: 0 };
    const array_b = { kind: 'array', start_row: 0, start_col: 1, end_row: 1, end_col: 1 };
    const array_c = { kind: 'array', start_row: 0, start_col: 2, end_row: 1, end_col: 2 };
    it.each([
        ['plain formulas', FORMULA_ROWS, []],
        ['commented and CDATA formulas', '<!-- <f t="array" ref="A1:A2">x</f> -->'
            + '<x><![CDATA[<f>1</f>]]></x>', []],
        ['near-miss names and empty formulas', '<fills/><fx/><f/><f></f>', []],
        ['a shared master then an array', '<f t="shared" ref="A1:A3" si="0">1</f>'
            + '<f t="array" ref="B1:B2">2</f>', [shared_a, array_b]],
        ['an unterminated grouped tail', '<f t="shared" ref="A1:A3" si="0">1</f>'
            + '<f t="array" ref="B1:B2"', [shared_a]],
        ['a tag-shaped attribute', '<f t="array" ref="C1:C2" x="<f">1</f>', [array_c]],
    ])('summarizes %s exactly as the separate walks did', (_label, markup, ranges) => {
        const xml = Buffer.from(markup);
        const summary = formula_tag_summary(xml);

        expect(summary.xml).toBe(xml);
        expect(summary.count).toBe(formula_count(xml));
        expect(summary.grouped_ranges).toEqual(ranges);
    });

    it('counts an unterminated tail tag without reading it as a grouped range', () => {
        const summary = formula_tag_summary(Buffer.from(
            '<f t="shared" ref="A1:A3" si="0">1</f><f t="array" ref="B1:B2"',
        ));

        expect(summary.count).toBe(2);
        expect(summary.grouped_ranges).toEqual([{
            kind: 'shared', start_row: 0, start_col: 0, end_row: 2, end_col: 0,
        }]);
    });

    it.each([
        {
            label: 'default namespace',
            xml: `<worksheet xmlns="${SPREADSHEET_NS}"><sheetData><row r="1">`
                + '<c r="A1"><f>1+1</f></c></row></sheetData></worksheet>',
            expected: '<f>1+1</f><v>2</v>',
        },
        {
            label: 'prefixed namespace',
            xml: `<s:worksheet xmlns:s="${SPREADSHEET_NS}"><s:sheetData><s:row r="1">`
                + '<s:c r="A1"><s:f>1+1</s:f></s:c></s:row></s:sheetData></s:worksheet>',
            expected: '<s:f>1+1</s:f><s:v>2</s:v>',
        },
    ])('resolves $label formula markup once across the two rewrite passes', ({ xml, expected }) => {
        const out = update_formula_cached_values(
            Buffer.from(xml),
            [{ row: 0, column: 0 }],
            [{ row: 0, column: 0, value: '2' }],
        );

        expect(out.toString()).toContain(expected);
        expect(scan_counts.worksheetRoots).toBe(1);
    });

    it('reuses prefixed worksheet markup and its hyperlink section', () => {
        const worksheet_noise = '<?vendor keep?>'.repeat(40_000);
        const xml = `<s:worksheet xmlns:s="${SPREADSHEET_NS}">`
            + `<s:sheetData/>${worksheet_noise}<s:hyperlinks>`
            + '<s:hyperlink ref="A1" location="Old!A1"/>'
            + '</s:hyperlinks></s:worksheet>';

        const out = apply_hyperlink_edits(xml, null, [{
            row: 0,
            col: 0,
            link: { kind: 'internal', location: 'New!A1' },
        }]);

        expect(out.sheet_xml).toContain('<s:hyperlink ref="A1" location="New!A1"/>');
        expect(scan_counts.worksheetRoots).toBe(1);
    });

    it('still refuses a malformed worksheet while locating reusable markup', () => {
        const malformed = `<worksheet xmlns="${SPREADSHEET_NS}"><sheetData/>`;

        expect(() => apply_hyperlink_edits(malformed, null, [{
            row: 0,
            col: 0,
            link: { kind: 'internal', location: 'A2' },
        }])).toThrow('Worksheet has no worksheet element');
    });

    it('parses each style fingerprint table once for a maximum-width append capture', () => {
        const format = capture_xlsx_append_row_format(
            readFileSync('src/test/fixtures/formatted.xlsx'),
            0,
            1,
            256,
            undefined,
        );

        expect(format.cellStyleFingerprints).toHaveLength(256);
        // Six fingerprint tables are scanned once. parse_styles performs the
        // three semantic reads used for number and font formatting.
        expect(scan_counts.styleSections).toBe(9);
    });
});
