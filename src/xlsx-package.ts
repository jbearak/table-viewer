import { parse_stored_cell, parse_string_item } from './xlsx-stored-cell';
import {
    own_stored_cell,
    stored_cell_reads_as,
    stored_xml_equal,
    type StoredCell,
    type StoredCellWrite,
    type StoredNumberReader,
    type StoredXmlContent,
} from './stored-cell';
import { parse_cell_key } from './cell-key';
import { content_digest } from './content-digest';
import { MAX_SAVED_CELLS, type XlsxSavedCells } from './xlsx-saved-cells';
import { row_xml_digest_reader, type RowXmlDigestReader } from './xlsx-row-digest';
import { createHash } from 'node:crypto';
import { output_walk_budget } from './formula-output-readers';
import { group_context } from './xlsx-formula-groups';
import { TableDependencies } from './xlsx-table-dependencies';
import { LayoutFormulaGraph } from './formula-layout-impact';
import { formula_moves_for_edit, moved_name_impact } from './formula-move-impact';
import { read_worksheet_excel_tables, type ExcelTableRectangle } from './xlsx-table-parts';
import { defined_name_collector } from './xlsx-defined-names';
import { moved_chart_parts } from './xlsx-chart-move';
import { RuleMoves } from './xlsx-rule-move';
import { move_worksheet_rules } from './xlsx-rule-write';
import {
    apply_utf8_splices,
    col_index_to_letter,
    encode_xml,
    update_formula_cached_values,
    worksheet_formula_dependencies,
    worksheet_formula_move_edits,
    worksheet_structured_formula_rename_edits,
    is_xlsx_formula_edit,
    type CellArea,
    type ExcelTablePlacement,
    worksheet_content_cells,
    worksheet_cell_value_sources,
    worksheet_cell_scopes,
    type WorksheetCellValueSource,
    type XlsxCarriedCellContent,
    writable_worksheet_sheet_data,
    worksheet_sheet_data_element,
    type XlsxCellEdit,
    type XlsxWrittenCellXml,
} from './xlsx-cell-write';
import {
    all_workbook_formula_cells_impact,
    compile_workbook_formula_graph,
    workbook_impact_with_cells,
    type WorkbookCellAddress,
    type WorkbookFormulaImpact,
    type WorkbookFormulaPlan,
    type FormulaDependencySheet,
} from './formula-dependencies';
import type { FormulaCalculationResult } from './formula-calculation';
import {
    a1_column_letters,
    compile_a1_formula_move_retargeter,
    compile_metadata_move_index,
    find_sheet_index,
    retarget_moved_metadata_formula,
    retarget_renamed_structured_formula,
    type StructuredFormulaColumnRename,
    type XlsxFormulaCellMove,
} from './xlsx-formula';
import {
    direct_child_elements,
    find_first_element,
    find_first_element_by_local_name,
    get_tag_attr,
    index_of_bytes,
    opening_tag_text,
    indexed_row_elements,
    scan_rows,
    utf8_text,
    worksheet_scan_input,
    xml_character_data,
    type RowElementIndex,
    type Span,
} from './ooxml-worksheet-scan';
import {
    create_number_format_resolver,
    get_style,
    is_valid_excel_date_serial,
    number_format_is_date,
    serial_to_iso,
} from './spreadsheet-format';
import {
    decode_xml,
    find_tag_end,
    get_attr as get_xml_attr,
    namespace_declarations,
    find_element_section,
    iter_elements,
    iter_elements_markup,
} from './ooxml-xml';
import { shallow_tree } from './ooxml-element-tree';
import { font_to_style, parse_xlsx_string_item } from './xlsx-rich-text';
import { xlsx_runs_require_inline_string } from './xlsx-cell-value';
import type { CellTextStyle } from './cell-content';
import {
    parse_styles,
    parse_workbook_xml,
    parse_written_cells,
    style_element_counter,
    resolve_part_path,
    worksheet_part_entries_from_package,
} from './parse-xlsx';
import type { DateMode } from './spreadsheet-format';
import { parse_relationships, part_name_key, rels_path_for_part, scan_relationships_document, type OoxmlRelationship } from './ooxml-relationships';
import {
    resolve_target,
    rewrite_excel_table_formulas,
    rewrite_workbook_defined_names,
    workbook_defined_names,
    xml_byte_encoding,
} from './xlsx-structural-support';
import {
    remove_hyperlink_relationships,
    replay_worksheet_links,
    shown_link_labels,
    type XlsxHyperlinkEdit,
} from './xlsx-hyperlink-write';
import type { AnchorWorksheetInput } from './formula-anchor-layout';
import {
    anchor_text,
    default_font_digit_width,
    moved_note_box,
    replay_shape_style,
    MAX_WORKSHEET_NOTES,
    scan_threaded_comments,
    scan_comment_refs,
    scan_vml_notes,
    worksheet_layout,
    worksheet_legacy_drawing_ids,
} from './xlsx-note-move';
import type { CommentRef, SheetLayout, ThreadedComment } from './xlsx-note-move';
import type { PendingRowId } from './pending-changes';
import type { PendingColumnId } from './worksheet-layout';
import {
    restructure_worksheet,
    WorksheetStructureRefusalError,
    type WorksheetCoordinateMap,
    type WorksheetRestructureResult,
    type WorksheetStructureLayout,
    type XlsxColumnFormat,
    type XlsxRowFormat,
} from './ooxml-surgery/worksheet-structure';
import { run_workbook_formula_stage } from './ooxml-surgery/workbook-formula-stage';
import { OoxmlRefusalError } from './ooxml-refusal';
import {
    apply_worksheet_edits,
    type WorksheetEditResult,
    type XlsxWorksheetRowChanges,
} from './ooxml-surgery';
import { ZipPackage, ZipPackageError } from './zip-package';
import { create_workbook_budget, MAX_XLSX_FORMULA_CHARACTERS } from './spreadsheet-safety';
import type { XlsxPendingRowFormat } from './pending-changes';

/**
 * Package-level (.xlsx container) side of `putexcel`-style saving.
 *
 * The ZIP package is indexed lazily. With verified formula topology, only
 * explicitly edited worksheets and worksheets containing invalidated formula
 * caches are inflated. Standalone callers without that hint scan worksheet
 * formulas one part at a time for correctness. Every unchanged local ZIP record
 * is copied verbatim, including opaque charts, images, pivots, and custom XML.
 */

function read_part_bytes(zip: ZipPackage, path: string): Uint8Array | null {
    try {
        return zip.read(path);
    } catch (error) {
        if (error instanceof ZipPackageError) throw new Error('Not a valid .xlsx file');
        throw error;
    }
}

function read_part_text(zip: ZipPackage, path: string): string | null {
    try {
        return zip.read_text(path);
    } catch (error) {
        if (error instanceof ZipPackageError) throw new Error('Not a valid .xlsx file');
        throw error;
    }
}

function part_encoding(bytes: Uint8Array, path: string): string {
    const { encoding, bom } = xml_byte_encoding(bytes);
    let declared: string | undefined = encoding === 'utf-8' ? undefined : encoding;
    if (declared === undefined && /^<\?xml[ \t\r\n]/.test(utf8_text(bytes, bom, Math.min(bytes.length, bom + 6)))) {
        // The declaration runs to the first `?>`, however much whitespace pads it.
        const end = index_of_bytes(bytes, '?>', bom);
        if (end === -1) {
            throw new Error(
                `Cannot save this workbook: its part ${path.replace(/^\//, '')} has an unterminated XML declaration. `
                + 'Re-saving the file in Excel will normally fix it.',
            );
        }
        declared = /\bencoding\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(utf8_text(bytes, bom, end))
            ?.slice(1).find((value) => value !== undefined);
    }
    return declared ?? 'utf-8';
}

// These declarations allow byte scans for XML delimiters. Stateful or
// unknown encodings cannot be edited reliably even by deleting byte ranges.
function can_remove_cache_bytes(declared: string): boolean {
    try {
        const encoding = new TextDecoder(declared).encoding;
        return !encoding.startsWith('utf-16') && encoding !== 'iso-2022-jp';
    } catch {
        return false;
    }
}

/**
 * Refuse to rewrite a part that is not UTF-8. Every edit here splices UTF-8
 * text, so under `encoding="ISO-8859-1"` it came out as mojibake, and a part
 * read as UTF-8 to be re-serialized turned an untouched `café` into `caf�`.
 * A byte-order mark or a declaration naming any other encoding refuses.
 */
function assert_utf8_part(bytes: Uint8Array, path: string): void {
    const declared = part_encoding(bytes, path);
    if (declared.toLowerCase() === 'utf-8') return;
    throw new Error(
        `Cannot save this workbook: its part ${path.replace(/^\//, '')} is encoded as `
        + `${declared}, and Table Viewer can only rewrite UTF-8 parts. `
        + 'Re-saving the file in Excel will normally fix it.',
    );
}

/** Replace a part. The bytes keep the original's prolog, so they are checked. */
function write_part_bytes(
    zip: ZipPackage,
    path: string,
    bytes: Uint8Array,
): boolean {
    assert_utf8_part(bytes, path);
    return zip.replace(path, bytes);
}

const strict_utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Refuse to rewrite a part as text unless its stored bytes are UTF-8. Every
 * text rewrite decodes the part, which turns any byte that is not UTF-8 into
 * U+FFFD, so a stray Latin-1 `é` anywhere in the part, even in a comment the
 * edit never touches, would be written back as `�`. Every path that rewrites a
 * part through text calls this on the bytes it decoded.
 */
function assert_rewritable_utf8(stored: Uint8Array, path: string): void {
    assert_utf8_part(stored, path);
    try {
        strict_utf8.decode(stored);
    } catch {
        throw new Error(
            `Cannot save this workbook: its part ${path.replace(/^\//, '')} is not valid UTF-8, `
            + 'and Table Viewer can only rewrite UTF-8 parts. '
            + 'Re-saving the file in Excel will normally fix it.',
        );
    }
}

/**
 * Replace a part read as text. Decoding dropped any byte-order mark, so the
 * part as stored is checked too.
 */
function write_part_text(zip: ZipPackage, path: string, text: string): boolean {
    const stored = read_part_bytes(zip, path);
    if (stored !== null) assert_rewritable_utf8(stored, path);
    return write_part_bytes(zip, path, Buffer.from(text, 'utf8'));
}

interface StyleElement {
    readonly open: string;
    readonly inner: string;
}

type StyleBinding = (name: string, attributes: readonly (readonly [string, string])[]) => string | undefined;

type CanonicalOpenToken = readonly [
    'open',
    string,
    readonly (readonly [string, string])[],
    boolean,
];

/** The styles part as `append_style_dependency_fingerprint` reads it: plain data. */
export interface AppendStyleTables {
    readonly present: boolean;
    readonly xfs: readonly StyleElement[];
    readonly fonts: readonly StyleElement[];
    readonly fills: readonly StyleElement[];
    readonly borders: readonly StyleElement[];
    readonly base_xfs: readonly StyleElement[];
    readonly number_formats: ReadonlyMap<number, StyleElement>;
    readonly root_token?: CanonicalOpenToken;
}

function style_elements(styles: string, section_name: string, element_name: string): StyleElement[] {
    // Live markup only, as `parse_styles` reads it, so index i here is style i there.
    const section = find_element_section(styles, section_name)?.inner;
    if (section === undefined) return [];
    const elements: StyleElement[] = [];
    // Capped as `parse_styles` caps its tables: `<fill/>` repeated millions of
    // times deflates to nothing, and each entry here is an allocation.
    const count = style_element_counter(section_name);
    iter_elements_markup(section, element_name, (open, inner) => {
        count();
        elements.push({ open, inner });
    });
    return elements;
}

/**
 * Canonicalize the subset of XML syntax used by style definitions. Attribute
 * order, quoting, insignificant inter-tag whitespace, comments and processing
 * instructions do not identify a style; element/attribute names and decoded
 * values do. This is deliberately narrower than a general XML canonicalizer.
 */
function canonical_style_markup(
    markup: string,
    used_prefixes?: Set<string>,
    binding?: StyleBinding,
): readonly unknown[] {
    const tokens: unknown[] = [];
    let position = 0;
    while (position < markup.length) {
        const open = markup.indexOf('<', position);
        const text = (open === -1 ? markup.slice(position) : markup.slice(position, open)).trim();
        if (text.length > 0) tokens.push(['text', decode_xml(text)]);
        if (open === -1) break;
        if (markup.startsWith('<!--', open)) {
            const end = markup.indexOf('-->', open + 4);
            position = end === -1 ? markup.length : end + 3;
            continue;
        }
        if (markup.startsWith('<?', open)) {
            const end = markup.indexOf('?>', open + 2);
            position = end === -1 ? markup.length : end + 2;
            continue;
        }
        if (markup.startsWith('<![CDATA[', open)) {
            const end = markup.indexOf(']]>', open + 9);
            const value_end = end === -1 ? markup.length : end;
            tokens.push(['text', markup.slice(open + 9, value_end)]);
            position = end === -1 ? markup.length : end + 3;
            continue;
        }
        const end = find_tag_end(markup, open);
        if (end === -1) {
            tokens.push(['malformed', markup.slice(open)]);
            break;
        }
        const tag = markup.slice(open, end + 1);
        const closing = tag.startsWith('</');
        const self_closing = /\/\s*>$/.test(tag);
        let cursor = closing ? 2 : 1;
        while (cursor < tag.length && /\s/.test(tag[cursor])) cursor += 1;
        const name_start = cursor;
        while (cursor < tag.length && !/[\s/>]/.test(tag[cursor])) cursor += 1;
        const name = tag.slice(name_start, cursor);
        const name_colon = name.indexOf(':');
        used_prefixes?.add(name_colon === -1 ? '' : name.slice(0, name_colon));
        if (closing) {
            tokens.push(['close', name]);
            position = end + 1;
            continue;
        }
        const attributes: Array<readonly [string, string]> = [];
        while (cursor < tag.length) {
            while (cursor < tag.length && /\s/.test(tag[cursor])) cursor += 1;
            if (cursor >= tag.length || tag[cursor] === '/' || tag[cursor] === '>') break;
            const attr_start = cursor;
            while (cursor < tag.length && !/[\s=/>]/.test(tag[cursor])) cursor += 1;
            const attr_name = tag.slice(attr_start, cursor);
            const attr_colon = attr_name.indexOf(':');
            if (attr_colon > 0 && !attr_name.startsWith('xmlns:')) {
                used_prefixes?.add(attr_name.slice(0, attr_colon));
            }
            while (cursor < tag.length && /\s/.test(tag[cursor])) cursor += 1;
            if (tag[cursor] !== '=') break;
            cursor += 1;
            while (cursor < tag.length && /\s/.test(tag[cursor])) cursor += 1;
            const quote = tag[cursor];
            if (quote !== '"' && quote !== "'") break;
            const value_start = ++cursor;
            const value_end = tag.indexOf(quote, value_start);
            if (value_end === -1) break;
            attributes.push([attr_name, decode_xml(tag.slice(value_start, value_end))]);
            cursor = value_end + 1;
        }
        attributes.sort(([left], [right]) => left.localeCompare(right));
        tokens.push(['open', name, attributes, self_closing]);
        const resolved = binding?.(name.slice(name_colon + 1), attributes);
        if (resolved !== undefined) tokens.push(['binding', resolved]);
        position = end + 1;
    }
    return tokens;
}

function parse_append_style_tables(styles: string | null): AppendStyleTables {
    if (styles === null) {
        return {
            present: false,
            xfs: [],
            fonts: [],
            fills: [],
            borders: [],
            base_xfs: [],
            number_formats: new Map(),
        };
    }
    const number_formats = new Map<number, StyleElement>();
    for (const element of style_elements(styles, 'numFmts', 'numFmt')) {
        const id = Number(get_xml_attr(element.open, 'numFmtId'));
        if (Number.isSafeInteger(id) && id >= 0) number_formats.set(id, element);
    }
    const root_start = styles.search(/<(?:[A-Za-z_][\w.-]*:)?styleSheet(?:\s|\/?>)/);
    const root_end = root_start === -1 ? -1 : find_tag_end(styles, root_start);
    const root_token = root_start === -1 || root_end === -1
        ? undefined
        : canonical_style_markup(styles.slice(root_start, root_end + 1)).find(
            (entry) => Array.isArray(entry) && entry[0] === 'open',
        ) as CanonicalOpenToken | undefined;
    return {
        present: true,
        xfs: style_elements(styles, 'cellXfs', 'xf'),
        fonts: style_elements(styles, 'fonts', 'font'),
        fills: style_elements(styles, 'fills', 'fill'),
        borders: style_elements(styles, 'borders', 'border'),
        base_xfs: style_elements(styles, 'cellStyleXfs', 'xf'),
        number_formats,
        ...(root_token === undefined ? {} : { root_token }),
    };
}

function append_style_dependency_fingerprint(
    tables: AppendStyleTables,
    cell_style_indexes: readonly (number | null)[],
    row_style_index?: number,
    binding?: StyleBinding,
): string {
    const selected = [...new Set([
        ...cell_style_indexes.map((style) => style ?? row_style_index ?? 0),
        ...(row_style_index === undefined ? [] : [row_style_index]),
    ])]
        .sort((left, right) => left - right);
    if (!tables.present) {
        return `sha256:${createHash('sha256').update(JSON.stringify({ selected })).digest('hex')}`;
    }
    const used_prefixes = new Set<string>();
    const canonical = (element: StyleElement | undefined): readonly unknown[] | null =>
        element === undefined ? null : canonical_style_markup(element.open + element.inner, used_prefixes, binding);
    const referenced = (xf: StyleElement, attribute: string): number => {
        const value = Number(get_xml_attr(xf.open, attribute) ?? 0);
        return Number.isSafeInteger(value) && value >= 0 ? value : -1;
    };
    const xf_dependencies = (xf: StyleElement | undefined): unknown => {
        if (xf === undefined) return null;
        const reference = (attribute: string): number => referenced(xf, attribute);
        const font = reference('fontId');
        const fill = reference('fillId');
        const border = reference('borderId');
        const number_format = reference('numFmtId');
        return {
            xf: canonical(xf),
            font: [font, canonical(tables.fonts[font])],
            fill: [fill, canonical(tables.fills[fill])],
            border: [border, canonical(tables.borders[border])],
            numberFormat: number_format < 164
                ? ['builtin', number_format]
                : [number_format, canonical(tables.number_formats.get(number_format))],
        };
    };
    const dependency = selected.map((index) => {
        const xf = tables.xfs[index];
        if (xf === undefined) return { index, missing: true };
        const direct = xf_dependencies(xf) as Record<string, unknown>;
        const base = referenced(xf, 'xfId');
        return {
            index,
            ...direct,
            // A cell XF inherits from cellStyleXfs. Fingerprinting the base tag
            // alone misses its own font/fill/border/custom-format references, so
            // include the same transitive dependency closure used for the cell XF.
            base: [base, xf_dependencies(tables.base_xfs[base])],
        };
    });
    let root: unknown = null;
    if (tables.root_token !== undefined) {
        const colon = tables.root_token[1].indexOf(':');
        used_prefixes.add(colon === -1 ? '' : tables.root_token[1].slice(0, colon));
        const namespaces = tables.root_token[2].filter(([name]) => name === 'xmlns'
                ? used_prefixes.has('')
                : name.startsWith('xmlns:')
                    && used_prefixes.has(name.slice('xmlns:'.length)));
        root = [tables.root_token[1], namespaces];
    }
    return `sha256:${createHash('sha256').update(JSON.stringify({ root, dependency })).digest('hex')}`;
}

function assert_valid_append_style_request(
    cell_style_indexes: readonly (number | null)[],
    row_style_index?: number,
): void {
    if (
        cell_style_indexes.length > 256
        || cell_style_indexes.some((style) => style !== null && (
            !Number.isSafeInteger(style) || style < 0
        ))
        || (row_style_index !== undefined && (
            !Number.isSafeInteger(row_style_index) || row_style_index < 0
        ))
    ) throw new Error('Invalid worksheet append style dependency request');
}

/** Recompute the style dependency fingerprint for an already captured template. */
export function xlsx_append_style_dependency_fingerprint(
    raw: Uint8Array,
    cell_style_indexes: readonly (number | null)[],
    row_style_index?: number,
): string {
    assert_valid_append_style_request(cell_style_indexes, row_style_index);
    let zip: ZipPackage;
    try {
        zip = ZipPackage.open(raw);
    } catch {
        throw new Error('Not a valid .xlsx file');
    }
    const styles = read_part_bytes(zip, '/xl/styles.xml');
    return append_style_dependency_fingerprint(
        parse_append_style_tables(
            styles === null ? null : Buffer.from(styles).toString('utf8'),
        ),
        cell_style_indexes,
        row_style_index,
    );
}

/** Retain only the styles part needed to re-key a reconciled append template. */
export function read_xlsx_append_style_tables(raw: Uint8Array | ZipPackage): AppendStyleTables {
    let zip: ZipPackage;
    try {
        zip = raw instanceof ZipPackage ? raw : ZipPackage.open(raw);
    } catch {
        throw new Error('Not a valid .xlsx file');
    }
    const styles = read_part_bytes(zip, '/xl/styles.xml');
    return parse_append_style_tables(styles === null ? null : Buffer.from(styles).toString('utf8'));
}

export function append_style_dependency_fingerprint_from(
    style_tables: AppendStyleTables,
    cell_style_indexes: readonly (number | null)[],
    row_style_index?: number,
): string {
    assert_valid_append_style_request(cell_style_indexes, row_style_index);
    return append_style_dependency_fingerprint(style_tables, cell_style_indexes, row_style_index);
}

function parse_append_style_index(raw: string, message: string): number {
    const normalized = raw.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');
    if (!/^[+-]?[0-9]+$/.test(normalized)) throw new Error(message);
    const parsed = Number(normalized);
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(message);
    return parsed;
}

/**
 * Capture the exact presentation dependency for rows admitted at the physical
 * worksheet tail. This reads the verified package, never the paged DataSource,
 * so a sparse or unloaded final row cannot silently lose its formatting.
 *
 * `anchor_row` names the source row to copy instead, for a Pending Inserted
 * Row ("Formatting inheritance"): the live source row above the insertion, or
 * the one below it when it is inserted directly below the Header Row. `null`
 * captures the default format (a header-only body). Absent, the template is
 * the last row that is not the Header Row, as appending has always used.
 */
export function capture_xlsx_append_row_format(
    raw: Uint8Array,
    sheet_index: number,
    source_row_count: number,
    column_count: number,
    header_source_row?: number,
    viewer_row_height?: number,
    anchor_row?: number | null,
    row_elements?: RowElementIndex,
): XlsxPendingRowFormat {
    return xlsx_append_row_format_reader(raw, sheet_index, [{
        source_row_count,
        column_count,
        ...(header_source_row === undefined ? {} : { header_source_row }),
        ...(viewer_row_height === undefined ? {} : { viewer_row_height }),
        ...(anchor_row === undefined ? {} : { anchor_row }),
    }], row_elements)(0);
}

/** One {@link capture_xlsx_append_row_format} request, for {@link xlsx_append_row_format_reader}. */
export interface XlsxAppendRowFormatRequest {
    readonly source_row_count: number;
    readonly column_count: number;
    readonly header_source_row?: number;
    readonly viewer_row_height?: number;
    readonly anchor_row?: number | null;
}

/**
 * {@link capture_xlsx_append_row_format} for several rows of one worksheet,
 * opening the package and reading the worksheet once for all of them. That is
 * done up front, and each request's own checks run only when it is read, so a
 * caller reading rows in order sees the first row's error or mismatch first,
 * as it did with one capture per row.
 *
 * For `row_elements`, see {@link xlsx_saved_append_row_reader}.
 */
export function xlsx_append_row_format_reader(
    raw: Uint8Array,
    sheet_index: number,
    requests: readonly XlsxAppendRowFormatRequest[],
    row_elements?: RowElementIndex,
): (index: number) => XlsxPendingRowFormat {
    return xlsx_saved_append_row_reader(raw, sheet_index, requests, row_elements).format_at;
}

const COMMENTS_RELATIONSHIP_SUFFIX = '/relationships/comments';
const THREADED_COMMENT_RELATIONSHIP
    = 'http://schemas.microsoft.com/office/2017/10/relationships/threadedComment';
const NOTE_REF = /^\$?([A-Za-z]{1,3})\$?([1-9][0-9]{0,6})$/;

/**
 * The 0-based rows of a worksheet that a note or threaded comment is attached
 * to. Throws when a notes part cannot be read, so a caller that removes rows
 * refuses instead of leaving a note on a row that is gone.
 */
function worksheet_note_rows(zip: ZipPackage, sheet_path: string): ReadonlySet<number> {
    return new Set(worksheet_note_cells(zip, sheet_path).map((cell) => cell.row));
}

function unreadable_notes(): never {
    throw new Error('Table Viewer could not read the notes on this worksheet.');
}

/** The part's bytes, refused unless they are UTF-8 the scanners can read. */
function note_bytes(zip: ZipPackage, path: string): Uint8Array | null {
    const bytes = read_part_bytes(zip, path);
    if (bytes === null) return null;
    try {
        assert_utf8_part(bytes, path);
    } catch {
        unreadable_notes();
    }
    return bytes;
}

/**
 * Every start tag named `local` in the part. A scan that stopped at
 * malformed markup finds fewer elements than this, so it refuses instead
 * of reporting the rows before the damage as the only ones.
 */
const start_tags = (text: string, local: string): number =>
    text.match(new RegExp(`<(?:[^\\s<>/!?:]+:)?${local}[\\s/>]`, 'g'))?.length ?? 0;

function note_relationships(zip: ZipPackage, sheet_path: string): Map<string, OoxmlRelationship> {
    const rels_bytes = note_bytes(zip, `/${rels_path_for_part(sheet_path)}`);
    if (rels_bytes === null) return new Map();
    const rels_xml = utf8_text(rels_bytes);
    // A relationships part that doesn't parse could hide a notes part.
    // Every relationship must parse, with its own Id: one dropped or
    // overwritten could be the notes part's.
    const document = scan_relationships_document(rels_xml);
    const relationships = parse_relationships(rels_xml);
    if (document === undefined
        || document.relationships.length !== start_tags(rels_xml, 'Relationship')
        || relationships.size !== document.relationships.length) unreadable_notes();
    return relationships;
}

/** The 0-based cells a note or threaded comment is attached to, read as
 *  {@link worksheet_note_rows} reads them. */
function worksheet_note_cells(
    zip: ZipPackage,
    sheet_path: string,
): readonly { readonly row: number; readonly col: number }[] {
    const rows: { row: number; col: number }[] = [];
    const relationships = note_relationships(zip, sheet_path);
    for (const relationship of relationships.values()) {
        if (relationship.external) continue;
        const threaded = relationship.type === THREADED_COMMENT_RELATIONSHIP;
        if (!threaded && !relationship.type.endsWith(COMMENTS_RELATIONSHIP_SUFFIX)) continue;
        const xml = note_bytes(zip, `/${resolve_target(sheet_path, relationship.target)}`) ?? unreadable_notes();
        const local = threaded ? 'threadedComment' : 'comment';
        const parent = threaded
            ? find_first_element_by_local_name(xml, 'ThreadedComments')
            : find_first_element_by_local_name(xml, 'commentList');
        // A notes part with no list holds no notes; a threaded-comment part
        // must have its root.
        if (parent === null && threaded) unreadable_notes();
        const children = parent === null
            ? []
            : direct_child_elements(xml, parent.element, MAX_WORKSHEET_NOTES)
                .filter((child) => child.name.slice(child.name.lastIndexOf(':') + 1) === local);
        if (children.length > MAX_WORKSHEET_NOTES
            || children.length !== start_tags(utf8_text(xml), local)) unreadable_notes();
        for (const child of children) {
            const ref = get_xml_attr(opening_tag_text(xml, child.element), 'ref');
            const match = ref === null ? null : NOTE_REF.exec(ref);
            if (match === null) unreadable_notes();
            let col = 0;
            for (const letter of match![1].toUpperCase()) col = col * 26 + letter.charCodeAt(0) - 64;
            rows.push({ row: Number(match![2]) - 1, col: col - 1 });
        }
    }
    return rows;
}

const VML_DRAWING_RELATIONSHIP_SUFFIX = '/relationships/vmlDrawing';

/**
 * Each part a worksheet links to (by {@link part_name_key}), with the
 * worksheet of every link to it, read once for all the worksheets a save
 * moves notes on; `unreadable` when some worksheet's relationships part
 * can't be read whole, so a link to a notes part could be hiding in it.
 */
function worksheet_part_sources(
    zip: ZipPackage,
    parts: readonly { readonly path: string }[],
) {
    const sources = new Map<string, string[]>();
    const annotations: { comments: string[]; threads: string[] }[] = [];
    const indexed = new Set<string>();
    let has_threads = false;
    for (const part of parts) {
        const text = read_part_text(zip, `/${rels_path_for_part(part.path)}`);
        if (text === null) continue;
        // Every link, read element by element: a repeated Id can't hide one,
        // and a scan that stopped short of a `<Relationship>` tag refuses.
        const document = scan_relationships_document(text);
        if (document === undefined || document.relationships.length !== start_tags(text, 'Relationship')) {
            return 'unreadable';
        }
        const comments: string[] = [];
        const threads: string[] = [];
        for (const { openTag } of document.relationships) {
            const target = get_xml_attr(openTag, 'Target');
            const type = get_xml_attr(openTag, 'Type');
            if (!target || !type || !get_xml_attr(openTag, 'Id')) return 'unreadable';
            if (get_xml_attr(openTag, 'TargetMode') === 'External') continue;
            const path = `/${resolve_target(part.path, target)}`;
            const identity = part_name_key(path);
            // Scan each distinct annotation part once, but count every link
            // below so sharing and aliases still prevent a rewrite.
            if (!indexed.has(identity)) {
                if (type === THREADED_COMMENT_RELATIONSHIP) {
                    threads.push(path);
                    indexed.add(identity);
                } else if (type.endsWith(COMMENTS_RELATIONSHIP_SUFFIX)) {
                    comments.push(path);
                    indexed.add(identity);
                }
            }
            const list = sources.get(identity);
            if (list === undefined) sources.set(identity, [part.path]);
            else list.push(part.path);
        }
        if (threads.length) has_threads = true;
        if (comments.length || threads.length) annotations.push({ comments, threads });
    }
    return { sources, annotations, has_threads };
}

/**
 * The workbook's default font and its digit width, from the styles part the
 * workbook names (Excel's own place when it names none).
 */
function workbook_default_font(zip: ZipPackage): ReturnType<typeof default_font_digit_width> {
    const workbook_rels = parse_relationships(read_part_text(zip, '/xl/_rels/workbook.xml.rels') ?? '');
    const styles = [...workbook_rels.values()].filter((relationship) =>
        !relationship.external && relationship.type.endsWith('/relationships/styles'));
    if (styles.length > 1) return { font: 'an unreadable font' };
    const path = styles.length === 0 ? '/xl/styles.xml' : `/${resolve_target('xl/workbook.xml', styles[0].target)}`;
    const bytes = read_part_bytes(zip, path);
    // Named but missing, the styles part says nothing of the font.
    if (bytes === null && styles.length > 0) return { font: 'an unreadable font' };
    return default_font_digit_width(bytes);
}

interface NotePart<T> {
    readonly path: string;
    readonly bytes: Uint8Array;
    readonly records: readonly T[];
}

/** A root must be unique, and every reply must be a direct child in its
 * part. Check all ids before joining, including replies preceding their root
 * and entries without a usable ref. A stale ref never determines membership. */
function index_threads(parts: readonly NotePart<ThreadedComment>[]) {
    const roots = new Map<string, NotePart<ThreadedComment>>();
    const ids = new Set<string>();
    const parents = new Set<string>();
    const invalid = new Set<string>();
    for (const part of parts) {
        for (const { id, parent } of part.records) {
            if (parent) parents.add(parent);
            if (!id) {
                if (parent) invalid.add(parent);
                continue;
            }
            if (ids.has(id) || parent === null) invalid.add(id);
            ids.add(id);
            if (parent === undefined) roots.set(id, part);
        }
    }
    for (const part of parts) {
        for (const { id, parent } of part.records) {
            if (parent && (roots.get(parent) !== part || !id || invalid.has(id) || parents.has(id))) {
                invalid.add(parent);
            }
        }
    }
    return { roots, invalid };
}

/** A failed scan is distinct from an empty part. It can be skipped while
 * looking for independent copies on other worksheets, but when that sheet
 * itself is cut the cached failure must be reported. */
function annotation_reader<T>(zip: ZipPackage, scan: (bytes: Uint8Array) => T[] | undefined) {
    const cache = new Map<string, NotePart<T> | Error>();
    const load = (path: string): NotePart<T> | Error => {
        let bytes: Uint8Array | null;
        try {
            bytes = read_part_bytes(zip, path);
            if (bytes) assert_rewritable_utf8(bytes, path);
        } catch (error) {
            if (!(error instanceof Error)) throw error;
            return error;
        }
        if (!bytes) return new Error('Missing part.');
        const records = scan(bytes);
        return records ? { path, bytes, records } : new Error('Invalid markup.');
    };
    const read = (path: string) => {
        const key = part_name_key(path);
        const cached = cache.get(key);
        if (cached) return cached;
        const part = load(path);
        cache.set(key, part);
        return part;
    };
    return {
        required(path: string, sheet: string) {
            const part = read(path);
            if (part instanceof Error) {
                throw new Error(`Table Viewer could not read the notes on "${sheet}" in ${path}. ${part.message}`);
            }
            return part;
        },
        read,
    };
}

/** Cache annotation scans for one Save. Only moving a tc= author needs
 * other worksheets' comment records. Plain notes only need their links. */
function note_move_reader(zip: ZipPackage, parts: readonly { path: string }[]) {
    const comments = annotation_reader(zip, scan_comment_refs);
    const threads = annotation_reader(zip, scan_threaded_comments);
    const drawings = annotation_reader(zip, (bytes) => scan_vml_notes(bytes, true));
    let links: ReturnType<typeof worksheet_part_sources> | undefined;
    const sources = () => links ??= worksheet_part_sources(zip, parts);
    const identities = () => {
        const all = sources();
        if (all === 'unreadable') return unreadable_notes();
        const roots = new Set<string>();
        const invalid = new Set<string>();
        const ambiguous = new Set<string>();
        const multiple_parts = new Set<string>();
        const unpaired = new Set<string>();
        const copies = new Set<string>();
        const member_of = new Map<string, string>();
        const seen = new Set<CommentRef['author']>();
        for (const sheet of all.annotations) {
            const files = sheet.threads.flatMap((path) => {
                const file = threads.read(path);
                return file instanceof Error ? [] : [file];
            });
            const local = index_threads(files);
            for (const id of local.invalid) invalid.add(id);
            for (const file of files) {
                for (const { id, parent } of file.records) {
                    if (!id) continue;
                    const root = parent ?? id;
                    const previous = member_of.get(id);
                    if (previous && previous !== root) {
                        invalid.add(previous);
                        invalid.add(root);
                    }
                    member_of.set(id, root);
                }
            }
            const markers = new Set<string>();
            for (const path of sheet.comments) {
                const file = comments.read(path);
                if (file instanceof Error) continue;
                for (const ref of file.records) {
                    if (ref.thread) {
                        if (markers.has(ref.thread)) copies.add(ref.thread);
                        markers.add(ref.thread);
                    }
                    // A long author can be used by many comments.
                    if (ref.author && !seen.has(ref.author)) {
                        seen.add(ref.author);
                        if (ref.author.markers.size > 1) {
                            for (const id of ref.author.markers) ambiguous.add(id);
                        }
                    }
                }
            }
            // A copied worksheet can have its own root and placeholder with
            // the same ids. Only a one-to-one pair on each sheet is independent.
            for (const id of local.roots.keys()) {
                if (roots.has(id)) multiple_parts.add(id);
                roots.add(id);
                if (!markers.has(id)) unpaired.add(id);
            }
            for (const id of markers) if (!local.roots.has(id)) unpaired.add(id);
        }
        for (const id of multiple_parts) if (copies.has(id)) unpaired.add(id);
        return { roots, invalid, ambiguous, unpaired };
    };
    let global: ReturnType<typeof identities> | undefined;
    return {
        comments: comments.required,
        threads: threads.required,
        drawing: drawings.read,
        sources,
        identities: () => global ??= identities(),
    };
}

/**
 * Replay cuts on logical annotations. A placeholder, its thread and its
 * Note shape occupy one cell. Prepare all replacements before writing any.
 */
function moved_note_parts(
    zip: ZipPackage,
    parts: readonly { readonly path: string; readonly name: string }[],
    sheet_index: number,
    sheet_xml: Uint8Array,
    sheet_moves: readonly XlsxFormulaCellMove[],
    reader: ReturnType<typeof note_move_reader>,
    workbook_font: () => ReturnType<typeof default_font_digit_width>,
): { path: string; bytes: Uint8Array }[] {
    const part = parts[sheet_index];
    const moves = sheet_moves.filter((move) =>
        move.sourceRow !== move.destinationRow || move.sourceColumn !== move.destinationColumn);
    if (moves.length === 0) return [];
    const key = (row: number, col: number) => `${row}:${col}`;
    const cell_of = (cell_key: string) => {
        const [row, col] = cell_key.split(':').map(Number);
        return { row, col };
    };
    const a1 = (cell_key: string) => {
        const { row, col } = cell_of(cell_key);
        return `${a1_column_letters(col + 1)}${row + 1}`;
    };
    const refuse = (origin: string, why: string): never => {
        throw new Error(
            `Can't save this cut: the note on ${a1(origin)} on "${part.name}" ${why}. `
            + 'Undo the cut, or move the cells in Excel.',
        );
    };
    const relationships = note_relationships(zip, part.path);
    const internal = [...relationships.entries()].filter(([, relationship]) => !relationship.external);
    const comments = new Set<NotePart<CommentRef>>();
    const threaded = new Set<NotePart<ThreadedComment>>();
    for (const [, { type, target }] of internal) {
        const path = `/${resolve_target(part.path, target)}`;
        if (type === THREADED_COMMENT_RELATIONSHIP) threaded.add(reader.threads(path, part.name));
        else if (type.endsWith(COMMENTS_RELATIONSHIP_SUFFIX)) comments.add(reader.comments(path, part.name));
    }

    // MS-XLSX 2.3.7.3.1 uses the placeholder cell even when the stored
    // thread's refs disagree. Each additional placeholder represents a copy.
    const at = new Map<string, string>();
    const refs_at = new Map<string, CommentRef>();
    const repeated = new Set<string>();
    const placeholders = new Set<string>();
    for (const { records } of comments) {
        for (const ref of records) {
            const cell = key(ref.row, ref.col);
            if (at.has(cell)) repeated.add(cell);
            at.set(cell, cell);
            refs_at.set(cell, ref);
            if (ref.thread) placeholders.add(ref.thread);
        }
    }
    // Unmatched threads still occupy their raw cells. Don't let a move
    // silently detach one or overwrite it, even on an intermediate hop.
    const unresolved = new Map<string, string>();
    const local = index_threads([...threaded]);
    for (const file of threaded) {
        for (const { id, parent, ref } of file.records) {
            const root = parent ?? id;
            if (root && placeholders.has(root) && local.roots.has(root) && !local.invalid.has(root)) continue;
            // A ref-less orphan has no cell to reserve. Its id and parent
            // still participate in membership checks above.
            if (!ref) continue;
            const cell = key(ref.row, ref.col);
            at.set(cell, cell);
            if (!root || !local.roots.has(root) || local.invalid.has(root)) {
                unresolved.set(cell, `the threaded comment on ${a1(cell)} has ambiguous ids, parents or refs`);
                continue;
            }
            const author = refs_at.get(cell)?.author;
            const detail = author?.markers.size === 0 ? ` (the legacy comment names plain author "${author.name}")` : '';
            unresolved.set(cell, `the threaded comment on ${a1(cell)} has no matching tc= placeholder${detail}`);
        }
    }
    if (at.size === 0) return [];
    // Each note's cells, gesture by gesture, by the cell it started on.
    const paths = new Map<string, string[]>();
    const gestures = new Map<number, XlsxFormulaCellMove[]>();
    for (const move of moves) {
        const gesture = gestures.get(move.order ?? 0) ?? [];
        gesture.push(move);
        gestures.set(move.order ?? 0, gesture);
    }
    for (const order of [...gestures.keys()].sort((left, right) => left - right)) {
        // A gesture's cells move together: every note leaves its source
        // before any lands, so a note can land where another just left.
        const lifted: { origin: string; destination: string }[] = [];
        for (const move of gestures.get(order)!) {
            const source = key(move.sourceRow, move.sourceColumn);
            const origin = at.get(source);
            if (origin === undefined) continue;
            lifted.push({ origin, destination: key(move.destinationRow, move.destinationColumn) });
            at.delete(source);
        }
        for (const { origin, destination } of lifted) {
            // Excel would replace the note already there; this save never
            // deletes one.
            const occupant = at.get(destination);
            if (occupant && unresolved.has(occupant)) {
                refuse(origin, `would land on ${a1(destination)}, where ${unresolved.get(occupant)}`);
            }
            if (at.has(destination)) refuse(origin, `would land on ${a1(destination)}, which has a note of its own`);
            at.set(destination, origin);
            const path = paths.get(origin);
            if (path === undefined) paths.set(origin, [origin, destination]);
            else path.push(destination);
        }
    }
    // A round trip in one Save preserves even the original box. Two separate
    // saves can differ, since the first may commit a clamp at the sheet edge.
    const moved = new Map<string, string>();
    for (const [origin, path] of paths) {
        const destination = path[path.length - 1];
        if (destination !== origin) moved.set(origin, destination);
    }
    if (moved.size === 0) return [];
    const unreadable = (origin: string, what: string): never =>
        refuse(origin, `is kept in ${what} Table Viewer can't read`);
    const first = moved.keys().next().value as string;
    // Excel draws each note's box from the worksheet's VML drawing; a notes
    // part with no drawing has only its refs to move.
    const legacy_ids = worksheet_legacy_drawing_ids(sheet_xml) ?? unreadable(first, 'a worksheet');
    if (legacy_ids.length > 1) unreadable(first, 'a drawing');
    const vml_relationship = legacy_ids.length === 0 ? undefined : relationships.get(legacy_ids[0]);
    if (legacy_ids.length === 1 && (vml_relationship === undefined || vml_relationship.external
        || !vml_relationship.type.endsWith(VML_DRAWING_RELATIONSHIP_SUFFIX))) unreadable(first, 'a drawing');
    const vml_path = vml_relationship === undefined
        ? undefined
        : `/${resolve_target(part.path, vml_relationship.target)}`;
    const drawing = vml_path === undefined ? undefined : reader.drawing(vml_path);
    if (drawing instanceof Error) {
        return refuse(first, `is kept in a drawing (${vml_path}) Table Viewer can't read. ${drawing.message.replace(/\.$/, '')}`);
    }
    const vml_bytes = drawing?.bytes;
    const shapes = drawing?.records ?? [];
    const shapes_at = new Map<string, (typeof shapes)[number][]>();
    for (const shape of shapes) {
        const cell = key(shape.row, shape.col);
        const list = shapes_at.get(cell);
        if (list) list.push(shape);
        else shapes_at.set(cell, [shape]);
    }
    // An orphan box stays put. A box paired with a note travels with
    // that note, whose occupancy was already checked gesture by gesture.
    for (const origin of moved.keys()) {
        const path = paths.get(origin)!;
        for (let hop = 1; hop < path.length; hop++) {
            const cell = path[hop];
            if (shapes_at.has(cell) && !refs_at.has(cell)) {
                refuse(origin, `would land on ${a1(cell)}, which has a note box of its own`);
            }
        }
    }
    for (const origin of moved.keys()) {
        const problem = unresolved.get(origin);
        if (problem) refuse(origin, `can't move because ${problem}`);
        if (repeated.has(origin)) refuse(origin, "is stored twice, so Table Viewer can't tell which one to move");
    }
    if ([...relationships.values()].some((link) => link.external && link.type === THREADED_COMMENT_RELATIONSHIP)) {
        refuse(first, "has an external threaded-comment link that Table Viewer can't read");
    }
    if (comments.size !== 1) unreadable(first, 'notes parts');
    const [{ path: comments_path, bytes: comments_bytes }] = comments;
    const links = reader.sources();
    if (links === 'unreadable') return refuse(first, "can't be moved while another worksheet's links can't be read");
    const destinations = new Map<string, { origin: string; text: string }>();
    const changed = new Set<NotePart<ThreadedComment>>();
    if (links.has_threads) {
        for (const [origin, destination] of moved) {
            const ref = refs_at.get(origin) ?? unreadable(origin, 'a notes part');
            if (ref.author && ref.author.markers.size > 1) refuse(origin, 'has an ambiguous comment author');
            if (!ref.thread) continue;
            const index = reader.identities();
            if (!index.roots.has(ref.thread)) refuse(origin, 'has no matching top-level threaded comment');
            if (index.ambiguous.has(ref.thread)) refuse(origin, 'has an ambiguous placeholder author');
            if (index.invalid.has(ref.thread)) refuse(origin, 'has a threaded comment with ambiguous ids, parents or refs');
            // An earlier match in this part proves this one is a copy,
            // regardless of how Excel orders the other worksheets.
            if (ref.secondary) continue;
            const root = local.roots.get(ref.thread) ?? refuse(origin, 'belongs to a threaded comment on another worksheet');
            if (index.unpaired.has(ref.thread)) refuse(origin, 'has matching placeholders on multiple worksheets');
            destinations.set(ref.thread, { origin, text: a1(destination) });
            changed.add(root);
        }
    }
    const own = new Set([part_name_key(comments_path)]);
    if (vml_path !== undefined) {
        if (own.has(part_name_key(vml_path))) unreadable(first, 'a drawing');
        own.add(part_name_key(vml_path));
    }
    for (const file of changed) own.add(part_name_key(file.path));
    for (const identity of own) {
        const sources = links.sources.get(identity) ?? [];
        if (sources.some((source) => source !== part.path)) refuse(first, 'is kept in a part another worksheet shares');
        if (sources.length !== 1) refuse(first, 'is kept in a part linked twice');
    }

    // Any other VML drawing of the worksheet (one a markup-compatibility
    // wrapper hides, or a header's pictures) must hold no note: a box there
    // would stay behind.
    const scanned = new Set<string>();
    for (const [id, relationship] of internal) {
        if (!relationship.type.endsWith(VML_DRAWING_RELATIONSHIP_SUFFIX) || id === legacy_ids[0]) continue;
        const path = `/${resolve_target(part.path, relationship.target)}`;
        // Each drawing once, however many links name it.
        if (scanned.has(part_name_key(path))) continue;
        scanned.add(part_name_key(path));
        const bytes = read_part_bytes(zip, path);
        if (bytes === null) continue;
        const notes = scan_vml_notes(bytes, true);
        if (notes === undefined || notes.length > 0) unreadable(first, `a drawing (${path})`);
    }
    // Button-only drawings and notes without shapes are fine. A spare
    // shape with no unique owner could be a displaced box for this note.
    const unclaimed = shapes.some(({ row, col }) => {
        const cell = key(row, col);
        return !refs_at.has(cell) || repeated.has(cell) || shapes_at.get(cell)!.length !== 1;
    });
    let layout: SheetLayout | undefined;
    const sheet_layout = () => layout ??= worksheet_layout(sheet_xml) ?? unreadable(first, 'a worksheet');
    const comment_edits: { start: number; end: number; text: string }[] = [];
    const vml_edits: { start: number; end: number; text: string }[] = [];
    for (const [origin, destination] of moved) {
        const ref = refs_at.get(origin) ?? unreadable(origin, 'a notes part');
        const shape = shapes_at.get(origin);
        comment_edits.push({ start: ref.value_start, end: ref.value_end, text: a1(destination) });
        if (!shape && unclaimed) unreadable(origin, 'a drawing');
        if (!shape || !vml_bytes) continue;
        if (shape.length !== 1) unreadable(origin, 'a drawing');
        const note = shape[0];
        const to = cell_of(destination);
        vml_edits.push({ ...note.row_span, text: String(to.row) });
        vml_edits.push({ ...note.col_span, text: String(to.col) });
        if (!note.anchor && note.visible) unreadable(origin, 'a drawing');
        if (!note.anchor && !note.style) continue;
        if (note.anchor && !note.anchor.valid) unreadable(origin, 'a drawing');

        const path = paths.get(origin)!;
        const steps: { dx: number | undefined; dy: number }[] = [];
        let values = note.anchor?.values;
        const font = workbook_font();
        for (let hop = 1; hop < path.length; hop++) {
            const from = cell_of(path[hop - 1]);
            const next = cell_of(path[hop]);
            if (values) {
                const box = moved_note_box(values, sheet_layout(), font.digit_width, from, next);
                if (box === 'font') {
                    return refuse(origin, `can't be placed on ${a1(path[hop])}: Table Viewer doesn't know how wide columns are `
                        + `in the workbook's font, ${font.font}`);
                }
                if (!box) return unreadable(origin, 'a drawing');
                values = box.values;
                steps.push({ dx: box.dx, dy: box.dy });
            } else {
                // An anchorless hidden box follows the cell. Row heights
                // are known even when the column font can't be measured.
                const geometry = sheet_layout().geometry(font.digit_width ?? 7);
                steps.push({
                    dx: font.digit_width === undefined ? undefined : geometry.column_x(next.col) - geometry.column_x(from.col),
                    dy: geometry.row_y(next.row) - geometry.row_y(from.row),
                });
            }
        }
        if (note.anchor && values) {
            const original = utf8_text(vml_bytes, note.anchor.start, note.anchor.end);
            vml_edits.push({ start: note.anchor.start, end: note.anchor.end, text: anchor_text(original, values) });
        }
        if (note.style) {
            const style = utf8_text(vml_bytes, note.style.start, note.style.end);
            vml_edits.push({ ...note.style, text: replay_shape_style(style, steps) ?? unreadable(origin, 'a drawing') });
        }
    }
    const out = [{ path: comments_path, bytes: apply_utf8_splices(comments_bytes, comment_edits) }];
    if (vml_bytes && vml_path && vml_edits.length) {
        out.push({ path: vml_path, bytes: apply_utf8_splices(vml_bytes, vml_edits) });
    }
    // One ordered pass per changed part, even for a block of many threads.
    for (const { path, bytes, records } of changed) {
        const edits = [];
        for (const { parent, id, ref, insert_ref_at } of records) {
            const root = parent ?? id;
            const target = root && destinations.get(root);
            if (!target) continue;
            const { origin, text } = target;
            if (insert_ref_at !== undefined) {
                edits.push({ start: insert_ref_at, end: insert_ref_at, text: ` ref="${text}"` });
                continue;
            }
            if (!ref) return refuse(origin, `has a threaded comment with an unreadable ref in ${path}`);
            if (utf8_text(bytes, ref.value_start, ref.value_end) !== text) {
                edits.push({ start: ref.value_start, end: ref.value_end, text });
            }
        }
        if (edits.length) out.push({ path, bytes: apply_utf8_splices(bytes, edits) });
    }
    return out;
}

/**
 * What a stored `<c>` is, as one letter: `f` for any formula (whatever the
 * reader renders of it, a What-If data table or a shared formula without its
 * master included), `t` text (shared, inline or a formula-less `str`), `b`
 * boolean, `e` error, `i` an ISO date cell (`t="d"`), `n` a number. Null
 * for a cell that holds nothing (no formula, value or inline string).
 */
function stored_cell_kind(type: string | null, has_formula: boolean, has_value: boolean): string | null {
    if (has_formula) return 'f';
    // A styled cell that holds nothing.
    if (!has_value) return null;
    switch (type) {
        case 's':
        case 'inlineStr':
        case 'str': return 't';
        case 'b': return 'b';
        case 'e': return 'e';
        case 'd': return 'i';
        default: return 'n';
    }
}

/** {@link stored_cell_kind} of one scanned `<c>` whose `t` attribute is `type`. */
function stored_kind_of_cell(
    xml: Uint8Array,
    cell: { readonly inner_start: number; readonly inner_end: number },
    type: string | null,
): string | null {
    if (cell.inner_end <= cell.inner_start) return null;
    const string_item = find_first_element(xml, 'is', cell.inner_start, cell.inner_end);
    return stored_cell_kind(
        type,
        find_first_element(xml, 'f', cell.inner_start, cell.inner_end) !== null,
        holds_text(xml, 'v', cell.inner_start, cell.inner_end)
            || (string_item !== null && holds_text(
                xml,
                't',
                string_item.inner_start,
                string_item.inner_end,
                true,
            )),
    );
}

/**
 * Each requested cell's {@link stored_cell_kind} in one worksheet of `raw`, by
 * `row:col` key (zero-based worksheet coordinates, as edit keys name them). A
 * cell with no stored `<c>`, or one holding nothing, is left out. One scan
 * of the rows that hold a requested cell.
 */
export function xlsx_stored_cell_kinds(
    raw: Uint8Array,
    sheet_index: number,
    keys: Iterable<readonly [number, number]>,
): ReadonlyMap<string, string> {
    const wanted = new Map<number, Set<number>>();
    for (const [row, col] of keys) {
        let cols = wanted.get(row);
        if (cols === undefined) wanted.set(row, cols = new Set());
        cols.add(col);
    }
    const kinds = new Map<string, string>();
    if (wanted.size === 0) return kinds;
    let zip: ZipPackage;
    try {
        zip = ZipPackage.open(raw);
    } catch {
        throw new Error('Not a valid .xlsx file');
    }
    const part = worksheet_part_entries_from_package(zip)[sheet_index];
    if (!part) throw new Error('Could not locate a worksheet');
    const content = read_part_bytes(zip, `/${part.path}`);
    if (!content) throw new Error('Could not read a worksheet');
    const xml = worksheet_scan_input(content);
    const sheet_data = writable_worksheet_sheet_data(xml).element;
    scan_rows(xml, sheet_data.inner_start, sheet_data.inner_end, {
        capture_cell: (row) => wanted.has(row),
        on_cell: (row, col, cell) => {
            if (!wanted.get(row)?.has(col)) return;
            const kind = stored_kind_of_cell(xml, cell, get_tag_attr(xml, cell.start, cell.inner_start, 't'));
            // As in `kinds_at`: the last `<c>` holding something wins.
            if (kind !== null) kinds.set(`${row}:${col}`, kind);
        },
    });
    return kinds;
}

/**
 * The children of each of `items` (0-based shared string indices) as stored
 * string content (`stored-cell.ts`), read as `shared_string_texts` reads the
 * table; an item that can't be described exactly maps to undefined.
 */
function shared_string_items(
    zip: ZipPackage,
    items: ReadonlySet<number>,
): { get(index: number): readonly StoredXmlContent[] | undefined } {
    const found = new Map<number, string | readonly StoredXmlContent[] | undefined>();
    const xml = items.size === 0 ? null : read_part_text(zip, '/xl/sharedStrings.xml');
    let index = 0;
    if (xml !== null) iter_elements(xml, 'si', (_open, inner) => {
        if (items.has(index)) found.set(index, inner);
        index += 1;
    });
    return { get(index) {
        const value = found.get(index);
        if (typeof value !== 'string') return value;
        const parsed = parse_string_item(value, '');
        found.set(index, parsed);
        return parsed;
    } };
}

/**
 * Each requested cell of one worksheet of `raw` exactly as stored, by
 * `row:col` key: a {@link StoredCell}, `null` where no `<c>` exists, or
 * undefined for a cell the stored shape can't describe exactly (see
 * `xlsx-stored-cell.ts`). One scan of the worksheet and, when a cell is a
 * shared string, one of the shared string table.
 */
export function xlsx_stored_cells(
    raw: Uint8Array,
    sheet_index: number,
    keys: Iterable<readonly [number, number]>,
): Map<string, StoredCell | null | undefined> {
    const coordinates = [...keys];
    const reader = xlsx_stored_cell_reader(raw, sheet_index, coordinates);
    const cells = new Map<string, StoredCell | null | undefined>();
    for (const [row, col] of coordinates) {
        const key = `${row}:${col}`;
        cells.set(key, reader.get(key));
    }
    return cells;
}

/** Index the requested coordinates, decoding their contents only as the caller spends its budget. */
export function xlsx_stored_cell_reader(
    raw: Uint8Array, sheet_index: number, keys: Iterable<readonly [number, number]>,
): { readonly sheetName?: string; get(key: string): StoredCell | null | undefined } {
    const wanted = new Map<number, Set<number>>();
    for (const [row, col] of keys) {
        let cols = wanted.get(row);
        if (cols === undefined) wanted.set(row, cols = new Set());
        cols.add(col);
    }
    if (wanted.size === 0) return new Map();
    let zip: ZipPackage;
    try {
        zip = ZipPackage.open(raw);
    } catch {
        throw new Error('Not a valid .xlsx file');
    }
    const part = worksheet_part_entries_from_package(zip)[sheet_index];
    if (!part) throw new Error('Could not locate a worksheet');
    const content = read_part_bytes(zip, `/${part.path}`);
    if (!content) throw new Error('Could not read a worksheet');
    // One scan of the rows, as `xlsx_stored_cell_kinds` reads them: the last
    // `<c>` naming a cell is the one the reader shows.
    const xml = worksheet_scan_input(content);
    // The element only: the write itself refuses what it can't write, and a
    // second validating scan would double this read's cost.
    const sheet_data = worksheet_sheet_data_element(xml);
    if (sheet_data === null) throw new Error('Could not read a worksheet');
    const sources = new Map<string, Span>();
    const wanted_items = new Set<number>();
    scan_rows(xml, sheet_data.inner_start, sheet_data.inner_end, {
        capture_cell: (row) => wanted.has(row),
        on_cell: (row, col, cell) => {
            if (!wanted.get(row)?.has(col)) return;
            sources.set(`${row}:${col}`, cell);
            if (get_xml_attr(opening_tag_text(xml, cell), 't') !== 's') return;
            const inner = utf8_text(xml, cell.inner_start, cell.inner_end);
            const index = /<(?:[\w.-]+:)?v>\s*(\d{1,10})\s*</.exec(inner)?.[1];
            if (index !== undefined) wanted_items.add(Number(index));
        },
    });
    const items = shared_string_items(zip, wanted_items);
    return { sheetName: part.name, get(key) {
        const cell = sources.get(key);
        if (cell === undefined) return null;
        const open = opening_tag_text(xml, cell);
        const name = /^<([^\s/>]+)/.exec(open)?.[1] ?? 'c';
        return parse_stored_cell(open, name, utf8_text(xml, cell.inner_start, cell.inner_end), items.get);
    } };
}

/**
 * Whether the first `name` element in `[from, to)` (or, with `every`, any of
 * them: each run of an inline string has its own `<t>`) holds character data.
 * `<v/>`, `<v></v>` and `<v><!-- blank --></v>` hold none. Whitespace does
 * count: Excel never writes `<v> </v>`, so such a cell is taken as holding a
 * value, which can only refuse a removal, never allow one.
 */
function holds_text(xml: Uint8Array, name: string, from: number, to: number, every = false): boolean {
    for (let position = from; position < to;) {
        const element = find_first_element(xml, name, position, to);
        if (element === null) return false;
        if (xml_character_data(xml, element.inner_start, element.inner_end) !== '') return true;
        if (!every) return false;
        position = element.end;
    }
    return false;
}

/**
 * {@link xlsx_append_row_format_reader}, plus the rows of the same worksheet
 * that carry a note, read from the same opened package. A saved appended row
 * that another program has since given a note is no longer the row that was
 * saved: removing it would leave the note behind for the next row there.
 *
 * `row_elements` is the worksheet's index from the structural support scan of
 * these same bytes, which has also shown that the worksheet is writable. With
 * it only the requested rows are read; without it, or for a row that several
 * elements describe, the whole worksheet is checked and scanned.
 */
export function xlsx_saved_append_row_reader(
    raw: Uint8Array,
    sheet_index: number,
    requests: readonly XlsxAppendRowFormatRequest[],
    row_elements?: RowElementIndex,
): {
    readonly format_at: (index: number) => XlsxPendingRowFormat;
    readonly note_rows: () => ReadonlySet<number>;
    /** Each stored cell's {@link stored_cell_kind}, by column, for the request's row; empty cells left out. */
    readonly kinds_at: (index: number) => ReadonlyMap<number, string>;
    readonly digest_at: (index: number) => string | null;
    /** {@link RowXmlDigestReader.first_form} for the request's row. */
    readonly first_form_digest_at: (index: number) => string | null | 'unverifiable';
    /** {@link RowXmlDigestReader.range_linked} for the request's row. */
    readonly range_linked_at: (index: number) => boolean;
} {
    if (!Number.isSafeInteger(sheet_index) || sheet_index < 0) {
        throw new Error('Invalid worksheet append format request');
    }
    const template_rows = requests.map((request) => {
        const {
            source_row_count,
            column_count,
            header_source_row,
            anchor_row,
        } = request;
        if (
            !Number.isSafeInteger(source_row_count)
            || source_row_count < 0
            || source_row_count > 1_048_576
            || !Number.isSafeInteger(column_count)
            || column_count <= 0
            || column_count > 256
        ) throw new Error('Invalid worksheet append format request');
        if (
            anchor_row !== undefined
            && anchor_row !== null
            && (!Number.isSafeInteger(anchor_row)
                || anchor_row < 0
                || anchor_row >= source_row_count
                || anchor_row === header_source_row)
        ) throw new Error('Invalid worksheet insert format row');
        let templateSourceRow: number | null = source_row_count === 0
            ? null
            : source_row_count - 1;
        if (templateSourceRow === header_source_row) {
            templateSourceRow = templateSourceRow === 0 ? null : templateSourceRow - 1;
        }
        if (anchor_row !== undefined) templateSourceRow = anchor_row;
        return templateSourceRow;
    });
    if (requests.length === 0) {
        const invalid = (): never => { throw new Error('Invalid worksheet append format request'); };
        return {
            format_at: invalid, note_rows: invalid, kinds_at: invalid, digest_at: invalid,
            first_form_digest_at: invalid, range_linked_at: invalid,
        };
    }

    let zip: ZipPackage;
    try {
        zip = ZipPackage.open(raw);
    } catch {
        throw new Error('Not a valid .xlsx file');
    }
    const part = worksheet_part_entries_from_package(zip)[sheet_index];
    if (!part) throw new Error('Could not locate a worksheet to append');
    const content = read_part_bytes(zip, `/${part.path}`);
    if (!content) throw new Error('Could not read a worksheet to append');
    const xml = worksheet_scan_input(content);
    const wanted_rows = new Set<number>();
    for (const row of template_rows) if (row !== null) wanted_rows.add(row);
    const elements = row_elements && indexed_row_elements(row_elements, wanted_rows);
    const sheet_data = elements === undefined ? writable_worksheet_sheet_data(xml).element : undefined;

    const styles = read_part_bytes(zip, '/xl/styles.xml') ?? new Uint8Array();

    // Each template row's cells in document order, with their raw `s` attribute.
    const shared_indices = new Set<number>();
    const row_cells = new Map<number, { col: number; raw_style: string | null; kind: string | null }[]>();
    const on_cell = (row: number, col: number, cell: Span): void => {
        let cells = row_cells.get(row);
        if (cells === undefined) {
            cells = [];
            row_cells.set(row, cells);
        }
        const type = get_tag_attr(xml, cell.start, cell.inner_start, 't');
        if (type === 's') {
            const value = find_first_element(xml, 'v', cell.inner_start, cell.inner_end);
            if (value) shared_indices.add(Number(xml_character_data(xml, value.inner_start, value.inner_end)));
        }
        cells.push({
            col,
            raw_style: get_tag_attr(xml, cell.start, cell.inner_start, 's'),
            kind: stored_kind_of_cell(xml, cell, type),
        });
    };
    let rows: ReturnType<typeof scan_rows> = new Map();
    if (sheet_data !== undefined && wanted_rows.size > 0) {
        rows = scan_rows(xml, sheet_data.inner_start, sheet_data.inner_end, {
            capture_cell: (row) => wanted_rows.has(row),
            on_cell,
        });
    }
    for (const [row, { start, end }] of elements ?? []) {
        // A row's element can also hold cells that name another row.
        const owners = scan_rows(xml, start, end, { capture_cell: (cell_row) => cell_row === row, on_cell }).get(row);
        if (owners) rows.set(row, owners);
    }

    const styles_text = styles.length === 0 ? null : Buffer.from(styles).toString('utf8');
    let parsed_styles: {
        readonly fonts: ReturnType<typeof parse_styles>['fonts'];
        readonly xfs: ReturnType<typeof parse_styles>['xfs'];
        readonly resolve: ReturnType<typeof create_number_format_resolver>;
    } | undefined;
    const styles_parsed = () => {
        if (parsed_styles !== undefined) return parsed_styles;
        const { fonts, xfs, format_map } = parse_styles(styles_text!);
        parsed_styles = {
            fonts,
            xfs,
            resolve: create_number_format_resolver(xfs, format_map, read_datemode(zip)),
        };
        return parsed_styles;
    };
    let append_style_tables: ReturnType<typeof parse_append_style_tables> | undefined;
    // Fingerprints by the styles they cover: every captured row of a sheet
    // usually shares them, and hashing them per column per row dominated a
    // large batch.
    const fingerprints = new Map<string, string>();
    const fingerprint = (
        tables: ReturnType<typeof parse_append_style_tables>,
        cell_styles: readonly (number | null)[],
        row_style: number | undefined,
    ): string => {
        const key = `${row_style ?? ''}|${cell_styles.map((style) => style ?? '').join(',')}`;
        let value = fingerprints.get(key);
        if (value === undefined) {
            value = append_style_dependency_fingerprint(tables, cell_styles, row_style);
            fingerprints.set(key, value);
        }
        return value;
    };

    const format_at = (index: number): XlsxPendingRowFormat => {
        const request = requests[index];
        if (request === undefined) throw new Error('Invalid worksheet append format request');
        const { column_count, viewer_row_height } = request;
        const templateSourceRow = template_rows[index];
        const cellStyleIndexes: Array<number | null> = Array(column_count).fill(null);
        let nativeRowHeight: number | undefined;
        let rowStyleIndex: number | undefined;
        let thickTop: true | undefined;
        let thickBottom: true | undefined;
        let phonetic: true | undefined;

        if (templateSourceRow !== null) {
            const seen_columns = new Set<number>();
            for (const { col, raw_style } of row_cells.get(templateSourceRow) ?? []) {
                if (col >= column_count) continue;
                if (seen_columns.has(col)) {
                    throw new Error('The append format row contains duplicate cells');
                }
                seen_columns.add(col);
                if (raw_style === null) continue;
                const style = parse_append_style_index(
                    raw_style,
                    'The append format row contains an invalid style',
                );
                cellStyleIndexes[col] = style;
            }
            const owners = rows.get(templateSourceRow);
            if (owners && owners.length > 1) {
                throw new Error('The append format row is ambiguous');
            }
            const owner = owners?.[0];
            if (owner) {
                const boolean_attribute = (name: string): boolean => {
                    const raw = get_tag_attr(xml, owner.start, owner.inner_start, name);
                    if (raw === null || raw === '0' || raw === 'false') return false;
                    if (raw === '1' || raw === 'true') return true;
                    throw new Error(`The append format row has an invalid ${name} flag`);
                };
                const raw_height = get_tag_attr(xml, owner.start, owner.inner_start, 'ht');
                if (raw_height !== null) {
                    const parsed = Number(raw_height);
                    if (!Number.isFinite(parsed) || parsed <= 0) {
                        throw new Error('The append format row has an invalid height');
                    }
                    nativeRowHeight = parsed;
                }
                const custom_format = boolean_attribute('customFormat');
                const raw_row_style = get_tag_attr(xml, owner.start, owner.inner_start, 's');
                if (raw_row_style !== null) {
                    const parsed = parse_append_style_index(
                        raw_row_style,
                        'The append format row contains an invalid row style',
                    );
                    if (custom_format) rowStyleIndex = parsed;
                } else if (custom_format) {
                    rowStyleIndex = 0;
                }
                if (boolean_attribute('thickTop')) thickTop = true;
                if (boolean_attribute('thickBot')) thickBottom = true;
                if (boolean_attribute('ph')) phonetic = true;
            }
        }
        const { cellNumberFormats, cellFontStyles, rowNumberFormat, rowFontStyle } = styles_text === null
            ? (() => {
                if (
                    cellStyleIndexes.some((style) => style !== null && style !== 0)
                    || (rowStyleIndex !== undefined && rowStyleIndex !== 0)
                ) {
                    throw new Error('The append format row references a missing cell style');
                }
                return {
                    cellNumberFormats: cellStyleIndexes.map(() => null),
                    cellFontStyles: cellStyleIndexes.map(() => ({
                        bold: false,
                        italic: false,
                    })),
                    rowNumberFormat: rowStyleIndex === undefined ? undefined : null,
                    rowFontStyle: rowStyleIndex === undefined ? undefined : {
                        bold: false,
                        italic: false,
                    },
                };
            })()
            : (() => {
                const { fonts, xfs, resolve } = styles_parsed();
                if (
                    cellStyleIndexes.some((style) => style !== null && style >= xfs.length)
                    || (rowStyleIndex !== undefined && rowStyleIndex >= xfs.length)
                ) {
                    throw new Error('The append format row references a missing cell style');
                }
                const row_font = rowStyleIndex === undefined
                    ? undefined
                    : get_style(rowStyleIndex, xfs, fonts);
                return {
                    cellNumberFormats: cellStyleIndexes.map(
                        (style) => resolve(style ?? rowStyleIndex ?? 0) ?? null,
                    ),
                    cellFontStyles: cellStyleIndexes.map((style) => {
                        const font = get_style(style ?? rowStyleIndex ?? 0, xfs, fonts);
                        return { bold: font.bold, italic: font.italic };
                    }),
                    rowNumberFormat: rowStyleIndex === undefined
                        ? undefined
                        : resolve(rowStyleIndex) ?? null,
                    rowFontStyle: row_font === undefined ? undefined : {
                        bold: row_font.bold,
                        italic: row_font.italic,
                    },
                };
            })();
        const style_tables = append_style_tables ??= parse_append_style_tables(styles_text);
        const styleFingerprint = fingerprint(style_tables, cellStyleIndexes, rowStyleIndex);
        const cellStyleFingerprints = cellStyleIndexes.map((style) =>
            fingerprint(style_tables, [style], rowStyleIndex));
        return Object.freeze({
            kind: 'xlsx',
            templateSourceRow,
            styleFingerprint,
            cellStyleIndexes: Object.freeze(cellStyleIndexes),
            cellStyleFingerprints: Object.freeze(cellStyleFingerprints),
            cellNumberFormats: Object.freeze(cellNumberFormats),
            cellFontStyles: Object.freeze(cellFontStyles.map((entry) => Object.freeze(entry))),
            ...(rowStyleIndex === undefined ? {} : { rowStyleIndex }),
            ...(rowNumberFormat === undefined ? {} : {
                rowNumberFormat: rowNumberFormat === null
                    ? null
                    : Object.freeze(rowNumberFormat),
            }),
            ...(rowFontStyle === undefined ? {} : {
                rowFontStyle: Object.freeze(rowFontStyle),
            }),
            ...(thickTop === undefined ? {} : { thickTop }),
            ...(thickBottom === undefined ? {} : { thickBottom }),
            ...(phonetic === undefined ? {} : { phonetic }),
            ...(nativeRowHeight === undefined ? {} : { nativeRowHeight }),
            ...(viewer_row_height === undefined ? {} : { viewerRowHeight: viewer_row_height }),
        });
    };
    let note_rows: ReadonlySet<number> | undefined;
    let row_digest: ReturnType<typeof row_xml_digest_reader> | undefined;
    const digest_reader = () => row_digest ??= row_xml_digest_reader(
        xml,
        sheet_data ?? worksheet_sheet_data_element(xml)!,
        shared_indices,
        () => read_part_bytes(zip, '/xl/sharedStrings.xml'),
        // Checked: a part that doesn't parse throws, and leaves a row
        // with a range link on it unverifiable rather than linkless.
        () => note_relationships(zip, part.path),
    );
    const read_digest = <F extends 'current' | 'first_form'>(index: number, form: F) => {
        const row = template_rows[index];
        if (row == null) return null;
        const owners = rows.get(row);
        if (owners?.length !== 1) return null;
        return digest_reader()[form](xml.subarray(owners[0].start, owners[0].end), row) as ReturnType<RowXmlDigestReader[F]>;
    };
    return {
        format_at,
        digest_at: (index) => read_digest(index, 'current'),
        first_form_digest_at: (index) => read_digest(index, 'first_form'),
        range_linked_at: (index) => {
            const row = template_rows[index];
            return row != null && digest_reader().range_linked(row);
        },
        note_rows: () => note_rows ??= worksheet_note_rows(zip, part.path),
        kinds_at: (index) => {
            const row = template_rows[index];
            if (row === undefined) throw new Error('Invalid worksheet append format request');
            return new Map((row === null ? [] : row_cells.get(row) ?? []).flatMap(
                ({ col, kind }) => kind === null ? [] : [[col, kind] as const],
            ));
        },
    };
}

/**
 * Everything the writer needs from `/xl/styles.xml`, read and parsed once per
 * save: the date predicate for serial classification, plus the per-xf run-font
 * context for rich inline strings — the cell font's four style flags (for the
 * writer's uniform-style reduction) and its non-flag properties as
 * `<rPr>`-ready inner XML (so a styled run on a Cambria-14 cell stays
 * Cambria-14 — a present `<rPr>` REPLACES the cell font, never merges).
 *
 * The parse is the *reader's* — `parse_styles`, imported, not a second scan
 * written to match it. This module had its own, quote-aware and comment-aware
 * where the reader's is neither, and every difference between them was a cell
 * stored under a format only one side agreed about: a commented-out `<numFmt>`
 * shadowing the live entry, or a legally single-quoted `numFmtId='164'`, made a
 * style a date to the writer and General to the reader, so a typed `2024-01-15`
 * went in as the serial `45306` and that is what the user then saw. Being more
 * nearly correct about XML is not the requirement here; agreeing with the side
 * that renders the result is.
 *
 * `applyNumberFormat="0"` is deliberately not consulted, and now cannot be: Excel
 * reads it as "inherit the format from `cellStyleXfs`", so honouring it would be
 * more faithful to the format — and `is_date_format`, which the reader uses,
 * ignores it. Teaching only this side about it would recreate exactly the
 * disagreement above. Both sides have to change together, and that is a reader
 * change this branch does not make.
 *
 * The run-font base transformation: drop the four flag tags (`<b>`, `<i>`,
 * `<strike>`, `<u>` in any spelling — the writer re-emits per-run flags
 * itself, and a leftover `<u val="none"/>` says nothing absence doesn't), and
 * rename `<name …/>` to `<rFont …/>` — the one child whose tag differs between
 * a styles-part `<font>` and a string-part `<rPr>`. `<rPr>`'s children are an
 * unbounded xsd:choice, so the surviving order is legal as-is. The flags come
 * from the reader's own `get_style`/`font_to_style`, and the base walk uses
 * the reader's `iter_elements` over the same `<fonts>` section, so writer and
 * reader see the same font list in the same order.
 */
/**
 * A `<font>` element's inner XML with every style element removed, leaving the
 * face/size/color properties that make a run's `<rPr>` base.
 *
 * Looped to a fixed point rather than replaced once. A single pass can put back
 * what it removes: `<<b/>b/>` has the inner `<b/>` deleted and the outer halves
 * close up into a live `<b/>`, so a crafted styles.xml could re-introduce a
 * style into a base the model believes is unstyled — the run would come back
 * bold from a workbook we never agreed was bold. Untrusted input, so the loop
 * is also bounded; a part that will not converge is treated as having no usable
 * base rather than being trusted.
 */
function strip_style_elements(inner: string): string {
    const style_tags = /<(?:b|i|u|strike)\b[^>]*\/?>|<\/(?:b|i|u|strike)>/g;
    let out = inner;
    for (let pass = 0; pass < 8; pass++) {
        const next = out.replace(style_tags, '');
        if (next === out) return out;
        out = next;
    }
    return '';
}

interface StyleWriteContext {
    readonly is_date_style: (xf_index: number, serial: number) => boolean;
    readonly number_format_code: (xf_index: number) => string | undefined;
    readonly cell_font_style: (xf_index: number) => CellTextStyle | undefined;
    readonly run_font_base: (xf_index: number) => string;
}

function read_style_write_context(zip: ZipPackage): StyleWriteContext {
    const xml = read_part_text(zip, '/xl/styles.xml');
    if (!xml) {
        return {
            is_date_style: () => false,
            number_format_code: () => undefined,
            cell_font_style: () => undefined,
            run_font_base: () => '',
        };
    }
    const { xfs, fonts, format_map } = parse_styles(xml);

    const number_format_for = create_number_format_resolver(xfs, format_map, 0);

    // Narrowed to the section the serial about to be written will be *displayed*
    // by. A format as a whole counts as a date if any of its sections is, so
    // `0;0;yyyy-mm-dd` counted and a typed date was stored as a serial the cell
    // then showed as `45306`. Which section applies depends on the value — plain
    // formats split positive/negative/zero, and a conditional one
    // (`[>50000]yyyy-mm-dd;0`) picks by its own test — so the predicate takes the
    // candidate serial rather than answering for the format as a whole. Only the
    // reading side wants that whole-format answer.
    const is_date_style = (xf_index: number, serial: number) => {
        const format = number_format_for(xf_index);
        return format !== undefined && number_format_is_date(format, serial);
    };

    // The <rPr> bases are only wanted when some edit actually carries runs, so
    // the <fonts> walk is deferred to the first call — a plain-text save never
    // pays for it.
    let bases: string[] | undefined;
    const font_bases = (): string[] => {
        if (bases === undefined) {
            bases = [];
            // Live markup only, as `parse_styles` numbers the fonts.
            const fonts_section = find_element_section(xml, 'fonts')?.inner;
            if (fonts_section) {
                iter_elements_markup(fonts_section, 'font', (_open, inner) => {
                    bases!.push(
                        strip_style_elements(inner).replace(/<name\b/g, '<rFont'),
                    );
                });
            }
        }
        return bases;
    };
    const font_index = (xf_index: number): number | undefined => {
        if (!Number.isInteger(xf_index) || xf_index < 0 || xf_index >= xfs.length) return undefined;
        const idx = xfs[xf_index].font_index;
        return Number.isInteger(idx) && idx >= 0 && idx < fonts.length ? idx : undefined;
    };

    return {
        is_date_style,
        number_format_code: (xf_index) => number_format_for(xf_index)?.code,
        cell_font_style: (xf_index) => font_to_style(get_style(xf_index, xfs, fonts)),
        run_font_base: (xf_index) => {
            const idx = font_index(xf_index);
            return idx === undefined ? '' : font_bases()[idx] ?? '';
        },
    };
}

/**
 * One workbook revision's presentation dependencies. The order of the xfs
 * is local to that revision. Reusing an index in another package is sound
 * only when its referenced records still mean the same thing.
 */
export function xlsx_version_styles(raw: Uint8Array) {
    const zip = ZipPackage.open(raw);
    const context = read_style_write_context(zip);
    const datemode = read_datemode(zip);
    const styles = read_part_text(zip, '/xl/styles.xml');
    const tables = parse_append_style_tables(styles);
    let theme_digest: string | undefined;
    const theme = () => {
        if (theme_digest !== undefined) return theme_digest;
        const rels = parse_relationships(read_part_text(zip, WORKBOOK_RELS_PATH) ?? '');
        const rel = [...rels.values()].find((r) => !r.external && r.type.endsWith('/relationships/theme'));
        const path = rel ? resolve_target('xl/workbook.xml', rel.target) : 'xl/theme/theme1.xml';
        return theme_digest = createHash('sha256').update(read_part_bytes(zip, '/' + path) ?? '').digest('hex');
    };
    // A reference in a cell format or a string run has the same meaning.
    // Only palette entries actually used by this cell affect its identity.
    let palette: readonly StyleElement[] | undefined;
    const binding: StyleBinding = (name, attributes) => {
        if (name === 'scheme' || attributes.some(([key]) => key === 'theme')) return theme();
        const indexed = attributes.find(([key]) => key === 'indexed');
        if (!indexed) return undefined;
        palette ??= style_elements(styles ?? '', 'indexedColors', 'rgbColor');
        const color = palette[Number(indexed[1])];
        return color ? get_xml_attr(color.open, 'rgb') ?? undefined : undefined;
    };
    const by_style = new Map<number, { dependency: string; format: import('./moved-cell-format').MovedCellFormat }>();
    let metadata: string | undefined;
    return (cell: StoredCell) => {
        const index = cell.s ?? 0;
        let style = by_style.get(index);
        if (style === undefined) {
            const code = context.number_format_code(index);
            style = {
                dependency: `${datemode}:${append_style_dependency_fingerprint(tables, [index], undefined, binding)}`,
                format: {
                    ...context.cell_font_style(index),
                    ...(code === undefined ? {} : {
                        numberFormat: { code, ...(datemode === 1 ? { date1904: true as const } : {}) },
                    }),
                },
            };
            by_style.set(index, style);
        }
        if (!cell.is && !cell.si && cell.cm === undefined && cell.vm === undefined) return style;
        const extra: string[] = [];
        const visit = (nodes: readonly StoredXmlContent[]) => {
            for (const node of nodes) {
                if (typeof node === 'string') continue;
                const resolved = binding(node.n, node.a ?? []);
                if (resolved !== undefined) extra.push(resolved);
                if (node.n === 'phoneticPr') {
                    const font = tables.fonts[Number(node.a?.find(([key]) => key === 'fontId')?.[1])];
                    if (font) extra.push(JSON.stringify(canonical_style_markup(font.open + font.inner, undefined, binding)));
                }
                if (node.c) visit(node.c);
            }
        };
        visit(cell.is ?? cell.si ?? []);
        if (cell.cm !== undefined || cell.vm !== undefined) {
            metadata ??= createHash('sha256').update(read_part_bytes(zip, '/xl/metadata.xml') ?? '').digest('hex');
            extra.push(metadata);
        }
        if (!extra.length) return style;
        const hash = createHash('sha256').update(JSON.stringify(extra)).digest('hex');
        return { dependency: style.dependency + ':' + hash, format: style.format };
    };
}

/**
 * The workbook's date epoch, read exactly as `parse_xlsx` reads it.
 *
 * Shared for the same reason as {@link read_style_write_context}. This module's
 * own `workbookPr` scan skipped comments, so a commented-out
 * `<workbookPr date1904="1"/>` left the writer on the 1900 epoch while the reader
 * used 1904 — and the two are 1462 days apart, so a saved `2024-01-15` read back
 * as `2028-01-16`. Not a rounding error: a date four years off.
 */
function read_datemode(zip: ZipPackage): DateMode {
    const wb = read_part_text(zip, '/xl/workbook.xml');
    if (!wb) return 0;
    return parse_workbook_xml(wb).datemode;
}

export interface XlsxWorksheetCellEdits {
    readonly sheetIndex: number;
    readonly edits: readonly XlsxCellEdit[];
    /** Whole-cell hyperlink edits, applied to the worksheet's `<hyperlinks>`
     *  section and its `.rels` part alongside the value edits. */
    readonly link_edits?: readonly XlsxHyperlinkEdit[];
    readonly row_changes?: XlsxWorksheetRowChanges;
}

export interface XlsxFormulaCacheAddress {
    readonly sheetIndex: number;
    readonly row: number;
    readonly column: number;
}

export interface XlsxFormulaCacheResult extends XlsxFormulaCacheAddress {
    readonly value: string;
}

const XLSX_FORMULA_WRITE_PLAN = Symbol('xlsx-formula-write-plan');

export interface XlsxFormulaWritePlan {
    readonly [XLSX_FORMULA_WRITE_PLAN]: XlsxFormulaWritePlanContents;
}

/**
 * Derive one immutable, complete cache-write capability from a calculation plan.
 * Successful results supersede invalidation; every other impacted/target formula
 * has its stale cache removed.
 */
export function create_xlsx_formula_write_plan(
    plan: WorkbookFormulaPlan,
    calculation_results: readonly FormulaCalculationResult[],
    includesNonCellChanges = false,
): XlsxFormulaWritePlan {
    if (
        !Number.isSafeInteger(plan.sheetCount)
        || plan.sheetCount < 0
        || plan.formulaLimitExceeded
    ) throw new Error('Invalid formula calculation plan');

    const addresses = new Map<string, XlsxFormulaCacheAddress>();
    const add_address = (address: XlsxFormulaCacheAddress): string => {
        if (
            !Number.isSafeInteger(address.sheetIndex)
            || address.sheetIndex < 0
            || address.sheetIndex >= plan.sheetCount
            || !Number.isSafeInteger(address.row)
            || address.row < 0
            || address.row >= 1_048_576
            || !Number.isSafeInteger(address.column)
            || address.column < 0
            || address.column >= 16_384
        ) throw new Error('Invalid formula cache address');
        const key = `${address.sheetIndex}:${address.row}:${address.column}`;
        if (!addresses.has(key)) addresses.set(key, Object.freeze({ ...address }));
        return key;
    };
    for (let sheetIndex = 0; sheetIndex < plan.sheetCount; sheetIndex += 1) {
        for (const cell of plan.impact.forSheet(sheetIndex).cells()) {
            add_address({ sheetIndex, row: cell.row, column: cell.column });
        }
    }
    const target_keys = new Set(plan.targets.map(add_address));

    const results_by_key = new Map<string, XlsxFormulaCacheResult>();
    for (const result of calculation_results) {
        if (result.value === undefined) continue;
        const key = `${result.sheetIndex}:${result.row}:${result.column}`;
        if (!target_keys.has(key) || results_by_key.has(key)) {
            throw new Error('Formula result does not match the calculation plan');
        }
        if (!Number.isFinite(Number(result.value))) {
            throw new Error('Invalid formula cache result');
        }
        results_by_key.set(key, Object.freeze({
            sheetIndex: result.sheetIndex,
            row: result.row,
            column: result.column,
            value: result.value,
        }));
    }
    const invalidations = Object.freeze(
        [...addresses].flatMap(([key, address]) => results_by_key.has(key) ? [] : [address]),
    );
    const results = Object.freeze([...results_by_key.values()]);
    return Object.freeze({
        [XLSX_FORMULA_WRITE_PLAN]: Object.freeze({
            sheetCount: plan.sheetCount,
            includesNonCellChanges,
            ...(plan.includesGroups ? { includesGroups: true } : {}),
            ...(plan.includesDefinedNames ? { includesDefinedNames: true } : {}),
            invalidations,
            results,
        }),
    });
}

/** A formula write plan's contents as plain data, which survives structured clone. */
export interface XlsxFormulaWritePlanContents {
    /** The controller included suffix changes and links in this plan. */
    readonly includesNonCellChanges?: boolean;
    /** Dependencies through workbook and local names were included before calculation. */
    readonly includesDefinedNames?: boolean;
    readonly includesGroups?: boolean;
    readonly sheetCount: number;
    readonly invalidations: readonly XlsxFormulaCacheAddress[];
    readonly results: readonly XlsxFormulaCacheResult[];
}

/** The plan's contents, to send to another thread; the symbol key would not survive. */
export function xlsx_formula_write_plan_contents(plan: XlsxFormulaWritePlan): XlsxFormulaWritePlanContents {
    return plan[XLSX_FORMULA_WRITE_PLAN];
}

/** Rebuild a plan from {@link xlsx_formula_write_plan_contents}, checking each address and value again. */
export function restore_xlsx_formula_write_plan(contents: XlsxFormulaWritePlanContents): XlsxFormulaWritePlan {
    const { sheetCount } = contents;
    if (!Number.isSafeInteger(sheetCount) || sheetCount < 0) throw new Error('Invalid formula calculation plan');
    const address = (cell: XlsxFormulaCacheAddress): XlsxFormulaCacheAddress => {
        if (
            !Number.isSafeInteger(cell.sheetIndex) || cell.sheetIndex < 0 || cell.sheetIndex >= sheetCount
            || !Number.isSafeInteger(cell.row) || cell.row < 0 || cell.row >= 1_048_576
            || !Number.isSafeInteger(cell.column) || cell.column < 0 || cell.column >= 16_384
        ) throw new Error('Invalid formula cache address');
        return Object.freeze({ sheetIndex: cell.sheetIndex, row: cell.row, column: cell.column });
    };
    return Object.freeze({
        [XLSX_FORMULA_WRITE_PLAN]: Object.freeze({
            sheetCount,
            includesNonCellChanges: contents.includesNonCellChanges,
            ...(contents.includesGroups === true ? { includesGroups: true } : {}),
            ...(contents.includesDefinedNames === true ? { includesDefinedNames: true } : {}),
            invalidations: Object.freeze(contents.invalidations.map(address)),
            results: Object.freeze(contents.results.map((result) => {
                if (typeof result.value !== 'string' || !Number.isFinite(Number(result.value))) {
                    throw new Error('Invalid formula cache result');
                }
                return Object.freeze({ ...address(result), value: result.value });
            })),
        }),
    });
}

/** One worksheet a structural save restructures: its validated layouts and new rows' and columns' formats. */
export interface XlsxStructuralWorksheet {
    readonly sheetIndex: number;
    readonly layout: WorksheetStructureLayout;
    /** Every live Pending Inserted Row's format. */
    readonly insertedRowFormats: ReadonlyMap<PendingRowId, XlsxRowFormat>;
    /** The live append band, in `createdOrder`. */
    readonly appendedRowFormats: readonly XlsxRowFormat[];
    /** Every live Pending Column's format. */
    readonly insertedColumnFormats: ReadonlyMap<PendingColumnId, XlsxColumnFormat>;
}

/**
 * The structural stage of a save (design "Physical write"): restructure each
 * listed worksheet, then render every formula in the workbook for the
 * layouts. Runs before cell edits, which are then addressed in prospective
 * coordinates.
 */
export interface XlsxStructuralWrite {
    /** Every worksheet of the workbook, in reader order, as formula rendering sees it. */
    readonly anchors: readonly AnchorWorksheetInput[];
    /** Exactly the worksheets with a live layout change. */
    readonly worksheets: readonly XlsxStructuralWorksheet[];
    /** Called with each restructured worksheet's coordinate map, for the caller's checks. */
    readonly onRestructured?: (sheetIndex: number, coordinates: WorksheetCoordinateMap) => void;
}

/**
 * A structural save the writer refuses: a worksheet the restructure stage
 * cannot shift, or a formula, rule, or name the formula stage cannot render.
 * `sheetIndex` names the worksheet the refusal is about, when it has one.
 */
export class XlsxStructuralRefusalError extends Error {
    constructor(message: string, readonly sheetIndex: number | undefined) {
        super(message);
        this.name = 'XlsxStructuralRefusalError';
    }
}

export interface XlsxWorkbookWriteOptions {
    /** Present only for a save that inserts, deletes, or moves rows or columns. */
    readonly structure?: XlsxStructuralWrite;
    /** Topology parsed from the verified source, in current worksheet order. */
    readonly formulaDependencies?: readonly FormulaDependencySheet[];
    /** Opaque cache plan precomputed for this exact edit set. */
    readonly formulaWritePlan?: XlsxFormulaWritePlan;
    readonly structuredColumnRenames?: readonly StructuredFormulaColumnRename[];
    /**
     * Told how many cut destinations were written as their values, not their
     * original cells' stored content, past `MAX_REPEATED_CARRY_BYTES`.
     */
    readonly onCellsAsValues?: (counts: CellsWrittenAsValues) => void;
    /**
     * Told, once the package is written, of each worksheet's written cells as
     * stored before and after the write (`stored-cell.ts`): a Save's receipt
     * of what it wrote over, taken from the pass that writes the cells rather
     * than another read of each worksheet.
     */
    readonly onStoredCells?: (sheetIndex: number, cells: readonly StoredCellWrite[]) => void;
    /**
     * With `onStoredCells`, the only cells to report, by worksheet (`row:col`
     * keys); a worksheet not listed reports none. Absent reports every
     * written cell. Unlisted cells are never kept or parsed.
     */
    readonly storedCellKeys?: readonly { readonly sheetIndex: number; readonly keys: readonly string[] }[];
    /**
     * Told, once the package is written, of each worksheet whose written
     * cells this write saw exactly as a read of the file before it and after
     * it finds them. A cut, a link edit, a renamed column and a row or column
     * change can alter a cell outside the pass that writes it, so a write
     * with one of those leaves the worksheet out, as does one that uncovers a
     * cell the file stored twice. `storedCellKeys` applies.
     */
    readonly onWrittenCells?: (sheetIndex: number, cells: XlsxWrittenCells) => void;
    /**
     * Told, once the package is written, of every cell it changed, when the
     * literal values of those cells are all it changed (`xlsx-saved-cells.ts`).
     */
    readonly onSavedCells?: (saved: XlsxSavedCells) => void;
}

/** The cells one worksheet's write replaced or inserted, decoded when asked for. */
export interface XlsxWrittenCells {
    /** `row:col` of each written cell, in the order written. */
    readonly keys: () => Iterable<string>;
    readonly has: (key: string) => boolean;
    /** The stored cell the write found: `null` where none was, undefined for one {@link StoredCell} can't describe. */
    readonly before: (key: string) => StoredCell | null | undefined;
    /** The stored cell the write left, in the same terms. */
    readonly after: (key: string) => StoredCell | null | undefined;
}

/**
 * The style index each cell takes from the cuts in `edits` that move their
 * origin's formatting, keyed `row:col`: the style of the saved cell its value
 * came from, following a cut of a cell an earlier cut filled back to that
 * cell, or 0 where a later cut took the formatting away.
 */
/**
 * The style an empty cell with no `<c>` shows, keyed `row:col`: its row's,
 * where the row carries a custom format, else its column's, else the default.
 */
function default_cell_styles(
    xml: Uint8Array,
    cells: readonly { readonly row: number; readonly col: number }[],
): Map<string, number> {
    const wanted_rows = new Set(cells.map(({ row }) => row + 1));
    const cols: { min: number; max: number; style: number }[] = [];
    const row_styles = new Map<number, number>();
    const index = (text: string | null | undefined): number | undefined =>
        text !== null && text !== undefined && /^\s*\d{1,9}\s*$/.test(text) ? Number(text) : undefined;
    let row_number = 0;
    shallow_tree(xml, 3, {
        keep: (local, namespace, depth, parent, tag) => {
            if (!SPREADSHEETML_MAIN_NAMESPACES.has(namespace)) return false;
            if (depth === 1) return local === 'worksheet';
            if (depth === 2) return local === 'cols' || local === 'sheetData';
            if (parent?.local === 'cols' && local === 'col') {
                const text = tag();
                const min = index(get_xml_attr(text, 'min'));
                const max = index(get_xml_attr(text, 'max'));
                const style = index(get_xml_attr(text, 'style'));
                if (min !== undefined && max !== undefined && style !== undefined) cols.push({ min, max, style });
            } else if (parent?.local === 'sheetData' && local === 'row') {
                // A row without `r` follows the one before it.
                const text = tag();
                row_number = index(get_xml_attr(text, 'r')) ?? row_number + 1;
                if (wanted_rows.has(row_number) && /^(1|true)$/.test(get_xml_attr(text, 'customFormat') ?? '')) {
                    row_styles.set(row_number, index(get_xml_attr(text, 's')) ?? 0);
                }
            }
            return false;
        },
    });
    const styles = new Map<string, number>();
    for (const { row, col } of cells) {
        const style = row_styles.get(row + 1)
            ?? cols.find(({ min, max }) => min <= col + 1 && col + 1 <= max)?.style;
        if (style !== undefined) styles.set(`${row}:${col}`, style);
    }
    return styles;
}

function moved_cell_styles(
    content: Uint8Array,
    edits: readonly XlsxCellEdit[],
): { styles: Map<string, number>; emptied: { row: number; col: number }[] } {
    type Step = { readonly row: number; readonly col: number; readonly order: number };
    const by_cell = new Map(edits.map((edit) => [`${edit.row}:${edit.col}`, edit]));
    // The cuts that filled a cell, newest last: each takes its source's formatting.
    // Each cut says for itself whether it moved formatting: a draft cut from
    // before cuts did keeps its source's style.
    const steps_into = (edit: XlsxCellEdit | undefined): Step[] => {
        const moved = edit?.movedFrom;
        if (moved === undefined) return [];
        return [
            ...(moved.previous ?? []).filter((step) => step.format === true)
                .map((step) => ({ row: step.sourceRow, col: step.sourceCol, order: step.order })),
            ...(moved.format === true ? [{ row: moved.row, col: moved.col, order: moved.order ?? 0 }] : []),
        ];
    };
    // The cuts that took each cell's formatting away, and the latest of them.
    const left = new Map<string, number>();
    const taken = new Map<string, number[]>();
    for (const edit of edits) {
        for (const step of steps_into(edit)) {
            const key = `${step.row}:${step.col}`;
            left.set(key, Math.max(left.get(key) ?? -1, step.order));
            const orders = taken.get(key);
            if (orders === undefined) taken.set(key, [step.order]);
            else orders.push(step.order);
        }
    }
    // Where a cut at `order` from a cell got its formatting: whichever came
    // last before it of an earlier cut that filled the cell (followed back,
    // orders falling with every hop) and one that took the cell's formatting
    // away, which left the default (`null`); else the cell's own.
    const origin = (from: Step): Step | null => {
        let at = from;
        for (;;) {
            const key = `${at.row}:${at.col}`;
            let earlier: Step | undefined;
            for (const step of steps_into(by_cell.get(key))) {
                if (step.order < at.order && (earlier === undefined || step.order >= earlier.order)) earlier = step;
            }
            let removed = -1;
            for (const order of taken.get(key) ?? []) if (order < at.order && order > removed) removed = order;
            if (removed > (earlier?.order ?? -1)) return null;
            if (earlier === undefined) return at;
            at = earlier;
        }
    };
    const destinations = new Map<string, Step | null>();
    for (const edit of edits) {
        const moved = edit.movedFrom;
        if (moved?.format !== true) continue;
        destinations.set(`${edit.row}:${edit.col}`, origin({ row: moved.row, col: moved.col, order: moved.order ?? 0 }));
    }
    const origins = [...destinations.values()].filter((from): from is Step => from !== null);
    const stored = worksheet_cell_value_sources(worksheet_scan_input(content), origins);
    // With no `<c>` of its own, an origin shows its row's or column's style.
    const missing = origins.filter((from) => !stored.has(`${from.row}:${from.col}`));
    const defaults = missing.length === 0 ? undefined : default_cell_styles(content, missing);
    const styles = new Map<string, number>();
    for (const edit of edits) {
        const key = `${edit.row}:${edit.col}`;
        const from = destinations.get(key);
        const filled = from === undefined ? -1 : edit.movedFrom!.order ?? 0;
        if ((left.get(key) ?? -1) > filled || from === null) styles.set(key, 0);
        else if (from !== undefined) {
            const origin = `${from.row}:${from.col}`;
            const source = stored.get(origin);
            styles.set(key, source !== undefined ? source.style ?? 0 : defaults?.get(origin) ?? 0);
        }
    }
    // A cut source with no `<c>` and no edit of its own (nothing filled it
    // since) still shows its row's or column's style: it needs a cell of its
    // own in the default style, as Excel's Cut leaves it.
    const bare = [...left.keys()].filter((key) => !by_cell.has(key)).map((key) => {
        const [row, col] = key.split(':').map(Number) as [number, number];
        return { row, col };
    });
    const stored_bare = bare.length === 0 ? new Map() : worksheet_cell_value_sources(worksheet_scan_input(content), bare);
    const unstored = bare.filter(({ row, col }) => !stored_bare.has(`${row}:${col}`));
    const shown = unstored.length === 0 ? new Map<string, number>() : default_cell_styles(content, unstored);
    const emptied = unstored.filter(({ row, col }) => (shown.get(`${row}:${col}`) ?? 0) !== 0);
    return { styles, emptied };
}

/**
 * Rewrite several worksheets inside one .xlsx package and serialize it once.
 *
 * Every worksheet replacement is computed before the package is mutated. A bad
 * edit on any sheet therefore rejects the whole operation without producing a
 * partially updated workbook.
 */
export function write_xlsx_workbook_cell_edits(
    raw: Uint8Array,
    worksheets: readonly XlsxWorksheetCellEdits[],
    options?: XlsxWorkbookWriteOptions,
): Uint8Array {
    let active = worksheets.filter(
        ({ edits, link_edits, row_changes }) => edits.length > 0
            || (link_edits?.length ?? 0) > 0
            || (row_changes?.removeRows.length ?? 0) > 0
            || (row_changes?.appendRows.length ?? 0) > 0,
    ).map((worksheet) => worksheet.edits.some((edit) => edit.carried !== undefined || edit.moved_style !== undefined)
        // Carried content and moved styles are read from the file below, never
        // taken from a caller.
        ? {
            ...worksheet,
            edits: worksheet.edits.map(({ carried: _carried, moved_style: _moved_style, ...edit }) => edit),
        }
        : worksheet);
    const structure = options?.structure;
    if (active.length === 0 && structure === undefined) return raw;
    if (structure !== undefined && (options?.formulaWritePlan || options?.formulaDependencies)) {
        throw new Error('A structural save writes its own formula caches');
    }
    if (options?.formulaWritePlan && options.formulaDependencies) {
        throw new Error('Formula write plan and dependency fallback are mutually exclusive');
    }

    const indices = new Set<number>();
    for (const { sheetIndex } of active) {
        if (!Number.isSafeInteger(sheetIndex) || sheetIndex < 0 || indices.has(sheetIndex)) {
            throw new Error('Invalid or duplicate worksheet to save');
        }
        indices.add(sheetIndex);
    }

    let zip: ZipPackage;
    try {
        zip = ZipPackage.open(raw);
    } catch {
        throw new Error('Not a valid .xlsx file');
    }

    const parts = worksheet_part_entries_from_package(zip);
    active = restored_cells_for_package(zip, active);
    const worksheet_bytes = new Map<number, Uint8Array>();
    const read_worksheet_bytes = (sheet_index: number, error: string): Uint8Array => {
        const cached = worksheet_bytes.get(sheet_index);
        if (cached !== undefined) return cached;
        const content = read_part_bytes(zip, `/${parts[sheet_index].path}`);
        if (content === null) throw new Error(error);
        worksheet_bytes.set(sheet_index, content);
        return content;
    };
    const sheet_names = parts.map((part) => part.name);
    const checked_tables = new Map<number, ExcelTableRectangle[]>();
    for (const { sheetIndex, edits } of active) {
        const part = parts[sheetIndex];
        if (edits.length === 0 || part === undefined) continue;
        checked_tables.set(sheetIndex, assert_no_table_header_edits(
            zip,
            part.path,
            read_worksheet_bytes(sheetIndex, 'Could not read a worksheet to save'),
            edits,
        ));
    }
    // The structural stage: every later step reads the restructured and
    // rendered parts through `read_worksheet_bytes`, in prospective
    // coordinates, exactly as it reads an unchanged part.
    const prewritten_sheets = new Set<number>();
    const structural_invalidations: XlsxFormulaCacheAddress[] = [];
    const rels_overrides = new Map<string, string>();
    let workbook_override: string | undefined;
    // The workbook part a cut's moved names rewrote; it supersedes the override.
    let workbook_bytes: Uint8Array | undefined;
    // Table parts a cut's moved formulas rewrote.
    const metadata_replacements: { path: string; bytes: Uint8Array }[] = [];
    // Keys of the defined names a cut moved ('' for one it left).
    const moved_name_keys: string[] = [];
    if (structure !== undefined) {
        if (structure.anchors.length !== parts.length) {
            throw new Error('The structural save does not match the workbook');
        }
        const restructured = new Map<number, WorksheetRestructureResult>();
        for (const worksheet of structure.worksheets) {
            const part = parts[worksheet.sheetIndex];
            if (!part || restructured.has(worksheet.sheetIndex)) {
                throw new Error('Invalid or duplicate worksheet to restructure');
            }
            try {
                restructured.set(worksheet.sheetIndex, restructure_worksheet({
                    worksheet_xml: read_worksheet_bytes(worksheet.sheetIndex, 'Could not read a worksheet to restructure'),
                    layout: worksheet.layout,
                    inserted_row_formats: worksheet.insertedRowFormats,
                    appended_row_formats: worksheet.appendedRowFormats,
                    inserted_column_formats: worksheet.insertedColumnFormats,
                }));
            } catch (error) {
                if (error instanceof WorksheetStructureRefusalError || error instanceof OoxmlRefusalError) {
                    throw new XlsxStructuralRefusalError(error.message, worksheet.sheetIndex);
                }
                throw error;
            }
        }
        const workbook_xml = read_part_bytes(zip, '/xl/workbook.xml');
        if (workbook_xml === null) throw new Error('Could not read the workbook to restructure');
        const stage = run_workbook_formula_stage({
            workbook_part: 'xl/workbook.xml',
            workbook_xml,
            worksheets: structure.anchors.map((anchor, index) => ({
                ...anchor,
                part: parts[index].path,
                source_xml: read_worksheet_bytes(index, 'Could not read a worksheet to restructure'),
                ...(restructured.has(index) ? { restructured: restructured.get(index)! } : {}),
            })),
        });
        const refusal = stage.refusals[0];
        if (refusal !== undefined) throw new XlsxStructuralRefusalError(refusal.message, refusal.sheetIndex);
        const index_by_part = new Map(parts.map((part, index) => [part.path, index]));
        for (const part of stage.parts) {
            const index = index_by_part.get(part.part);
            if (index !== undefined) {
                // The stage rendered this part from its decoded text.
                assert_rewritable_utf8(
                    read_worksheet_bytes(index, 'Could not read a worksheet to restructure'),
                    `/${part.part}`,
                );
                worksheet_bytes.set(index, Buffer.from(part.newText, 'utf8'));
                prewritten_sheets.add(index);
            } else if (part.part === 'xl/workbook.xml') {
                workbook_override = part.newText;
            } else {
                throw new Error('The formula stage rewrote an unexpected part');
            }
        }
        for (const [index, result] of restructured) {
            structure.onRestructured?.(index, result.coordinates);
            if (!prewritten_sheets.has(index)) {
                // The restructure rebuilt the part from decoded spans of it.
                assert_rewritable_utf8(
                    read_worksheet_bytes(index, 'Could not read a worksheet to restructure'),
                    `/${parts[index].path}`,
                );
                worksheet_bytes.set(index, result.worksheet_xml);
                prewritten_sheets.add(index);
            }
            if (result.removed_relationship_ids.length === 0) continue;
            const rels_path = `/${rels_path_for_part(parts[index].path)}`;
            const rels = read_part_text(zip, rels_path);
            if (rels === null) continue;
            const next = remove_hyperlink_relationships(rels, new Set(result.removed_relationship_ids));
            if (next !== rels) rels_overrides.set(rels_path, next);
        }
        structural_invalidations.push(...stage.invalidations);
    }
    const read_rels_text = (path: string): string | null =>
        rels_overrides.get(path) ?? read_part_text(zip, path);
    const moves: XlsxFormulaCellMove[] = [];
    const moved_sources = new Map<string, string>();
    const moved_destinations = new Set<string>();
    for (const worksheet of active) {
        for (const edit of worksheet.edits) {
            if (edit.movedFrom === undefined) continue;
            const source = edit.movedFrom;
            if (
                !Number.isSafeInteger(source.row)
                || source.row < 0
                || source.row >= 1_048_576
                || !Number.isSafeInteger(source.col)
                || source.col < 0
                || source.col >= 16_384
                || !Number.isSafeInteger(source.order ?? 0)
                || (source.order ?? 0) < 0
                || !Number.isSafeInteger(edit.row)
                || edit.row < 0
                || edit.row >= 1_048_576
                || !Number.isSafeInteger(edit.col)
                || edit.col < 0
                || edit.col >= 16_384
            ) throw new Error('Invalid formula move coordinates');
            const source_key = `${worksheet.sheetIndex}:${source.row}:${source.col}`;
            const destination_key = `${worksheet.sheetIndex}:${edit.row}:${edit.col}`;
            const ordered_source_key = `${source.order ?? 0}:${source_key}`;
            const ordered_destination_key = `${source.order ?? 0}:${destination_key}`;
            const previous = moved_sources.get(ordered_source_key);
            if (previous !== undefined && previous !== destination_key) {
                throw new Error('One source cell cannot move to several destinations');
            }
            if (moved_destinations.has(ordered_destination_key)) {
                throw new Error('Several source cells cannot move to one destination');
            }
            moved_sources.set(ordered_source_key, destination_key);
            moved_destinations.add(ordered_destination_key);
            for (const move of formula_moves_for_edit(worksheet.sheetIndex, edit)) moves.push(move);
        }
    }
    const validated_sources = new Set<string>();
    const validated_destinations = new Set<string>();
    for (const move of moves) {
        if (!Number.isSafeInteger(move.sheetIndex) || move.sheetIndex < 0
            || !Number.isSafeInteger(move.sourceRow) || move.sourceRow < 0 || move.sourceRow >= 1_048_576
            || !Number.isSafeInteger(move.destinationRow) || move.destinationRow < 0 || move.destinationRow >= 1_048_576
            || !Number.isSafeInteger(move.sourceColumn) || move.sourceColumn < 0 || move.sourceColumn >= 16_384
            || !Number.isSafeInteger(move.destinationColumn) || move.destinationColumn < 0 || move.destinationColumn >= 16_384
            || !Number.isSafeInteger(move.order ?? 0) || (move.order ?? 0) < 0) {
            throw new Error('Invalid formula move coordinates');
        }
        const source_key = `${move.order ?? 0}:${move.sheetIndex}:${move.sourceRow}:${move.sourceColumn}`;
        const destination_key = `${move.order ?? 0}:${move.sheetIndex}:${move.destinationRow}:${move.destinationColumn}`;
        if (validated_sources.has(source_key) || validated_destinations.has(destination_key)) {
            throw new Error('A move operation contains duplicate cells');
        }
        validated_sources.add(source_key);
        validated_destinations.add(destination_key);
    }
    const moves_by_sheet = new Map<number, XlsxFormulaCellMove[]>();
    if (moves.length > 0) {
        const edits_by_address = new Map<string, XlsxCellEdit>();
        for (const worksheet of active) {
            for (const edit of worksheet.edits) {
                edits_by_address.set(`${worksheet.sheetIndex}:${edit.row}:${edit.col}`, edit);
            }
        }
        const content_sources = new Set<string>();
        const blank_sources = new Set<string>();
        // Each stored cell a cut carries, across the Save, and the bytes of
        // every carry after a cell's first: a real cut moves each cell once.
        const carried_origins = new Set<string>();
        // Past it, a repeat is written as its value (`carry_budget`).
        const repeats = carry_budget(MAX_REPEATED_CARRY_BYTES);

        for (const move of moves) {
            const sheet_moves = moves_by_sheet.get(move.sheetIndex) ?? [];
            sheet_moves.push(move);
            moves_by_sheet.set(move.sheetIndex, sheet_moves);
        }
        for (let sheet_index = 0; sheet_index < parts.length; sheet_index += 1) {
            const sheet_moves = moves_by_sheet.get(sheet_index) ?? [];
            if (sheet_moves.length === 0) continue;
            const content = read_worksheet_bytes(
                sheet_index,
                'Could not read a worksheet to validate a move',
            );
            for (const key of worksheet_content_cells(
                worksheet_scan_input(content),
                sheet_moves.map((move) => ({ row: move.sourceRow, col: move.sourceColumn })),
            )) content_sources.add(`${sheet_index}:${key}`);
            // What the file stores at every move source, and at the saved cell
            // each moved value came from. A move recorded before
            // `movedFrom.content` existed has no record; its value came from its
            // own source, so that is read (a chain's origin can't be known).
            const worksheet = active.find((entry) => entry.sheetIndex === sheet_index);
            const origin_of = (edit: XlsxCellEdit): { row: number; col: number } | undefined => {
                if (edit.movedFrom === undefined || edit.movedFrom.content === null) return undefined;
                return edit.movedFrom.content ?? { row: edit.movedFrom.row, col: edit.movedFrom.col };
            };
            const stored = worksheet_cell_value_sources(
                worksheet_scan_input(content),
                [
                    ...sheet_moves.map((move) => ({ row: move.sourceRow, col: move.sourceColumn })),
                    ...(worksheet?.edits ?? []).flatMap((edit) => {
                        const origin = origin_of(edit);
                        return origin === undefined ? [] : [origin];
                    }),
                ],
            );
            const shared_index = (source: WorksheetCellValueSource): number | undefined => {
                if (source.type !== 's' || source.value_text === null) return undefined;
                return /^\s*\d+\s*$/.test(source.value_text) ? Number(source.value_text) : undefined;
            };
            const shared_wanted = new Set<number>();
            for (const source of stored.values()) {
                const index = shared_index(source);
                if (index !== undefined) shared_wanted.add(index);
            }
            const shared_texts = shared_wanted.size === 0
                ? new Map<number, string>()
                : shared_string_texts(zip, shared_wanted);
            // The text the grid shows for a stored value, or null for a formula.
            const shown = (source: WorksheetCellValueSource): string | null => {
                if (source.formula) return null;
                if (source.type === 'inlineStr') return source.inline === null ? '' : string_item_text(source.inline);
                const index = shared_index(source);
                if (index !== undefined) return shared_texts.get(index) ?? null;
                return source.value_text ?? '';
            };
            // A stored value that reads as blank (an empty string, a cell with
            // only metadata) is never cleared by the grid when it is cut, since
            // the cell already shows nothing: the save clears it.
            for (const move of sheet_moves) {
                const key = `${move.sourceRow}:${move.sourceColumn}`;
                const source = stored.get(key);
                if (source !== undefined && shown(source) === '') blank_sources.add(`${sheet_index}:${key}`);
            }
            // A cut carries the stored value, which a rewrite from the grid's
            // text would lose: a string's runs and phonetic reading, a picture
            // placed in the cell (`vm`), cell metadata (`cm`), and the type and
            // exact value of a number, date or boolean, which the clipboard
            // text would be read back as typed input (1/3 as the text
            // "0.3333333333333333", serial 60 as the 59 its date reads as).
            // Only while the moved text is still what that cell shows: an edit
            // made after the cut (`content: null`), or a source changed since,
            // is written as its text.
            const lines = (value: string): string => value.replace(/\r\n?/g, '\n');
            const carried_by_cell = new Map<string, XlsxCarriedCellContent>();
            const carried: Array<{
                edit: XlsxCellEdit;
                source: WorksheetCellValueSource;
                value?: Pick<XlsxCarriedCellContent, 'attributes' | 'inner'>;
            }> = [];
            // Moves of a stored string past the carry budget: written as the
            // text it is, never read as typed input.
            const kept_strings = new Set<string>();
            // Moves of a cell with no `<c>`, whose one-cell link's display is
            // the text the grid showed: written as that text, as Excel holds
            // it, not as the number `1e3` reads as.
            const labelled = new Set<string>();
            let labels: Map<string, string | null> | undefined;
            const legacy_formatted = (worksheet?.edits ?? []).filter((edit) =>
                edit.movedFrom !== undefined && edit.movedFrom.content === undefined && edit.runs !== undefined);
            const destinations = legacy_formatted.length === 0
                ? new Map<string, WorksheetCellValueSource>()
                : worksheet_cell_value_sources(worksheet_scan_input(content), legacy_formatted);
            let style_context: StyleWriteContext | undefined;
            for (const edit of worksheet?.edits ?? []) {
                const from = origin_of(edit);
                if (from === undefined) continue;
                // A move from before the record existed carried plain text, so
                // runs that format it beyond the destination cell's own font
                // were added since: the user's to keep. Plain runs (a paste over
                // rich text leaves them) add nothing, so the stored value moves.
                if (edit.movedFrom?.content === undefined && edit.runs !== undefined) {
                    const destination = destinations.get(`${edit.row}:${edit.col}`);
                    style_context ??= read_style_write_context(zip);
                    if (xlsx_runs_require_inline_string(
                        edit.runs,
                        style_context.cell_font_style(destination?.style ?? 0),
                    )) continue;
                }
                const source = stored.get(`${from.row}:${from.col}`);
                if (source === undefined) {
                    if (edit.movedFrom?.content == null || edit.force_text === true || is_xlsx_formula_edit(edit)) continue;
                    const part = parts[sheet_index];
                    labels ??= shown_link_labels(
                        worksheet_scan_input(content),
                        part === undefined ? null : read_rels_text(`/${rels_path_for_part(part.path)}`),
                    );
                    const label = labels.get(`${from.row}:${from.col}`);
                    if (label != null && lines(label) === lines(edit.value)) labelled.add(`${edit.row}:${edit.col}`);
                    continue;
                }
                // A formula moves through the formula path: its text is
                // retargeted and Excel recalculates its result, picture included.
                if (source.formula) continue;
                const metadata = source.vm !== null || source.cm !== null || source.ph !== null;
                const string = source.type === 's' || source.type === 'inlineStr';
                // A number, date or boolean with no value (a styled blank
                // cell) moves nothing. The destination's style decides how
                // what does move shows.
                if (!metadata && !string && (source.value_text ?? '').trim() === '') continue;
                // A Header Row name is written as the name the rename checks
                // used. The grid planned a formula's calculation before Save.
                if (edit.force_text === true || is_xlsx_formula_edit(edit)) continue;
                const text = shown(source);
                if (text === null) continue;
                // A number, date, boolean or error reads in the grid as its
                // format shows it, not as the stored `<v>`: with the cut's own
                // record, the record is enough. A move recorded before the
                // record existed must still match, as a number when it is one.
                const typed = edit.value.trim().toLowerCase();
                const matches = lines(text) === lines(edit.value)
                    || (!string && edit.movedFrom?.content !== undefined)
                    || (!string && NUMERIC_LITERAL.test(text.trim()) && NUMERIC_LITERAL.test(edit.value.trim())
                        // `000` is text the writer keeps as typed, not the number 0.
                        && !/^[+-]?0\d/.test(edit.value.trim())
                        && Number(text) === Number(edit.value.trim()))
                    || (source.type === 'b' && (text.trim() === '1' ? typed === 'true' : typed === 'false'));
                if (!matches) continue;
                // A move message that names one stored cell as the value of
                // many cuts would write that cell's whole `<c>` once for each.
                // Past the budget, the move is written as its value, of the
                // kind it is: a string as that text, a number, boolean, error
                // or date as its stored `<v>`.
                const origin = `${sheet_index}:${from.row}:${from.col}`;
                if (carried_origins.has(origin) && !repeats.take(source.attributes, source.inner)) {
                    const value = string ? undefined : stored_value_only(source);
                    if (value !== undefined) carried.push({ edit, source, value });
                    else if (string || source.type === 'str') kept_strings.add(`${edit.row}:${edit.col}`);
                    continue;
                }
                carried_origins.add(origin);
                carried.push({ edit, source });
            }
            // Written with the source cell's own name. Bindings it or its
            // payload use are declared on it only where the destination's
            // scope binds them differently, which in a file Excel, openpyxl or
            // XlsxWriter wrote is never.
            const scopes = carried.length === 0
                ? undefined
                : worksheet_cell_scopes(worksheet_scan_input(content), carried.map(({ edit }) => edit));
            for (const { edit, source, value } of carried) {
                const scope = scopes?.cells.get(`${edit.row}:${edit.col}`) ?? scopes?.sheet ?? new Map<string, string>();
                const attributes = value?.attributes ?? source.attributes;
                const inner = value?.inner ?? source.inner;
                const markup = `<${source.name}>${inner}`;
                const declared = [...source.bindings].filter(([key, binding]) => {
                    if (scope.get(key) === binding) return false;
                    if (key === 'xmlns') return /<(?![!?/])[A-Za-z_][\w.-]*[\s/>]/.test(markup);
                    const prefix = key.slice('xmlns:'.length).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    return new RegExp(`[<\\s/]${prefix}:`).test(markup);
                }).map(([, binding]) => ` ${binding}`).join('');
                carried_by_cell.set(`${edit.row}:${edit.col}`, {
                    name: source.name,
                    attributes: `${declared}${attributes}`,
                    inner,
                });
            }
            if (carried_by_cell.size > 0 || labelled.size > 0 || kept_strings.size > 0) {
                active = active.map((entry) => entry.sheetIndex !== sheet_index ? entry : {
                    ...entry,
                    edits: entry.edits.map((edit) => {
                        const key = `${edit.row}:${edit.col}`;
                        const carried = carried_by_cell.get(key);
                        // Carried content is the stored value, written as it
                        // is: never read as a formula, or as typed input.
                        if (carried !== undefined) return { ...edit, carried, force_text: true, runs: undefined };
                        // Its runs still format the text as the grid showed it.
                        if (kept_strings.has(key)) return { ...edit, force_text: true };
                        return labelled.has(key) ? { ...edit, force_text: true, runs: undefined } : edit;
                    }),
                });
            }
        }
        if (repeats.declined > 0) options?.onCellsAsValues?.({ moved: repeats.declined });
        const blank_clears = new Map<number, XlsxCellEdit[]>();
        const destinations_by_operation = new Set(moves.map((move) =>
            `${move.order ?? 0}:${move.sheetIndex}:${move.destinationRow}:${move.destinationColumn}`));
        for (const move of moves) {
            const source_key = `${move.sheetIndex}:${move.sourceRow}:${move.sourceColumn}`;
            const destination_key = `${move.sheetIndex}:${move.destinationRow}:${move.destinationColumn}`;
            if (!edits_by_address.has(destination_key)) {
                throw new Error('A move destination has no matching cell edit');
            }
            const destination_in_operation = destinations_by_operation.has(
                `${move.order ?? 0}:${move.sheetIndex}:${move.sourceRow}:${move.sourceColumn}`,
            );
            const source_edit = edits_by_address.get(source_key);
            const source_rewritten_after_move = source_edit?.valueEditOrder !== undefined
                && source_edit.valueEditOrder > (move.order ?? 0);
            if (!destination_in_operation && !source_rewritten_after_move && source_edit === undefined
                && blank_sources.has(source_key)) {
                const cleared = { row: move.sourceRow, col: move.sourceColumn, value: '' };
                const clears = blank_clears.get(move.sheetIndex);
                if (clears) clears.push(cleared);
                else blank_clears.set(move.sheetIndex, [cleared]);
                edits_by_address.set(source_key, cleared);
                continue;
            }
            if (!destination_in_operation && !source_rewritten_after_move && (
                source_edit === undefined ? content_sources.has(source_key) : source_edit.value !== ''
            )) {
                throw new Error('A move source was not cleared');
            }
        }
        // Each move has a destination edit on the same active sheet.
        if (blank_clears.size) active = active.map(sheet => {
            const clears = blank_clears.get(sheet.sheetIndex);
            return clears ? { ...sheet, edits: [...sheet.edits, ...clears] } : sheet;
        });
        // Excel's Cut moves a cell's formatting with its value: the moved cell
        // takes its origin's style (number format, font, fill, borders) in
        // place of its own, and the cell it left goes back to the default.
        active = active.map((sheet) => {
            if (!moves_by_sheet.has(sheet.sheetIndex)
                || !sheet.edits.some((edit) => edit.movedFrom?.format === true)) return sheet;
            const { styles, emptied } = moved_cell_styles(
                read_worksheet_bytes(sheet.sheetIndex, 'Could not read a worksheet to move a cell\'s style'),
                sheet.edits,
            );
            return styles.size === 0 && emptied.length === 0 ? sheet : {
                ...sheet,
                edits: [
                    ...sheet.edits.map((edit) => {
                        const style = styles.get(`${edit.row}:${edit.col}`);
                        return style === undefined ? edit : { ...edit, moved_style: style };
                    }),
                    ...emptied.map(({ row, col }) => ({ row, col, value: '', moved_style: 0 })),
                ],
            };
        });
        // Excel moves a note with its cell. Structural edits are refused on
        // sheets with notes, so these are the moves' own coordinates.
        const notes = note_move_reader(zip, parts);
        let default_font: ReturnType<typeof default_font_digit_width> | undefined;
        for (const [sheet_index, sheet_moves] of moves_by_sheet) {
            if (parts[sheet_index] === undefined) continue;
            metadata_replacements.push(...moved_note_parts(
                zip,
                parts,
                sheet_index,
                read_worksheet_bytes(sheet_index, 'Could not read a worksheet to validate a move'),
                sheet_moves,
                notes,
                () => default_font ??= workbook_default_font(zip),
            ));
        }
        const retarget_formula = compile_a1_formula_move_retargeter(sheet_names, moves);
        // Excel moves a defined name, and an Excel table's calculated column
        // and totals row formulas (kept in the table part for the rows Excel
        // adds next), with the cells they name. Each is a formula outside any
        // cell, so it is retargeted here; see `retarget_moved_metadata_formula`
        // for which of its references move.
        // Indexed (one entry per moved cell) only once some name or table
        // formula is there to move.
        let metadata_index: ReturnType<typeof compile_metadata_move_index> | undefined;
        const metadata_moves = () => metadata_index ??= compile_metadata_move_index(sheet_names, moves);
        const assert_metadata_length = (text: string, what: string): void => {
            if (text.length <= MAX_XLSX_FORMULA_CHARACTERS) return;
            throw new Error(
                `Can't save this cut: moving it makes the formula of ${what} longer than Excel allows `
                + `(${MAX_XLSX_FORMULA_CHARACTERS.toLocaleString()} characters). Undo the cut, or shorten the formula in Excel.`,
            );
        };
        const table_rewrites = new Map<string, Uint8Array | undefined>();
        for (let sheet_index = 0; sheet_index < parts.length; sheet_index += 1) {
            const unreadable = (): never => {
                throw new Error(
                    `Can't save this cut: worksheet "${sheet_names[sheet_index]}" contains an Excel table `
                    + 'Table Viewer cannot read, so it cannot tell whether the table\'s formulas refer to the moved cells.',
                );
            };
            const tables = read_worksheet_excel_tables(
                zip,
                parts[sheet_index].path,
                read_worksheet_bytes(sheet_index, 'Could not read a worksheet to validate a move'),
                unreadable,
            );
            for (const table of tables) {
                const stored = read_part_bytes(zip, `/${table.part}`) ?? unreadable();
                const name = excel_table_name(table.open);
                const what = `table${name === '' ? '' : ` "${name}"`}`;
                // The calculated column's formula is written for its first data row.
                const first_data_row = table.first_row + table.header_rows;
                const data_rows = table.totals_rows === null
                    ? undefined
                    : table.last_row - table.totals_rows - first_data_row + 1;
                const stranded = (): never => {
                    throw new Error(
                        `Can't save this cut: the formula of ${what} refers to cells it moves in a way Table Viewer `
                        + 'can\'t follow. Undo the cut, or move the cells in Excel.',
                    );
                };
                const result = rewrite_excel_table_formulas(stored, (kind, text) => {
                    // A totals row formula is its cell's formula: it moves
                    // exactly as that cell's copy of it does.
                    const next = kind === 'totals'
                        ? retarget_formula(text, sheet_index)
                        : retarget_moved_metadata_formula(text, sheet_index, metadata_moves(), 'rows-absolute', {
                            patternRows: data_rows,
                            onStranded: stranded,
                        });
                    if (next !== text) assert_metadata_length(next.replace(/^\s*=/, ''), what);
                    return next;
                });
                // A formula the table keeps somewhere the rewrite doesn't read
                // can't be moved; refuse only when it names a moved cell.
                if (result.skipped.some((formula) => retarget_formula(formula, sheet_index) !== formula)) {
                    throw new Error(
                        `Can't save this cut: the formula of ${what} refers to cells it moves, `
                        + 'and Table Viewer can\'t read where the table keeps it. Undo the cut, or move the cells in Excel.',
                    );
                }
                // The part's name as stored: parts the package tells apart are
                // two tables, however their names compare.
                const key = table.part;
                if (table_rewrites.has(key)) {
                    // One part shown on two worksheets (Excel never writes
                    // this) must not read differently on each.
                    const earlier = table_rewrites.get(key);
                    if (earlier === result.bytes
                        || (earlier !== undefined && result.bytes !== undefined
                            && Buffer.compare(earlier, result.bytes) === 0)) continue;
                    throw new Error(
                        `Can't save this cut: ${what} is shared by two worksheets, so its formulas can't follow the moved cells.`,
                    );
                }
                table_rewrites.set(key, result.bytes);
                if (result.bytes === undefined) continue;
                assert_rewritable_utf8(stored, `/${table.part}`);
                metadata_replacements.push({ path: `/${table.part}`, bytes: result.bytes });
            }
        }
        // A structural stage in the same save has already shifted the names,
        // and the moves are in its coordinates.
        const workbook_stored = read_part_bytes(zip, '/xl/workbook.xml');
        const workbook_xml = workbook_override !== undefined
            ? Buffer.from(workbook_override, 'utf8')
            : workbook_stored;
        const workbook_sheets = workbook_xml === null ? [] : parse_workbook_xml(utf8_text(workbook_xml)).sheets;
        const names_before = workbook_xml === null ? [] : workbook_defined_names(workbook_xml);
        const moved_names = workbook_xml === null ? undefined : rewrite_workbook_defined_names(workbook_xml, (name) => {
            // The AutoFilter's (or an Advanced Filter's) range: Excel leaves
            // the filter where it is when cells are cut, and so does Save.
            if (name.name.toLowerCase() === '_xlnm._filterdatabase') return name.text;
            const local = name.localSheetId !== null && /^\d+$/.test(name.localSheetId)
                ? workbook_sheets[Number(name.localSheetId)]?.name
                : undefined;
            const scope = local === undefined ? -1 : find_sheet_index(sheet_names, local);
            const stranded_name = (): never => {
                throw new Error(
                    `Can't save this cut: the defined name "${name.name}" refers to cells it moves through a relative `
                    + 'reference or a spelling Table Viewer can\'t move. Undo the cut, or move the cells in Excel.',
                );
            };
            if (!name.rewritable) {
                if (retarget_formula(name.text, scope) !== name.text) stranded_name();
                return name.text;
            }
            const next = retarget_moved_metadata_formula(name.text, scope, metadata_moves(), 'absolute', {
                onStranded: () => {
                    throw new Error(
                        `Can't save this cut: the defined name "${name.name}" refers to cells it moves through a relative `
                        + 'reference or a range spelling Table Viewer can\'t move. Undo the cut, or move the cells in Excel.',
                    );
                },
            });
            if (next !== name.text) assert_metadata_length(next, `the defined name "${name.name}"`);
            return next;
        });
        if (moved_names !== undefined) {
            for (const name of workbook_defined_names(moved_names)) {
                // Compared with the names as they were, by position.
                const before = names_before[moved_name_keys.length];
                moved_name_keys.push(before !== undefined && before.text !== name.text ? name.key : '');
            }
            // The stored bytes, even under a structural override that decoded them.
            if (workbook_stored !== null) assert_rewritable_utf8(workbook_stored, '/xl/workbook.xml');
            workbook_bytes = moved_names;
        }
        active = active.map((worksheet) => ({
            ...worksheet,
            edits: worksheet.edits.map((edit) => {
                if (!is_xlsx_formula_edit(edit)) return edit;
                return {
                    ...edit,
                    value: retarget_formula(
                        edit.value,
                        worksheet.sheetIndex,
                        edit.valueEditOrder ?? 0,
                    ),
                };
            }),
        }));
        let rule_moves: RuleMoves | undefined;
        const get_rule_moves = () => rule_moves ??= new RuleMoves(sheet_names, moves);
        for (const change of moved_chart_parts(
            zip, parts, index => read_worksheet_bytes(index, 'Could not read a worksheet to save'),
            get_rule_moves, assert_rewritable_utf8, {
                sheets: workbook_sheets,
                names: names_before,
                hasCuts: moves.some(m => m.sourceRow !== m.destinationRow || m.sourceColumn !== m.destinationColumn),
            },
        )) {
            metadata_replacements.push(change);
        }
        const formula_budget = create_workbook_budget();
        const active_by_index = new Map(active.map((entry) => [entry.sheetIndex, entry]));
        for (let sheet_index = 0; sheet_index < parts.length; sheet_index += 1) {
            const content = read_worksheet_bytes(sheet_index, 'Could not read a worksheet to save');
            // A rule can read a cut on another worksheet, even on a sheet
            // without cell edits. Feed subsequent splices the updated bytes.
            const rewritten = move_worksheet_rules(content, sheet_index, get_rule_moves);
            if (rewritten !== content) {
                assert_rewritable_utf8(content, `/${parts[sheet_index].path}`);
                worksheet_bytes.set(sheet_index, rewritten);
                prewritten_sheets.add(sheet_index);
            }
            const current = active_by_index.get(sheet_index);
            const excluded = new Set((current?.edits ?? []).map(
                (edit) => `${edit.row}:${edit.col}`,
            ));
            const derived = worksheet_formula_move_edits(
                worksheet_scan_input(rewritten),
                sheet_index,
                sheet_names,
                moves,
                excluded,
                formula_budget,
            );
            if (derived.length === 0) continue;
            active_by_index.set(sheet_index, {
                sheetIndex: sheet_index,
                edits: [...(current?.edits ?? []), ...derived],
                ...(current?.link_edits === undefined ? {} : { link_edits: current.link_edits }),
                ...(current?.row_changes === undefined
                    ? {}
                    : { row_changes: current.row_changes }),
            });
        }
        active = [...active_by_index.values()].sort(
            (left, right) => left.sheetIndex - right.sheetIndex,
        );
    }
    const structured_renames = options?.structuredColumnRenames ?? [];
    if (structured_renames.length > 0) {
        // Inside an Excel table, Excel reads `[Amount]` as the table's own
        // column, so a rename of the Header Row's Amount leaves it alone. A
        // sheet's tables are read only once some formula on it depends on
        // them. Coordinates are original ones on any sheet with a table: the
        // structural stage refuses to restructure such a sheet.
        const placements = new Map<number, (area: CellArea) => ExcelTablePlacement>();
        const table_placement = (sheet_index: number): (area: CellArea) => ExcelTablePlacement => {
            const known = placements.get(sheet_index);
            if (known !== undefined) return known;
            let tables: readonly ExcelTableRectangle[] | undefined;
            const placement = (area: CellArea): ExcelTablePlacement => {
                tables ??= read_worksheet_excel_tables(
                    zip,
                    parts[sheet_index].path,
                    read_worksheet_bytes(sheet_index, 'Could not read a worksheet to rename a column'),
                    () => {
                        throw new Error(
                            `Cannot rename this column: worksheet "${sheet_names[sheet_index]}" contains an Excel table `
                            + 'Table Viewer cannot read, so it cannot tell which formulas belong to the table.',
                        );
                    },
                );
                for (const table of tables) {
                    if (area.first_row > table.last_row || area.last_row < table.first_row
                        || area.first_col > table.last_col || area.last_col < table.first_col) continue;
                    const inside = area.first_row >= table.first_row && area.last_row <= table.last_row
                        && area.first_col >= table.first_col && area.last_col <= table.last_col;
                    return { kind: inside ? 'inside' : 'straddles', table: excel_table_name(table.open) };
                }
                return { kind: 'outside' };
            };
            placements.set(sheet_index, placement);
            return placement;
        };
        active = active.map((worksheet) => ({
            ...worksheet,
            edits: worksheet.edits.map((edit) => {
                if (!is_xlsx_formula_edit(edit)) return edit;
                const rewritten = retarget_renamed_structured_formula(
                    edit.value,
                    worksheet.sheetIndex,
                    sheet_names,
                    structured_renames,
                );
                if (rewritten === edit.value) return edit;
                const qualified_only = retarget_renamed_structured_formula(
                    edit.value,
                    worksheet.sheetIndex,
                    sheet_names,
                    structured_renames,
                    { unqualified: false },
                );
                const inside = qualified_only !== rewritten && table_placement(worksheet.sheetIndex)({
                    first_row: edit.row,
                    last_row: edit.row,
                    first_col: edit.col,
                    last_col: edit.col,
                }).kind !== 'outside';
                return { ...edit, value: inside ? qualified_only : rewritten };
            }),
        }));
        const formula_budget = create_workbook_budget();
        const active_by_index = new Map(active.map((entry) => [entry.sheetIndex, entry]));
        for (let sheet_index = 0; sheet_index < parts.length; sheet_index += 1) {
            const content = read_worksheet_bytes(
                sheet_index,
                'Could not read a worksheet to rename a column',
            );
            const current = active_by_index.get(sheet_index);
            const excluded = new Set((current?.edits ?? []).map(
                (edit) => `${edit.row}:${edit.col}`,
            ));
            const derived = worksheet_structured_formula_rename_edits(
                worksheet_scan_input(content),
                sheet_index,
                sheet_names,
                structured_renames,
                excluded,
                formula_budget,
                table_placement(sheet_index),
            );
            if (derived.length === 0) continue;
            active_by_index.set(sheet_index, {
                sheetIndex: sheet_index,
                edits: [...(current?.edits ?? []), ...derived],
                ...(current?.link_edits === undefined ? {} : { link_edits: current.link_edits }),
                ...(current?.row_changes === undefined
                    ? {}
                    : { row_changes: current.row_changes }),
            });
        }
        active = [...active_by_index.values()].sort(
            (left, right) => left.sheetIndex - right.sheetIndex,
        );
    }
    // Replay once, before planning. Cutting or trimming a range link can
    // leave a singleton whose display supplies a previously blank value.
    const replay_roots: XlsxFormulaCacheAddress[] = [];
    for (const { sheetIndex, row_changes } of active) {
        const sheet_moves = moves_by_sheet.get(sheetIndex);
        const clear_rows = row_changes?.removeRows;
        if (!sheet_moves?.length && !clear_rows?.length) continue;
        const part = parts[sheetIndex];
        if (!part) throw new Error('Could not locate a worksheet to save');
        const rels_path = `/${rels_path_for_part(part.path)}`;
        const xml = worksheet_scan_input(read_worksheet_bytes(sheetIndex, 'Could not read a worksheet to save'));
        const replay = replay_worksheet_links(xml, () => read_rels_text(rels_path), {
            moves: sheet_moves, clear_rows, sheet_name: part.name,
            changed_singleton: (row, column) => replay_roots.push({ sheetIndex, row, column }),
        });
        if (replay.sheet_xml !== xml) worksheet_bytes.set(sheetIndex, replay.sheet_xml);
        if (replay.rels_xml !== null) rels_overrides.set(rels_path, replay.rels_xml);
    }
    const formula_invalidations_by_sheet = new Map<number, Array<{
        readonly row: number;
        readonly column: number;
    }>>();
    if (options?.formulaWritePlan !== undefined) {
        const formula_write_plan = options.formulaWritePlan[XLSX_FORMULA_WRITE_PLAN];
        if (!formula_write_plan) {
            throw new Error('Invalid formula write plan');
        }
        if (formula_write_plan.sheetCount !== parts.length) {
            throw new Error('Formula write plan does not match the workbook');
        }
        const add_formula_invalidation = (invalidation: XlsxFormulaCacheAddress): void => {
            if (
                !Number.isSafeInteger(invalidation.sheetIndex)
                || invalidation.sheetIndex < 0
                || invalidation.sheetIndex >= parts.length
                || !Number.isSafeInteger(invalidation.row)
                || invalidation.row < 0
                || invalidation.row >= 1_048_576
                || !Number.isSafeInteger(invalidation.column)
                || invalidation.column < 0
                || invalidation.column >= 16_384
            ) throw new Error('Invalid formula cache invalidation');
            const sheet = formula_invalidations_by_sheet.get(invalidation.sheetIndex) ?? [];
            sheet.push(invalidation);
            formula_invalidations_by_sheet.set(invalidation.sheetIndex, sheet);
        };
        for (const invalidation of formula_write_plan.invalidations) {
            add_formula_invalidation(invalidation);
        }
        for (const result of formula_write_plan.results) {
            if (!Number.isFinite(Number(result.value))) {
                throw new Error('Invalid formula cache result');
            }
            add_formula_invalidation(result);
        }
    }
    const formula_write_plan = options?.formulaWritePlan?.[XLSX_FORMULA_WRITE_PLAN];
    const unplanned_changes = replay_roots.length > 0 || (!formula_write_plan?.includesNonCellChanges && active.some(
        ({ link_edits, row_changes }) => link_edits?.length || row_changes?.removeRows.length || row_changes?.appendRows.length,
    ));
    const hint = options?.formulaDependencies?.length === parts.length ? options.formulaDependencies : undefined;
    const changed_names = new Set(moved_name_keys.filter((key) => key !== ''));
    const covered_groups = !!(hint?.[0]?.formulaCache?.groupsCovered || (formula_write_plan?.includesGroups && !unplanned_changes));
    const coverage = covered_groups && (hint?.[0]?.formulaCache?.names || formula_write_plan?.includesDefinedNames);
    const name_xml = coverage ? undefined : workbook_bytes
        ?? (workbook_override === undefined ? read_part_bytes(zip, '/xl/workbook.xml') : Buffer.from(workbook_override));
    const names = name_xml && index_of_bytes(name_xml, 'definedName') !== -1
        ? defined_name_collector(name_xml, parse_workbook_xml(utf8_text(name_xml)).sheets.map(s => s.name), sheet_names)
        : undefined;
    const unchecked_names = !!formula_write_plan && !!names;
    let unverified: WorkbookFormulaImpact | undefined;
    let discard_results = moves.length > 0 || unplanned_changes;
    const outputBudget = output_walk_budget();
    if (!formula_write_plan || !covered_groups || unchecked_names) {
        const tables = new TableDependencies(zip, parts, checked_tables);
        const groups = group_context(zip, name_xml ?? workbook_bytes ?? new Uint8Array());
        const formula_budget = create_workbook_budget();
        let incomplete = false;
        const nameReaders: WorkbookCellAddress[] | undefined = formula_write_plan && !discard_results
            && formula_write_plan.results.length ? [] : undefined;
        if (names) names.unresolvedReaders = nameReaders;
        const edits_by_sheet = nameReaders ? new Map(active.map(sheet => [sheet.sheetIndex, sheet.edits])) : undefined;
        const dependency_sheets: FormulaDependencySheet[] = parts.map((part, sheet_index) => {
            const supplied = hint?.[sheet_index];
            if (supplied && !names && covered_groups) return supplied;
            // An older hint or plan may already cover a workbook whose
            // relationship targets a missing part. The reader treats that
            // worksheet as empty. Optional name discovery must do so too.
            let xml: Uint8Array | undefined;
            try {
                const bytes = worksheet_bytes.get(sheet_index) ?? read_part_bytes(zip, '/' + part.path);
                if (!bytes) return supplied ?? {};
                worksheet_bytes.set(sheet_index, bytes);
                xml = worksheet_scan_input(bytes);
                const scanned = worksheet_formula_dependencies(xml, sheet_index, sheet_names, formula_budget,
                    undefined, names, edits_by_sheet?.get(sheet_index), tables, groups);
                if (!supplied) return scanned;
                // Keep accepted A1 and Header Row records. The newly
                // collected cache receives forward bindings in finish().
                if (scanned.formulaCache && supplied.formulaCache) {
                    for (const point of supplied.formulaCache.onEdit) scanned.formulaCache.onEdit.push(point);
                }
                return {
                    ...supplied,
                    formulaDependencies: supplied.formulaDependencies ?? scanned.formulaDependencies,
                    optionalFormulaDependencies: supplied.optionalFormulaDependencies ?? scanned.optionalFormulaDependencies,
                    formulaCells: supplied.formulaCells ?? scanned.formulaCells,
                    formulaCache: scanned.formulaCache ?? supplied.formulaCache,
                };
            } catch (error) {
                if (!hint && !formula_write_plan) throw error;
                incomplete = true;
                if (!xml || supplied?.formulaCells) return supplied ?? {};
                const worksheet = xml;
                // A best-effort coverage scan cannot introduce a new limit
                // check. Fall back to clearing existing formula cells.
                const cells: number[] = [];
                const data = find_first_element_by_local_name(xml, 'sheetData')?.element;
                if (data) scan_rows(xml, data.inner_start, data.inner_end, {
                    on_cell(row, col, span) {
                        if (find_first_element(worksheet, 'f', span.inner_start, span.inner_end)) cells.push(row, col);
                    },
                });
                return { formulaCells: cells };
            }
        });
        tables.finish();
        if (nameReaders && !covered_groups) {
            // A legacy calculation could have read an unchanged opaque input
            // via an intermediate that wasn't among the requested targets.
            dependency_sheets.forEach(({ formulaCache: cache }, sheetIndex) => {
                if (!cache) return;
                for (const group of [...cache.outputs, ...(cache.dynamic ?? [])]) {
                    nameReaders.push({ sheetIndex, row: group.firstRow, column: group.firstColumn });
                }
                for (const key of Object.keys(cache.tableOwners ?? {})) {
                    nameReaders.push({ sheetIndex, row: Math.floor(+key / 16384), column: +key % 16384 });
                }
            });
        }
        if (names && dependency_sheets.length) {
            const first = dependency_sheets[0];
            dependency_sheets[0] = { ...first, formulaCache: {
                ...(first.formulaCache ?? { onEdit: [], outputs: [] }), names: names.graph,
            } };
        }
        // Link replacement can change a synthesized display value just as a
        // clear can promote it to a real cell. Both are roots, never edits
        // to feed the calculator as a guessed literal.
        const links = active.flatMap(({ sheetIndex, link_edits }) => (link_edits ?? []).map(link => ({
            sheetIndex, row: link.row, column: link.col,
        })));
        const graph = incomplete ? undefined : compile_workbook_formula_graph(dependency_sheets);
        const formula_impact = graph ? graph.invalidatedBy(
            active.flatMap(({ sheetIndex, edits }) => edits.map(edit => ({
                sheetIndex, row: edit.row, column: edit.col, value: edit.value, writesFormula: edit.renamed_spill === undefined && is_xlsx_formula_edit(edit),
            }))),
            {
                contentChanged: true,
                links: links.concat(replay_roots, structural_invalidations,
                    !covered_groups ? [...(formula_write_plan?.invalidations ?? []), ...(formula_write_plan?.results ?? [])] : []),
                followsGroupOutputs: changed_names.size > 0, outputBudget,
                nameReaders,
                removedRows: active.flatMap(({ sheetIndex, row_changes }) =>
                    (row_changes?.removeRows ?? []).map(row => ({ sheetIndex, row }))),
            },
        ) : all_workbook_formula_cells_impact(dependency_sheets);
        if (formula_impact.clearOnly) discard_results = true;
        if (nameReaders) {
            if (!graph || formula_impact.clearOnly) discard_results = true;
            else if (nameReaders.length) {
                // One walk from unverified groups, tables and name readers
                // isolates their dependents from valid A1 calculations.
                unverified = workbook_impact_with_cells(
                    graph.invalidatedBy(nameReaders, { dependenciesOnly: true, outputBudget }), nameReaders,
                );
            }
        }
        for (let sheet_index = 0; sheet_index < parts.length; sheet_index += 1) {
            const cells = [...formula_impact.forSheet(sheet_index).cells()];
            if (cells.length > 0) formula_invalidations_by_sheet.set(sheet_index,
                [...(formula_invalidations_by_sheet.get(sheet_index) ?? []), ...cells]);
        }
    }
    // A moved defined name can read other cells than before, so a formula
    // that reads it, directly or through other names, and everything that
    // depends on that formula, no longer has a valid cached result. The
    // new graph describes the rewritten definitions. Keep the cut pass for
    // removed edges and for readers of the cells an array fills.
    if (changed_names.size > 0 && workbook_bytes !== undefined) {
        const dependency_budget = create_workbook_budget();
        const layout = new LayoutFormulaGraph(sheet_names);
        const cut_names = defined_name_collector(workbook_bytes,
            parse_workbook_xml(utf8_text(workbook_bytes)).sheets.map(sheet => sheet.name), sheet_names, layout);
        const tables = new TableDependencies(zip, parts, checked_tables);
        const groups = group_context(zip, workbook_bytes);
        const dependency_sheets = parts.map((_part, sheet_index) => {
            const xml = read_worksheet_bytes(sheet_index, 'Could not read a worksheet to save');
            return worksheet_formula_dependencies(
                worksheet_scan_input(xml),
                sheet_index,
                sheet_names,
                dependency_budget, undefined, cut_names, undefined, tables, groups,
            );
        });
        tables.finish();
        if (dependency_sheets.length) {
            (dependency_sheets[0].formulaCache ??= { onEdit: [], outputs: [] }).names = cut_names.graph;
        }
        const initial: WorkbookCellAddress[] = [];
        for (const [sheetIndex, cells] of formula_invalidations_by_sheet) {
            for (const cell of cells) initial.push({ sheetIndex, ...cell });
        }
        const impact = moved_name_impact(layout.inputs, changed_names, initial, dependency_sheets,
            compile_workbook_formula_graph(dependency_sheets), outputBudget);
        for (let index = 0; index < parts.length; index++) {
            const cells = [...impact.forSheet(index).cells()];
            if (cells.length) formula_invalidations_by_sheet.set(index, cells);
        }
    }
    for (const invalidation of structural_invalidations) {
        if (
            !Number.isSafeInteger(invalidation.sheetIndex)
            || invalidation.sheetIndex < 0
            || invalidation.sheetIndex >= parts.length
        ) throw new Error('Invalid formula cache invalidation');
        const sheet = formula_invalidations_by_sheet.get(invalidation.sheetIndex) ?? [];
        sheet.push({ row: invalidation.row, column: invalidation.column });
        formula_invalidations_by_sheet.set(invalidation.sheetIndex, sheet);
    }
    const {
        is_date_style, number_format_code, cell_font_style, run_font_base,
    } = read_style_write_context(zip);
    const datemode = read_datemode(zip);
    // Restructuring moves formula cells, so the calculation chain no longer
    // describes them (Coverage: `calcChain.xml`, remove).
    let calculation_chain_stale = structure !== undefined;
    const replacements: Array<
        | { path: string; bytes: Uint8Array; cacheDeletionOnly?: boolean }
        | { path: string; text: string; created?: boolean }
    > = [];

    const active_by_sheet = new Map(active.map((entry) => [entry.sheetIndex, entry]));
    const formula_results_by_sheet = new Map<number, Array<{
        readonly row: number;
        readonly column: number;
        readonly value: string;
    }>>();
    // A move changes formula source text after the renderer's calculation plan
    // was made. Its numeric results describe the old formulas, so retain none;
    // every result address was already added to invalidations above.
    for (const result of discard_results ? [] : formula_write_plan?.results ?? []) {
        if (unverified?.forSheet(result.sheetIndex).has(result.row, result.column)) continue;
        const sheet = formula_results_by_sheet.get(result.sheetIndex) ?? [];
        sheet.push(result);
        formula_results_by_sheet.set(result.sheetIndex, sheet);
    }
    const touched_sheets = new Set(active_by_sheet.keys());
    const stored_cell_keys = options?.storedCellKeys === undefined
        ? undefined
        : new Map(options.storedCellKeys.map(({ sheetIndex, keys }) => [sheetIndex, new Set(keys)]));
    /** Each worksheet's written cells, as the write reports them, when the caller asked. */
    const written_by_sheet = new Map<number, { row: number; col: number; before: XlsxWrittenCellXml | null; after: string }[]>();
    /** Every literal this write puts over a literal or a blank; undefined once it writes anything else. */
    let literals = options?.onSavedCells === undefined || structure !== undefined || moves.length > 0
        || formula_invalidations_by_sheet.size > 0
        || active.some(({ link_edits, row_changes }) => link_edits?.length || row_changes !== undefined)
        ? undefined
        : new Map(active.map(({ sheetIndex }) => [sheetIndex, [] as WrittenLiteral[]]));
    let literal_count = 0;
    /** Worksheets where a removed cell shows an element of the file's own, spelled in any way a file may. */
    const uncovered_sheets = new Set<number>();
    const row_elements = new Map<number, RowElementIndex>();
    for (const sheet_index of formula_invalidations_by_sheet.keys()) {
        touched_sheets.add(sheet_index);
    }
    for (const sheet_index of prewritten_sheets) touched_sheets.add(sheet_index);

    for (const sheetIndex of [...touched_sheets].sort((left, right) => left - right)) {
        const active_entry = active_by_sheet.get(sheetIndex);
        const edits = active_entry?.edits ?? [];
        const link_edits = active_entry?.link_edits;
        const part = parts[sheetIndex];
        if (!part) throw new Error('Could not locate a worksheet to save');
        const path = `/${part.path}`;
        const sheet_content = read_worksheet_bytes(
            sheetIndex,
            'Could not read a worksheet to save',
        );
        const sheet_xml = worksheet_scan_input(sheet_content);

        const rels_path = `/${rels_path_for_part(part.path)}`;
        const rels_xml = link_edits?.length ? read_rels_text(rels_path) : null;
        const invalidations = formula_invalidations_by_sheet.get(sheetIndex) ?? [];
        const formula_result_updates = formula_results_by_sheet.get(sheetIndex) ?? [];
        if (!active_entry && !prewritten_sheets.has(sheetIndex)) {
            const encoding = part_encoding(sheet_content, path);
            if (encoding.toLowerCase() !== 'utf-8') {
                // No text insertions or attribute rewrites. With an empty
                // updates list the splicer only deletes complete <v> spans.
                // If byte boundaries are uncertain, preserve the entire part.
                if (can_remove_cache_bytes(encoding)) {
                    const bytes = update_formula_cached_values(sheet_xml, invalidations, []);
                    if (bytes !== sheet_xml) replacements.push({ path, bytes, cacheDeletionOnly: true });
                }
                continue;
            }
        }
        const written_cells: { row: number; col: number; before: XlsxWrittenCellXml | null; after: string }[] = [];
        if ((options?.onStoredCells ?? options?.onWrittenCells) !== undefined && active_entry !== undefined) {
            written_by_sheet.set(sheetIndex, written_cells);
        }
        const reported = stored_cell_keys?.get(sheetIndex);
        const result: WorksheetEditResult = active_entry === undefined
            ? {
                worksheet_xml: update_formula_cached_values(
                    sheet_xml,
                    invalidations,
                    formula_result_updates,
                ),
                relationships_xml: null,
                formula_removed: false,
                calculation_chain_stale: false,
            }
            : apply_worksheet_edits({
                worksheet_xml: sheet_xml,
                relationships_xml: rels_xml,
                cell_edits: edits,
                hyperlink_edits: link_edits,
                row_changes: active_entry.row_changes,
                locate_rows: literals !== undefined,
                write_options: {
                    datemode,
                    is_date_style,
                    number_format_code,
                    cell_font_style,
                    run_font_base,
                    sheet_name: part.name,
                    formula_result_invalidations: invalidations,
                    formula_result_updates,
                    ...(written_by_sheet.has(sheetIndex) || literals !== undefined ? {
                        on_cell_written: (
                            row: number, col: number, before: XlsxWrittenCellXml | null, after: string, uncovered?: boolean,
                        ) => {
                            if (uncovered) uncovered_sheets.add(sheetIndex);
                            if (!uncovered && LITERAL_CELL.test(after) && (before === null
                                || LITERAL_CELL.test(before.inner === '' ? before.open : `${before.open}${before.inner}</${before.name}>`))) {
                                literals?.get(sheetIndex)?.push({ row, col, xml: after });
                                if (++literal_count > MAX_SAVED_CELLS) literals = undefined;
                            } else {
                                literals = undefined;
                            }
                            if (!written_by_sheet.has(sheetIndex)) return;
                            if (stored_cell_keys !== undefined && reported?.has(`${row}:${col}`) !== true) return;
                            written_cells.push({ row, col, before, after });
                        },
                    } : {}),
                },
            });
        if (result.row_elements !== undefined) row_elements.set(sheetIndex, result.row_elements);
        const final_rels = result.relationships_xml;
        if (final_rels !== null) {
            replacements.push({
                path: rels_path,
                text: final_rels,
                // A sheet that had no `.rels` part gets one created.
                created: rels_xml === null,
            });
            rels_overrides.delete(rels_path);
        }
        calculation_chain_stale ||= result.calculation_chain_stale;
        if (
            active_entry !== undefined
            || result.worksheet_xml !== sheet_xml
            || prewritten_sheets.has(sheetIndex)
        ) {
            replacements.push({ path, bytes: result.worksheet_xml });
        }
    }
    // Relationships of hyperlinks the restructure or replay dropped, where no link
    // edit on the same worksheet already rewrote the part from them.
    for (const [path, text] of rels_overrides) replacements.push({ path, text });
    if (workbook_bytes !== undefined) replacements.push({ path: '/xl/workbook.xml', bytes: workbook_bytes });
    else if (workbook_override !== undefined) replacements.push({ path: '/xl/workbook.xml', text: workbook_override });
    replacements.push(...metadata_replacements);

    for (const replacement of replacements) {
        if ('text' in replacement && replacement.created) {
            // A sheet that never had relationships has no `.rels` part to
            // replace; adding one needs no [Content_Types] change because the
            // standard `Default Extension="rels"` already types it.
            zip.add(replacement.path, Buffer.from(replacement.text, 'utf8'));
            continue;
        }
        const written = 'text' in replacement
            ? write_part_text(zip, replacement.path, replacement.text)
            : replacement.cacheDeletionOnly
                ? zip.replace(replacement.path, replacement.bytes)
                : write_part_bytes(zip, replacement.path, replacement.bytes);
        if (!written) throw new Error('Could not update a worksheet to save');
    }
    if (calculation_chain_stale) {
        remove_calculation_chain(zip);
        literals = undefined;
    }

    // `xl/sharedStrings.xml` is deliberately not touched, including its `count`.
    // Values are written inline, so no shared-string table entry changes.
    const written = zip.write();
    const rewrites_cells = structure !== undefined || moves.length > 0 || structured_renames.length > 0;
    for (const [sheet_index, cells] of written_cell_readers(zip, written_by_sheet)) {
        options?.onStoredCells?.(sheet_index, stored_cell_writes(cells));
        const { link_edits, row_changes } = active_by_sheet.get(sheet_index)!;
        if (rewrites_cells || link_edits?.length || row_changes !== undefined || uncovered_sheets.has(sheet_index)) continue;
        options?.onWrittenCells?.(sheet_index, cells);
    }
    // Past the size limits the file must be opened to learn whether it can be, and with which parts.
    if (literals !== undefined && zip.writes_within_read_limits()) {
        const saved = saved_cells(zip, parts, literals, row_elements);
        if (saved !== undefined) options!.onSavedCells!(saved);
    }
    return written;
}

interface WrittenLiteral {
    readonly row: number;
    readonly col: number;
    readonly xml: string;
}

/**
 * A `<c>` that holds a literal and nothing a parse reads more from: no
 * formula, no runs, no metadata, no name in a prefix, and no attribute that
 * reads other than it is spelled.
 */
const LITERAL_CELL = /^<c(?:\s+[rst]="[^"&]*")*\s*(?:\/>|>(?:<v>[^<]*<\/v>|<v\s*\/>|<is><t(?:\s+xml:space="preserve")?>[^<]*<\/t><\/is>)?<\/c>)$/;

/** What `XlsxWorkbookWriteOptions.onSavedCells` reports; undefined when it can't be read, which only costs a parse. */
function saved_cells(
    zip: ZipPackage,
    parts: readonly { readonly path: string }[],
    literals: ReadonlyMap<number, readonly WrittenLiteral[]>,
    row_elements: ReadonlyMap<number, RowElementIndex>,
): XlsxSavedCells | undefined {
    try {
        const sheets = [...literals];
        const parsed = parse_written_cells(zip, sheets.map(([index, cells]) => ({ path: `/${parts[index].path}`, cells })));
        return { sheets: sheets.map(([sheetIndex, cells], at) => {
            if (parsed[at].cells.length !== cells.length) throw new Error('A written cell was not read back');
            return {
                sheetIndex,
                partDigest: content_digest(zip.read(`/${parts[sheetIndex].path}`)!),
                rowElements: row_elements.get(sheetIndex),
                ...parsed[at],
            };
        }) };
    } catch {
        return undefined;
    }
}

/** A written `<c>` element split into its name, opening tag and inner XML. */
function split_cell_xml(text: string): XlsxWrittenCellXml | undefined {
    const name = /^<([^\s/>]+)/.exec(text)?.[1];
    if (name === undefined) return undefined;
    let quote = '';
    for (let index = 1; index < text.length; index += 1) {
        const char = text[index];
        if (quote !== '') {
            if (char === quote) quote = '';
        } else if (char === '"' || char === "'") {
            quote = char;
        } else if (char === '>') {
            const open = text.slice(0, index + 1);
            if (open.endsWith('/>')) return index + 1 === text.length ? { name, open, inner: '' } : undefined;
            const close = `</${name}>`;
            if (!text.endsWith(close)) return undefined;
            return { name, open, inner: text.slice(index + 1, text.length - close.length) };
        }
    }
    return undefined;
}

/**
 * Each worksheet's written cells as stored cells, reading the shared string
 * table once, on the first cell asked for, for every `t="s"` cell among them
 * (the write never changes it).
 */
function written_cell_readers(
    zip: ZipPackage,
    written_by_sheet: ReadonlyMap<number, readonly { row: number; col: number; before: XlsxWrittenCellXml | null; after: string }[]>,
): Map<number, XlsxWrittenCells> {
    const readers = new Map<number, XlsxWrittenCells>();
    if (written_by_sheet.size === 0) return readers;
    const sides = new Map<number, Map<string, {
        readonly before: XlsxWrittenCellXml | null;
        readonly after: XlsxWrittenCellXml | null | undefined;
    }>>();
    for (const [sheet_index, cells] of written_by_sheet) {
        sides.set(sheet_index, new Map(cells.map(({ row, col, before, after }) =>
            [`${row}:${col}`, { before, after: after === '' ? null : split_cell_xml(after) }])));
    }
    let items: ReturnType<typeof shared_string_items> | undefined;
    const read_items = (): ReturnType<typeof shared_string_items> => {
        const wanted = new Set<number>();
        for (const cells of sides.values()) {
            for (const { before, after } of cells.values()) {
                for (const cell of [before, after]) {
                    if (cell == null || get_xml_attr(cell.open, 't') !== 's') continue;
                    const index = /<(?:[\w.-]+:)?v>\s*(\d{1,10})\s*</.exec(cell.inner)?.[1];
                    if (index !== undefined) wanted.add(Number(index));
                }
            }
        }
        return shared_string_items(zip, wanted);
    };
    const stored = (cell: XlsxWrittenCellXml | null | undefined): StoredCell | null | undefined => cell == null
        ? cell
        : parse_stored_cell(cell.open, cell.name, cell.inner, (items ??= read_items()).get);
    for (const [sheet_index, cells] of sides) {
        readers.set(sheet_index, {
            keys: () => cells.keys(),
            has: (key) => cells.has(key),
            before: (key) => stored(cells.get(key)?.before),
            after: (key) => stored(cells.get(key)?.after),
        });
    }
    return readers;
}

/** Every written cell of one worksheet as a Save's receipt lists it. */
function stored_cell_writes(cells: XlsxWrittenCells): StoredCellWrite[] {
    return [...cells.keys()].map((key) => {
        const { sourceRow, sourceColumn } = parse_cell_key(key)!;
        const before = cells.before(key);
        const after = cells.after(key);
        return {
            sourceRow,
            sourceColumn,
            ...(before === undefined ? {} : { before }),
            ...(after === undefined ? {} : { after }),
        };
    });
}

/**
 * The worksheets' restored cells (`XlsxCellEdit.stored`) checked against this
 * package: each must name a style the workbook has. A shared string is
 * written as its index again only while the table still holds the item the
 * receipt read there; otherwise as the same content inline, which keeps its
 * text and runs without touching the table.
 */
/**
 * Whether a restored cell's style (`s`, an index into `cellXfs`) and cell or
 * value metadata (`cm`, `vm`, 1-based records of `xl/metadata.xml`) exist in
 * the package. Another program that compacts the styles can leave a recorded
 * index pointing past them.
 */
function restored_cell_reference_check(zip: ZipPackage): (stored: StoredCell) => boolean {
    let style_count: number | undefined;
    let metadata: { cell: number; value: number } | undefined;
    return (stored) => {
        if (stored.s !== undefined && stored.s !== 0) {
            if (style_count === undefined) {
                const styles = read_part_text(zip, '/xl/styles.xml');
                style_count = Math.max(styles === null ? 1 : parse_styles(styles).xfs.length, 1);
            }
            if (stored.s >= style_count) return false;
        }
        if (stored.cm !== undefined || stored.vm !== undefined) {
            if (metadata === undefined) {
                const text = read_part_text(zip, '/xl/metadata.xml') ?? '';
                const records = (section: string): number => {
                    const body = new RegExp(`<(?:[\\w.-]+:)?${section}\\b[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?${section}>`).exec(text);
                    return body?.[1]?.match(/<(?:[\w.-]+:)?bk\b/g)?.length ?? 0;
                };
                metadata = { cell: records('cellMetadata'), value: records('valueMetadata') };
            }
            const within = (index: string | undefined, count: number) =>
                index === undefined || (Number(index) >= 1 && Number(index) <= count);
            if (!within(stored.cm, metadata.cell) || !within(stored.vm, metadata.value)) return false;
        }
        return true;
    };
}

/**
 * Whether a restored cell can be written as recorded into the package:
 * {@link restored_cell_reference_check}, and a number reads as the text the
 * restore puts back under the workbook's own number format and date system
 * (another program may have turned its style from a date into a percentage).
 */
function restored_cell_check(zip: ZipPackage): (stored: StoredCell, value: string) => boolean {
    const has_reference = restored_cell_reference_check(zip);
    let reader: StoredNumberReader | undefined;
    return (stored, value) => {
        if (!has_reference(stored)) return false;
        if (stored.f !== undefined || (stored.t ?? 'n') !== 'n') return true;
        if (reader === undefined) {
            const { is_date_style } = read_style_write_context(zip);
            const datemode = read_datemode(zip);
            reader = {
                shown_number: (style, number) => is_date_style(style, number) && is_valid_excel_date_serial(number, datemode)
                    ? { text: serial_to_iso(number, datemode), date: true }
                    : { text: String(number), date: false },
            };
        }
        return stored_cell_reads_as(stored, value, reader);
    };
}

/**
 * Which of `restores` the package `raw` can't take as recorded, by index
 * ({@link restored_cell_check}). Reads only the styles, metadata and workbook
 * parts, and only when a restore needs one.
 */
export function xlsx_restores_not_writable(
    raw: Uint8Array,
    restores: readonly { readonly cell: StoredCell; readonly value: string }[],
): Set<number> {
    const refused = new Set<number>();
    if (!restores.some(({ cell }) => (cell.s !== undefined && cell.s !== 0)
        || cell.cm !== undefined || cell.vm !== undefined || (cell.f === undefined && (cell.t ?? 'n') === 'n'))) {
        return refused;
    }
    let zip: ZipPackage;
    try {
        zip = ZipPackage.open(raw);
    } catch {
        throw new Error('Not a valid .xlsx file');
    }
    const check = restored_cell_check(zip);
    restores.forEach(({ cell, value }, index) => { if (!check(cell, value)) refused.add(index); });
    return refused;
}

function restored_cells_for_package(
    zip: ZipPackage,
    worksheets: readonly XlsxWorksheetCellEdits[],
): XlsxWorksheetCellEdits[] {
    const restored = worksheets.flatMap((worksheet) => worksheet.edits.flatMap((edit) =>
        edit.stored === undefined ? [] : [edit.stored]));
    if (restored.length === 0) return [...worksheets];
    for (const stored of restored) {
        if (own_stored_cell(stored) === undefined) throw new Error('A restored cell is not a stored cell this version can write.');
    }
    // A Save refuses an unacknowledged restore the package can't take as
    // recorded (`xlsx_restores_not_writable`). One the person saved anyway,
    // after that conflict, writes its text.
    const writable = restored_cell_check(zip);
    worksheets = worksheets.map((worksheet) => !worksheet.edits.some((edit) => edit.stored !== undefined) ? worksheet : {
        ...worksheet,
        edits: worksheet.edits.map((edit) =>
            edit.stored === undefined || writable(edit.stored, edit.value) ? edit : { ...edit, stored: undefined }),
    });
    const wanted = new Set<number>();
    for (const stored of restored) if (stored.t === 's' && stored.v !== undefined) wanted.add(Number(stored.v));
    const items = shared_string_items(zip, wanted);
    return worksheets.map((worksheet) => !worksheet.edits.some((edit) => edit.stored?.t === 's') ? worksheet : {
        ...worksheet,
        edits: worksheet.edits.map((edit) => {
            const stored = edit.stored;
            if (stored?.t !== 's' || stored.v === undefined) return edit;
            const item = items.get(Number(stored.v));
            if (item !== undefined && stored_xml_equal(item, stored.si)) return edit;
            const { si, v: _index, ...rest } = stored;
            return { ...edit, stored: { ...rest, t: 'inlineStr' as const, is: si } };
        }),
    });
}

/** A table's display name from its opening `<table>` tag, or ''. */
function excel_table_name(open: string): string {
    return get_xml_attr(open, 'displayName') ?? get_xml_attr(open, 'name') ?? '';
}

const NUMERIC_LITERAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * How much stored cell content one Save may carry into cut destinations
 * beyond each original cell's first carry. A real cut moves each cell once, so
 * it never reaches this; only a move message that names one stored cell for
 * many destinations does.
 */
export const MAX_REPEATED_CARRY_BYTES = 16 * 1024 * 1024;

/** Cut destinations a Save wrote as their values, past the carry budget (`onCellsAsValues`). */
export interface CellsWrittenAsValues {
    readonly moved: number;
}

/**
 * The longest stored `<v>` a move past the carry budget still writes as its
 * value. Excel, openpyxl and XlsxWriter write a number in at most 24
 * characters, a boolean as 0 or 1 and an error as one of Excel's error
 * literals (`#GETTING_DATA` is the longest), so only a `<v>` no writer makes
 * is longer. A boolean's or error's padding does not count.
 */
const MAX_VALUE_ONLY_CARRY_LENGTH = 64;

/**
 * The same for a date (`t="d"`), an ISO 8601 timestamp, which may carry any
 * number of fractional digits.
 */
const MAX_DATE_VALUE_ONLY_CARRY_LENGTH = 256;

/** `value` without leading or trailing XML whitespace. */
function trim_xml_space(value: string): string {
    const space = (index: number): boolean => ' \t\r\n'.includes(value[index]);
    let start = 0;
    let end = value.length;
    while (start < end && space(start)) start += 1;
    while (end > start && space(end - 1)) end -= 1;
    return value.slice(start, end);
}

/**
 * A stored number, boolean, error or date as its value alone: its `t` and
 * `<v>`, without the picture or metadata the cell may hold. A boolean or
 * error is written without padding, and a number's `<v>` past
 * {@link MAX_VALUE_ONLY_CARRY_LENGTH} in its shortest form, the same double.
 * Undefined for any other kind, an empty value, or a boolean, error or date
 * past its length, which no valid value is.
 */
function stored_value_only(
    source: WorksheetCellValueSource,
): Pick<XlsxCarriedCellContent, 'attributes' | 'inner'> | undefined {
    const kind = source.type ?? 'n';
    if (source.value_text === null) return undefined;
    if (kind !== 'n' && kind !== 'b' && kind !== 'e' && kind !== 'd') return undefined;
    let value = kind === 'b' || kind === 'e' ? trim_xml_space(source.value_text) : source.value_text;
    if (value === '') return undefined;
    if (value.length > (kind === 'd' ? MAX_DATE_VALUE_ONLY_CARRY_LENGTH : MAX_VALUE_ONLY_CARRY_LENGTH)) {
        // Only digits, a point, signs and an exponent: `Number` alone also
        // reads hex, binary and octal.
        const number = kind === 'n' && !/[^0-9eE.+\-\s]/.test(value) && /\d/.test(value) ? Number(value) : NaN;
        if (!Number.isFinite(number)) return undefined;
        value = String(number);
    }
    const v = `${source.name.slice(0, source.name.lastIndexOf(':') + 1)}v`;
    return { attributes: kind === 'n' ? '' : ` t="${kind}"`, inner: `<${v}>${encode_xml(value)}</${v}>` };
}

/**
 * How much stored cell content a Save copies into other cells as it is, in
 * UTF-8 bytes: a cell that would take it past `limit` is written as its value
 * instead (`take` says no), and `declined` counts them for the Save to say so.
 */
function carry_budget(limit: number): { take(attributes: string, inner: string): boolean; readonly declined: number } {
    let used = 0;
    let declined = 0;
    return {
        take(attributes, inner) {
            const bytes = Buffer.byteLength(attributes, 'utf8') + Buffer.byteLength(inner, 'utf8');
            if (used + bytes > limit) {
                declined += 1;
                return false;
            }
            used += bytes;
            return true;
        },
        get declined() { return declined; },
    };
}

/** The text of a `<si>` or `<is>` item, as the reader shows it. */
function string_item_text(inner: string): string {
    const parsed = parse_xlsx_string_item(inner);
    return typeof parsed === 'string' ? parsed : parsed.text;
}

/** The text of each of `items` (0-based shared string indices), as the reader shows it. */
function shared_string_texts(zip: ZipPackage, items: ReadonlySet<number>): Map<number, string> {
    const found = new Map<number, string>();
    const xml = read_part_text(zip, '/xl/sharedStrings.xml');
    if (xml === null) return found;
    let index = 0;
    iter_elements(xml, 'si', (_open, inner) => {
        if (items.has(index)) found.set(index, string_item_text(inner));
        index += 1;
    });
    return found;
}

/**
 * Refuse a cell edit that lands in an Excel table's header row.
 *
 * A header cell's text is also the table column's name in the table part, so
 * writing the cell alone left `tableColumn name="births"` over a cell reading
 * `deaths`, which Excel repairs on open. Edits elsewhere, appended rows
 * included, are untouched. A table that cannot be read refuses the edit,
 * since its header row is then unknown.
 *
 * Edits are in original coordinates, as the table parts are. That is safe
 * because the structural scan refuses to restructure a sheet with tables.
 */
function assert_no_table_header_edits(
    zip: ZipPackage,
    sheet_path: string,
    xml: Uint8Array,
    edits: readonly XlsxCellEdit[],
): ExcelTableRectangle[] {
    // The header rows start at the `ref`'s first row as written.
    const tables = read_worksheet_excel_tables(zip, sheet_path, xml, () => {
        throw new Error(
            'Cannot edit this worksheet: it contains an Excel table Table Viewer cannot read, '
            + 'so it cannot tell which cells are table headers.',
        );
    });
    const headers = tables.filter(({ header_rows }) => header_rows > 0).map((table) => ({
        ...table,
        first_row: table.written_first_row,
        last_row: table.written_first_row + table.header_rows - 1,
    }));
    const hit = first_header_hit(headers, edits);
    if (hit === undefined) return tables;
    const header = headers[hit];
    // Only now, for the one table refused, find the first edit in its header.
    const edit = edits.find(({ row, col }) => row >= header.first_row && row <= header.last_row
        && col >= header.first_col && col <= header.last_col)!;
    const name = excel_table_name(header.open);
    throw new Error(
        `Cannot edit ${col_index_to_letter(edit.col)}${edit.row + 1}: it is a header of the `
        + `Excel table ${name === '' ? '' : `"${name}" `}and also names a table column. `
        + 'Rename the column in Excel instead.',
    );
}

/**
 * The first header rectangle (in list order) holding any edit, or undefined.
 * Every rectangle's edit count comes from one sweep down the rows, with a
 * Fenwick tree over columns: O((edits + headers) log columns), where checking
 * each edit against each table was edits x tables.
 */
function first_header_hit(
    headers: readonly { readonly first_row: number; readonly last_row: number; readonly first_col: number; readonly last_col: number }[],
    edits: readonly XlsxCellEdit[],
): number | undefined {
    if (headers.length === 0 || edits.length === 0) return undefined;
    const inside = (header: typeof headers[number], row: number, col: number): boolean =>
        row >= header.first_row && row <= header.last_row && col >= header.first_col && col <= header.last_col;
    // Columns past the widest header (at most ZZZ) hold no header cell.
    let width = 0;
    for (const { last_col } of headers) width = Math.max(width, last_col + 1);
    const cells: { readonly row: number; readonly col: number }[] = [];
    const hits = new Set<number>();
    for (const { row, col } of edits) {
        if (Number.isSafeInteger(row) && Number.isSafeInteger(col) && col >= 0) {
            if (col < width) cells.push({ row, col });
            continue;
        }
        // Not a cell the tree can index (the writer refuses it later): check it directly.
        headers.forEach((header, index) => { if (inside(header, row, col)) hits.add(index); });
    }
    cells.sort((a, b) => a.row - b.row);
    const tree = new Int32Array(width + 1);
    const prefix = (col: number): number => {
        let total = 0;
        for (let i = Math.min(col, width - 1) + 1; i > 0; i -= i & -i) total += tree[i];
        return total;
    };
    // Each header asks for (edits in its columns at rows <= last_row)
    // minus (the same at rows < first_row).
    const queries: { readonly row: number; readonly header: number; readonly sign: number }[] = [];
    headers.forEach(({ first_row, last_row, first_col }, header) => {
        if (first_col >= width) return;
        queries.push({ row: first_row - 1, header, sign: -1 }, { row: last_row, header, sign: 1 });
    });
    queries.sort((a, b) => a.row - b.row);
    const counts = new Float64Array(headers.length);
    let next = 0;
    for (const query of queries) {
        for (; next < cells.length && cells[next].row <= query.row; next++) {
            for (let i = cells[next].col + 1; i <= width; i += i & -i) tree[i] += 1;
        }
        const { first_col, last_col } = headers[query.header];
        counts[query.header] += query.sign * (prefix(last_col) - prefix(first_col - 1));
    }
    const hit = counts.findIndex((count, index) => count > 0 || hits.has(index));
    return hit === -1 ? undefined : hit;
}

/** Backward-compatible one-worksheet entry point. */
export function write_xlsx_cell_edits(
    raw: Uint8Array,
    sheet_index: number,
    edits: readonly XlsxCellEdit[],
): Uint8Array {
    return write_xlsx_workbook_cell_edits(raw, [{ sheetIndex: sheet_index, edits }]);
}

const CALC_CHAIN_RELATIONSHIP_TYPES: ReadonlySet<string> = new Set([
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships/calcChain',
    'http://purl.oclc.org/ooxml/officeDocument/relationships/calcChain',
]);
const CONTENT_TYPES_NAMESPACES: ReadonlySet<string> = new Set([
    'http://schemas.openxmlformats.org/package/2006/content-types',
    'http://purl.oclc.org/ooxml/package/content-types',
]);
const WORKBOOK_RELS_PATH = '/xl/_rels/workbook.xml.rels';

const SPREADSHEETML_MAIN_NAMESPACES: ReadonlySet<string> = new Set([
    'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
    'http://purl.oclc.org/ooxml/spreadsheetml/main',
]);

/**
 * Whether a part's root element is a SpreadsheetML `<calcChain>`. One pass
 * over the prolog: whitespace, the declaration and other processing
 * instructions, comments and a DOCTYPE are each skipped with a single search
 * for their end, so a long comment or a whitespace run never rescans. A root in
 * no namespace is accepted, since some writers omit it; another namespace is not.
 */
function is_calc_chain_root(bytes: Uint8Array): boolean {
    let i = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    const starts = (text: string): boolean => {
        for (let j = 0; j < text.length; j++) if (bytes[i + j] !== text.charCodeAt(j)) return false;
        return true;
    };
    while (i < bytes.length) {
        const byte = bytes[i];
        if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) {
            i++;
            continue;
        }
        if (byte !== 0x3c) return false;
        let end: number;
        if (starts('<?')) {
            end = index_of_bytes(bytes, '?>', i + 2);
            if (end === -1) return false;
            i = end + 2;
        } else if (starts('<!--')) {
            end = index_of_bytes(bytes, '-->', i + 4);
            if (end === -1) return false;
            i = end + 3;
        } else if (starts('<!DOCTYPE')) {
            end = index_of_bytes(bytes, '>', i + 9);
            if (end === -1) return false;
            i = end + 1;
        } else {
            let quote = 0;
            for (end = i + 1; end < bytes.length; end++) {
                const b = bytes[end];
                if (quote !== 0) {
                    if (b === quote) quote = 0;
                } else if (b === 0x22 || b === 0x27) {
                    quote = b;
                } else if (b === 0x3e) {
                    break;
                }
            }
            if (end >= bytes.length) return false;
            const tag = utf8_text(bytes, i, end + 1);
            const name = /^<([^\s/>]+)/.exec(tag)?.[1];
            if (name === undefined || local_name(name) !== 'calcChain') return false;
            const namespace = get_xml_attr(tag, namespace_attribute(qname_prefix(name)));
            return namespace === null ? qname_prefix(name) === '' : SPREADSHEETML_MAIN_NAMESPACES.has(namespace);
        }
    }
    return false;
}

/**
 * Remove the calculation chain and every reference to it: the container entry,
 * the content-type override, and the workbook relationship.
 *
 * The chain is found through the workbook's calcChain relationship, so one
 * stored somewhere other than `xl/calcChain.xml` goes too; `xl/calcChain.xml`
 * itself is still removed when no relationship names it. A relationship can
 * point anywhere, so each part must have a `<calcChain>` root before it is
 * deleted; anything else refuses the save rather than delete a real part.
 *
 * All three or none: every partial removal is its own broken package, so the
 * reference edits are computed before any is applied. When they cannot be
 * computed the removal is abandoned whole: a stale chain is a cache Excel
 * rebuilds, and failing the save would cost the user the edit. So is a chain
 * that some other relationship still names. When the edits can be computed,
 * but a reference to a removed part would still remain, the save is refused.
 */
function remove_calculation_chain(zip: ZipPackage): void {
    let rels_xml: string | null;
    let types_xml: string | null;
    let relationships;
    try {
        types_xml = read_part_text(zip, '/[Content_Types].xml');
        rels_xml = read_part_text(zip, WORKBOOK_RELS_PATH);
        relationships = rels_xml === null ? undefined : scan_relationships_document(rels_xml);
    } catch {
        return;
    }
    if (rels_xml !== null && relationships === undefined) return;

    const wanted = new Set<string>([part_name_key('xl/calcChain.xml')]);
    const by_relationship = new Set<string>();
    for (const relationship of relationships?.relationships ?? []) {
        const type = get_xml_attr(relationship.openTag, 'Type');
        const target = get_xml_attr(relationship.openTag, 'Target');
        if (type === null || !CALC_CHAIN_RELATIONSHIP_TYPES.has(type) || target === null) continue;
        if (get_xml_attr(relationship.openTag, 'TargetMode') === 'External') continue;
        const key = part_name_key(resolve_part_path(target));
        wanted.add(key);
        by_relationship.add(key);
    }
    const parts: string[] = [];
    for (const name of zip.part_names()) {
        if (!wanted.has(part_name_key(name))) continue;
        const bytes = read_part_bytes(zip, `/${name}`);
        if (bytes !== null && is_calc_chain_root(bytes)) {
            parts.push(name);
            continue;
        }
        // `xl/calcChain.xml` by name alone, holding something else: not ours
        // to delete, and nothing says it is a chain.
        if (!by_relationship.has(part_name_key(name))) continue;
        throw new Error(
            'Cannot save this workbook: its calculation chain relationship points at a part '
            + 'that is not a calculation chain. Re-saving the file in Excel will normally fix it.',
        );
    }
    if (parts.length === 0) return;
    const removed = new Set(parts.map(part_name_key));
    if (has_other_relationship_to(zip, rels_xml, removed)) return;

    let stripped_types: string | null;
    let stripped_rels: string | null;
    try {
        stripped_types = types_xml === null ? null : remove_namespaced_children(
            types_xml,
            'Types',
            'Override',
            CONTENT_TYPES_NAMESPACES,
            (tag) => removed.has(part_name_key(get_xml_attr(tag, 'PartName') ?? '')),
        );
        stripped_rels = rels_xml === null ? null : relationships_removed(rels_xml, removed);
    } catch {
        return;
    }
    // A reference the removal could not strip (another namespace, say) would
    // name a part the package no longer has.
    const remaining = (xml: string | null, root: string, child: string, attribute: string,
        key: (value: string) => string): boolean => {
        if (xml === null) return false;
        const bytes = Buffer.from(xml, 'utf8');
        const found = find_first_element_by_local_name(bytes, root);
        if (found === null) return false;
        return direct_child_elements(bytes, found.element).some((element) => {
            if (local_name(element.name) !== child) return false;
            const open = opening_tag_text(bytes, element.element);
            const value = get_xml_attr(open, attribute);
            return value !== null && get_xml_attr(open, 'TargetMode') !== 'External'
                && removed.has(key(value));
        });
    };
    if (
        remaining(stripped_types, 'Types', 'Override', 'PartName', part_name_key)
        || remaining(stripped_rels, 'Relationships', 'Relationship', 'Target',
            (target) => part_name_key(resolve_part_path(target)))
    ) {
        throw new Error(
            'Cannot save this workbook: a reference to its calculation chain could not be '
            + 'removed safely. Re-saving the file in Excel will normally fix it.',
        );
    }
    if (stripped_types !== null && stripped_types !== types_xml) {
        write_part_text(zip, '/[Content_Types].xml', stripped_types);
    }
    if (stripped_rels !== null && stripped_rels !== rels_xml) {
        write_part_text(zip, WORKBOOK_RELS_PATH, stripped_rels);
    }
    for (const name of parts) zip.remove(`/${name}`);
}

function local_name(name: string): string {
    return name.slice(name.lastIndexOf(':') + 1);
}

function qname_prefix(name: string): string {
    const colon = name.indexOf(':');
    return colon === -1 ? '' : name.slice(0, colon);
}

function namespace_attribute(prefix: string): string {
    return prefix === '' ? 'xmlns' : `xmlns:${prefix}`;
}

/** Remove selected direct children in the same namespace as a qualified root. */
function remove_namespaced_children(
    xml: string,
    root_local_name: string,
    child_local_name: string,
    supported_namespaces: ReadonlySet<string>,
    wanted: (tag: string) => boolean,
): string {
    const bytes = Buffer.from(xml, 'utf8');
    const root = find_first_element_by_local_name(bytes, root_local_name);
    if (root === null) throw new Error(`Malformed ${root_local_name} part`);
    const root_open = opening_tag_text(bytes, root.element);
    const root_namespace = get_xml_attr(
        root_open,
        namespace_attribute(qname_prefix(root.name)),
    );
    if (root_namespace === null || !supported_namespaces.has(root_namespace)) {
        throw new Error(`Unsupported ${root_local_name} namespace`);
    }
    // The root's declarations, read once: re-lexing a long root tag for every
    // child that inherits from it was quadratic.
    const root_declarations = namespace_declarations(root_open);
    const splices = direct_child_elements(bytes, root.element).flatMap((child) => {
        if (local_name(child.name) !== child_local_name) return [];
        const open = opening_tag_text(bytes, child.element);
        const prefix = qname_prefix(child.name);
        const child_namespace = get_xml_attr(open, namespace_attribute(prefix))
            ?? root_declarations.get(prefix) ?? null;
        if (child_namespace !== root_namespace || !wanted(open)) return [];
        return [{ start: child.element.start, end: child.element.end, text: '' }];
    });
    return utf8_text(apply_utf8_splices(bytes, splices));
}

/**
 * Whether any relationship but the workbook's calcChain ones names a part in
 * `removed`, in any `.rels` part of the package. Only the workbook's are
 * stripped, so deleting the chain under any other would leave it dangling;
 * the chain is kept instead, as when the removal cannot be computed. A `.rels`
 * part that cannot be read or scanned counts as a reference.
 */
function has_other_relationship_to(
    zip: ZipPackage,
    workbook_rels: string | null,
    removed: ReadonlySet<string>,
): boolean {
    const workbook_key = part_name_key(WORKBOOK_RELS_PATH);
    for (const name of zip.part_names()) {
        const source = /^(.*?)_rels\/([^/]*)\.rels$/i.exec(name);
        if (source === null || (source[1] !== '' && !source[1].endsWith('/'))) continue;
        const is_workbook = part_name_key(name) === workbook_key;
        let document;
        try {
            const xml = is_workbook ? workbook_rels : read_part_text(zip, `/${name}`);
            document = xml === null ? undefined : scan_relationships_document(xml);
        } catch {
            return true;
        }
        if (document === undefined) return true;
        for (const relationship of document.relationships) {
            const target = get_xml_attr(relationship.openTag, 'Target');
            if (target === null || get_xml_attr(relationship.openTag, 'TargetMode') === 'External') continue;
            if (!removed.has(part_name_key(resolve_target(`${source[1]}${source[2]}`, target)))) continue;
            const type = get_xml_attr(relationship.openTag, 'Type');
            if (is_workbook && type !== null && CALC_CHAIN_RELATIONSHIP_TYPES.has(type)) continue;
            return true;
        }
    }
    return false;
}

/**
 * The workbook relationships part without its calcChain relationships to
 * `removed`. Targets are matched after resolution, since the same part is
 * spelled both `calcChain.xml` (relative to `xl/`) and `/xl/calcChain.xml` in
 * the wild. Located quote-aware and removed by span; see
 * `remove_namespaced_children`.
 */
function relationships_removed(xml: string, removed: ReadonlySet<string>): string {
    const document = scan_relationships_document(xml);
    if (document === undefined) throw new Error('Malformed workbook relationships part');
    const bytes = Buffer.from(xml, 'utf8');
    return utf8_text(apply_utf8_splices(bytes, document.relationships.flatMap((relationship) => {
        const type = get_xml_attr(relationship.openTag, 'Type');
        if (type === null || !CALC_CHAIN_RELATIONSHIP_TYPES.has(type)) return [];
        const target = get_xml_attr(relationship.openTag, 'Target');
        if (target === null || get_xml_attr(relationship.openTag, 'TargetMode') === 'External') return [];
        if (!removed.has(part_name_key(resolve_part_path(target)))) return [];
        return [{ start: relationship.element.start, end: relationship.element.end, text: '' }];
    })));
}
