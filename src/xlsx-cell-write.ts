import { stored_cell_xml } from './xlsx-stored-cell';
import type { StoredCell } from './stored-cell';
import {
    decode_xml,
    get_attr,
    ignorable_ranges as string_ignorable_ranges,
    remove_attr,
    replace_attr_value,
    strip_illegal_xml_chars,
    escape_xstring,
} from './ooxml-xml';
import {
    direct_child_elements,
    find_first_element,
    find_first_element_by_local_name,
    find_tag_end,
    get_tag_attr,
    ignorable_ranges,
    index_of_bytes,
    index_row_elements,
    indexOf_live,
    is_self_closing,
    is_tag_boundary,
    letter_to_index,
    live_tags,
    opening_tag_text,
    scan_cells,
    scan_rows,
    starts_with_bytes,
    too_many_children_message,
    utf8_text,
    xml_character_data,
    type ScanRowsOptions,
    type QualifiedElementSpan,
    type RowElementIndex,
    type Span,
} from './ooxml-worksheet-scan';
import { OoxmlRefusalError, type OoxmlRefusalCode } from './ooxml-refusal';
import { text_styles_equal, type CellTextStyle, type RichTextRun } from './cell-content';
import {
    compile_workbook_formula_graph,
} from './formula-dependencies';
import {
    a1_formula_reference_at,
    is_xlsx_formula_text,
    compile_a1_formula_move_retargeter,
    formula_delimiters_balanced,
    retarget_renamed_structured_formula,
    translate_a1_formula,
    type XlsxFormulaCellMove,
    type StructuredFormulaColumnRename,
} from './xlsx-formula';
import {
    classify_xlsx_cell_value,
    is_text_number_format,
    iso_to_serial,
    xlsx_edit_writes_formula,
    xlsx_runs_require_inline_string,
} from './xlsx-cell-value';
import {
    assert_safe_formula_cells,
    assert_safe_xlsx_cell_text_length,
    assert_safe_xlsx_formula_text,
    assert_safe_xlsx_formula_xml_bytes,
    create_workbook_budget,
    MAX_SHEET_MERGES,
    type WorkbookBudget,
} from './spreadsheet-safety';
import {
    assert_safe_shared_translation,
    charge_shared_formula_expansion,
    shared_formula_expansion,
} from './shared-formula-budget';
import { display_date_to_serial } from './spreadsheet-format';
import { spill_formula, spill_origin, type FormulaCacheDependencies } from './xlsx-formula-cache';
import { TableDependencies } from './xlsx-table-dependencies';
import { collect_group, group_cache_value, owns_cached_followers, type GroupContext } from './xlsx-formula-groups';
import { DefinedNameCollector } from './xlsx-defined-names';
import { collect_formula_dependencies } from './xlsx-formula-dependencies';

export { iso_to_serial } from './xlsx-cell-value';

/**
 * Surgical, `putexcel`-style cell writes into a worksheet's OOXML.
 *
 * The design constraint that shapes this whole file: **we never deserialize the
 * worksheet into a model and re-serialize it.** A round-trip through any object
 * model — ours or a library's — can only preserve the features that model knows
 * about, so every unmodelled feature (conditional formatting, data validation,
 * sparklines, pivot caches, drawing anchors, autofilter state, protection,
 * custom XML) is silently dropped on save. Here, an untouched byte range of the
 * worksheet XML is copied through verbatim, so preservation is a property of the
 * algorithm rather than a checklist we have to keep up to date. Package-level
 * planning may inspect formula structures on other sheets, but it replaces only
 * edited worksheets and worksheets whose formula caches became stale.
 *
 * The unit of an explicit edit is one `<c>` element. For each edited cell we
 * either splice a replacement `<c>` over the existing one, or synthesize a new
 * `<c>` and, if needed, a new `<row>` at the correct sorted position. Formula
 * dependents get one narrower change: their stale cached `<v>` is removed while
 * the formula, style, and surrounding XML stay byte-for-byte intact. Everything
 * between those splices is untouched original text.
 */

/** A single cell edit, in canonical source coordinates (0-based, unprojected). */
export interface XlsxCellEdit {
    readonly row: number;
    readonly col: number;
    /** The raw text the user typed. Empty string clears the cell's value. */
    readonly value: string;
    /** Preserve a shared or array formula's group attributes while changing its source. */
    readonly preserve_formula_group?: boolean;
    /** A Header Row rename keeps the stored formula's spill classification. */
    readonly renamed_spill?: boolean;
    /**
     * Styled runs of `value`, present when the edit carries character-level
     * formatting. Concatenated run text must equal `value`. When every run's
     * style equals the cell's own font style the writer reduces to the plain
     * string form (the runs carry no information beyond the `s=` style, and a
     * plain form keeps number/date/boolean classification working); otherwise
     * the cell is written as a rich inline string.
     */
    readonly runs?: readonly RichTextRun[];
    /**
     * Store `value` as text verbatim, skipping number/date/boolean inference.
     *
     * For a value that was never typed by a user and is already known to be a
     * string. Type inference exists to turn what someone typed into what they
     * meant, and applying it to text the file already held is not a
     * translation but a change: a hyperlink `display` of `1e3` is the string
     * `1e3` to the reader, and inferring it wrote `<v>1e3</v>`, which reads
     * back as the number 1000. Absent (the ordinary case) infers as before.
     */
    readonly force_text?: boolean;
    readonly copiedNumber?: true;
    /** Canonical source cell when this write is the destination of a cut move. */
    readonly movedFrom?: {
        readonly row: number;
        readonly col: number;
        readonly order?: number;
        /**
         * The saved cell whose stored value this cell's value still is: set
         * by the cut, cleared by any later change to the value.
         */
        readonly content?: { readonly row: number; readonly col: number } | null;
        /** The cut moves its origin's formatting (`CsvDirtyEntry.movedFrom.format`). */
        readonly format?: true;
        readonly previous?: readonly {
            readonly sourceRow: number;
            readonly sourceCol: number;
            readonly destinationRow: number;
            readonly destinationCol: number;
            readonly order: number;
            /** That earlier cut moved its source's formatting too. */
            readonly format?: true;
        }[];
    };
    readonly valueEditOrder?: number;
    /**
     * The cut's source cell as the file holds it, written in place of the
     * value: a string item with its runs and phonetic reading, or a picture
     * placed in the cell (`vm`), metadata and all. The destination keeps its
     * own style. Set only by the package writer, from `movedFrom.content`.
     */
    readonly carried?: XlsxCarriedCellContent;
    /**
     * The style index written in place of the cell's own: a cut's origin's,
     * or 0 for a source a cut moved its formatting away from. Set only by the
     * package writer.
     */
    readonly moved_style?: number;
    /**
     * The stored cell to write here exactly, in place of `value`: a Save
     * receipt's record of what the cell held before a Save wrote over it,
     * put back by Undo or Redo (`CsvDirtyEntry.storedValue`). Validated by
     * the host; written with its own type, `<v>`, style and string runs.
     * A formula keeps its cached result unless the save calculated a new one.
     */
    readonly stored?: StoredCell;
    /** Undo of a write into a coordinate with no original cell element. */
    readonly restore_absence?: true;
}

/** A cell's value as the file holds it, for a cut to carry. */
export interface XlsxCarriedCellContent {
    /** The source `<c>` element's qualified name. */
    readonly name: string;
    /** Pre-rendered attributes besides `r` and `s`, from the source cell. */
    readonly attributes: string;
    /** The source `<c>` element's inner XML, from the same worksheet part. */
    readonly inner: string;
}

/** Strings written to the workbook go inline, so the writer never needs the shared string table. */
export interface XlsxWriteOptions {
    /** 0 = 1900 date system, 1 = 1904. Governs date → serial conversion. */
    readonly datemode: 0 | 1;
    /**
     * True when the existing style at this cell renders as a date. The writer
     * consults this to decide whether a date-looking input should become a
     * serial (keeping the cell's date format) or a plain string.
     */
    readonly is_date_style: (xf_index: number, serial: number) => boolean;
    /**
     * The number format code behind an `s=` index, so a date typed the way the
     * cell shows dates (`6/1/23` under `m/d/yy`) is saved as a date. Absent
     * reads as "no format": only ISO dates are recognised.
     */
    readonly number_format_code?: (xf_index: number) => string | undefined;
    /**
     * The four style flags of the cell font behind an `s=` index, as the reader
     * resolves them. Rich edits consult this for the uniform-style reduction
     * above. Absent (legacy callers) reads as "no cell font style", which only
     * forgoes the reduction — rich output stays correct, just less minimal.
     */
    readonly cell_font_style?: (xf_index: number) => CellTextStyle | undefined;
    /**
     * The cell font's non-flag properties (name, size, color, family, scheme…)
     * as raw `<rPr>`-ready inner XML, for the `s=` index. OOXML run properties
     * REPLACE the cell font rather than merging with it, so an `<rPr>` that
     * carried only our four flags would silently reset a Cambria-14 cell's
     * styled runs to the default font. Every emitted `<rPr>` starts from this
     * base. Absent reads as '' — correct for default-font workbooks.
     */
    readonly run_font_base?: (xf_index: number) => string;
    /** Worksheet name used to recognize explicit same-sheet A1 qualifiers. */
    readonly sheet_name?: string;
    /** Workbook-planned formula cells whose cached `<v>` result is stale. */
    readonly formula_result_invalidations?: readonly {
        readonly row: number;
        readonly column: number;
    }[];
    /** Trustworthy numeric results for invalidated or newly edited formulas. */
    readonly formula_result_updates?: readonly {
        readonly row: number;
        readonly column: number;
        readonly value: string;
    }[];
    /** Internal recursion guard after grouped formula follower caches are removed. */
    readonly formula_group_caches_invalidated?: boolean;
    /**
     * Told of each cell element this write replaces or inserts, from the pass
     * that writes it: the element it replaces (`null` where none was) and
     * the one it writes (`''` where it leaves none). For a Save's receipt of
     * what it wrote over, at no cost of another read of the worksheet.
     * `uncovered` when it only removed one, of a cell the file stores twice,
     * and `after` is the element of the file's own that shows then.
     */
    readonly on_cell_written?: (
        row: number, col: number, before: XlsxWrittenCellXml | null, after: string, uncovered?: boolean,
    ) => void;
}

/** A stored `<c>` as written: its qualified name, opening tag and inner XML. */
export interface XlsxWrittenCellXml {
    readonly name: string;
    readonly open: string;
    readonly inner: string;
}

/** Encode text for XML element content, such as a formula's `<f>`. */
export function encode_xml(s: string): string {
    return strip_illegal_xml_chars(
        s
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            // XML parsers normalize literal CRs before the application sees them;
            // a character reference is the only spelling that round-trips.
            .replace(/\r/g, '&#13;'),
    );
}

/** Encode string text for a `<t>` element: ST_Xstring escapes, then XML. */
export function encode_xml_string_text(s: string): string {
    return encode_xml(escape_xstring(s));
}

/** A user-entered XLSX formula. CSV/TSV never call this writer. */
export function is_xlsx_formula_edit(edit: XlsxCellEdit): boolean {
    return xlsx_edit_writes_formula(edit.value, edit.runs, edit.force_text === true);
}

/** Convert a 0-based column index to its letter form (0 → A, 26 → AA). */
export function col_index_to_letter(index: number): string {
    let n = index + 1;
    let out = '';
    while (n > 0) {
        const rem = (n - 1) % 26;
        out = String.fromCharCode(65 + rem) + out;
        n = Math.floor((n - 1) / 26);
    }
    return out;
}

/** The two standardized default namespaces for SpreadsheetML worksheet elements. */
const SPREADSHEETML_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const STRICT_SPREADSHEETML_NS = 'http://purl.oclc.org/ooxml/spreadsheetml/main';

function is_spreadsheetml_namespace(namespace: string): boolean {
    return namespace === SPREADSHEETML_NS || namespace === STRICT_SPREADSHEETML_NS;
}

/**
 * One `<r>` run of a rich inline string.
 *
 * A present `<rPr>` REPLACES the referencing cell's font (OOXML inheritance
 * rule, mirrored by the reader's `resolve_rich_text_runs`), so:
 *  - a run whose style equals the cell font's own flags is written with *no*
 *    `<rPr>` and inherits everything, including name/size/color;
 *  - any other run gets `<rPr>` = the cell font's non-flag properties
 *    (`font_base`, so a Cambria-14 cell's styled runs stay Cambria-14) plus a
 *    tag per flag that is on. Off flags are simply absent — replacement
 *    semantics make absence mean off, which is exactly how
 *    `parse_font_properties` reads it back.
 */
function build_run_xml(
    run: RichTextRun,
    cell_style: CellTextStyle | undefined,
    font_base: string,
    namespace_prefix: string,
): string {
    const q = (name: string): string => `${namespace_prefix}${name}`;
    const text = `<${q('t')} xml:space="preserve">${encode_xml_string_text(run.text)}</${q('t')}>`;
    if (text_styles_equal(run.style, cell_style)) return `<${q('r')}>${text}</${q('r')}>`;
    const base = namespace_prefix === '' ? font_base : font_base.replace(
        /<(\/?)([A-Za-z_][\w.-]*)(?=[\s/>])/g,
        `<$1${namespace_prefix}$2`,
    );
    const props = base
        + (run.style?.bold ? `<${q('b')}/>` : '')
        + (run.style?.italic ? `<${q('i')}/>` : '')
        + (run.style?.strikethrough ? `<${q('strike')}/>` : '')
        + (run.style?.underline ? `<${q('u')}/>` : '');
    return `<${q('r')}><${q('rPr')}>${props}</${q('rPr')}>${text}</${q('r')}>`;
}

/**
 * Refuse typed text longer than Excel's per-cell limit. Text the file already
 * held (`force_text`) or that a cut carries from another cell is left alone:
 * refusing it would block saving a file over text no one typed here.
 */
function assert_typed_cell_text_length(edit: XlsxCellEdit, length: number): void {
    if (edit.force_text || edit.movedFrom !== undefined) return;
    assert_safe_xlsx_cell_text_length(length);
}

/**
 * Build the replacement `<c>` element for one cell.
 *
 * Strings are written as `t="inlineStr"` rather than appended to
 * `xl/sharedStrings.xml`. That keeps the edit local to a single part: touching
 * the SST would mean rewriting it, bumping its `count`/`uniqueCount`, and — since
 * every other sheet's `t="s"` cells index into it — accepting that a mistake
 * there corrupts sheets the user never opened. `inlineStr` is fully standard,
 * Excel writes it itself, and it confines the blast radius of an edit to the one
 * worksheet being saved.
 */
function build_cell_xml(
    row: number,
    col: number,
    edit: XlsxCellEdit,
    xf_index: number | null,
    options: XlsxWriteOptions,
    was_boolean = false,
    was_iso_date = false,
    formula_result?: string,
    namespace_prefix = '',
    current_date_serial?: number,
): string {
    const { value } = edit;
    if (edit.restore_absence && value === '') return '';
    const ref = `${col_index_to_letter(col)}${row + 1}`;
    const q = (name: string): string => `${namespace_prefix}${name}`;
    const style_attr = xf_index !== null && xf_index !== 0 ? ` s="${xf_index}"` : '';
    // A restored formula a cut or a column rename in this save retargeted
    // (`edit.value`) is written as retargeted, as typed, not as recorded.
    if (edit.stored !== undefined && (edit.stored.f === undefined || `=${edit.stored.f}` === value)) {
        let stored = edit.stored;
        if (stored.f !== undefined) {
            const formula = `=${stored.f}`;
            assert_safe_xlsx_formula_text(formula);
            assert_formula_delimiters_balanced(formula, ref);
            // The recorded result is kept only when this save calculated the
            // same number: an input may have changed since it was recorded,
            // and a calculated result is a number, whatever type the recorded
            // one had (`t="b"` with `<v>1</v>` is TRUE, not 1). Otherwise this
            // save's result, or none, as for a typed formula.
            const recorded_number = stored.t === undefined || stored.t === 'n';
            if (!recorded_number || formula_result !== stored.v) stored = { ...stored, t: undefined, v: formula_result };
        }
        return stored_cell_xml(ref, stored, namespace_prefix);
    }
    if (is_xlsx_formula_edit(edit)) {
        assert_safe_xlsx_formula_text(value);
        assert_formula_delimiters_balanced(value, ref);
        const cached = formula_result === undefined
            ? ''
            : `<${q('v')}>${encode_xml(formula_result)}</${q('v')}>`;
        return `<${q('c')} r="${ref}"${style_attr}><${q('f')}>${encode_xml(value.slice(1))}</${q('f')}>${cached}</${q('c')}>`;
    }
    if (edit.carried !== undefined) {
        const { name, attributes, inner } = edit.carried;
        return `<${name} r="${ref}"${style_attr}${attributes}>${inner}</${name}>`;
    }
    // A rich edit whose runs still carry styling beyond the cell's own font is
    // written as a rich inline string — checked ahead of the scalar paths
    // because styled text is text: `**2024-01-15**` must not become a serial.
    // Runs that all match the cell font carry nothing the `s=` style doesn't
    // already say, so they reduce to `value` and fall through to the ordinary
    // classification below (string, number, date, boolean — unchanged).
    if (edit.runs !== undefined && edit.runs.length > 0) {
        const cell_style = options.cell_font_style?.(xf_index ?? 0);
        if (xlsx_runs_require_inline_string(edit.runs, cell_style)) {
            assert_typed_cell_text_length(
                edit,
                edit.runs.reduce((length, run) => length + run.text.length, 0),
            );
            const font_base = options.run_font_base?.(xf_index ?? 0) ?? '';
            const runs = edit.runs
                .map((run) => build_run_xml(run, cell_style, font_base, namespace_prefix))
                .join('');
            return `<${q('c')} r="${ref}"${style_attr} t="inlineStr"><${q('is')}>${runs}</${q('is')}></${q('c')}>`;
        }
    }
    // Text the file already held, not something a user typed: stored as-is,
    // ahead of every inference path below. See `force_text`. An empty value
    // still clears the cell rather than writing an empty string, which is what
    // the classification would have done with it anyway.
    if (edit.force_text && value !== '') {
        return `<${q('c')} r="${ref}"${style_attr} t="inlineStr"><${q('is')}><${q('t')} xml:space="preserve">${encode_xml_string_text(value)}</${q('t')}></${q('is')}></${q('c')}>`;
    }
    const classified = classify_xlsx_cell_value(value, {
        copiedNumber: edit.copiedNumber,
        datemode: options.datemode,
        is_text_format: is_text_number_format(options.number_format_code?.(xf_index ?? 0)),
        is_date_style: (serial) => options.is_date_style(xf_index ?? 0, serial),
        display_date_serial: (text) => {
            const code = options.number_format_code?.(xf_index ?? 0);
            return code === undefined
                ? null
                : display_date_to_serial(text, code, options.datemode, { current_serial: current_date_serial });
        },
        was_boolean,
        was_iso_date,
    });
    switch (classified.kind) {
        case 'empty':
            // Retain a styled-but-valueless `<c>` so clearing a value does not
            // clear the cell's formatting, borders, or fill.
            return `<${q('c')} r="${ref}"${style_attr}/>`;
        case 'number':
            return `<${q('c')} r="${ref}"${style_attr}><${q('v')}>${classified.text}</${q('v')}></${q('c')}>`;
        case 'boolean':
            return `<${q('c')} r="${ref}"${style_attr} t="b"><${q('v')}>${classified.text}</${q('v')}></${q('c')}>`;
        case 'iso-date':
            return `<${q('c')} r="${ref}"${style_attr} t="d"><${q('v')}>${encode_xml(classified.text)}</${q('v')}></${q('c')}>`;
        case 'string':
            assert_typed_cell_text_length(edit, classified.text.length);
            return `<${q('c')} r="${ref}"${style_attr} t="inlineStr"><${q('is')}><${q('t')} xml:space="preserve">${encode_xml_string_text(classified.text)}</${q('t')}></${q('is')}></${q('c')}>`;
    }
}

/**
 * The date an existing cell holds, as a serial, as the reader would show it:
 * a number under a date format, or an ISO date. Undefined when it holds none.
 */
function existing_date_serial(
    xml: Uint8Array,
    cell: Span,
    type: string | null,
    xf_index: number | null,
    options: XlsxWriteOptions,
): number | undefined {
    const v = find_first_element(xml, 'v', cell.inner_start, cell.inner_end);
    if (!v) return undefined;
    const text = decode_xml(Buffer.from(xml.subarray(v.inner_start, v.inner_end)).toString('utf8')).trim();
    if (type === 'd') return iso_to_serial(text, options.datemode) ?? undefined;
    if (type !== null && type !== 'n') return undefined;
    const serial = Number(text);
    return text !== '' && Number.isFinite(serial) && options.is_date_style(xf_index ?? 0, serial)
        ? serial
        : undefined;
}

/**
 * Refuse a formula with an unclosed string, quoted sheet name, bracket or
 * parenthesis. Excel can't load it: it offers to repair the file and drops
 * the formula.
 */
function assert_formula_delimiters_balanced(value: string, ref: string): void {
    if (formula_delimiters_balanced(value.slice(1))) return;
    throw new Error(
        `The formula in ${ref} has an unmatched parenthesis, brace, bracket or quote, so Excel couldn't open the saved file. `
        + 'Fix or clear the formula, then save again.',
    );
}

function build_grouped_formula_cell_xml(
    xml: Uint8Array,
    cell: Span,
    value: string,
    ref: string,
): string {
    assert_safe_xlsx_formula_text(value);
    assert_formula_delimiters_balanced(value, ref);
    const formula = find_first_element(xml, 'f', cell.inner_start, cell.inner_end);
    if (!formula || formula.inner_start === formula.end) {
        throw new Error('Grouped formula cell has no formula source to replace');
    }
    const cached = find_first_element(xml, 'v', cell.inner_start, cell.inner_end);
    const local = xml.subarray(cell.start, cell.end);
    const splices: Splice[] = [{
        start: formula.inner_start - cell.start,
        end: formula.inner_end - cell.start,
        text: encode_xml(value.slice(1)),
    }];
    if (cached) {
        splices.push({
            start: cached.start - cell.start,
            end: cached.end - cell.start,
            text: '',
        });
    }
    return Buffer.from(apply_utf8_splices(local, splices)).toString('utf8');
}

/**
 * The `[start, end)` of the `</name>` closing the element whose opening tag runs
 * to `inner_start`, plus its inner text with comments and processing instructions
 * blanked out. Null if the element is unterminated.
 *
 * Exported for the package layer's element removal, which located its closing tag
 * with a raw `indexOf`. `</Override>` written inside a comment is text, so a
 * comment mentioning one ended the element early: the removal then saw
 * non-whitespace "content", declined to touch it, and the package kept a content
 * type and a relationship naming a part it no longer contains. Whitespace before
 * the `>` is handled for the same reason `scan_cells` handles it.
 *
 * Comments and PIs are blanked because a caller asking "is this element empty?"
 * means empty of *content*, and neither is content — an element holding only a
 * comment is an empty element with a note attached, and removing it takes the note
 * with it. CDATA is left in place: that genuinely is character data.
 */
function string_index_of_live(
    xml: string,
    needle: string,
    from: number,
    ranges: ReadonlyArray<[number, number]>,
): number {
    let pos = from;
    while (true) {
        const at = xml.indexOf(needle, pos);
        if (at === -1) return -1;
        let skip_to: number | undefined;
        for (const [start, end] of ranges) {
            if (at < start) break;
            if (at < end) { skip_to = end; break; }
        }
        if (skip_to === undefined) return at;
        pos = skip_to;
    }
}

function string_end_tag_after(
    xml: string,
    name: string,
    from: number,
    ranges: ReadonlyArray<[number, number]>,
): [number, number] | null {
    let pos = from;
    while (true) {
        const at = string_index_of_live(xml, `</${name}`, pos, ranges);
        if (at === -1) return null;
        const after = at + name.length + 2;
        if (xml[after] === '>') return [at, after + 1];
        const gt = xml.indexOf('>', after);
        if (gt !== -1 && after < gt && !/\S/.test(xml.slice(after, gt))) return [at, gt + 1];
        pos = at + 1;
    }
}

export function element_close(
    xml: string,
    name: string,
    inner_start: number,
): { inner: string; end: number } | null {
    const ranges = string_ignorable_ranges(xml, 0, xml.length);
    const end_tag = string_end_tag_after(xml, name, inner_start, ranges);
    if (end_tag === null) return null;
    let inner = xml.slice(inner_start, end_tag[0]);
    for (const [start, end] of ranges) {
        if (end <= inner_start || start >= end_tag[0]) continue;
        if (xml.startsWith('<![CDATA[', start)) continue;
        const from = Math.max(start, inner_start) - inner_start;
        const to = Math.min(end, end_tag[0]) - inner_start;
        inner = inner.slice(0, from) + ' '.repeat(to - from) + inner.slice(to);
    }
    return { inner, end: end_tag[1] };
}

/** Formula kinds whose `<f>` can govern cells other than its own. */
type GroupedFormulaKind = 'shared' | 'array' | 'dataTable';

function is_grouped_formula_kind(value: string | null): value is GroupedFormulaKind {
    return value === 'shared' || value === 'array' || value === 'dataTable';
}

/** A grouped formula's `ref` range, half-inclusive of nothing — both corners count. */
export interface GroupedRange {
    readonly kind: GroupedFormulaKind;
    readonly start_row: number;
    readonly start_col: number;
    readonly end_row: number;
    readonly end_col: number;
}

/**
 * Column letters in either case: Excel reads `a1:b2` as `A1:B2`, so a
 * lowercase merge or array range still hides its followers. Callers pass
 * the letters through `upper_letters` before `letter_to_index`.
 */
const CELL_RANGE_RE = /^([A-Za-z]+)(\d+)(?::([A-Za-z]+)(\d+))?$/;

function upper_letters(letters: string): string {
    return letters.toUpperCase();
}

/**
 * The `ref` range of every shared formula, array formula, and data table.
 *
 * An array formula writes one `<f t="array" ref="A1:B2">` on its top-left cell;
 * the other cells in that range hold a value and no `<f>` at all. So the
 * per-cell check below cannot see them, and an edit to one would drop a member
 * of the group without ever meeting a formula. Shared followers do carry an
 * `<f>`, but the range check also catches sparse or missing follower cells.
 * A normal formula can override one shared follower without changing the other
 * members. Literal replacement remains refused here: this writer only detaches
 * a shared follower when the edit is unambiguously another formula.
 *
 * Kept as bounds rather than expanded into a set of coordinates: a `ref` is
 * whatever the writing application put there, and a whole-column or
 * whole-sheet range (`A1:XFD1048576`) is legal and not rare. Materializing that
 * is billions of entries for a workbook we may not even be editing near.
 */
function grouped_formula_ranges(xml: Uint8Array): GroupedRange[] {
    return formula_tag_summary(xml).grouped_ranges;
}

/** Both answers one live `<f` walk gives for exactly these bytes. */
export interface FormulaTagSummary {
    /** Identity of the bytes summarized; reuse only for this same array. */
    readonly xml: Uint8Array;
    /** What `formula_count(xml)` returns. */
    readonly count: number;
    readonly grouped_ranges: GroupedRange[];
}

/**
 * Count formulas and collect grouped-formula ranges in one pass over `xml`.
 *
 * The two answers keep their own rules. The count takes every live `<f` at a
 * tag boundary, exactly as `formula_count` does. Ranges come only from the tags
 * `live_tags` would yield: it resumes after each tag's `>` and stops at the
 * first unterminated `<f`, so a malformed tail adds to the count but not to
 * the ranges.
 */
export function formula_tag_summary(xml: Uint8Array): FormulaTagSummary {
    const ranges: GroupedRange[] = [];
    // Same reason `scan_rows` skips these: a commented-out array formula is text,
    // and treating it as a live range refuses an edit to a cell that is not in one.
    const ignorable = ignorable_ranges(xml, 0, xml.length);
    let count = 0;
    let pos = 0;
    let next_tag_from = 0;
    let tags_ended = false;
    while (true) {
        const at = indexOf_live(xml, '<f', pos, ignorable);
        if (at === -1) break;
        pos = at + 2;
        if (!is_tag_boundary(xml[at + 2])) continue;
        count += 1;
        if (tags_ended || at < next_tag_from) continue;
        const tag_end = find_tag_end(xml, at, xml.length);
        if (tag_end === -1 || tag_end >= xml.length) {
            tags_ended = true;
            continue;
        }
        next_tag_from = tag_end + 1;
        const kind = get_tag_attr(xml, at, tag_end + 1, 't');
        if (!is_grouped_formula_kind(kind)) continue;
        const ref = get_tag_attr(xml, at, tag_end + 1, 'ref')?.match(CELL_RANGE_RE);
        if (!ref) continue;
        const start_col = letter_to_index(upper_letters(ref[1]));
        const start_row = Number(ref[2]) - 1;
        ranges.push({
            kind,
            start_row,
            start_col,
            end_col: ref[3] !== undefined ? letter_to_index(upper_letters(ref[3])) : start_col,
            end_row: ref[4] !== undefined ? Number(ref[4]) - 1 : start_row,
        });
    }
    return { xml, count, grouped_ranges: ranges };
}

const GROUPED_RANGE_ROW_BASE = 1_048_576;
const GROUPED_RANGE_LAST_COLUMN = 16_383;

interface GroupedRangeBucket {
    readonly records: number[];
    prefixMaxEnd?: Uint32Array;
}

/** Compact two-dimensional point index for selected grouped-formula ranges. */
class GroupedFormulaRangeIndex {
    private readonly buckets = new Map<number, GroupedRangeBucket>();
    private readonly coveredColumns = new Uint8Array(GROUPED_RANGE_LAST_COLUMN + 1);

    constructor(ranges: readonly GroupedRange[]) {
        const column_deltas = new Int32Array(GROUPED_RANGE_LAST_COLUMN + 2);
        for (const range of ranges) {
            const first_row = Math.max(0, range.start_row);
            const last_row = Math.min(GROUPED_RANGE_ROW_BASE - 1, range.end_row);
            if (first_row > last_row) continue;
            const first_column = Math.max(0, range.start_col);
            const last_column = Math.min(GROUPED_RANGE_LAST_COLUMN, range.end_col);
            if (first_column > last_column) continue;
            column_deltas[first_column] += 1;
            column_deltas[last_column + 1] -= 1;
            this.add_columns(
                1,
                0,
                GROUPED_RANGE_LAST_COLUMN,
                first_column,
                last_column,
                first_row,
                last_row,
            );
        }
        let column_coverage = 0;
        for (let column = 0; column < this.coveredColumns.length; column += 1) {
            column_coverage += column_deltas[column];
            if (column_coverage > 0) this.coveredColumns[column] = 1;
        }
        for (const bucket of this.buckets.values()) {
            bucket.records.sort((left, right) => left - right);
            const prefix = new Uint32Array(bucket.records.length);
            let max_end = 0;
            for (let index = 0; index < bucket.records.length; index += 1) {
                max_end = Math.max(
                    max_end,
                    bucket.records[index] % GROUPED_RANGE_ROW_BASE,
                );
                prefix[index] = max_end;
            }
            bucket.prefixMaxEnd = prefix;
        }
    }

    private add_columns(
        node: number,
        first: number,
        last: number,
        wanted_first: number,
        wanted_last: number,
        first_row: number,
        last_row: number,
    ): void {
        if (wanted_first > wanted_last || wanted_first > last || wanted_last < first) return;
        if (wanted_first <= first && last <= wanted_last) {
            const bucket = this.buckets.get(node) ?? { records: [] };
            bucket.records.push(first_row * GROUPED_RANGE_ROW_BASE + last_row);
            this.buckets.set(node, bucket);
            return;
        }
        const middle = (first + last) >>> 1;
        this.add_columns(
            node * 2,
            first,
            middle,
            wanted_first,
            wanted_last,
            first_row,
            last_row,
        );
        this.add_columns(
            node * 2 + 1,
            middle + 1,
            last,
            wanted_first,
            wanted_last,
            first_row,
            last_row,
        );
    }

    private bucket_has(bucket: GroupedRangeBucket | undefined, row: number): boolean {
        if (!bucket || bucket.records.length === 0) return false;
        const wanted = row * GROUPED_RANGE_ROW_BASE + GROUPED_RANGE_ROW_BASE - 1;
        let low = 0;
        let high = bucket.records.length;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (bucket.records[middle] <= wanted) low = middle + 1;
            else high = middle;
        }
        return low > 0 && bucket.prefixMaxEnd![low - 1] >= row;
    }

    has(row: number, column: number): boolean {
        if (this.coveredColumns[column] !== 1) return false;
        let node = 1;
        let first = 0;
        let last = GROUPED_RANGE_LAST_COLUMN;
        while (true) {
            if (this.bucket_has(this.buckets.get(node), row)) return true;
            if (first === last) return false;
            const middle = (first + last) >>> 1;
            if (column <= middle) {
                node *= 2;
                last = middle;
            } else {
                node = node * 2 + 1;
                first = middle + 1;
            }
        }
    }
}

/** Kind-preserving point lookup for edit refusal without ranges × edits scans. */
class GroupedFormulaKindIndex {
    private readonly shared: GroupedFormulaRangeIndex | undefined;
    private readonly array: GroupedFormulaRangeIndex | undefined;
    private readonly dataTable: GroupedFormulaRangeIndex | undefined;

    constructor(ranges: readonly GroupedRange[]) {
        const shared: GroupedRange[] = [];
        const array: GroupedRange[] = [];
        const data_table: GroupedRange[] = [];
        for (const range of ranges) {
            if (range.kind === 'shared') shared.push(range);
            else if (range.kind === 'array') array.push(range);
            else data_table.push(range);
        }
        this.shared = shared.length > 0 ? new GroupedFormulaRangeIndex(shared) : undefined;
        this.array = array.length > 0 ? new GroupedFormulaRangeIndex(array) : undefined;
        this.dataTable = data_table.length > 0
            ? new GroupedFormulaRangeIndex(data_table)
            : undefined;
    }

    kindAt(row: number, column: number): GroupedFormulaKind | null {
        // Non-detachable groups win for malformed overlapping ranges.
        if (this.array?.has(row, column)) return 'array';
        if (this.dataTable?.has(row, column)) return 'dataTable';
        return this.shared?.has(row, column) ? 'shared' : null;
    }
}

/**
 * Why an edit inside a formula group that cannot be changed locally is refused.
 *
 * A shared master defines the formula its followers reference by `si`; array
 * formulas and data tables govern every cell in their `ref`. Dropping one of
 * those definitions leaves cells that silently stop calculating, or a workbook
 * Excel offers to repair.
 */
function grouped_formula_error(row: number, col: number, kind: GroupedFormulaKind): Error {
    const described = kind === 'array'
        ? 'an array formula'
        : kind === 'dataTable' ? 'a data table' : 'a shared formula';
    return new Error(
        `Cannot edit ${cell_reference(row, col)}: this cell is calculated by ${described}. `
        + "Edit the formula's input cells instead, or replace the formula in Excel first.",
    );
}

/**
 * The group kind when the cell's own `<f>` belongs to a multi-cell group.
 *
 * Shared masters and followers both count. A follower can safely override its
 * master with a normal formula; editing the master itself would change or orphan
 * every follower, so it remains a grouped edit that this writer refuses.
 */
interface GroupedCellFormula {
    readonly kind: GroupedFormulaKind;
    readonly shared_master: boolean;
}

function grouped_formula_kind(
    xml: Uint8Array,
    from: number,
    to: number,
): GroupedCellFormula | null {
    // Only the cell's *live* `<f>`: an array formula quoted in a comment inside an
    // ordinary cell refused a literal edit that was never part of a group.
    const ignorable = ignorable_ranges(xml, from, to);
    for (const tag of live_tags(xml, 'f', from, to, ignorable)) {
        const kind = get_tag_attr(xml, tag.start, tag.end, 't');
        return is_grouped_formula_kind(kind)
            ? {
                kind,
                shared_master: kind === 'shared'
                    && get_tag_attr(xml, tag.start, tag.end, 'ref') !== null,
            }
            : null;
    }
    return null;
}

/**
 * The merge ranges the *reader* believes in, read the way it reads them.
 *
 * `parse_xlsx` takes the first `<mergeCells>` section by raw `indexOf`, walks its
 * `<mergeCell ref>` children, and accepts only a two-corner `A1:B2` spelling.
 * Then it hides every cell in a range except the top-left one: `cell_at` returns
 * null for the followers, so the grid shows the anchor's value spanning them and
 * nothing the user can type reaches a follower coordinate.
 *
 * That makes a follower unwritable rather than merely awkward. An edit to one
 * inserted a perfectly valid `<c r="B1">` that no reader on either side would
 * ever show: the save reported success, the reload showed the anchor unchanged,
 * and Excel treats a value under a merged follower as discardable. So a follower
 * is refused, like the grouped-formula ranges above — deliberately mirroring the
 * reader's own parsing, comment-blindness and all, so both sides agree on which
 * coordinates are covered.
 */
function merged_follower_ranges(xml: Uint8Array): GroupedRange[] {
    // Located exactly as `get_text` does it: the first raw `<mergeCells`, closed at
    // the first *literal* `</mergeCells>`. Not `[^>]*` for the opening tag — a legal
    // `<mergeCell note="x > y" ref="A1:C1"/>` cut the match short, so a merge the
    // reader honours went unseen and an edit to a hidden follower was allowed
    // through. And not `</mergeCells\s*>` for the close — the reader does not accept
    // that spelling, so it saw no merges at all while the writer refused a cell the
    // grid was displaying normally.
    let open = index_of_bytes(xml, '<mergeCells');
    while (open !== -1 && xml[open + '<mergeCells'.length] !== 0x3e
        && !is_tag_boundary(xml[open + '<mergeCells'.length])) {
        open = index_of_bytes(xml, '<mergeCells', open + 1);
    }
    if (open === -1) return [];
    const tag_end = find_tag_end(xml, open);
    if (tag_end === -1) return [];
    const close = index_of_bytes(xml, '</mergeCells>', tag_end);
    if (close === -1) return [];
    const ranges: GroupedRange[] = [];
    // Walked tag by tag with the same quote-aware `find_tag_end` the reader uses,
    // rather than matched with one regex: `[^>]*` ends the tag at a `>` inside an
    // attribute value, and the reader does not. Comments are deliberately *not*
    // skipped here — `iter_elements` does not skip them either, so a commented-out
    // `<mergeCell>` hides cells for the reader and must for the writer too.
    let pos = tag_end + 1;
    let count = 0;
    while (pos < close) {
        const at = index_of_bytes(xml, '<mergeCell', pos);
        if (at === -1 || at >= close) break;
        if (!is_tag_boundary(xml[at + '<mergeCell'.length])) { pos = at + 1; continue; }
        const cell_end = find_tag_end(xml, at);
        if (cell_end === -1 || cell_end >= close) break;
        // The reader refuses a sheet past this many merges; a save must not
        // be the one path that walks them all.
        if (++count > MAX_SHEET_MERGES) throw new Error(too_many_children_message('mergeCell', MAX_SHEET_MERGES));
        const m = get_tag_attr(xml, at, cell_end + 1, 'ref')?.match(CELL_RANGE_RE);
        pos = cell_end + 1;
        if (!m || m[3] === undefined || m[4] === undefined) continue;
        const start_row = Number(m[2]) - 1;
        const end_row = Number(m[4]) - 1;
        const start_col = letter_to_index(upper_letters(m[1]));
        const end_col = letter_to_index(upper_letters(m[3]));
        // An inverted range hides nothing, because the reader drops it outright
        // rather than normalizing the corners. Refusing on one would refuse an edit
        // the grid was perfectly willing to accept.
        if (start_row > end_row || start_col > end_col) continue;
        ranges.push({
            kind: 'array',
            start_col,
            start_row,
            end_col,
            end_row,
        });
    }
    return ranges;
}

/** Index merge coverage with each top-left anchor removed. */
function merged_follower_index(
    ranges: readonly GroupedRange[],
): GroupedFormulaRangeIndex | undefined {
    const followers: GroupedRange[] = [];
    for (const range of ranges) {
        if (range.start_col < range.end_col) {
            followers.push({
                ...range,
                start_col: range.start_col + 1,
                end_row: range.start_row,
            });
        }
        if (range.start_row < range.end_row) {
            followers.push({
                ...range,
                start_row: range.start_row + 1,
            });
        }
    }
    return followers.length > 0 ? new GroupedFormulaRangeIndex(followers) : undefined;
}

/** `A1`-style reference for a message a user will read. */
function cell_reference(row: number, col: number): string {
    return `${col_index_to_letter(col)}${row + 1}`;
}

/**
 * The cell's style index, read exactly as `parse_xlsx` reads it.
 *
 * The reader does `parseInt(s, 10)`, which takes a leading `+` — and `+3` is
 * legal for the `unsignedInt` this attribute is typed as, so a generator may
 * legitimately emit it. A digits-only match here made the same cell style 3 to
 * the reader and unstyled to the writer, and the two disagreeing about a style is
 * the whole bug class: the reader showed C1 as a date, the writer saw no style,
 * so a retyped `2024-01-15` was stored as an inline string and the cell stopped
 * being a date to every formula and filter downstream — while looking unchanged.
 *
 * So this matches `parseInt`'s grammar rather than a stricter one. Being more
 * nearly correct about XML than the reader is not the goal; agreeing with the
 * side that renders the result is.
 */
function existing_style(open_tag: string): number | null {
    const value = get_attr(open_tag, 's');
    if (value === null) return null;
    const parsed = parseInt(value, 10);
    // `parseInt` yields a negative for `s="-1"`; no such style exists, and the
    // reader's own `get_style` falls back for an out-of-range index.
    return parsed >= 0 ? parsed : null;
}

/**
 * Did applying edits drop a formula?
 *
 * Counted rather than tracked through `apply_cell_edits`, which stays a pure
 * string→string function. `<f>` is the only element in a worksheet part whose
 * name is exactly `f`, so a boundary-anchored count is exact; the tag-boundary
 * test is what keeps `<filters>` and friends out of it.
 *
 * Comments and CDATA are skipped for the same reason the scanners skip them: the
 * count only exists to answer "did an edit drop a formula", and formula-shaped
 * text in a comment is a constant on both sides — except that an edit *near* it
 * can move it in or out of the counted range, which read as a dropped formula and
 * deleted `xl/calcChain.xml` from a workbook that never lost one.
 */
export function formula_count(source: Uint8Array | string): number {
    const xml = typeof source === 'string' ? Buffer.from(source, 'utf8') : source;
    const ignorable = ignorable_ranges(xml, 0, xml.length);
    let count = 0;
    let pos = 0;
    while (true) {
        const at = indexOf_live(xml, '<f', pos, ignorable);
        if (at === -1) return count;
        if (is_tag_boundary(xml[at + 2])) count += 1;
        pos = at + 2;
    }
}

/**
 * Collapse repeated edits to one cell, last write winning.
 *
 * Nothing upstream promises a caller cannot name the same cell twice, and every
 * stage below assumes it is unique: the grouped-formula check would report the
 * first, the dimension would widen for both, and — the corruption case — a cell
 * that does not exist yet gets *two* `<c r="A1">` elements spliced into the same
 * row, which Excel rejects. Doing it once here keeps that assumption true for
 * all of them rather than defending it stage by stage.
 *
 * Last wins because these arrive in the order the user made them, and an edit
 * made later is the one they meant.
 */
function canonical_edits(edits: readonly XlsxCellEdit[]): readonly XlsxCellEdit[] {
    const by_cell = new Map<string, XlsxCellEdit>();
    for (const e of edits) by_cell.set(`${e.row}:${e.col}`, e);
    return by_cell.size === edits.length ? edits : [...by_cell.values()];
}

interface RefusalCandidate {
    readonly start: number;
    readonly rank: number;
    readonly code: OoxmlRefusalCode;
    readonly coordinate?: string;
}

function earlier_refusal(
    current: RefusalCandidate | undefined,
    candidate: RefusalCandidate,
): RefusalCandidate {
    return current === undefined
        || candidate.start < current.start
        || (candidate.start === current.start && candidate.rank < current.rank)
        ? candidate
        : current;
}

interface NamespaceBinding {
    readonly prefix: string;
    readonly namespace: string;
}

interface NamespaceDeclarations {
    readonly default_namespace?: string;
    readonly bindings: readonly NamespaceBinding[];
    /** A default declaration was present but not a quoted value we can resolve. */
    readonly unreadable_default_namespace: boolean;
}

/** Namespace declarations on one opening tag, decoded and in lexical order. */
function namespace_declarations(tag: string): NamespaceDeclarations {
    const bindings: NamespaceBinding[] = [];
    let default_namespace: string | undefined;
    let unreadable_default_namespace = false;
    let i = 1;

    // Skip the element QName.
    while (i < tag.length && !/[\s/>]/.test(tag[i])) i++;
    while (i < tag.length) {
        while (i < tag.length && /[\s]/.test(tag[i])) i++;
        if (i >= tag.length || tag[i] === '/' || tag[i] === '>') break;

        const name_start = i;
        while (i < tag.length && !/[\s=/>]/.test(tag[i])) i++;
        const name = tag.slice(name_start, i);
        while (i < tag.length && /[\s]/.test(tag[i])) i++;
        if (tag[i] !== '=') {
            while (i < tag.length && !/[\s>]/.test(tag[i])) i++;
            continue;
        }
        i++;
        while (i < tag.length && /[\s]/.test(tag[i])) i++;
        const quote = tag[i];
        if (quote !== '"' && quote !== "'") {
            if (name === 'xmlns') unreadable_default_namespace = true;
            while (i < tag.length && !/[\s>]/.test(tag[i])) i++;
            continue;
        }
        const value_start = ++i;
        const value_end = tag.indexOf(quote, value_start);
        if (value_end === -1) {
            if (name === 'xmlns') unreadable_default_namespace = true;
            break;
        }
        const value = decode_xml(tag.slice(value_start, value_end));
        if (name === 'xmlns') default_namespace = value;
        else if (name.startsWith('xmlns:') && name.length > 'xmlns:'.length) {
            bindings.push({ prefix: name.slice('xmlns:'.length), namespace: value });
        }
        i = value_end + 1;
    }
    return {
        default_namespace,
        bindings,
        unreadable_default_namespace: default_namespace === undefined && unreadable_default_namespace,
    };
}

interface NamespaceFrame {
    readonly qname: string;
    readonly default_namespace: string;
    readonly bindings: readonly NamespaceBinding[];
    readonly worksheet_document: boolean;
    readonly inside_sheet_data: boolean;
    /** Start of the nearest enclosing (or this) worksheet-child
     *  `mc:AlternateContent`, inherited so finding it is not a stack walk. */
    readonly alternate_start: number | undefined;
}

/**
 * `prefix`'s namespace: the element's own declarations first, then `scopes`,
 * each prefix's in-scope bindings innermost last. Kept per prefix rather than
 * found by walking the element stack, which is quadratic in nesting depth.
 */
function resolve_prefix(
    scopes: ReadonlyMap<string, readonly string[]>,
    own: readonly NamespaceBinding[],
    prefix: string,
): string {
    for (let i = own.length - 1; i >= 0; i--) {
        if (own[i].prefix === prefix) return own[i].namespace;
    }
    const bound = scopes.get(prefix);
    if (bound !== undefined && bound.length > 0) return bound[bound.length - 1];
    return prefix === 'xml' ? 'http://www.w3.org/XML/1998/namespace' : '';
}

const MARKUP_COMPATIBILITY_NS
    = 'http://schemas.openxmlformats.org/markup-compatibility/2006';

interface WorksheetStructure {
    readonly sheet_data: Span | null;
    readonly dimension: { readonly name: string; readonly element: Span } | null;
    /** Earliest structural refusal when an authoritative sheetData exists. */
    readonly refusal?: RefusalCandidate;
    /** Earliest explanatory refusal when no authoritative sheetData exists. */
    readonly missing_sheet_data_refusal?: RefusalCandidate;
}

/** Where one comment, CDATA section, or processing instruction ends. */
function quoted_markup_end(xml: Uint8Array, start: number): number | undefined {
    let close: number;
    let width: number;
    if (starts_with_bytes(xml, '<!--', start)) {
        close = index_of_bytes(xml, '-->', start + 4);
        width = 3;
    } else if (starts_with_bytes(xml, '<![CDATA[', start)) {
        close = index_of_bytes(xml, ']]>', start + 9);
        width = 3;
    } else if (starts_with_bytes(xml, '<?', start)) {
        close = index_of_bytes(xml, '?>', start + 2);
        width = 2;
    } else {
        return undefined;
    }
    return close === -1 ? xml.length : close + width;
}

/** Could any element inside this sheetData alter a refusal decision? */
export function needs_namespace_body_scan(xml: Uint8Array, from: number, to: number): boolean {
    const declaration = index_of_bytes(xml, 'xmlns', from);
    if (declaration !== -1 && declaration < to) return true;
    // Exact MC elements either carry/use a namespace declaration or have a
    // prefixed QName. Search the much rarer colon and prove it belongs to the
    // opening QName, rather than walking every `<row>` and `<c>` in JavaScript.
    // If two colons belong to the same token, the first already tested
    // its opener. Never revisit the bytes before the preceding colon.
    let colon = index_of_bytes(xml, ':', from, to);
    while (colon !== -1) {
        let start = colon - 1;
        while (start >= from) {
            const code = xml[start];
            if (code === 0x3c || code === 0x3e || is_tag_boundary(code) || code === 0x3d) break;
            start--;
        }
        if (xml[start] === 0x3c) {
            const first = xml[start + 1];
            if (first !== 0x21 && first !== 0x3f && first !== 0x2f) return true;
        }
        from = colon + 1;
        colon = index_of_bytes(xml, ':', from, to);
    }
    return false;
}

/**
 * Locate the worksheet document element and its direct `sheetData` child while
 * resolving namespace declarations with an O(depth) SAX-style stack.
 *
 * This walk exists only for writer safety decisions. Frames are discarded at
 * each end tag; no worksheet-sized element tree or namespace map is retained.
 * Ordinary worksheets with no namespace declarations or prefixed elements in
 * `sheetData` take a native-search fast path and do not pay for a second per-cell
 * token walk. Every retained position is a UTF-8 byte offset.
 */
function scan_worksheet_structure(xml: Uint8Array): WorksheetStructure {
    const stack: NamespaceFrame[] = [];
    const scopes = new Map<string, string[]>();
    let pos = 0;
    let saw_document_element = false;
    let saw_sheet_data = false;
    let worksheet_namespace = SPREADSHEETML_NS;
    let sheet_data: Span | null = null;
    let dimension: WorksheetStructure['dimension'] = null;
    let refusal: RefusalCandidate | undefined;
    let missing_sheet_data_refusal: RefusalCandidate | undefined;

    const consider = (
        target: 'both' | 'sheet-data' | 'missing-sheet-data',
        start: number,
        rank: number,
        code: OoxmlRefusalCode,
    ): void => {
        const candidate = { start, rank, code };
        if (target !== 'missing-sheet-data') refusal = earlier_refusal(refusal, candidate);
        if (target !== 'sheet-data') {
            missing_sheet_data_refusal = earlier_refusal(missing_sheet_data_refusal, candidate);
        }
    };

    while (pos < xml.length) {
        const start = index_of_bytes(xml, '<', pos);
        if (start === -1 || (sheet_data !== null && start >= sheet_data.inner_end)) break;
        const quoted_end = quoted_markup_end(xml, start);
        if (quoted_end !== undefined) { pos = quoted_end; continue; }

        // Other declarations are not elements and therefore do not establish the
        // document element or contribute to element depth.
        if (starts_with_bytes(xml, '<!', start)) {
            const end = find_tag_end(xml, start);
            if (end === -1) break;
            pos = end + 1;
            continue;
        }

        const tag_end = find_tag_end(xml, start);
        if (tag_end === -1) break;
        const closing = starts_with_bytes(xml, '</', start);
        if (closing) {
            let name_end = start + 2;
            while (name_end < tag_end && !is_tag_boundary(xml[name_end])) name_end++;
            const closing_qname = utf8_text(xml, start + 2, name_end);
            const frame = stack[stack.length - 1];
            // A mismatched close means this is not a complete worksheet structure.
            // Stop rather than deriving writable spans from malformed nesting.
            if (frame === undefined || frame.qname !== closing_qname) break;
            stack.pop();
            for (const binding of frame.bindings) {
                const bound = scopes.get(binding.prefix);
                bound?.pop();
                if (bound?.length === 0) scopes.delete(binding.prefix);
            }
            pos = tag_end + 1;
            continue;
        }

        const open_tag = utf8_text(xml, start, tag_end + 1);
        let name_end = 1;
        while (name_end < open_tag.length && !/[\s/>]/.test(open_tag[name_end])) name_end++;
        const qname = open_tag.slice(1, name_end);
        const colon = qname.indexOf(':');
        const prefix = colon === -1 ? undefined : qname.slice(0, colon);
        const local_name = colon === -1 ? qname : qname.slice(colon + 1);
        const declarations = namespace_declarations(open_tag);
        const parent = stack[stack.length - 1];
        const worksheet_document = !saw_document_element && local_name === 'worksheet';
        const implicit_worksheet_namespace = worksheet_document
            && prefix === undefined
            && declarations.default_namespace === undefined;
        const default_namespace = declarations.default_namespace
            ?? parent?.default_namespace
            ?? (implicit_worksheet_namespace ? SPREADSHEETML_NS : '');
        const namespace = prefix === undefined
            ? default_namespace
            : resolve_prefix(scopes, declarations.bindings, prefix);
        const direct_worksheet_child = parent?.worksheet_document === true;
        const authoritative_sheet_data = !saw_sheet_data
            && direct_worksheet_child
            && local_name === 'sheetData'
            // A bound SpreadsheetML prefix is semantically identical to the
            // default namespace. A foreign prefixed lookalike is an extension,
            // while an unprefixed foreign body remains an authoritative refusal.
            && (prefix === undefined || is_spreadsheetml_namespace(namespace));
        const inside_sheet_data = authoritative_sheet_data
            || parent?.inside_sheet_data === true;
        const exact_alternate_content = local_name === 'AlternateContent'
            && namespace === MARKUP_COMPATIBILITY_NS;
        const missing_sheet_data_alternate = direct_worksheet_child
            && exact_alternate_content;
        const alternate_start = missing_sheet_data_alternate ? start : parent?.alternate_start;

        if (
            dimension === null
            && direct_worksheet_child
            && local_name === 'dimension'
            && namespace === worksheet_namespace
        ) {
            dimension = {
                name: qname,
                element: {
                    start,
                    end: tag_end + 1,
                    inner_start: tag_end + 1,
                    inner_end: tag_end + 1,
                },
            };
        }

        if (!saw_document_element) {
            saw_document_element = true;
            if (worksheet_document) {
                worksheet_namespace = namespace;
                if (prefix !== undefined && namespace === '') {
                    consider('both', start, 0, 'namespace-prefixed-worksheet-element');
                }
                if (
                    !is_spreadsheetml_namespace(namespace)
                    || declarations.unreadable_default_namespace
                ) {
                    consider('both', start, 1, 'foreign-worksheet-namespace');
                }
            }
        }

        if (authoritative_sheet_data) {
            saw_sheet_data = true;
            if (
                namespace !== worksheet_namespace
                || declarations.unreadable_default_namespace
            ) {
                consider('sheet-data', start, 1, 'foreign-worksheet-namespace');
            }
            // Use the exact boundary scanner shared with the reader. The namespace
            // walk decides structural eligibility; it must not introduce a second
            // notion of where the selected body closes.
            sheet_data = find_first_element(xml, 'sheetData', start);
            if (sheet_data === null) break;
            if (
                sheet_data.inner_start === sheet_data.end
                || !needs_namespace_body_scan(
                    xml,
                    sheet_data.inner_start,
                    sheet_data.inner_end,
                )
            ) {
                return { sheet_data, dimension, refusal, missing_sheet_data_refusal };
            }
        }

        if (
            inside_sheet_data
            && prefix !== undefined
            && (local_name === 'row'
                || local_name === 'c'
                || local_name === 'f'
                || local_name === 'is'
                || local_name === 'v')
            && namespace === ''
        ) {
            consider('sheet-data', start, 0, 'namespace-prefixed-worksheet-element');
        }
        if (
            inside_sheet_data
            // A foreign f is metadata. Only a SpreadsheetML formula can mix dialects.
            && (local_name === 'row' || local_name === 'c'
                || (local_name === 'f' && is_spreadsheetml_namespace(namespace)))
            && (
                namespace !== worksheet_namespace
                || declarations.unreadable_default_namespace
            )
        ) {
            consider('sheet-data', start, 1, 'foreign-worksheet-namespace');
        }
        if (inside_sheet_data && exact_alternate_content) {
            consider('sheet-data', start, 0, 'markup-compatibility-alternate-content');
        }

        // With no direct worksheet body, an exact MC wrapper is explanatory only
        // when it is itself a worksheet child and contains a SpreadsheetML
        // `sheetData` candidate in one of its alternatives.
        if (
            local_name === 'sheetData'
            && is_spreadsheetml_namespace(namespace)
            && parent?.alternate_start !== undefined
        ) {
            consider(
                'missing-sheet-data',
                parent.alternate_start,
                0,
                'markup-compatibility-alternate-content',
            );
        }

        if (!is_self_closing(xml, start, tag_end)) {
            stack.push({
                qname,
                default_namespace,
                bindings: declarations.bindings,
                worksheet_document,
                inside_sheet_data,
                alternate_start,
            });
            for (const binding of declarations.bindings) {
                const bound = scopes.get(binding.prefix);
                if (bound === undefined) scopes.set(binding.prefix, [binding.namespace]);
                else bound.push(binding.namespace);
            }
        }
        pos = tag_end + 1;
    }

    return { sheet_data, dimension, refusal, missing_sheet_data_refusal };
}

/** Locate the authoritative direct SpreadsheetML worksheet sheetData child. */
export function worksheet_sheet_data_element(xml: Uint8Array): Span | null {
    return scan_worksheet_structure(xml).sheet_data;
}

/**
 * Refuse worksheet constructs whose correct edit is genuinely undetermined.
 *
 * Candidates are compared in strict document order. The opening construct is the
 * anchor; a rank breaks ties only within one opening tag: unsupported element
 * identity, foreign effective namespace, missing reference, invalid reference.
 * UTF-8 byte offsets make that ordering independent of JavaScript string width.
 */
function assert_writable_sheet_data(
    xml: Uint8Array,
    structure: WorksheetStructure,
    scan_options?: Pick<ScanRowsOptions, 'capture_cell' | 'on_cell'>,
): Map<number, Span[]> {
    const sheet_data = structure.sheet_data;
    if (sheet_data === null) throw new Error('Worksheet XML has no <sheetData> element');
    let first = structure.refusal;
    const consider = (
        start: number,
        rank: number,
        code: OoxmlRefusalCode,
        coordinate?: string,
    ): void => {
        first = earlier_refusal(first, { start, rank, code, coordinate });
    };

    const rows = scan_rows(xml, sheet_data.inner_start, sheet_data.inner_end, {
        ...scan_options,
        on_reference: (reference) => {
            if (reference.kind === 'missing') {
                // Excel infers this cell's position from document order. Our
                // coordinate-only contract has no equivalent position, so inserting
                // an explicit cell can create a semantic duplicate Excel already saw.
                consider(reference.start, 2, 'missing-cell-reference');
            } else if (reference.kind === 'invalid') {
                // Never normalize a malformed reference into a coordinate we did not
                // read; that is how the original duplicate-cell corruption was made.
                consider(
                    reference.start,
                    3,
                    'invalid-cell-reference',
                    reference.reference,
                );
            }
        },
    });
    if (first !== undefined) throw new OoxmlRefusalError(first.code, first.coordinate);
    return rows;
}

/** Namespace-validated worksheet body used by both cell and structural surgery. */
export function writable_worksheet_sheet_data(xml: Uint8Array): {
    readonly name: string;
    readonly element: Span;
    readonly rows: Map<number, Span[]>;
} {
    const structure = scan_worksheet_structure(xml);
    const element = structure.sheet_data;
    if (element === null) {
        const first = structure.missing_sheet_data_refusal;
        if (first !== undefined) throw new OoxmlRefusalError(first.code);
        throw new Error('Worksheet XML has no <sheetData> element');
    }
    const rows = assert_writable_sheet_data(xml, structure);
    const opening = utf8_text(xml, element.start, element.inner_start);
    const name = /^<([^\s/>]+)/.exec(opening)?.[1];
    if (!name) throw new Error('Worksheet XML has an invalid <sheetData> element');
    return { name, element, rows };
}

export function spreadsheetml_dimension(xml: Uint8Array): Span | null {
    const located = scan_worksheet_structure(xml).dimension?.element;
    if (located !== undefined) return located;
    // `widen_dimension` is also a small public XML helper and historically
    // accepts fragments without a worksheet document. Keep that fragment
    // contract while real worksheet documents use expanded-name resolution.
    if (
        index_of_bytes(xml, '<worksheet') !== -1
        || index_of_bytes(xml, ':worksheet') !== -1
    ) return null;
    const literal = live_tags(
        xml,
        'dimension',
        0,
        xml.length,
        ignorable_ranges(xml, 0, xml.length),
    ).next();
    return literal.done ? null : { ...literal.value, inner_start: literal.value.end, inner_end: literal.value.end };
}

/**
 * Which of `coordinates` already have a `<c>` element in the worksheet, as
 * `"row:col"` keys.
 *
 * The question is deliberately "is there a `<c>` at all", not "does it hold a
 * value". That is the distinction `parse_xlsx` draws when it decides whether a
 * `<hyperlink display=…>` supplies the cell's text: it keys every `<c r=…>`
 * into its map as it scans — value or not — and falls back to `display` only
 * for a coordinate with no entry. A styled-but-empty `<c r="B2" s="3"/>` stays
 * blank. A formula with no cached `<v>` displays `??`. Treating either cell as
 * display-backed would replace its own state with the hyperlink label.
 *
 * Resolved by the same `scan_rows` cell callback an edit uses, so the answer
 * describes the cell the writer would actually splice.
 *
 * Batched because the caller has a set of coordinates and the scan is
 * sheet-wide: asking one coordinate at a time re-walked the whole worksheet per
 * question, which is quadratic in a save that clears many links at once.
 */
export function cells_present(
    source: Uint8Array | string,
    coordinates: Iterable<{ readonly row: number; readonly col: number }>,
): Set<string> {
    const xml = typeof source === 'string' ? Buffer.from(source, 'utf8') : source;
    const found = new Set<string>();
    const by_row = new Map<number, number[]>();
    for (const { row, col } of coordinates) {
        const cols = by_row.get(row);
        if (cols) cols.push(col);
        else by_row.set(row, [col]);
    }
    if (by_row.size === 0) return found;
    const sheet_data = scan_worksheet_structure(xml).sheet_data;
    if (!sheet_data) return found;
    scan_rows(xml, sheet_data.inner_start, sheet_data.inner_end, {
        on_coordinate: (row, col) => {
            if (by_row.get(row)?.includes(col)) found.add(`${row}:${col}`);
        },
    });
    return found;
}

/** Which requested cells contain a stored value, inline string, or formula. */
export function worksheet_content_cells(
    source: Uint8Array | string,
    coordinates: Iterable<{ readonly row: number; readonly col: number }>,
): Set<string> {
    const xml = typeof source === 'string' ? Buffer.from(source, 'utf8') : source;
    const wanted = new Set<string>();
    for (const { row, col } of coordinates) wanted.add(`${row}:${col}`);
    const found = new Set<string>();
    const sheet_data = scan_worksheet_structure(xml).sheet_data;
    if (!sheet_data || wanted.size === 0) return found;
    scan_rows(xml, sheet_data.inner_start, sheet_data.inner_end, {
        capture_cell: (row, col) => wanted.has(`${row}:${col}`),
        on_cell: (row, col, cell) => {
            const key = `${row}:${col}`;
            if (find_first_element(xml, 'f', cell.inner_start, cell.inner_end)
                || find_first_element(xml, 'v', cell.inner_start, cell.inner_end)
                || find_first_element(xml, 'is', cell.inner_start, cell.inner_end)) found.add(key);
        },
    });
    return found;
}

/** A requested cell as the file holds it, for a cut to carry. */
export interface WorksheetCellValueSource {
    /** The `<c>` element's qualified name, as written. */
    readonly name: string;
    /** The `<c>` element's opening tag, as written. */
    readonly open: string;
    /** The cell's `t`, or null. */
    readonly type: string | null;
    /** The cell's `s` style index, or null. */
    readonly style: number | null;
    readonly vm: string | null;
    readonly cm: string | null;
    readonly ph: string | null;
    readonly formula: boolean;
    /**
     * The `<c>` opening tag's `t`, `vm`, `cm` and `ph` attributes, as written:
     * what the moved element needs besides its own `r` and `s`.
     */
    readonly attributes: string;
    /**
     * Every namespace binding in scope at the cell (worksheet, sheetData, row,
     * cell), keyed `xmlns` or `xmlns:p`, valued as written.
     */
    readonly bindings: ReadonlyMap<string, string>;
    /** Raw inner XML of the whole `<c>` element. */
    readonly inner: string;
    /** The raw `<v>` element, or null. */
    readonly cached: string | null;
    /** The live `<is>` element's inner XML ('' when self-closing), or null. */
    readonly inline: string | null;
    /** The live `<v>` element's decoded text, or null. */
    readonly value_text: string | null;
}

const CARRIED_ATTRIBUTE = /^(?:t|vm|cm|ph|xmlns(?::.+)?)$/;

/**
 * Copy an opening tag's `t`, `vm`, `cm`, `ph` and namespace declarations (or
 * only the declarations) into `into`, as written. Attributes are read in
 * order, so text inside another attribute's quoted value is never taken
 * for one.
 */
function carried_attributes(tag: string, into: Map<string, string>, only_namespaces: boolean): void {
    const attribute = /\s+([^\s=/>]+)\s*=\s*("[^"]*"|'[^']*')/y;
    attribute.lastIndex = /^<[^\s/>]*/.exec(tag)?.[0].length ?? 0;
    for (let match = attribute.exec(tag); match !== null; match = attribute.exec(tag)) {
        const name = match[1];
        if (!CARRIED_ATTRIBUTE.test(name)) continue;
        if (only_namespaces && !name.startsWith('xmlns')) continue;
        into.set(name, `${name}=${match[2]}`);
    }
}

/** The opening tag of the document's root element, skipping the prolog. */
export function root_open_tag(xml: Uint8Array, before: number): string {
    let at = xml.indexOf(0x3c);
    while (at >= 0 && at < before) {
        if (xml[at + 1] === 0x3f) {
            const close = index_of_bytes(xml, '?>', at + 2);
            if (close < 0) return '';
            at = xml.indexOf(0x3c, close + 2);
        } else if (xml[at + 1] === 0x21) {
            const comment = xml[at + 2] === 0x2d && xml[at + 3] === 0x2d;
            const close = comment ? index_of_bytes(xml, '-->', at + 4) : xml.indexOf(0x3e, at + 2);
            if (close < 0) return '';
            at = xml.indexOf(0x3c, close + 1);
        } else {
            // Quote-aware: a `>` may sit inside an attribute value.
            let quote = 0;
            for (let i = at + 1; i < before; i += 1) {
                const byte = xml[i];
                if (quote !== 0) {
                    if (byte === quote) quote = 0;
                } else if (byte === 0x22 || byte === 0x27) {
                    quote = byte;
                } else if (byte === 0x3e) {
                    return utf8_text(xml, at, i + 1);
                }
            }
            return '';
        }
    }
    return '';
}

/** The namespace bindings the worksheet root and its sheetData declare. */
function sheet_scope_bindings(xml: Uint8Array, sheet_data: Span): Map<string, string> {
    const bindings = new Map<string, string>();
    carried_attributes(root_open_tag(xml, sheet_data.start), bindings, true);
    carried_attributes(utf8_text(xml, sheet_data.start, sheet_data.inner_start), bindings, true);
    return bindings;
}

/**
 * The namespace bindings in scope where the writer puts each requested cell
 * (worksheet, sheetData, row), keyed `row:col`: the row element that holds
 * the cell now, else the last one claiming its row, which is where a new cell
 * goes. A cell in no existing row has the sheet's own.
 */
export function worksheet_cell_scopes(
    source: Uint8Array | string,
    cells: Iterable<{ readonly row: number; readonly col: number }>,
): { readonly sheet: ReadonlyMap<string, string>; readonly cells: ReadonlyMap<string, ReadonlyMap<string, string>> } {
    const xml = typeof source === 'string' ? Buffer.from(source, 'utf8') : source;
    const sheet_data = scan_worksheet_structure(xml).sheet_data;
    const scopes = new Map<string, Map<string, string>>();
    if (!sheet_data) return { sheet: new Map(), cells: scopes };
    const sheet = sheet_scope_bindings(xml, sheet_data);
    const wanted = new Set<string>();
    for (const { row, col } of cells) {
        wanted.add(`${row}:${col}`);
    }
    if (wanted.size === 0) return { sheet, cells: scopes };
    const existing = new Map<string, Span>();
    const spans = scan_rows(xml, sheet_data.inner_start, sheet_data.inner_end, {
        capture_cell: (row, col) => wanted.has(`${row}:${col}`),
        on_cell: (row, col, cell) => { existing.set(`${row}:${col}`, cell); },
    });
    for (const key of wanted) {
        const row = Number(key.slice(0, key.indexOf(':')));
        const list = spans.get(row);
        if (list === undefined || list.length === 0) continue;
        const cell = existing.get(key);
        const owner = (cell === undefined ? undefined
            : list.find((span) => span.start <= cell.start && cell.end <= span.end)) ?? list[list.length - 1];
        const scope = new Map(sheet);
        carried_attributes(opening_tag_text(xml, owner), scope, true);
        scopes.set(key, scope);
    }
    return { sheet, cells: scopes };
}

/** Each requested cell's {@link WorksheetCellValueSource}, keyed `row:col`. */
export function worksheet_cell_value_sources(
    source: Uint8Array | string,
    coordinates: Iterable<{ readonly row: number; readonly col: number }>,
): Map<string, WorksheetCellValueSource> {
    const xml = typeof source === 'string' ? Buffer.from(source, 'utf8') : source;
    const wanted = new Set<string>();
    for (const { row, col } of coordinates) wanted.add(`${row}:${col}`);
    const found = new Map<string, WorksheetCellValueSource>();
    const sheet_data = scan_worksheet_structure(xml).sheet_data;
    if (!sheet_data || wanted.size === 0) return found;
    const text = (start: number, end: number): string =>
        Buffer.from(xml.subarray(start, end)).toString('utf8');
    const cells: Array<{ row: number; col: number; cell: Span; owner: Span }> = [];
    const rows = scan_rows(xml, sheet_data.inner_start, sheet_data.inner_end, {
        capture_cell: (row, col) => wanted.has(`${row}:${col}`),
        on_cell: (row, col, cell, owner) => { cells.push({ row, col, cell, owner }); },
    });
    const inherited = sheet_scope_bindings(xml, sheet_data);
    // Read formulas and values as Open does, so a vendor `<f>` beside a
    // plain value describes the same cell here.
    const read_formula = cell_formula_reader(xml, sheet_data);
    for (const { row, col, cell, owner } of cells) {
        const open = opening_tag_text(xml, cell);
        const bindings = new Map<string, string>(inherited);
        for (const span of rows.get(row) ?? []) {
            if (span.start <= cell.start && cell.end <= span.end) {
                carried_attributes(opening_tag_text(xml, span), bindings, true);
            }
        }
        carried_attributes(open, bindings, true);
        const own = new Map<string, string>();
        carried_attributes(open, own, false);
        for (const key of [...own.keys()]) if (key.startsWith('xmlns')) own.delete(key);
        const read = read_formula(cell, owner);
        const v = read && !read.formula ? read.value ?? null
            : find_first_element(xml, 'v', cell.inner_start, cell.inner_end);
        const is = find_first_element(xml, 'is', cell.inner_start, cell.inner_end);
        found.set(`${row}:${col}`, {
            inline: is === null ? null : text(is.inner_start, is.inner_end),
            value_text: v === null ? null : decode_xml(text(v.inner_start, v.inner_end)),
            name: /^<([^\s/>]+)/.exec(open)?.[1] ?? 'c',
            open,
            type: get_attr(open, 't'),
            // Read as the writer reads it when it keeps the cell's style.
            style: existing_style(open),
            vm: get_attr(open, 'vm'),
            cm: get_attr(open, 'cm'),
            ph: get_attr(open, 'ph'),
            formula: read?.formula !== undefined,
            attributes: [...own.values()].map((attribute) => ` ${attribute}`).join(''),
            bindings,
            inner: text(cell.inner_start, cell.inner_end),
            cached: v === null ? null : text(v.start, v.end),
        });
    }
    return found;
}

/** One pending splice: replace `[start, end)` with `text`. */
interface Splice { start: number; end: number; text: string }

interface WorksheetFormulaCell {
    readonly row: number;
    readonly col: number;
    readonly type: string | null;
    readonly reference: string | null;
    readonly sharedIndex: string | null;
    readonly text: string;
    readonly dataTableInputs: readonly string[];
    /** An uncached shared follower has no text until its master is translated. */
    readonly uncachedSharedCm?: string | null;
}

interface WorksheetFormulaState {
    readonly dependencies: number[];
    /** 3D records: the sheet's optional dependencies. */
    readonly threeD: number[];
    readonly formulaCache: FormulaCacheDependencies;
    readonly formulas: readonly WorksheetFormulaCell[];
}

type FormulaCacheSpliceVisitor = (start: number, end: number, text: string) => void;

function span_qname(xml: Uint8Array, span: Span, fallback: string): string {
    const opening = utf8_text(xml, span.start, span.inner_start);
    return /^<([^\s/>]+)/.exec(opening)?.[1] ?? fallback;
}

interface FormulaNamespaceState {
    readonly parent?: FormulaNamespaceState;
    readonly default_namespace?: string;
    readonly bindings: ReadonlyMap<string, string>;
}

function extend_formula_namespace_state(
    xml: Uint8Array,
    element: Span,
    parent?: FormulaNamespaceState,
    implicit_root = false,
): FormulaNamespaceState {
    const declarations = namespace_declarations(opening_tag_text(xml, element));
    const default_namespace = declarations.default_namespace
        ?? parent?.default_namespace
        ?? (implicit_root && !span_qname(xml, element, '').includes(':')
            ? SPREADSHEETML_NS
            : undefined);
    // Store only local declarations, even on sheets with many prefixes.
    if (parent && default_namespace === parent.default_namespace && !declarations.bindings.length) return parent;
    const bindings = new Map<string, string>();
    for (const binding of declarations.bindings) {
        bindings.set(binding.prefix, binding.namespace);
    }
    return { default_namespace, bindings, parent };
}

function element_namespace_from_state(
    element: QualifiedElementSpan,
    state: FormulaNamespaceState,
): string {
    const colon = element.name.indexOf(':');
    if (colon === -1) return state.default_namespace ?? '';
    const prefix = element.name.slice(0, colon);
    for (let scope: FormulaNamespaceState | undefined = state; scope; scope = scope.parent) {
        const binding = scope.bindings.get(prefix);
        if (binding !== undefined) return binding;
    }
    return '';
}

function spreadsheet_children(
    xml: Uint8Array, children: readonly QualifiedElementSpan[], scope: FormulaNamespaceState, name: string,
): QualifiedElementSpan[] {
    return children.filter(child => child.name.slice(child.name.lastIndexOf(':') + 1) === name
        && is_spreadsheetml_namespace(element_namespace_from_state(
            child, extend_formula_namespace_state(xml, child.element, scope),
        )));
}

function unique_cache(
    xml: Uint8Array, children: readonly QualifiedElementSpan[], scope: FormulaNamespaceState,
): Span | undefined {
    const values = spreadsheet_children(xml, children, scope, 'v');
    return values.length === 1 ? values[0].element : undefined;
}

/** Resolve the same formula and direct SpreadsheetML cache on open and on Save.
 * A cell that holds an `<f>` gets an answer even when that `<f>` is not its
 * formula, so its value is still read from its own `<v>`. */
export function cell_formula_reader(xml: Uint8Array, sheet_data: Span) {
    let sheet_namespace: FormulaNamespaceState | undefined;
    let row_namespace: FormulaNamespaceState | undefined;
    let row_start = -1;
    return (cell: Span, row: Span) => {
        // Keep the cheap negative lookup for the common literal cell.
        if (!find_first_element(xml, 'f', cell.inner_start, cell.inner_end)) return undefined;
        if (!sheet_namespace) {
            const root = find_first_element_by_local_name(xml, 'worksheet');
            if (!root) return undefined;
            sheet_namespace = extend_formula_namespace_state(xml, sheet_data,
                extend_formula_namespace_state(xml, root.element, undefined, true));
        }
        if (row.start !== row_start) {
            row_namespace = extend_formula_namespace_state(xml, row, sheet_namespace);
            row_start = row.start;
        }
        const scope = extend_formula_namespace_state(xml, cell, row_namespace);
        const children = direct_child_elements(xml, cell);
        const formula = spreadsheet_children(xml, children, scope, 'f')[0]?.element
            ?? cell_elements(xml, cell, scope)?.wrapped;
        return {
            formula,
            cache: unique_cache(xml, children, scope),
            value: spreadsheet_children(xml, children, scope, 'v')[0]?.element,
        };
    };
}

type CellVisitor = NonNullable<ScanRowsOptions['on_cell']>;

/**
 * Build a per-cell visitor that reports cache rewrites in worksheet order
 * without retaining one object per follower. Each call starts fresh, so one
 * visitor serves exactly one in-order scan of `sheet_data`.
 */
function formula_cache_splice_visitor(
    xml: Uint8Array,
    sheet_data_namespace: FormulaNamespaceState,
    wanted: ReadonlySet<string>,
    values: ReadonlyMap<string, string>,
    grouped: GroupedFormulaRangeIndex | undefined,
    visit: FormulaCacheSpliceVisitor,
): CellVisitor {
    let owner_start = -1;
    let owner_namespace: FormulaNamespaceState | undefined;
    return (row, col, cell, owner) => {
        let formula: Span | null = null;
        let key: string | undefined;
        const grouped_cell = grouped?.has(row, col) === true;
        if (!grouped_cell) {
            key = `${row}:${col}`;
            if (!wanted.has(key)) return;
        }
        if (owner.start !== owner_start) {
            owner_start = owner.start;
            owner_namespace = extend_formula_namespace_state(
                xml,
                owner,
                sheet_data_namespace,
            );
        }
        const cell_namespace = extend_formula_namespace_state(
            xml,
            cell,
            owner_namespace,
        );
        const children = direct_child_elements(xml, cell);
        if (!grouped_cell) {
            formula = spreadsheet_children(xml, children, cell_namespace, 'f')[0]?.element ?? null;
            if (!formula) return;
        }
        key ??= `${row}:${col}`;
        const replacement = values.get(key);
        if (replacement !== undefined) {
            const open_tag = utf8_text(xml, cell.start, cell.inner_start);
            const numeric_open_tag = remove_attr(open_tag, 't');
            if (numeric_open_tag !== open_tag) {
                visit(cell.start, cell.inner_start, numeric_open_tag);
            }
        }
        const caches = spreadsheet_children(xml, children, cell_namespace, 'v');
        const value = caches[0]?.element;
        if (value) {
            if (replacement === undefined) {
                visit(value.start, value.end, '');
            } else if (value.inner_start === value.end) {
                const value_name = span_qname(xml, value, 'v');
                const opening = utf8_text(xml, value.start, value.end)
                    .replace(/\/\s*>$/, '>');
                visit(
                    value.start,
                    value.end,
                    `${opening}${encode_xml(replacement)}</${value_name}>`,
                );
            } else {
                visit(value.inner_start, value.inner_end, encode_xml(replacement));
            }
            // Leaving a second cache behind would give an ambiguous
            // array an apparently successful result on the next Save.
            for (let i = 1; i < caches.length; i++) {
                const extra = caches[i].element;
                visit(extra.start, extra.end, '');
            }
            return;
        }
        if (replacement === undefined) return;
        formula ??= spreadsheet_children(xml, children, cell_namespace, 'f')[0]?.element ?? null;
        if (formula) {
            const cell_name = span_qname(xml, cell, 'c');
            const colon = cell_name.indexOf(':');
            const value_name = colon === -1 ? 'v' : `${cell_name.slice(0, colon)}:v`;
            visit(
                formula.end,
                formula.end,
                `<${value_name}>${encode_xml(replacement)}</${value_name}>`,
            );
        }
    };
}

/**
 * A cache rewrite split at its two passes. `measure`, when present, must see
 * one complete in-order scan of `sheet_data` in `xml` before `write` runs; it
 * is absent when nothing can change. The measuring scan may be another scan
 * of the same bytes, such as validation.
 */
interface FormulaCacheRewrite {
    readonly measure?: CellVisitor;
    write(): Uint8Array;
}

/**
 * The grouped ranges that a cell of `<sheetData>` owns: a cell at the range's
 * anchor has a formula of the same kind and the same range. That formula is
 * the cell's own SpreadsheetML `<f>` child, or a formula read through a
 * markup-compatibility wrapper when there is no direct formula.
 *
 * Clearing a range's caches empties every cell in it, and an array's
 * followers look exactly like plain values. A `<f t="array" ref>` found
 * anywhere else (an extension, a vendor element inside a cell, a copied cell
 * outside `<sheetData>`, a second `<f>` in a cell that has its own) names no
 * group, and trusting it erased values that were never formula results. A range whose owner can't be confirmed keeps
 * its followers' caches: at worst stale, never lost. (Edits are still refused
 * across every candidate range, so this check never lets one in.)
 */
function owned_grouped_ranges(
    xml: Uint8Array,
    sheet_data: Span,
    sheet_data_namespace: FormulaNamespaceState,
    candidates: readonly GroupedRange[],
): GroupedRange[] {
    if (candidates.length === 0) return [];
    const range_key = (kind: string | null, start_row: number, start_col: number, end_row: number, end_col: number) =>
        `${kind}:${start_row}:${start_col}:${end_row}:${end_col}`;
    const anchors = new Set(candidates.map((range) => `${range.start_row}:${range.start_col}`));
    const by_range = new Map<string, GroupedRange[]>();
    for (const range of candidates) {
        const key = range_key(range.kind, range.start_row, range.start_col, range.end_row, range.end_col);
        const list = by_range.get(key) ?? [];
        list.push(range);
        by_range.set(key, list);
    }
    const owned = new Set<GroupedRange>();
    const confirmed = new Set<string>();
    // Any cell at the anchor that owns the range confirms it: the reader
    // may keep either of two cells at one address, and a cell inside some
    // ignored wrapper must not hide the real one.
    const own = (row: number, col: number, kind: string | null, ref_text: string | null) => {
        const ref = ref_text?.match(CELL_RANGE_RE);
        if (!ref) return;
        const start_col = letter_to_index(upper_letters(ref[1]));
        const start_row = Number(ref[2]) - 1;
        if (start_row !== row || start_col !== col) return;
        const end_col = ref[3] !== undefined ? letter_to_index(upper_letters(ref[3])) : start_col;
        const end_row = ref[4] !== undefined ? Number(ref[4]) - 1 : start_row;
        if (end_row < row || end_col < col || end_row >= GROUPED_RANGE_ROW_BASE
            || end_col > GROUPED_RANGE_LAST_COLUMN) return;
        // Each range is confirmed once, however many tags repeat it.
        const key = range_key(kind, start_row, start_col, end_row, end_col);
        if (confirmed.has(key)) return;
        confirmed.add(key);
        for (const range of by_range.get(key) ?? []) owned.add(range);
    };
    let owner_start = -1;
    let owner_namespace: FormulaNamespaceState | undefined;
    scan_rows(xml, sheet_data.inner_start, sheet_data.inner_end, {
        on_cell: (row, col, cell, owner) => {
            if (!anchors.has(`${row}:${col}`)) return;
            if (owner.start !== owner_start) {
                owner_start = owner.start;
                owner_namespace = extend_formula_namespace_state(xml, owner, sheet_data_namespace);
            }
            const cell_namespace = extend_formula_namespace_state(xml, cell, owner_namespace);
            // The cell's own SpreadsheetML `<f>` child, when it has one, is
            // its formula, whatever else the cell holds.
            const elements = cell_elements(xml, cell, cell_namespace);
            // Children whose tags don't pair leave the cell's formula unknown,
            // so it confirms nothing (its followers keep their caches).
            if (!elements) return;
            const { children, wrapped } = elements;
            const formula = spreadsheet_children(xml, children, cell_namespace, 'f')[0]?.element ?? wrapped;
            if (!formula) return;
            const cell_type = get_tag_attr(xml, cell.start, cell.inner_start, 't');
            const cm = get_tag_attr(xml, cell.start, cell.inner_start, 'cm');
            const value = group_cache_value(xml, unique_cache(xml, children, cell_namespace), cell_type, true);
            const { start, inner_start } = formula;
            const kind = get_tag_attr(xml, start, inner_start, 't');
            if (owns_cached_followers(kind, cm, cell_type, value)) {
                own(row, col, kind, get_tag_attr(xml, start, inner_start, 'ref'));
            }
        },
    });
    return candidates.filter((range) => owned.has(range));
}

/**
 * An element's children, pairing every tag on a stack, so a nested element
 * of the same name never ends its parent early. Undefined when the tags
 * don't pair.
 */
const MAX_CELL_WRAPPER_DEPTH = 32;

function cell_elements(xml: Uint8Array, parent: Span, scope: FormulaNamespaceState) {
    const ranges = ignorable_ranges(xml, parent.inner_start, parent.inner_end);
    const children: QualifiedElementSpan[] = [];
    let wrapped: Span | undefined;
    // Preserve read-through of vendor wrappers declared ignorable by the
    // cell, including nested mc:ProcessContent wrappers. Never descend into
    // ordinary cell children such as extLst to look for a formula.
    const ignorable = new Set(get_tag_attr(xml, parent.start, parent.inner_start, 'mc:Ignorable')?.split(/\s+/));
    type Frame = {
        name: string; element: Span; scope?: FormulaNamespaceState; alternate?: boolean; formula?: boolean;
        /** Read-through wrappers from the cell down to this element. */
        depth: number;
    };
    const stack: Frame[] = [];
    const finish = (frame: Frame, inner_end: number, end: number) => {
        const element = { ...frame.element, inner_end, end };
        if (!stack.length) children.push({ name: frame.name, element });
        else if (frame.formula) wrapped ??= element;
    };
    let position = parent.inner_start;
    while (position < parent.inner_end) {
        const at = indexOf_live(xml, '<', position, ranges, parent.inner_end);
        if (at === -1) break;
        const first = xml[at + 1];
        if (first === 0x21 || first === 0x3f) {
            position = at + 1;
            continue;
        }
        if (first === 0x2f) {
            const tag_end = find_tag_end(xml, at + 2, parent.inner_end);
            if (tag_end === -1) return undefined;
            const name = utf8_text(xml, at + 2, tag_end).trim();
            const frame = stack.pop();
            if (frame?.name !== name) return undefined;
            finish(frame, at, tag_end + 1);
            position = tag_end + 1;
            continue;
        }
        let name_end = at + 1;
        while (name_end < parent.inner_end && !is_tag_boundary(xml[name_end])) name_end += 1;
        const tag_end = find_tag_end(xml, name_end, parent.inner_end);
        if (tag_end === -1) return undefined;
        const name = utf8_text(xml, at + 1, name_end);
        position = tag_end + 1;
        const outer = stack.at(-1);
        const frame: Frame = {
            name, element: { start: at, inner_start: position, inner_end: position, end: position }, depth: outer?.depth ?? 0,
        };
        const inherited = outer ? outer.scope : scope;
        // Each wrapper lengthens the namespace scope chain every lookup
        // walks. Excel nests a few at most; deeper content stays unread.
        if (inherited && !wrapped && frame.depth < MAX_CELL_WRAPPER_DEPTH) {
            const local = name.slice(name.lastIndexOf(':') + 1);
            const own = extend_formula_namespace_state(xml, frame.element, inherited);
            const ns = element_namespace_from_state(frame, own);
            if (outer?.alternate) {
                if (ns === MARKUP_COMPATIBILITY_NS && (local === 'Choice' || local === 'Fallback')) frame.scope = own;
            } else if (ns === MARKUP_COMPATIBILITY_NS && local === 'AlternateContent') {
                frame.scope = own;
                frame.alternate = true;
            } else if (is_spreadsheetml_namespace(ns)) {
                frame.formula = local === 'f';
            } else if (ns && local !== 'extLst' && local !== 'f' && ignorable.has(name.split(':')[0])) {
                frame.scope = own;
            }
        }
        if (frame.scope) frame.depth += 1;
        if (is_self_closing(xml, at, tag_end)) finish(frame, position, position);
        else stack.push(frame);
    }
    return stack.length === 0 ? { children, wrapped } : undefined;
}

/** Two-pass cache rewrite: one output buffer and O(group index + update map) heap. */
function prepare_formula_cache_rewrite(
    xml: Uint8Array,
    sheet_data: Span,
    wanted: ReadonlySet<string>,
    values: ReadonlyMap<string, string>,
    grouped_ranges: readonly GroupedRange[],
): FormulaCacheRewrite {
    const unchanged: FormulaCacheRewrite = { write: () => xml };
    const worksheet = find_first_element_by_local_name(xml, 'worksheet');
    if (worksheet === null) return unchanged;
    const worksheet_namespace = extend_formula_namespace_state(
        xml,
        worksheet.element,
        undefined,
        true,
    );
    const sheet_data_namespace = extend_formula_namespace_state(
        xml,
        sheet_data,
        worksheet_namespace,
    );
    if (wanted.size === 0) return unchanged;
    const selected_groups = owned_grouped_ranges(
        xml,
        sheet_data,
        sheet_data_namespace,
        grouped_ranges.filter((range) =>
            range.kind !== 'shared'
            && wanted.has(`${range.start_row}:${range.start_col}`)),
    );
    const grouped = selected_groups.length > 0
        ? new GroupedFormulaRangeIndex(selected_groups)
        : undefined;
    const visitor = (visit: FormulaCacheSpliceVisitor): CellVisitor =>
        formula_cache_splice_visitor(xml, sheet_data_namespace, wanted, values, grouped, visit);

    let delta = 0;
    let splice_count = 0;
    let previous_end = 0;
    return {
        measure: visitor((start, end, text) => {
            if (start < previous_end) throw new RangeError(`Overlapping UTF-8 splice at byte ${start}`);
            previous_end = end;
            delta += Buffer.byteLength(text, 'utf8') - (end - start);
            splice_count += 1;
        }),
        write: () => {
            if (splice_count === 0) return xml;
            const out = Buffer.allocUnsafe(xml.length + delta);
            let input_at = 0;
            let output_at = 0;
            scan_rows(xml, sheet_data.inner_start, sheet_data.inner_end, {
                on_cell: visitor((start, end, text) => {
                    const unchanged_bytes = xml.subarray(input_at, start);
                    out.set(unchanged_bytes, output_at);
                    output_at += unchanged_bytes.length;
                    const replacement = Buffer.from(text, 'utf8');
                    out.set(replacement, output_at);
                    output_at += replacement.length;
                    input_at = end;
                }),
            });
            out.set(xml.subarray(input_at), output_at);
            return out;
        },
    };
}

function rewrite_formula_cached_values(
    xml: Uint8Array,
    sheet_data: Span,
    wanted: ReadonlySet<string>,
    values: ReadonlyMap<string, string>,
    grouped_ranges = grouped_formula_ranges(xml),
): Uint8Array {
    return run_formula_cache_rewrite(
        xml,
        sheet_data,
        prepare_formula_cache_rewrite(xml, sheet_data, wanted, values, grouped_ranges),
    );
}

function run_formula_cache_rewrite(
    xml: Uint8Array,
    sheet_data: Span,
    rewrite: FormulaCacheRewrite,
): Uint8Array {
    if (rewrite.measure !== undefined) {
        scan_rows(xml, sheet_data.inner_start, sheet_data.inner_end, { on_cell: rewrite.measure });
    }
    return rewrite.write();
}

/**
 * Validate `xml` and measure its cache rewrite in one scan of the same bytes.
 * Validation's refusal still wins: an error from `prepare` or the measuring
 * visitor is held until the scan finishes without one, as if the rewrite had
 * been prepared and run after validation.
 */
function validated_formula_cache_rewrite(
    xml: Uint8Array,
    structure: WorksheetStructure,
    prepare: () => FormulaCacheRewrite,
): Uint8Array {
    let failure: { readonly error: unknown } | undefined;
    let rewrite: FormulaCacheRewrite | undefined;
    try {
        rewrite = prepare();
    } catch (error) {
        failure = { error };
    }
    const measure = rewrite?.measure;
    assert_writable_sheet_data(xml, structure, measure === undefined ? undefined : {
        on_cell: (row, col, cell, owner) => {
            if (failure !== undefined) return;
            try {
                measure(row, col, cell, owner);
            } catch (error) {
                failure = { error };
            }
        },
    });
    if (failure !== undefined) throw failure.error;
    return rewrite!.write();
}

/**
 * Read formula coordinates and workbook-resolved references from the unedited part.
 * Shared followers borrow and translate their master's text, matching the XLSX
 * reader so the save and the reopen cannot disagree about their dependencies.
 */
function worksheet_formula_state(
    xml: Uint8Array,
    sheet_data: Span,
    sheet_name: string | undefined,
    sheet_index = 0,
    sheet_names: readonly string[] = [sheet_name ?? ''],
    formula_budget: WorkbookBudget = create_workbook_budget(),
    names?: DefinedNameCollector,
    replacements?: readonly XlsxCellEdit[],
    tables?: TableDependencies, groups?: GroupContext,
): WorksheetFormulaState {
    const formulas: WorksheetFormulaCell[] = [];
    const formulaCache: FormulaCacheDependencies = { onEdit: [], outputs: [] };
    tables?.register(sheet_index, xml, formulaCache);
    // A legacy plan calculated the edited workbook. Replace its input
    // formulas before collecting any ordinary or named edges, including
    // formulas written to previously empty cells. Last edit wins.
    const pending = replacements?.length
        ? new Map(replacements.map(edit => [edit.row * 16_384 + edit.col, edit]))
        : undefined;
    const read_formula = cell_formula_reader(xml, sheet_data);
    scan_rows(xml, sheet_data.inner_start, sheet_data.inner_end, {
        on_cell: (row, col, cell, owner) => {
            const edit = pending?.get(row * 16_384 + col);
            if (edit && (!edit.preserve_formula_group || !is_xlsx_formula_edit(edit))) return;
            const found = read_formula(cell, owner);
            if (!found?.formula) return;
            const { formula, cache } = found;
            assert_safe_formula_cells(formula_budget, 1);
            assert_safe_xlsx_formula_xml_bytes(formula.inner_end - formula.inner_start);
            const text = edit ? edit.value.slice(1) : xml_character_data(xml, formula.inner_start, formula.inner_end);
            if (edit) pending?.delete(row * 16_384 + col);
            if (text !== '') assert_safe_xlsx_formula_text(text);
            const type = get_tag_attr(xml, formula.start, formula.inner_start, 't');
            const attr = (key: string) => get_tag_attr(xml, formula.start, formula.inner_start, key);
            const reference = attr('ref');
            const cm = get_tag_attr(xml, cell.start, cell.inner_start, 'cm');
            const cell_type = get_tag_attr(xml, cell.start, cell.inner_start, 't');
            const cached = group_cache_value(xml, cache, cell_type, type === 'array');
            const defer = cached === undefined && type === 'shared' && reference === null;
            if (!defer) collect_group(formulaCache, sheet_index, row, col, type, reference, text, cm,
                cell_type, cached, attr, groups);
            formulas.push({
                ...(defer ? { uncachedSharedCm: cm } : {}),
                row,
                col,
                type,
                reference,
                sharedIndex: get_tag_attr(xml, formula.start, formula.inner_start, 'si'),
                text,
                dataTableInputs: type === 'dataTable'
                    ? ['r1', 'r2'].flatMap((attribute) => {
                        const input = get_tag_attr(
                            xml,
                            formula.start,
                            formula.inner_start,
                            attribute,
                        );
                        return input === null ? [] : [`=${input}`];
                    })
                    : [],
            });
        },
    });
    if (pending) for (const edit of pending.values()) {
        if (!is_xlsx_formula_edit(edit)) continue;
        assert_safe_formula_cells(formula_budget, 1);
        if (edit.renamed_spill ?? spill_formula(edit.value)) (formulaCache.dynamic ??= []).push(spill_origin(edit.row, edit.col));
        formulas.push({
            row: edit.row, col: edit.col, text: edit.value.slice(1),
            type: null, reference: null, sharedIndex: null, dataTableInputs: [],
        });
    }
    // Followers translate their master's text here and again in each caller's
    // loop over these formulas; charge the expansion before any of it.
    charge_shared_formula_expansion(formula_budget, shared_formula_expansion(formulas));

    const shared_masters = new Map<
        string,
        { readonly row: number; readonly col: number; readonly text: string }
    >();
    for (const formula of formulas) {
        if (
            formula.type === 'shared'
            && formula.reference !== null
            && formula.sharedIndex !== null
            && formula.text !== ''
        ) {
            shared_masters.set(formula.sharedIndex, formula);
        }
    }

    const dependencies: number[] = [];
    const three_d: number[] = [];
    for (const formula of formulas) {
        let effective: string | undefined;
        let translated_master: string | undefined;
        if (formula.type === 'shared' && formula.reference === null) {
            const master = formula.sharedIndex === null
                ? undefined
                : shared_masters.get(formula.sharedIndex);
            if (master) {
                translated_master = master.text;
                effective = '=' + translate_a1_formula(
                    master.text,
                    formula.row - master.row,
                    formula.col - master.col,
                );
            }
        } else if (formula.text !== '') {
            effective = `=${formula.text}`;
        }
        if (formula.uncachedSharedCm !== undefined) {
            collect_group(formulaCache, sheet_index, formula.row, formula.col, 'shared', null, effective ?? '',
                formula.uncachedSharedCm, null, undefined, () => null, groups);
        }
        if (!tables && effective?.includes('[')) formulaCache.onEdit.push(formula.row, formula.col);
        for (const formula_text of [
            ...(effective === undefined ? [] : [effective]),
            ...formula.dataTableInputs,
        ]) {
            if (translated_master !== undefined) assert_safe_shared_translation(formula_text, translated_master);
            else assert_safe_xlsx_formula_text(formula_text);
            collect_formula_dependencies(
                formula_budget, formula_text, formula.row, formula.col, sheet_index, sheet_names,
                dependencies, three_d, formulaCache, names,
                formula.type === 'shared' ? translated_master ?? formula.text : undefined, tables,
            );
        }
    }
    return { dependencies, threeD: three_d, formulas, formulaCache };
}

// Without workbook.xml, treat possible name readers as unresolved.
export function standalone_formula_dependencies(
    xml: Uint8Array, name: string, sheet_data = scan_worksheet_structure(xml).sheet_data,
) {
    return worksheet_formula_dependencies(xml, 0, [name], create_workbook_budget(), sheet_data,
        new DefinedNameCollector(new Uint8Array(), [name]));
}

/** The same graph inputs as the reader, without materializing worksheet values. */
export function worksheet_formula_dependencies(
    xml: Uint8Array,
    sheet_index: number,
    sheet_names: readonly string[],
    formula_budget: WorkbookBudget = create_workbook_budget(),
    sheet_data = scan_worksheet_structure(xml).sheet_data,
    names?: DefinedNameCollector,
    replacements?: readonly XlsxCellEdit[],
    tables?: TableDependencies, groups?: GroupContext,
) {
    if (!sheet_data) return {};
    const state = worksheet_formula_state(
        xml, sheet_data, sheet_names[sheet_index], sheet_index, sheet_names, formula_budget, names, replacements, tables, groups,
    );
    // Keep formulas without dependencies too. A grouped fallback needs all
    // anchors, even on other sheets. The XML need not be in coordinate order.
    const cells = new Set(state.formulas.map(cell => cell.row * 16_384 + cell.col));
    const formulaCells: number[] = [];
    for (const cell of [...cells].sort((a, b) => a - b)) {
        formulaCells.push(Math.floor(cell / 16_384), cell % 16_384);
    }
    return {
        formulaDependencies: state.dependencies,
        optionalFormulaDependencies: state.threeD,
        formulaCache: state.formulaCache,
        formulaCells,
    };
}

/**
 * Materialize ordinary cell edits for formulas that must follow moved cells.
 * Formula cells inside the moved source range are content of the move and keep
 * their own formula text; explicit user edits likewise win over derived edits.
 */
export function worksheet_formula_move_edits(
    xml: Uint8Array,
    sheet_index: number,
    sheet_names: readonly string[],
    moves: readonly XlsxFormulaCellMove[],
    excluded: ReadonlySet<string>,
    formula_budget: WorkbookBudget = create_workbook_budget(),
): XlsxCellEdit[] {
    const sheet_data = scan_worksheet_structure(xml).sheet_data;
    if (!sheet_data || moves.length === 0) return [];
    const state = worksheet_formula_state(
        xml,
        sheet_data,
        sheet_names[sheet_index],
        sheet_index,
        sheet_names,
        formula_budget,
    );
    const moved_sources = new Set(moves.map(
        (move) => `${move.sheetIndex}:${move.sourceRow}:${move.sourceColumn}`,
    ));
    const retarget_formula = compile_a1_formula_move_retargeter(sheet_names, moves);
    const shared_masters = new Map<string, WorksheetFormulaCell>();
    for (const formula of state.formulas) {
        if (
            formula.type === 'shared'
            && formula.reference !== null
            && formula.sharedIndex !== null
            && formula.text !== ''
        ) shared_masters.set(formula.sharedIndex, formula);
    }

    const spills = new Set(state.formulaCache.dynamic?.map(o => o.firstRow * 16384 + o.firstColumn));
    const edits: XlsxCellEdit[] = [];
    for (const formula of state.formulas) {
        if (formula.dataTableInputs.some(
            (input) => retarget_formula(input, sheet_index) !== input,
        )) {
            throw grouped_formula_error(formula.row, formula.col, 'dataTable');
        }
        const key = `${formula.row}:${formula.col}`;
        if (excluded.has(key) || moved_sources.has(`${sheet_index}:${key}`)) continue;
        let effective: string | undefined;
        if (formula.type === 'shared' && formula.reference === null) {
            const master = formula.sharedIndex === null
                ? undefined
                : shared_masters.get(formula.sharedIndex);
            if (master) {
                effective = '=' + translate_a1_formula(
                    master.text,
                    formula.row - master.row,
                    formula.col - master.col,
                );
            }
        } else if (formula.text !== '') {
            effective = `=${formula.text}`;
        }
        if (effective === undefined) continue;
        const rewritten = retarget_formula(effective, sheet_index);
        if (rewritten === effective) continue;
        if (
            formula.type === 'array'
            || formula.type === 'dataTable'
            || (formula.type === 'shared' && formula.reference !== null)
        ) {
            throw grouped_formula_error(
                formula.row,
                formula.col,
                formula.type === 'dataTable' ? 'dataTable'
                    : formula.type === 'array' ? 'array' : 'shared',
            );
        }
        edits.push({ row: formula.row, col: formula.col, value: rewritten });
    }
    return edits;
}

/** Where a cell range sits against a worksheet's Excel tables. */
export type ExcelTablePlacement =
    | { readonly kind: 'outside' }
    | { readonly kind: 'inside' | 'straddles'; readonly table: string };

/** 0-based inclusive cell rectangle. */
export interface CellArea {
    readonly first_row: number;
    readonly last_row: number;
    readonly first_col: number;
    readonly last_col: number;
}

/**
 * Materialize formula edits caused by Header Row column renames.
 *
 * `table_placement` says where a formula sits against the sheet's Excel
 * tables; it is asked only about a formula whose rewrite depends on it. A
 * formula inside a table keeps its unqualified references, which Excel reads
 * as the table's own columns. A shared or array group that lies partly in a
 * table cannot keep them for some cells and not others, so it refuses.
 */
export function worksheet_structured_formula_rename_edits(
    xml: Uint8Array,
    sheet_index: number,
    sheet_names: readonly string[],
    renames: readonly StructuredFormulaColumnRename[],
    excluded: ReadonlySet<string>,
    formula_budget: WorkbookBudget = create_workbook_budget(),
    table_placement: (area: CellArea) => ExcelTablePlacement = () => ({ kind: 'outside' }),
): XlsxCellEdit[] {
    const sheet_data = scan_worksheet_structure(xml).sheet_data;
    if (!sheet_data || renames.length === 0) return [];
    const state = worksheet_formula_state(
        xml,
        sheet_data,
        sheet_names[sheet_index],
        sheet_index,
        sheet_names,
        formula_budget,
    );
    const shared_masters = new Map<string, WorksheetFormulaCell>();
    for (const formula of state.formulas) {
        if (
            formula.type === 'shared'
            && formula.reference !== null
            && formula.sharedIndex !== null
            && formula.text !== ''
        ) shared_masters.set(formula.sharedIndex, formula);
    }
    const spills = new Set(state.formulaCache.dynamic?.map(o => o.firstRow * 16384 + o.firstColumn));
    const edits: XlsxCellEdit[] = [];
    for (const formula of state.formulas) {
        const key = `${formula.row}:${formula.col}`;
        if (excluded.has(key)) continue;
        let effective: string | undefined;
        if (formula.type === 'shared' && formula.reference === null) {
            const master = formula.sharedIndex === null
                ? undefined
                : shared_masters.get(formula.sharedIndex);
            if (master) {
                effective = '=' + translate_a1_formula(
                    master.text,
                    formula.row - master.row,
                    formula.col - master.col,
                );
            }
        } else if (formula.text !== '') {
            effective = `=${formula.text}`;
        }
        if (effective === undefined) continue;
        let rewritten = retarget_renamed_structured_formula(
            effective,
            sheet_index,
            sheet_names,
            renames,
        );
        if (rewritten === effective) continue;
        // Rewriting the shared master updates every follower without detaching
        // them into copies of the translated formula.
        if (formula.type === 'shared' && formula.reference === null) continue;
        const qualified_only = retarget_renamed_structured_formula(
            effective,
            sheet_index,
            sheet_names,
            renames,
            { unqualified: false },
        );
        if (qualified_only !== rewritten) {
            // A group master speaks for every cell of its group.
            const group = formula.reference === null
                ? undefined
                : a1_formula_reference_at(formula.reference, 0);
            const area: CellArea = group !== undefined && group.length === formula.reference!.length
                ? {
                    first_row: group.reference.firstRow,
                    last_row: group.reference.lastRow,
                    first_col: group.reference.firstColumn,
                    last_col: group.reference.lastColumn,
                }
                : { first_row: formula.row, last_row: formula.row, first_col: formula.col, last_col: formula.col };
            const placement = table_placement(area);
            if (placement.kind === 'straddles') {
                throw new Error(
                    `Cannot rename this column: the formula in ${cell_reference(formula.row, formula.col)} `
                    + `is shared with cells inside and outside the Excel table "${placement.table}", `
                    + 'where a column reference names the table\'s own column. Edit the formula in Excel first.',
                );
            }
            if (placement.kind === 'inside') rewritten = qualified_only;
            if (rewritten === effective) continue;
        }
        if (formula.type === 'dataTable') {
            throw grouped_formula_error(formula.row, formula.col, 'dataTable');
        }
        edits.push({
            row: formula.row,
            col: formula.col,
            value: rewritten,
            renamed_spill: spills.has(formula.row * 16384 + formula.col),
            ...(formula.type === 'array'
                || (formula.type === 'shared' && formula.reference !== null)
                ? { preserve_formula_group: true }
                : {}),
        });
    }
    return edits;
}

/** Remove only cached results for formula cells selected by workbook planning. */
export function remove_formula_cached_values(
    xml: Uint8Array,
    cells: readonly { readonly row: number; readonly column: number }[],
): Uint8Array {
    return update_formula_cached_values(xml, cells, []);
}

/** Replace or remove selected formula caches without changing formula source. */
export function update_formula_cached_values(
    xml: Uint8Array,
    cells: readonly { readonly row: number; readonly column: number }[],
    updates: readonly {
        readonly row: number;
        readonly column: number;
        readonly value: string;
    }[],
): Uint8Array {
    if (cells.length === 0) return xml;
    const sheet_data = scan_worksheet_structure(xml).sheet_data;
    if (!sheet_data) return xml;
    const wanted = new Set(cells.map(({ row, column }) => `${row}:${column}`));
    const values = new Map(updates.map(
        ({ row, column, value }) => [`${row}:${column}`, value],
    ));
    return rewrite_formula_cached_values(xml, sheet_data, wanted, values);
}

/**
 * Apply cell edits to one worksheet's XML, returning the new XML.
 *
 * Throws if the document has no `<sheetData>` — that is not a worksheet we
 * understand well enough to edit safely, and refusing is better than writing a
 * file Excel will reject.
 */
export function apply_cell_edits(
    xml: string,
    edits: readonly XlsxCellEdit[],
    options: XlsxWriteOptions,
): string;
export function apply_cell_edits(
    xml: Uint8Array,
    edits: readonly XlsxCellEdit[],
    options: XlsxWriteOptions,
    source_formula_tags?: FormulaTagSummary,
    on_row_elements?: (index: RowElementIndex) => void,
): Uint8Array;
export function apply_cell_edits(
    source: Uint8Array | string,
    edits: readonly XlsxCellEdit[],
    options: XlsxWriteOptions,
    /**
     * The caller's `<f` summary of its source bytes. Used only while the
     * writer still reads that same array, never after a rewrite. Identity
     * cannot see in-place writes, so the caller must not change those bytes
     * during the call.
     */
    source_formula_tags?: FormulaTagSummary,
    /** Told where the written worksheet's rows are, unless the edits add one. */
    on_row_elements?: (index: RowElementIndex) => void,
): Uint8Array | string {
    if (edits.length === 0) return source;
    const return_text = typeof source === 'string';
    const xml = return_text ? Buffer.from(source, 'utf8') : source;
    const updated = apply_cell_edits_bytes(
        xml,
        canonical_edits(edits),
        options,
        source_formula_tags,
        on_row_elements,
    );
    return return_text ? utf8_text(updated) : updated;
}

/** Grouped ranges of `xml`, reusing the caller's summary only for these same bytes. */
function source_grouped_ranges(
    xml: Uint8Array,
    summary: FormulaTagSummary | undefined,
): GroupedRange[] {
    return summary?.xml === xml ? summary.grouped_ranges : grouped_formula_ranges(xml);
}

function apply_cell_edits_bytes(
    xml: Uint8Array,
    edits: readonly XlsxCellEdit[],
    options: XlsxWriteOptions,
    source_formula_tags?: FormulaTagSummary,
    on_row_elements?: (index: RowElementIndex) => void,
): Uint8Array {
    const structure = scan_worksheet_structure(xml);
    const sheet_data = structure.sheet_data;
    if (!sheet_data) {
        const first = structure.missing_sheet_data_refusal;
        if (first !== undefined) throw new OoxmlRefusalError(first.code);
        throw new Error('Worksheet XML has no <sheetData> element');
    }
    const {
        inner_end,
        start: element_start,
        end: element_end,
    } = sheet_data;
    const sheet_data_open = utf8_text(xml, element_start, sheet_data.inner_start);
    const sheet_data_name = /^<([^\s/>]+)/.exec(sheet_data_open)?.[1] ?? 'sheetData';
    const namespace_prefix = sheet_data_name.includes(':')
        ? `${sheet_data_name.slice(0, sheet_data_name.indexOf(':'))}:`
        : '';
    const self_closing = sheet_data.inner_start === sheet_data.end;

    // An empty `<sheetData/>` has nowhere to splice into, so expand it to a pair
    // first and re-derive the offsets from the expanded document.
    //
    // The open tag is rebuilt from the original rather than written as a bare
    // `<sheetData>`: the element may legitimately carry attributes — a namespace
    // declaration that its descendants rely on, or vendor metadata — and emitting
    // a bare tag dropped every one of them. This module's whole contract is that
    // it changes the cells it was asked to change and nothing else.
    if (self_closing) {
        const open_tag = utf8_text(xml, element_start, element_end).replace(/\/\s*>$/, '>');
        const expanded = apply_utf8_splices(xml, [{
            start: element_start,
            end: element_end,
            text: `${open_tag}</${sheet_data_name}>`,
        }]);
        return apply_cell_edits_bytes(expanded, edits, options, source_formula_tags, on_row_elements);
    }

    // Formula caches are rewritten as a separate streaming pass before cell
    // edits retain spans. Group followers may number in the millions; folding
    // them into the ordinary splice list retained several objects per cell.
    const grouped_formula_edit_keys = new Set(edits.flatMap((edit) => (
        edit.preserve_formula_group === true ? [`${edit.row}:${edit.col}`] : []
    )));
    if (
        options.formula_result_invalidations === undefined
        || options.formula_result_invalidations.length > 0
        || (grouped_formula_edit_keys.size > 0
            && options.formula_group_caches_invalidated !== true)
    ) {
        // Without a workbook plan, this sheet's formula dependencies are read
        // between validation and the rewrite, so validation runs first on its
        // own. A planned save has nothing in between: its validation shares
        // the rewrite's measuring scan of these same bytes.
        const unplanned = options.formula_result_invalidations === undefined;
        if (unplanned) assert_writable_sheet_data(xml, structure);
        const prepare = (): FormulaCacheRewrite => {
            const direct_invalidated_formula_keys = unplanned
                ? new Set(compile_workbook_formula_graph([standalone_formula_dependencies(
                    xml, options.sheet_name ?? '', sheet_data,
                )]).invalidatedBy(edits.map((edit) => ({
                    sheetIndex: 0,
                    row: edit.row,
                    column: edit.col,
                    writesFormula: edit.renamed_spill === undefined && is_xlsx_formula_edit(edit), value: edit.value,
                }))).forSheet(0).keys())
                : new Set((options.formula_result_invalidations ?? []).map(
                    ({ row, column }) => `${row}:${column}`,
                ));
            // An edited cell's element is replaced whole below, which reads the date
            // it holds now to fill a typed date's missing parts: leave its cache be.
            for (const edit of edits) direct_invalidated_formula_keys.delete(`${edit.row}:${edit.col}`);
            for (const key of grouped_formula_edit_keys) direct_invalidated_formula_keys.add(key);
            const calculated_formula_results = new Map(
                (options.formula_result_updates ?? []).map(
                    ({ row, column, value }) => [`${row}:${column}`, value],
                ),
            );
            return prepare_formula_cache_rewrite(
                xml,
                sheet_data,
                direct_invalidated_formula_keys,
                calculated_formula_results,
                source_grouped_ranges(xml, source_formula_tags),
            );
        };
        const rewritten = unplanned
            ? run_formula_cache_rewrite(xml, sheet_data, prepare())
            : validated_formula_cache_rewrite(xml, structure, prepare);
        return apply_cell_edits_bytes(rewritten, edits, {
            ...options,
            formula_result_invalidations: [],
            formula_group_caches_invalidated: true,
        }, source_formula_tags, on_row_elements);
    }

    // Group edits by row before scanning, so cell spans are retained only for
    // coordinates this save can touch. The scan still sees every `<c r>` once to
    // validate its owner and to capture edited coordinates without a second pass.
    const by_row = new Map<number, XlsxCellEdit[]>();
    for (const e of edits) {
        const list = by_row.get(e.row);
        if (list) list.push(e);
        else by_row.set(e.row, [e]);
    }
    const cells_by_row = new Map<number, Map<number, Span>>();
    // Where a file names a cell twice, the element before the last: the one
    // that shows once the last is taken out.
    const shadowed = new Map<string, Span>();
    const rows = assert_writable_sheet_data(xml, structure, {
        capture_cell: (row) => by_row.has(row),
        on_cell: (row, col, cell) => {
            let cells = cells_by_row.get(row);
            if (!cells) {
                cells = new Map();
                cells_by_row.set(row, cells);
            }
            const earlier = cells.get(col);
            if (earlier !== undefined) shadowed.set(`${row}:${col}`, earlier);
            cells.set(col, cell);
        },
    });

    const splices: Splice[] = [];
    const new_rows: Array<{ row: number; text: string }> = [];
    const calculated_formula_results = new Map(
        (options.formula_result_updates ?? []).map(
            ({ row, column, value }) => [`${row}:${column}`, value],
        ),
    );
    const grouped_ranges = source_grouped_ranges(xml, source_formula_tags);
    const grouped_range_index = grouped_ranges.length > 0
        ? new GroupedFormulaKindIndex(grouped_ranges)
        : undefined;

    // Ahead of every row and cell lookup, because a grouped formula's range can
    // cover coordinates that have no `<c>` — and, if the whole row is sparse, no
    // `<row>` either. Left inside the existing-cell branch, those edits reached
    // the insertion paths instead and wrote a literal into the middle of an array
    // formula's result range, which is the corruption the refusal exists to stop.
    const merged = merged_follower_ranges(xml);
    const merged_index = merged_follower_index(merged);
    for (const e of edits) {
        const grouped = grouped_range_index?.kindAt(e.row, e.col) ?? null;
        if (grouped && !(
            is_xlsx_formula_edit(e)
            && (grouped === 'shared'
                || (grouped === 'array' && e.preserve_formula_group === true))
        )) {
            throw grouped_formula_error(e.row, e.col, grouped);
        }
        // Same sweep, same reason: a merged follower usually has no `<c>` of its
        // own, so nothing downstream would ever meet it.
        if (merged_index?.has(e.row, e.col)) {
            throw new Error(
                `Cannot edit ${cell_reference(e.row, e.col)}: it is covered by a merged `
                + 'cell, which shows the value of its top-left cell. Edit that cell '
                + 'instead, or unmerge the range in Excel.',
            );
        }
    }

    // A numbered row can legally own cells whose references name other rows. If
    // edits address more than one of those logical rows, they still mutate one
    // physical owner. Collect its inserts once so opening-tag rewrites and cell
    // insertions cannot overlap at stale offsets.
    const inserts_by_owner = new Map<Span, Array<{ row: number; col: number; text: string }>>();

    for (const [row, row_edits] of by_row) {
        const row_spans = rows.get(row);
        if (!row_spans || row_spans.length === 0) {
            // Whole row absent: synthesize it, with its cells in column order.
            const cells = [...row_edits]
                .sort((a, b) => a.col - b.col)
                .map((e) => {
                    const text = build_cell_xml(
                        e.row,
                        e.col,
                        e,
                        e.moved_style || null,
                        options,
                        false,
                        false,
                        calculated_formula_results.get(`${e.row}:${e.col}`),
                        namespace_prefix,
                    );
                    options.on_cell_written?.(e.row, e.col, null, text);
                    return text;
                })
                .join('');
            new_rows.push({
                row,
                text: `<${namespace_prefix}row r="${row + 1}">${cells}</${namespace_prefix}row>`,
            });
            continue;
        }

        // Merged across every element claiming this row, last-wins per column —
        // the reader's rule exactly, since it keys each `<c r=…>` into a map as it
        // scans and never decides anything at row granularity.
        const cells = cells_by_row.get(row) ?? new Map<number, Span>();
        // New coordinates go into the element the reader treats as authoritative
        // for anything it already holds: the last one.
        const row_span = row_spans[row_spans.length - 1];

        for (const e of row_edits) {
            const cell_span = cells.get(e.col);
            if (cell_span) {
                // Existing cell: keep its style index, replace the element. Any
                // plain `<f>` it carried is dropped with it — the agreed putexcel
                // behavior, where writing a value replaces the formula.
                //
                // Grouped formulas are different. Replacing a master can break
                // other cells. A shared follower may be detached only by an
                // explicit formula edit; literals remain refused.
                const grouped = grouped_formula_kind(
                    xml,
                    cell_span.inner_start,
                    cell_span.inner_end,
                );
                const preserves_group = grouped
                    && e.preserve_formula_group === true
                    && is_xlsx_formula_edit(e)
                    && grouped.kind !== 'dataTable';
                if (grouped && !preserves_group && !(
                    grouped.kind === 'shared'
                    && !grouped.shared_master
                    && is_xlsx_formula_edit(e)
                )) {
                    throw grouped_formula_error(e.row, e.col, grouped.kind);
                }
                const cell_open_tag = opening_tag_text(xml, cell_span);
                const xf = e.moved_style !== undefined ? e.moved_style || null : existing_style(cell_open_tag);
                const existing_type = get_attr(cell_open_tag, 't');
                const text = preserves_group
                    ? build_grouped_formula_cell_xml(xml, cell_span, e.value, cell_reference(e.row, e.col))
                    : build_cell_xml(
                        e.row,
                        e.col,
                        e,
                        xf,
                        options,
                        existing_type === 'b',
                        existing_type === 'd',
                        calculated_formula_results.get(`${e.row}:${e.col}`),
                        namespace_prefix,
                        existing_date_serial(xml, cell_span, existing_type, xf, options),
                    );
                splices.push({ start: cell_span.start, end: cell_span.end, text });
                const left = text === '' ? shadowed.get(`${e.row}:${e.col}`) : undefined;
                options.on_cell_written?.(e.row, e.col, {
                    name: /^<([^\s/>]+)/.exec(cell_open_tag)?.[1] ?? 'c',
                    open: cell_open_tag,
                    inner: cell_span.inner_end > cell_span.inner_start
                        ? utf8_text(xml, cell_span.inner_start, cell_span.inner_end)
                        : '',
                }, left === undefined ? text : utf8_text(xml, left.start, left.end), left !== undefined);
            } else {
                let inserts = inserts_by_owner.get(row_span);
                if (!inserts) {
                    inserts = [];
                    inserts_by_owner.set(row_span, inserts);
                }
                const text = build_cell_xml(
                    e.row,
                    e.col,
                    e,
                    e.moved_style || null,
                    options,
                    false,
                    false,
                    calculated_formula_results.get(`${e.row}:${e.col}`),
                    namespace_prefix,
                );
                inserts.push({ row: e.row, col: e.col, text });
                options.on_cell_written?.(e.row, e.col, null, text);
            }
        }
    }

    for (const [row_span, inserts] of inserts_by_owner) {
        // New cells within an existing row must land in ascending column order:
        // Excel tolerates out-of-order `<c>` in many builds but the schema
        // specifies sorted, and some consumers (and Excel's own repair check) do
        // not. Insert each before the first existing cell of a higher column,
        // falling back to the row's end.
        // Sorted, because several inserts landing in the same gap share a splice
        // offset and `apply_utf8_splices` then keeps them in the order they arrived —
        // which is the caller's edit order, not the column order the schema wants.
        inserts.sort((a, b) => (a.col - b.col) || (a.row - b.row));
        // `spans` caches the row's occupied column range. It is an optimization hint
        // that Excel recomputes, but a *stale* one is a lie about the row: an insert
        // outside the cached range left `spans="1:1"` on a row now reaching C, and
        // readers that trust it (ours does not; others do) never see the new cell.
        // Dropped rather than recomputed — the correct value depends on cells this
        // splice does not enumerate, and absent is a legal spelling that means
        // "work it out", while wrong is not.
        const row_open_tag = opening_tag_text(xml, row_span);
        const drop_spans = get_attr(row_open_tag, 'spans') !== null;
        if (row_span.inner_start === row_span.end) {
            // `<row r="5" ht="20"/>` — a valid empty row, which is what a row given
            // a height or a format but no cells looks like. There is no `</row>` to
            // insert before, so the element is replaced by a paired one keeping its
            // attributes; computing an offset from `'</row>'.length` here would
            // splice into the middle of the opening tag and emit malformed XML.
            const open_tag = drop_spans ? remove_attr(row_open_tag, 'spans') : row_open_tag;
            const row_name = /^<([^\s/>]+)/.exec(open_tag)?.[1]
                ?? `${namespace_prefix}row`;
            const attributes = open_tag.slice(row_name.length + 1, open_tag.length - 2);
            splices.push({
                start: row_span.start,
                end: row_span.end,
                text: `<${row_name}${attributes}>${inserts.map((i) => i.text).join('')}</${row_name}>`,
            });
            continue;
        }
        // Rewritten as its own splice for a paired row, whose opening tag this loop
        // otherwise leaves untouched.
        if (drop_spans) {
            splices.push({
                start: row_span.start,
                end: row_span.inner_start,
                text: remove_attr(row_open_tag, 'spans'),
            });
        }
        const ordering_cells = scan_cells(xml, row_span.inner_start, row_span.inner_end);
        for (const ins of inserts) {
            // The span's own content end, not `end - '</row>'.length`: an end tag may
            // legally be written `</row\n>`, and the subtraction then landed *inside*
            // it, splicing the new cell into the middle of the tag and emitting
            // malformed XML.
            let at = row_span.inner_end;
            let best: number | undefined;
            for (const [col, span] of ordering_cells) {
                if (col > ins.col && (best === undefined || span.start < best)) best = span.start;
            }
            if (best !== undefined) at = best;
            splices.push({ start: at, end: at, text: ins.text });
        }
    }

    // scan_rows adds each row number at its first physical occurrence.
    // Even with duplicate or unordered rows, this is the earliest span
    // claiming a higher number for every pending insertion below it.
    if (new_rows.length) {
        new_rows.sort((a, b) => a.row - b.row);
        let next = 0;
        const insert_before = (row: number, at: number) => {
            while (next < new_rows.length && new_rows[next].row < row) {
                splices.push({ start: at, end: at, text: new_rows[next++].text });
            }
        };
        for (const [row, spans] of rows) {
            insert_before(row, spans[0].start);
            if (next === new_rows.length) break;
        }
        insert_before(Infinity, inner_end);
    }

    if (new_rows.length === 0) on_row_elements?.(row_elements_after(rows, splices));
    return apply_utf8_splices(xml, splices);
}

/**
 * Where `scan_rows` finds the rows once `splices` are applied, from where it
 * found them before. The splices are all inside rows.
 */
function row_elements_after(rows: ReadonlyMap<number, readonly Span[]>, splices: readonly Splice[]): RowElementIndex {
    const ordered = in_order(splices);
    /** By how much the bytes after the first `i` splices move. */
    const moved = [0];
    for (const { start, end, text } of ordered) {
        moved.push(moved[moved.length - 1] + Buffer.byteLength(text, 'utf8') - (end - start));
    }
    const after = (at: number): number => {
        let low = 0;
        let high = ordered.length;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (ordered[middle].start < at) low = middle + 1;
            else high = middle;
        }
        return at + moved[low];
    };
    // A row several elements describe has no place, and keeps none.
    return index_row_elements(rows).map((value, at) => at % 3 === 0 || value === 0 ? value : after(value));
}

/** The order `splices` are applied in. A sort keeps the order of those it finds equal. */
function in_order(splices: readonly Splice[]): Splice[] {
    return [...splices].sort((a, b) => (a.start - b.start)
        || ((a.end === a.start ? 0 : 1) - (b.end === b.start ? 0 : 1)));
}

/**
 * Apply byte-offset splices with one output allocation. Every offset was computed
 * against the original worksheet, so unchanged ranges copy through verbatim.
 *
 * Ties preserve the old right-to-left splicer's result: same-offset inserts keep
 * source order, and an insert appears before a replacement sharing its start. The
 * latter is load-bearing when inserting a new cell before an existing `C1` while
 * also replacing `C1` itself.
 */
export function apply_utf8_splices(xml: Uint8Array, splices: readonly Splice[]): Uint8Array {
    if (splices.length === 0) return xml;
    const ordered = in_order(splices).map((splice) => ({ splice, bytes: Buffer.from(splice.text, 'utf8') }));
    let length = xml.length;
    let previous_end = 0;
    for (const { splice, bytes } of ordered) {
        if (!Number.isSafeInteger(splice.start)
            || !Number.isSafeInteger(splice.end)
            || splice.start < 0
            || splice.end < splice.start
            || splice.end > xml.length) {
            throw new RangeError(`Invalid UTF-8 splice range [${splice.start}, ${splice.end})`);
        }
        if (splice.start < previous_end) {
            throw new RangeError(`Overlapping UTF-8 splice at byte ${splice.start}`);
        }
        previous_end = splice.end;
        length += bytes.length - (splice.end - splice.start);
    }
    const out = Buffer.allocUnsafe(length);
    let input_at = 0;
    let output_at = 0;
    for (const { splice, bytes } of ordered) {
        const unchanged = xml.subarray(input_at, splice.start);
        out.set(unchanged, output_at);
        output_at += unchanged.length;
        out.set(bytes, output_at);
        output_at += bytes.length;
        input_at = splice.end;
    }
    out.set(xml.subarray(input_at), output_at);
    return out;
}

/**
 * Widen `<dimension ref="...">` to cover newly written cells.
 *
 * Excel treats `dimension` as a hint and recomputes it on load, but a stale one
 * makes Ctrl+End land short of the user's new data and confuses other readers —
 * including our own `parse_dimension`. Only widening is safe: shrinking would
 * require knowing that no other cell still occupies the old extent.
 */
export function widen_dimension(
    xml: string,
    min_row: number,
    min_col: number,
    max_row: number,
    max_col: number,
): string;
export function widen_dimension(
    xml: Uint8Array,
    min_row: number,
    min_col: number,
    max_row: number,
    max_col: number,
): Uint8Array;
export function widen_dimension(
    source: Uint8Array | string,
    min_row: number,
    min_col: number,
    max_row: number,
    max_col: number,
): Uint8Array | string {
    const return_text = typeof source === 'string';
    const xml = return_text ? Buffer.from(source, 'utf8') : source;
    // The live one: widening a commented-out `<dimension>` left the real extent
    // stale, which is what `<dimension>` is maintained here to prevent.
    const found = spreadsheetml_dimension(xml);
    if (found === null) return source;
    const { start, end } = found;
    const open_tag = utf8_text(xml, start, end);
    const m = get_attr(open_tag, 'ref')?.match(CELL_RANGE_RE);
    if (!m) return source;
    const cur_start_col = letter_to_index(upper_letters(m[1]));
    const cur_start_row = Number(m[2]) - 1;
    const cur_end_col = m[3] !== undefined ? letter_to_index(upper_letters(m[3])) : cur_start_col;
    const cur_end_row = m[4] !== undefined ? Number(m[4]) - 1 : cur_start_row;
    // Both corners, not just the bottom-right one: a sheet whose used range starts
    // at C3 and gets a value written into A1 still has to grow up and to the left,
    // or the recorded range excludes the cell we just wrote and readers that trust
    // `<dimension>` never see it.
    const start_col = Math.min(cur_start_col, min_col);
    const start_row = Math.min(cur_start_row, min_row);
    const end_col = Math.max(cur_end_col, max_col);
    const end_row = Math.max(cur_end_row, max_row);
    if (
        start_col === cur_start_col && start_row === cur_start_row
        && end_col === cur_end_col && end_row === cur_end_row
    ) return source;
    const ref = `${col_index_to_letter(start_col)}${start_row + 1}:${col_index_to_letter(end_col)}${end_row + 1}`;
    const updated = apply_utf8_splices(xml, [{
        start,
        end,
        text: replace_attr_value(open_tag, 'ref', ref),
    }]);
    return return_text ? utf8_text(updated) : updated;
}

/**
 * Set the worksheet's prospective bottom row after a validated tail rewrite.
 * Column extent only widens; row extent may shrink because the caller has
 * already proved every removed row is the physical suffix.
 */
export function set_dimension_row_extent(
    source: Uint8Array,
    last_row: number,
    last_col: number,
): Uint8Array {
    if (!Number.isSafeInteger(last_row) || last_row < 0
        || !Number.isSafeInteger(last_col) || last_col < 0) return source;
    const found = spreadsheetml_dimension(source);
    if (found === null) return source;
    const { start, end } = found;
    const open_tag = utf8_text(source, start, end);
    const match = get_attr(open_tag, 'ref')?.match(CELL_RANGE_RE);
    if (!match) return source;
    const start_col = letter_to_index(upper_letters(match[1]));
    const start_row = Number(match[2]) - 1;
    const current_end_col = match[3] === undefined
        ? start_col
        : letter_to_index(upper_letters(match[3]));
    const end_col = Math.max(current_end_col, last_col);
    const end_row = Math.max(start_row, last_row);
    const ref = `${col_index_to_letter(start_col)}${start_row + 1}:`
        + `${col_index_to_letter(end_col)}${end_row + 1}`;
    if (get_attr(open_tag, 'ref') === ref) return source;
    return apply_utf8_splices(source, [{
        start,
        end,
        text: replace_attr_value(open_tag, 'ref', ref),
    }]);
}
