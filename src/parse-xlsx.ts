import { LayoutFormulaGraph } from './formula-layout-impact';
import { defined_name_collector, type DefinedNameCollector } from './xlsx-defined-names';
import type { FormulaCacheDependencies } from './xlsx-formula-cache';
import { TableDependencies } from './xlsx-table-dependencies';
import { collect_group, group_cache_value, group_context, type GroupContext } from './xlsx-formula-groups';
import { release_bytes } from './release-bytes';
import { ZipPackage, ZipPackageError } from './zip-package';
import {
    assert_safe_sheet_count,
    assert_safe_sheet_shape,
    assert_safe_formula_cells,
    assert_safe_formula_ranges,
    assert_safe_formula_references,
    assert_safe_xlsx_formula_text,
    assert_safe_xlsx_formula_xml_bytes,
    create_workbook_budget,
    MAX_WORKBOOK_CELLS,
    MAX_SHEET_COLUMNS,
    MAX_SHEET_MERGES,
    MAX_SHEET_ROWS,
    assert_safe_merge_ranges,
    MAX_WORKBOOK_FORMULAS,
    type WorkbookBudget,
} from './spreadsheet-safety';
import {
    collect_formula_dependencies,
    prune_optional_formula_dependencies,
} from './xlsx-formula-dependencies';
import {
    densify,
    first_formatted_cell,
    make_streaming_sheet,
    packed_has_formatting,
    packed_to_working,
    render_cell,
    visit_live_records,
    type FormattedCell,
    type PackedSheet,
    type StreamingSheet,
    type StreamingWorkbook,
} from './data-source/cell-fill';
import type { XlsxSavedCell, XlsxSavedSheetCells } from './xlsx-saved-cells';
import {
    bounded_number_format_code,
} from './spreadsheet-format';
import {
    XLSX_CELL_BLANK,
    XLSX_CELL_BOOLEAN,
    XLSX_CELL_NUMBER,
    XLSX_CELL_SHARED,
    XlsxCellTable,
} from './xlsx-cell-table';
import { iso_to_serial } from './xlsx-cell-value';
import type { FontEntry, XfEntry, DateMode } from './spreadsheet-format';
import type { WorkbookData, SheetData, CellData, MergeRange } from './types';
import { worksheet_identity_key } from './worksheet-identity';
import type { CellHyperlink, RichText } from './cell-content';
import {
    font_to_style,
    parse_font_properties,
    parse_xlsx_string_item,
    resolve_rich_text_runs,
    type ParsedXlsxString,
} from './xlsx-rich-text';
import { parse_relationships, rels_path_for_part, type OoxmlRelationship } from './ooxml-relationships';
import {
    find_sheet_index,
    structured_formula_references,
    translate_a1_formula,
    UNKNOWN_XLSX_FORMULA_RESULT,
} from './xlsx-formula';

// The XML scanning primitives live in ./ooxml-xml so the rich-text and
// hyperlink parsers (and the writer) share the exact same scans.
import {
    decode_xml,
    decode_xstring,
    find_element_section,
    find_tag_end as find_text_tag_end,
    get_attr,
    ignorable_end as text_ignorable_end,
    ignorable_ranges as text_ignorable_ranges,
    iter_elements,
    iter_elements_markup,
} from './ooxml-xml';
import {
    element_content,
    find_first_element,
    find_tag_end,
    get_tag_attr,
    ignorable_ranges,
    index_of_bytes,
    is_self_closing,
    is_tag_boundary,
    live_tags,
    scan_rows,
    too_many_children_message,
    utf8_text,
    worksheet_scan_input,
    xml_character_data,
} from './ooxml-worksheet-scan';
import { cell_formula_reader, worksheet_sheet_data_element } from './xlsx-cell-write';
import {
    namespaced_relationship_id,
    opening_attributes,
    scan_worksheet_hyperlinks,
    scanned_link_target,
    parse_link_ref,
} from './xlsx-hyperlink-write';
import type { WorksheetHyperlinkRange } from './data-source/interface';
import { MergeIndex } from './webview/merge-index';
import { sheet_name_key } from './sheet-name-key';
import { assert_safe_shared_translation, charge_shared_formula_expansion } from './shared-formula-budget';

// --- ZIP / Entry Access ---

function get_entry_bytes(zip: ZipPackage, path: string): Uint8Array | null {
    try {
        return zip.read(path);
    } catch (error) {
        if (error instanceof ZipPackageError) throw new Error('Not a valid .xlsx file');
        throw error;
    }
}

function get_entry_text(zip: ZipPackage, path: string): string | null {
    try {
        return zip.read_text(path);
    } catch (error) {
        if (error instanceof ZipPackageError) throw new Error('Not a valid .xlsx file');
        throw error;
    }
}

// --- Workbook Parsing ---

/**
 * A relationship `Target` resolved to a package path, without a leading slash.
 *
 * `.` and `..` segments are legal in a relative URI reference and mean what they do
 * anywhere else, so `./worksheets/sheet1.xml` names the same part as
 * `worksheets/sheet1.xml`. Concatenating without resolving them produced
 * `xl/./worksheets/sheet1.xml`, which matches no entry in the package — the reader
 * then displayed that worksheet as empty, and the save failed outright on a file
 * Excel opens perfectly well.
 *
 * Shared with the writer rather than duplicated there, which is how the two came to
 * disagree: the writer resolved the dot segment and the reader did not, so a save
 * would have spliced into a worksheet the user was shown as blank.
 */
export function resolve_part_path(target: string): string {
    const absolute = target.startsWith('/');
    const segments = (absolute ? target.slice(1) : `xl/${target}`).split('/');
    const out: string[] = [];
    for (const segment of segments) {
        if (segment === '.' || segment === '') continue;
        // A `..` that would climb above the package root has nowhere to go; dropping
        // it keeps the path inside the package rather than inventing a parent.
        if (segment === '..') { out.pop(); continue; }
        out.push(segment);
    }
    return out.join('/');
}

function parse_sheet_rels(zip: ZipPackage): Map<string, string> {
    const map = new Map<string, string>();
    const xml = get_entry_text(zip, '/xl/_rels/workbook.xml.rels');
    if (!xml) return map;

    for (const [id, rel] of parse_relationships(xml)) {
        if (!rel.type.endsWith('/worksheet')) continue;
        // An external target is a URI outside this package, never a worksheet
        // part of it — reading `Target` as a package path showed (and edited)
        // whatever part happened to sit at that path.
        if (rel.external) continue;
        map.set(id, resolve_part_path(rel.target));
    }

    return map;
}

/**
 * Worksheet names and part paths in the order this reader numbers the sheets.
 * Paths use `xl/…` with no leading slash. The writer needs both so a sheet index
 * resolves to the same part and qualified formulas can be matched to its name.
 *
 * Exported so the two sides cannot disagree. The writer had its own enumeration,
 * written to the same intent but not the same code, and every difference between
 * them was an edit written into a worksheet other than the one the user was
 * looking at. Two found that way: the writer read both quote styles where
 * `get_attr` reads only `"…"`, so a legally single-quoted `name` gave the two a
 * different sheet count; and the writer skipped `<sheet>` tags inside comments
 * where the reader counted them (both skip them now). Neither disagreement was a
 * bug in the writer's half — it was the more nearly correct one — but "correct"
 * is not the requirement here. Indexing identically is, and sharing one
 * enumeration is the only way to have it hold for the next difference nobody
 * thought of.
 */
export interface WorksheetPartEntry {
    readonly name: string;
    readonly path: string;
}

export function worksheet_part_entries_from_package(
    zip: ZipPackage,
): WorksheetPartEntry[] {
    const workbook_xml = get_entry_text(zip, '/xl/workbook.xml');
    if (!workbook_xml) return [];
    return resolve_worksheet_parts(zip, parse_workbook_xml(workbook_xml).sheets)
        .map(({ entry, path }) => ({ name: entry.name, path }));
}

interface ResolvedWorksheet {
    readonly entry: WorkbookSheetEntry;
    readonly path: string;
}

/**
 * The sheets that resolve to a worksheet part, in reader order — the one
 * enumeration the reader and every writer number sheets by.
 *
 * A sheet whose relationship does not resolve is dropped *before* the rest are
 * numbered. Two shapes are refused outright, before any worksheet is inflated:
 *
 * - Two sheets resolving to one part (the same relationship id, or two ids whose
 *   targets name one part — part names compare ignoring ASCII case). Each sheet
 *   inflated the part again, so 64 sheets over one 250 MiB part cost 16 GB, and
 *   on save an edit to one alias was silently overwritten by the other's.
 * - Two sheet names that collide under {@link sheet_name_key}. A formula's
 *   `Name!A1` cannot say which of them it means.
 */
function resolve_worksheet_parts(
    zip: ZipPackage,
    sheets: readonly WorkbookSheetEntry[],
): ResolvedWorksheet[] {
    const names = new Map<string, string>();
    for (const sheet of sheets) {
        const key = sheet_name_key(sheet.name);
        const other = names.get(key);
        if (other !== undefined) {
            const named = other === sheet.name
                ? `"${other}"`
                : `"${other}" and "${sheet.name}" (sheet names ignore case)`;
            throw new Error(
                `This workbook has two sheets named ${named}, so Table Viewer cannot open it safely.`,
            );
        }
        names.set(key, sheet.name);
    }
    const rels = parse_sheet_rels(zip);
    const owners = new Map<string, string>();
    const resolved: ResolvedWorksheet[] = [];
    for (const entry of sheets) {
        const path = rels.get(entry.rId);
        if (path === undefined) continue;
        // The stored part this names, as ZIP lookup finds it: OPC folds ASCII
        // case only, so `É.xml` and `é.xml` are two parts, not aliases.
        const key = zip.find_part_name(path) ?? path.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
        const other = owners.get(key);
        if (other !== undefined) {
            throw new Error(
                `Sheets "${other}" and "${entry.name}" point at the same worksheet part, `
                + 'so Table Viewer cannot open this workbook safely.',
            );
        }
        owners.set(key, entry.name);
        resolved.push({ entry, path });
    }
    return resolved;
}

/**
 * Refuse a part whose root element is namespace-prefixed (`<x:sst>`). This
 * reader matches unprefixed element names only, so such a part read as no
 * sheets or as blank cells rather than failing.
 */
function assert_unprefixed_root(xml: string, part: string): void {
    const ranges = text_ignorable_ranges(xml, 0, xml.length);
    let pos = 0;
    while (true) {
        const at = xml.indexOf('<', pos);
        if (at === -1) return;
        const skip_to = text_ignorable_end(ranges, at);
        if (skip_to !== undefined) { pos = skip_to; continue; }
        const next = xml[at + 1];
        if (next === '!' || next === '?' || next === '/') { pos = at + 1; continue; }
        let end = at + 1;
        while (end < xml.length && !/[\s/>]/.test(xml[end])) end += 1;
        if (xml.slice(at + 1, end).includes(':')) {
            throw new Error(
                `This workbook writes its ${part} part with a namespace prefix on every `
                + 'element, which Table Viewer cannot read. Re-saving the file in Excel '
                + 'will normally fix it.',
            );
        }
        return;
    }
}

export function worksheet_part_paths_from_package(
    zip: ZipPackage,
): string[] {
    return worksheet_part_entries_from_package(zip).map((entry) => entry.path);
}

export function worksheet_part_paths(buffer: Uint8Array): string[] {
    let zip: ZipPackage;
    try {
        zip = ZipPackage.open(buffer);
    } catch {
        throw new Error('Not a valid .xlsx file');
    }
    return worksheet_part_paths_from_package(zip);
}

/**
 * The most `<si>` items a shared-strings part of `compressed_bytes` may hold:
 * about a million, or beyond that one per compressed byte (xlkit's rule), and
 * never more than there are cells to reference them. `<si/>` repeated millions
 * of times deflates to almost nothing — 16M of them in a 122 KB file took
 * +649 MB — while real distinct strings each cost more than a compressed byte.
 */
export function shared_string_allowance(compressed_bytes: number): number {
    return Math.min(MAX_WORKBOOK_CELLS, Math.max(1 << 20, compressed_bytes));
}

function parse_shared_strings(xml: string, compressed_bytes: number): ParsedXlsxString[] {
    assert_unprefixed_root(xml, 'shared strings');
    const most = shared_string_allowance(compressed_bytes);
    const sst: ParsedXlsxString[] = [];
    iter_elements(xml, 'si', (_open, inner) => {
        if (sst.length >= most) {
            throw new Error(
                `This workbook's shared strings list more than ${most.toLocaleString()} `
                + 'entries, more than a file its size can hold, so Table Viewer cannot open it safely.',
            );
        }
        sst.push(parse_xlsx_string_item(inner));
    });
    return sst;
}

/**
 * Excel's own ceiling on cell formats (and so on the fonts and number formats
 * they can refer to). A styles part past it was not written by Excel, and
 * `<xf/>` repeated millions of times deflates to nothing — 6M in 49 KB took
 * +710 MB.
 */
export const MAX_STYLE_ELEMENTS = 65_490;

export function style_element_counter(what: string): () => void {
    let count = 0;
    return () => {
        count += 1;
        if (count > MAX_STYLE_ELEMENTS) {
            throw new Error(
                `This workbook's styles list more than ${MAX_STYLE_ELEMENTS.toLocaleString()} `
                + `${what}, more than Excel allows, so Table Viewer cannot open it safely.`,
            );
        }
    };
}

/**
 * `xl/styles.xml` as this reader understands it.
 *
 * Exported for the writer, which used to parse the same part itself — quote-aware
 * and comment-aware where this scan then was neither — and every difference
 * between the two was a cell stored under a format only one side agreed about. A commented-out
 * `<numFmt numFmtId="164" …/>` shadowing the live entry, or a legally
 * single-quoted `numFmtId='164'`, made a style a date here and a number there, so
 * a typed `2024-01-15` went in as the serial `45306` and that is what the grid
 * then showed. Being right about XML is not the requirement; agreeing with the
 * side that renders the result is, and one parse is the only way to have that
 * hold for the next difference nobody thought of.
 */
export function parse_styles(xml: string): { fonts: FontEntry[]; xfs: XfEntry[]; format_map: Map<number, string> } {
    const fonts: FontEntry[] = [];
    const xfs: XfEntry[] = [];
    const format_map = new Map<number, string>();

    // Every section and entry is located skipping comments, CDATA and
    // processing instructions: a commented-out `<numFmt>` or `<cellXfs>` read as
    // live made a typed date a plain number on save.
    // Parse custom number formats
    const num_fmts_section = find_element_section(xml, 'numFmts')?.inner;
    if (num_fmts_section) {
        const count = style_element_counter('number formats');
        iter_elements_markup(num_fmts_section, 'numFmt', (open_tag) => {
            count();
            const id = get_attr(open_tag, 'numFmtId');
            const code = get_attr(open_tag, 'formatCode');
            if (id && code) {
                format_map.set(parseInt(id, 10), bounded_number_format_code(code));
            }
        });
    }

    // Parse fonts
    const fonts_section = find_element_section(xml, 'fonts')?.inner;
    if (fonts_section) {
        const count = style_element_counter('fonts');
        iter_elements_markup(fonts_section, 'font', (_open, inner) => {
            count();
            // <font> and <rPr> share the same property tags, so both go
            // through the one decoder in xlsx-rich-text.ts.
            const style = parse_font_properties(inner);
            fonts.push({
                bold: style?.bold === true,
                italic: style?.italic === true,
                ...(style?.underline ? { underline: true as const } : {}),
                ...(style?.strikethrough ? { strikethrough: true as const } : {}),
            });
        });
    }

    // Parse cell style XFs (cellXfs)
    const cell_xfs_section = find_element_section(xml, 'cellXfs')?.inner;
    if (cell_xfs_section) {
        const count = style_element_counter('cell formats');
        iter_elements_markup(cell_xfs_section, 'xf', (open_tag) => {
            count();
            const font_id = get_attr(open_tag, 'fontId');
            const num_fmt_id = get_attr(open_tag, 'numFmtId');
            xfs.push({
                font_index: font_id ? parseInt(font_id, 10) : 0,
                format_index: num_fmt_id ? parseInt(num_fmt_id, 10) : 0,
            });
        });
    }

    return { fonts, xfs, format_map };
}

/**
 * `xl/workbook.xml` as this reader understands it: the sheet list, in the order
 * this reader numbers them, and the date epoch.
 *
 * Exported alongside {@link parse_styles} and for the same reason. The writer's
 * own `workbookPr` scan skipped comments, so a commented `date1904="1"` left the
 * writer on the 1900 epoch while the reader used 1904 — and the two are 1462 days
 * apart, so a saved `2024-01-15` read back as `2028-01-16`.
 */
interface WorkbookSheetEntry {
    name: string;
    rId: string;
    worksheetId?: string;
}

export function parse_workbook_xml(xml: string): {
    sheets: WorkbookSheetEntry[];
    datemode: DateMode;
} {
    assert_unprefixed_root(xml, 'workbook');
    const sheets: WorkbookSheetEntry[] = [];

    // Namespace prefixes in scope for a `<sheet>`: the root's, then `<sheets>`'s,
    // then its own. Only the live `<sheets>` section is read, and a `<sheet>`
    // inside a comment, CDATA section or processing instruction is text — read as
    // markup it was a phantom sheet that shifted every later sheet's index.
    const root_bindings = new Map<string, string>();
    const root_start = first_element_start(xml);
    if (root_start !== -1) {
        add_namespace_bindings(
            root_bindings,
            xml.substring(root_start, find_text_tag_end(xml, root_start) + 1),
        );
    }
    const sheets_section = find_element_section(xml, 'sheets');
    const sheets_bindings = new Map(root_bindings);
    if (sheets_section !== null) {
        add_namespace_bindings(
            sheets_bindings,
            xml.substring(sheets_section.start, find_text_tag_end(xml, sheets_section.start) + 1),
        );
    }
    iter_elements_markup(sheets_section?.inner ?? xml, 'sheet', (open_tag) => {
        const name = get_attr(open_tag, 'name');
        // OOXML sheetId is stable for a worksheet within this workbook, including
        // rename and reorder, but is workbook-local. The edit session therefore
        // assumes continuity of the file at this path; a wholesale replacement by
        // an unrelated workbook that reuses the same sheetId has no persistent OOXML
        // workbook namespace available to distinguish it safely.
        const worksheetId = get_attr(open_tag, 'sheetId') ?? undefined;
        const rId = sheet_relationship_id(open_tag, sheets_bindings);
        if (name) {
            sheets.push({ name, rId, worksheetId });
            // Here rather than after the scan, so reader and writer both stop at the limit.
            assert_safe_sheet_count(sheets.length);
        }
    });

    // A malformed workbook can reuse sheetId. Such an ID cannot identify either
    // worksheet, so remove it from every colliding entry and let the established
    // name fallback keep their edit stores and durable slots distinct.
    const worksheet_id_counts = new Map<string, number>();
    for (const { worksheetId } of sheets) {
        if (worksheetId === undefined) continue;
        worksheet_id_counts.set(
            worksheetId,
            (worksheet_id_counts.get(worksheetId) ?? 0) + 1,
        );
    }
    for (const sheet of sheets) {
        if (
            sheet.worksheetId !== undefined
            && (worksheet_id_counts.get(sheet.worksheetId) ?? 0) > 1
        ) delete sheet.worksheetId;
    }
    // sheetId alone is not an identity: Excel keeps it through reorder and
    // rename, but openpyxl and pandas rewrite it as position + 1 on every save,
    // so after their reorder, insert or delete it names a different worksheet.
    // Identity is the sheetId and the name together. A rename therefore reads as
    // a new worksheet, which parks its draft; following the bare ID put drafts
    // on another worksheet. JSON keeps the two file-supplied parts unambiguous.
    for (const sheet of sheets) {
        if (sheet.worksheetId !== undefined) {
            sheet.worksheetId = worksheet_identity_key(sheet.worksheetId, sheet.name);
        }
    }

    // Detect 1904 date system
    let datemode: DateMode = 0;
    iter_elements_markup(xml, 'workbookPr', (open_tag) => {
        const d1904 = get_attr(open_tag, 'date1904');
        if (d1904 === '1' || d1904 === 'true') datemode = 1;
    });

    return { sheets, datemode };
}

const OFFICE_RELATIONSHIPS_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const STRICT_OFFICE_RELATIONSHIPS_NS = 'http://purl.oclc.org/ooxml/officeDocument/relationships';

/** Start of the document element, skipping the prolog, comments and PIs. */
function first_element_start(xml: string): number {
    const ranges = text_ignorable_ranges(xml, 0, xml.length);
    let pos = 0;
    while (true) {
        const at = xml.indexOf('<', pos);
        if (at === -1) return -1;
        const skip_to = text_ignorable_end(ranges, at);
        if (skip_to !== undefined) { pos = skip_to; continue; }
        if (xml[at + 1] === '!' || xml[at + 1] === '/') { pos = at + 1; continue; }
        return at;
    }
}

function add_namespace_bindings(bindings: Map<string, string>, open_tag: string): void {
    for (const attr of opening_attributes(open_tag)) {
        if (attr.name === 'xmlns') bindings.set('', attr.value);
        else if (attr.name.startsWith('xmlns:')) bindings.set(attr.name.slice(6), attr.value);
    }
}

/**
 * A `<sheet>`'s relationship id, found by the namespace its prefix is bound
 * to. Reading the literal `r:id` sent an edit to another sheet when `r` was
 * rebound to some other namespace and the real id sat under a second prefix.
 * A file that uses `r:` without declaring it at all is read the old way.
 */
function sheet_relationship_id(open_tag: string, inherited: ReadonlyMap<string, string>): string {
    // The sheet's own declarations over the inherited scope, without copying it:
    // a copy per sheet cost sheets x root declarations.
    const own = new Map<string, string>();
    add_namespace_bindings(own, open_tag);
    const bindings = { get: (prefix: string) => own.has(prefix) ? own.get(prefix) : inherited.get(prefix) };
    const id = namespaced_relationship_id(open_tag, bindings);
    if (id !== null) return id;
    const r = bindings.get('r');
    if (r === undefined) return get_attr(open_tag, 'r:id') ?? get_attr(open_tag, 'r:Id') ?? '';
    if (r === OFFICE_RELATIONSHIPS_NS || r === STRICT_OFFICE_RELATIONSHIPS_NS) {
        return get_attr(open_tag, 'r:Id') ?? '';
    }
    return '';
}

// --- Worksheet Parsing ---

/** An A1 cell ref, letters in either case, as Excel reads `a1:c100`. */
export function parse_cell_ref(ref: string): { row: number; col: number } | null {
    const match = ref.match(/^([A-Za-z]+)(\d+)$/);
    if (!match) return null;
    return {
        col: col_letter_to_index(match[1].toUpperCase()),
        row: parseInt(match[2], 10) - 1,
    };
}

/** Optional probe used by tests to prove a missing close tag is searched for once. */
export interface WorksheetElementScanDiagnostics {
    close_searches: number;
}

export function iter_worksheet_elements(
    xml: Uint8Array,
    tag: string,
    callback: (tag_start: number, tag_end: number, inner_start: number, inner_end: number) => void,
    diagnostics?: WorksheetElementScanDiagnostics,
): void {
    const open = `<${tag}`;
    let pos = 0;
    // As in `iter_elements`: a close tag missing after one point is missing
    // after every later one, so remembering that keeps a part full of unclosed
    // elements from rescanning to its end for each — quadratic in its size.
    let closes_exhausted = false;
    while (true) {
        const start = index_of_bytes(xml, open, pos);
        if (start === -1) return;
        if (!is_tag_boundary(xml[start + open.length])) { pos = start + 1; continue; }
        const tag_end = find_tag_end(xml, start);
        if (tag_end === -1) return;
        if (is_self_closing(xml, start, tag_end)) {
            callback(start, tag_end + 1, tag_end + 1, tag_end + 1);
            pos = tag_end + 1;
            continue;
        }
        const close = `</${tag}>`;
        if (closes_exhausted) { pos = tag_end + 1; continue; }
        if (diagnostics) diagnostics.close_searches += 1;
        const close_pos = index_of_bytes(xml, close, tag_end);
        if (close_pos === -1) { closes_exhausted = true; pos = tag_end + 1; continue; }
        callback(start, tag_end + 1, tag_end + 1, close_pos);
        pos = close_pos + close.length;
    }
}

/** The same first-literal-element rule as `get_text`, but over worksheet bytes. */
function get_worksheet_text(xml: Uint8Array, tag: string): Uint8Array | null {
    let result: Uint8Array | null = null;
    iter_worksheet_elements(xml, tag, (_start, _end, inner_start, inner_end) => {
        if (result === null) result = xml.subarray(inner_start, inner_end);
    });
    return result;
}

function parse_dimension(xml: Uint8Array): { row_count: number; col_count: number } | null {
    let result: { row_count: number; col_count: number } | null = null;
    iter_worksheet_elements(xml, 'dimension', (tag_start, tag_end) => {
        const ref = get_tag_attr(xml, tag_start, tag_end, 'ref');
        if (!ref) return;
        const parts = ref.split(':');
        if (parts.length === 1) {
            // Single cell ref like "A1" — could be empty sheet
            if (!parse_cell_ref(parts[0])) return;
            result = { row_count: 0, col_count: 0 };
            return;
        }
        const start = parse_cell_ref(parts[0]);
        const end = parse_cell_ref(parts[1]);
        if (!start || !end) return;
        result = { row_count: end.row + 1, col_count: end.col + 1 };
    });
    return result;
}

/**
 * The packed cells of one parsed worksheet.
 * Extends the shared {@link PackedSheet} shape (table / merged_cells / dims) with
 * the per-sheet normalized merge ranges. The null/blank resolution rule, the
 * fill seam and the hasFormatting computation all live in `./data-source/cell-fill`.
 */
interface WorksheetWorking extends PackedSheet {
    table: XlsxCellTable;
    merges: MergeRange[];
    formula_dependencies: number[];
    /** Records read through 3D references; see `optionalFormulaDependencies`. */
    three_d_formula_dependencies: number[];
    formula_cache: FormulaCacheDependencies;
    structured_formula_names: string[];
    structured_formula_references: number[];
    formula_cells: number[];
    pending_formula_cells: number[];
}

/** Optional probe used by tests to prove ordinary numeric values avoid decoding. */
export interface Utf8NumberParseDiagnostics {
    fallback_count: number;
}

/**
 * Parse the ordinary finite decimal spelling directly from UTF-8 bytes. Values
 * outside the deliberately narrow fast grammar decode only their own `<v>` text
 * and defer to `Number()`, preserving its accepted spellings and whitespace.
 */
export function parse_finite_number_utf8(
    value: Uint8Array,
    diagnostics?: Utf8NumberParseDiagnostics,
    from = 0,
    to = value.length,
): number | null {
    let start = from;
    let end = to;
    const ascii_space = (code: number): boolean => (
        code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d
    );
    while (start < end && ascii_space(value[start])) start++;
    while (end > start && ascii_space(value[end - 1])) end--;
    if (start === end) return null;

    let i = start;
    let negative = false;
    if (value[i] === 0x2b || value[i] === 0x2d) {
        negative = value[i] === 0x2d;
        i++;
    }
    let coefficient = 0;
    let significant_digits = 0;
    let saw_digit = false;
    let saw_nonzero = false;
    let fractional_digits = 0;
    while (i < end && value[i] >= 0x30 && value[i] <= 0x39) {
        const digit = value[i] - 0x30;
        saw_digit = true;
        if (digit !== 0 || saw_nonzero) {
            saw_nonzero = true;
            significant_digits++;
            if (significant_digits <= 15) coefficient = coefficient * 10 + digit;
        }
        i++;
    }
    if (i < end && value[i] === 0x2e) {
        i++;
        while (i < end && value[i] >= 0x30 && value[i] <= 0x39) {
            const digit = value[i] - 0x30;
            saw_digit = true;
            fractional_digits++;
            if (digit !== 0 || saw_nonzero) {
                saw_nonzero = true;
                significant_digits++;
                if (significant_digits <= 15) coefficient = coefficient * 10 + digit;
            }
            i++;
        }
    }
    let exponent = 0;
    if (i < end && (value[i] === 0x65 || value[i] === 0x45)) {
        i++;
        let exponent_negative = false;
        if (value[i] === 0x2b || value[i] === 0x2d) {
            exponent_negative = value[i] === 0x2d;
            i++;
        }
        const exponent_start = i;
        while (i < end && value[i] >= 0x30 && value[i] <= 0x39) {
            exponent = Math.min(10_000, exponent * 10 + value[i] - 0x30);
            i++;
        }
        if (i === exponent_start) return number_fallback(value.subarray(from, to), diagnostics);
        if (exponent_negative) exponent = -exponent;
    }
    const scale = exponent - fractional_digits;
    // The classic exact-operation fast path: at most 15 significant digits and
    // a decimal scale within the powers Number can apply without a second-rounding
    // disagreement with decimal-to-binary conversion. Wider values use Number().
    if (!saw_digit || i !== end || significant_digits > 15 || scale < -22 || scale > 22) {
        return number_fallback(value.subarray(from, to), diagnostics);
    }
    if (!saw_nonzero) return negative ? -0 : 0;
    const parsed = scale < 0 ? coefficient / (10 ** -scale) : coefficient * (10 ** scale);
    if (!Number.isFinite(parsed)) return null;
    return negative ? -parsed : parsed;
}

function number_fallback(
    value: Uint8Array,
    diagnostics: Utf8NumberParseDiagnostics | undefined,
): number | null {
    if (diagnostics) diagnostics.fallback_count++;
    const text = utf8_text(value);
    const parsed = Number(text);
    return text.trim() === '' || !Number.isFinite(parsed) ? null : parsed;
}

/** Columns a cell reference can name, so `row * span + column` is one cell's number. */
const SHEET_COLUMN_SPAN = 16_384;
/** The shortest markup a cell with a value takes: `<c r="A1"><v>1</v></c>`. */
const MIN_CELL_MARKUP_BYTES = 23;

function parse_worksheet_core(
    xml: Uint8Array,
    sst: ParsedXlsxString[],
    xfs: XfEntry[],
    fonts: FontEntry[],
    format_map: Map<number, string>,
    datemode: DateMode,
    budget: WorkbookBudget,
    sheet_rels: Map<string, OoxmlRelationship>,
    sheet_index: number,
    sheet_names: readonly string[],
    tables: TableDependencies, groups: GroupContext, names?: DefinedNameCollector, layout?: LayoutFormulaGraph,
): WorksheetWorking {
    // The dimension only widens the sheet (trailing blank rows and columns stay
    // visible). One past the sheet caps is ignored rather than refused: Excel
    // opens such files, and the cells present still decide the extent, so a
    // cell past the caps is refused below.
    const declared_dim = parse_dimension(xml);
    const dim = declared_dim
        && Number.isSafeInteger(declared_dim.row_count)
        && Number.isSafeInteger(declared_dim.col_count)
        && declared_dim.row_count <= MAX_SHEET_ROWS
        && declared_dim.col_count <= MAX_SHEET_COLUMNS
        ? declared_dim
        : null;

    // Parse merge cells
    const merges: MergeRange[] = [];
    const merge_cells_bytes = get_worksheet_text(xml, 'mergeCells');
    if (merge_cells_bytes && merge_cells_bytes.length > 0) {
        const merge_cells_section = utf8_text(merge_cells_bytes);
        // Counted as enumerated, readable or not, as the writer counts them:
        // duplicates of one ref each allocated a range before any cap check.
        let merge_tags = 0;
        iter_elements(merge_cells_section, 'mergeCell', (open_tag) => {
            if (++merge_tags > MAX_SHEET_MERGES) {
                throw new Error(too_many_children_message('mergeCell', MAX_SHEET_MERGES));
            }
            const ref = get_attr(open_tag, 'ref');
            if (!ref) return;
            const range = parse_merge_range(ref);
            if (range) merges.push(range);
        });
    }

    // Parse cells
    const sheet_data = worksheet_sheet_data_element(xml);
    // The declared extent says how many cells to make room for, unless the
    // cell markup present is too short to hold that many.
    const cells = new XlsxCellTable(
        { sst, xfs, fonts, format_map, datemode },
        Math.min(
            dim ? dim.row_count * dim.col_count : 1 << 16,
            sheet_data ? (sheet_data.inner_end - sheet_data.inner_start) / MIN_CELL_MARKUP_BYTES : 0,
        ),
    );
    /** Data table cells, as `row * SHEET_COLUMN_SPAN + column`. */
    const opaque_formula_cells = new Set<number>();
    const formula_dependencies: number[] = [];
    const three_d_formula_dependencies: number[] = [];
    const formula_cache: FormulaCacheDependencies = { onEdit: [], outputs: [] };
    tables.register(sheet_index, xml, formula_cache);
    const structured_formula_names: string[] = [];
    const structured_formula_name_indices = new Map<string, number>();
    const packed_structured_formula_references: number[] = [];
    const formula_cells: number[] = [];
    const pending_formula_cells: number[] = [];
    let max_row = 0;
    let max_col = 0;

    if (sheet_data) {
        const shared_formulas = new Map<
            string,
            { readonly row: number; readonly col: number; readonly text: string }
        >();
        let shared_master_count = 0;
        const shared_follower_counts = new Map<string, number>();
        // Followers contain no formula text, so collect their masters before the
        // normal cell pass. Avoid doubling the cell scan for worksheets without a
        // live shared formula; large sheets commonly contain the word "shared" in
        // cell text, comments, or extension metadata.
        let has_shared_formula = false;
        const has_shared_value = index_of_bytes(
            xml,
            '"shared"',
            sheet_data.inner_start,
            sheet_data.inner_end,
        ) !== -1 || index_of_bytes(
            xml,
            "'shared'",
            sheet_data.inner_start,
            sheet_data.inner_end,
        ) !== -1;
        // A consistently prefixed worksheet spells this `<x:f>`. The row/cell
        // scanner below already resolves those elements by local name, so the
        // cheap string gate is enough to decide whether to run the master pass.
        if (has_shared_value) has_shared_formula = true;
        const read_formula = cell_formula_reader(xml, sheet_data);
        if (has_shared_formula) {
            scan_rows(xml, sheet_data.inner_start, sheet_data.inner_end, {
                on_cell: (row, col, cell_span, owner) => {
                    const formula = read_formula(cell_span, owner)?.formula;
                    if (!formula) return;
                    const type = get_tag_attr(xml, formula.start, formula.inner_start, 't');
                    const reference = get_tag_attr(xml, formula.start, formula.inner_start, 'ref');
                    const shared_index = get_tag_attr(xml, formula.start, formula.inner_start, 'si');
                    if (type === 'shared' && reference === null && shared_index !== null) {
                        shared_follower_counts.set(
                            shared_index,
                            (shared_follower_counts.get(shared_index) ?? 0) + 1,
                        );
                        return;
                    }
                    if (type !== 'shared' || reference === null || shared_index === null) return;
                    if (formula.inner_end > formula.inner_start) shared_master_count += 1;
                    if (shared_master_count > MAX_WORKBOOK_FORMULAS) {
                        throw new Error(
                            'Workbook has too many formulas to calculate safely '
                            + `(max ${MAX_WORKBOOK_FORMULAS.toLocaleString()})`,
                        );
                    }
                    assert_safe_xlsx_formula_xml_bytes(
                        formula.inner_end - formula.inner_start,
                    );
                    const text = xml_character_data(xml, formula.inner_start, formula.inner_end);
                    if (text !== '') {
                        assert_safe_xlsx_formula_text(text);
                        shared_formulas.set(shared_index, { row, col, text });
                    }
                },
            });
            // Every follower translates its master's text, so charge the
            // product before the cell pass below does any of that work.
            let expansion = 0;
            for (const [shared_index, followers] of shared_follower_counts) {
                const master = shared_formulas.get(shared_index);
                if (master) expansion += master.text.length * followers;
            }
            charge_shared_formula_expansion(budget, expansion);
        }
        // Where each row element that holds a cell begins, ascending.
        const filled_owners: number[] = [];
        const physical_rows = scan_rows(xml, sheet_data.inner_start, sheet_data.inner_end, {
            on_cell: (row, col, cell_span, owner) => {
                if (filled_owners[filled_owners.length - 1] !== owner.inner_start) {
                    filled_owners.push(owner.inner_start);
                }
                if (row + 1 > max_row) max_row = row + 1;
                if (col + 1 > max_col) max_col = col + 1;

                const t = get_tag_attr(xml, cell_span.start, cell_span.inner_start, 't');
                const s = get_tag_attr(xml, cell_span.start, cell_span.inner_start, 's');
                const xf_index = s ? parseInt(s, 10) : 0;
                const slot = cells.style_slot(xf_index);

                let raw: string | number | boolean | null = null;
                /** The number a numeric cell stores, read once. */
                let num: number | null = null;
                let formatted = '';
                let rawType: CellData['rawType'];
                let richText: RichText | undefined;
                let effective_formula: string | undefined;
                let translated_master: string | undefined;
                let shared_text: string | undefined;
                let data_table_inputs: string[] = [];
                let formula_is_data_table = false;
                let formula_result_pending = false;
                // How the cell is packed when it is no more than a value and a style.
                let packed_kind = XLSX_CELL_BLANK;
                let packed_value = 0;
                let whole_cell = false;

                const found = read_formula(cell_span, owner);
                const formula = found?.formula;
                const value = found ? (formula ? found.cache : found.value)
                    : find_first_element(xml, 'v', cell_span.inner_start, cell_span.inner_end) ?? undefined;
                const v_start = value ? value.inner_start : 0;
                const v_end = value ? value.inner_end : 0;
                const type = formula ? get_tag_attr(xml, formula.start, formula.inner_start, 't') : null;
                const cached = group_cache_value(xml, value, t, type === 'array');
                if (formula) {
                    const reference = get_tag_attr(xml, formula.start, formula.inner_start, 'ref');
                    assert_safe_xlsx_formula_xml_bytes(
                        formula.inner_end - formula.inner_start,
                    );
                    const text = xml_character_data(xml, formula.inner_start, formula.inner_end);
                    if (type === 'shared' && reference === null) {
                        const shared_index = get_tag_attr(
                            xml,
                            formula.start,
                            formula.inner_start,
                            'si',
                        );
                        const master = shared_index === null
                            ? undefined
                            : shared_formulas.get(shared_index);
                        if (master) {
                            translated_master = master.text;
                            effective_formula = '=' + translate_a1_formula(
                                master.text,
                                row - master.row,
                                col - master.col,
                            );
                        }
                    } else if (text !== '') {
                        effective_formula = `=${text}`;
                    }
                    if (!names && effective_formula) layout?.formula(sheet_index, effective_formula);
                    if (type === 'shared') shared_text = translated_master ?? text;
                    collect_group(formula_cache, sheet_index, row, col, type, reference, effective_formula ?? '',
                        get_tag_attr(xml, cell_span.start, cell_span.inner_start, 'cm'),
                        t, cached,
                        key => get_tag_attr(xml, formula.start, formula.inner_start, key), groups);
                    if (type === 'dataTable') {
                        formula_is_data_table = true;
                        opaque_formula_cells.add(row * SHEET_COLUMN_SPAN + col);
                        data_table_inputs = ['r1', 'r2'].flatMap((attribute) => {
                            const input = get_tag_attr(
                                xml,
                                formula.start,
                                formula.inner_start,
                                attribute,
                            );
                            return input === null ? [] : [`=${input}`];
                        });
                    }
                }

                if (t === 's') {
                    // Shared string (already decoded during SST parsing)
                    const idx = value ? parseInt(utf8_text(xml, v_start, v_end), 10) : -1;
                    if (idx >= 0 && idx < sst.length) {
                        const entry = sst[idx];
                        raw = typeof entry === 'string' ? entry : entry.text;
                        packed_kind = XLSX_CELL_SHARED;
                        packed_value = idx;
                        if (effective_formula !== undefined) {
                            richText = cells.shared_rich(idx, cells.font(slot));
                        }
                    }
                    formatted = raw !== null ? String(raw) : '';
                } else if (t === 'b') {
                    // Boolean
                    if (
                        v_end - v_start === 1
                        && (xml[v_start] === 0x30 || xml[v_start] === 0x31)
                    ) {
                        raw = xml[v_start] === 0x31;
                        packed_kind = XLSX_CELL_BOOLEAN;
                        packed_value = raw ? 1 : 0;
                        formatted = raw ? 'TRUE' : 'FALSE';
                    }
                } else if (t === 'e') {
                    // Error
                    whole_cell = true;
                    raw = cached ?? null;
                    formatted = raw !== null ? String(raw) : '';
                    rawType = 'error';
                } else if (t === 'str') {
                    // Inline formula string result: an ST_Xstring, escaped
                    // as shared and inline string text is.
                    raw = value ? decode_xstring(decode_xml(utf8_text(xml, v_start, v_end))) : null;
                    formatted = raw !== null ? String(raw) : '';
                } else if (t === 'inlineStr') {
                    // Inline string — same rich-run parsing as shared strings.
                    // Note the legacy plain path returned null for an <is> with
                    // no <t>; parse_xlsx_string_item returns '' there, and an
                    // empty string densifies identically to a blank cell.
                    const is_elem = element_content(
                        xml,
                        'is',
                        cell_span.inner_start,
                        cell_span.inner_end,
                    );
                    if (is_elem && is_elem.length > 0) {
                        const parsed = parse_xlsx_string_item(utf8_text(is_elem));
                        if (typeof parsed === 'string') {
                            raw = parsed;
                        } else {
                            raw = parsed.text;
                            richText = resolve_rich_text_runs(parsed, font_to_style(cells.font(slot)));
                        }
                    }
                    formatted = raw !== null ? String(raw) : '';
                } else if (t === 'd') {
                    // ISO 8601 date cell
                    whole_cell = true;
                    if (v_end > v_start) {
                        const text = utf8_text(xml, v_start, v_end);
                        raw = text;
                        formatted = text;
                        rawType = 'date';
                    }
                } else {
                    // Numeric (default) — includes dates, formulas with numeric results
                    num = value ? parse_finite_number_utf8(xml, undefined, v_start, v_end) : null;
                    if (num !== null) {
                        packed_kind = XLSX_CELL_NUMBER;
                        packed_value = num;
                        // Formatted when its row is stored, unless it is a
                        // formula's cell, which is held whole.
                        raw = num;
                        if (effective_formula !== undefined) {
                            ({ raw, formatted, rawType } = cells.numeric_cell(num, slot));
                        }
                    }
                }

                if (effective_formula !== undefined && raw === null) {
                    raw = effective_formula;
                    formatted = UNKNOWN_XLSX_FORMULA_RESULT;
                    rawType = 'string';
                    formula_result_pending = true;
                }
                if (effective_formula !== undefined || formula_is_data_table) {
                    assert_safe_formula_cells(budget, 1);
                    for (const formula_text of [
                        ...(effective_formula === undefined ? [] : [effective_formula]),
                        ...data_table_inputs,
                    ]) {
                        if (translated_master !== undefined) assert_safe_shared_translation(formula_text, translated_master);
                        else assert_safe_xlsx_formula_text(formula_text);
                        collect_formula_dependencies(
                            budget, formula_text, row, col, sheet_index, sheet_names,
                            formula_dependencies, three_d_formula_dependencies, formula_cache, names, shared_text, tables,
                        );
                        for (const reference of structured_formula_references(formula_text)) {
                            const source_sheet_index = reference.sheetName === undefined
                                ? sheet_index
                                : find_sheet_index(sheet_names, reference.sheetName);
                            if (source_sheet_index < 0) continue;
                            let name_index = structured_formula_name_indices.get(
                                reference.columnName,
                            );
                            if (name_index === undefined) {
                                name_index = structured_formula_names.length;
                                structured_formula_names.push(reference.columnName);
                                structured_formula_name_indices.set(reference.columnName, name_index);
                            }
                            assert_safe_formula_references(budget, 1);
                            budget.structured_references += 1;
                            if (!reference.intersection) {
                                assert_safe_formula_ranges(budget, 1);
                                budget.structured_ranges += 1;
                            }
                            packed_structured_formula_references.push(
                                row,
                                col,
                                source_sheet_index,
                                reference.intersection ? 1 : 0,
                                name_index,
                            );
                        }
                    }
                }
                if (cells.length >= MAX_WORKBOOK_CELLS) {
                    // Bounds the packed cells during the scan so a single
                    // pathological sheet can't exhaust memory before the
                    // cumulative budget is enforced below. A lone sheet can
                    // never legitimately exceed the whole-workbook cell cap;
                    // the real budget is assert_safe_sheet_shape() below.
                    throw new Error(
                        `Spreadsheet has too many cells to open safely (max ${MAX_WORKBOOK_CELLS.toLocaleString()})`
                    );
                }
                if (effective_formula === undefined && !whole_cell && !richText) {
                    if (typeof raw === 'string' && packed_kind === XLSX_CELL_BLANK) {
                        cells.add_text(row, col, slot, raw);
                    } else {
                        cells.add(row, col, packed_kind, slot, packed_value);
                    }
                    return;
                }
                const number_format = cells.number_format(slot);
                // Built without spreads: this runs once per formula of a sheet.
                const style = cells.font(slot);
                const cell: CellData = {
                    raw,
                    formatted,
                    rawType,
                    bold: style.bold,
                    italic: style.italic,
                };
                if (effective_formula !== undefined) cell.formula = effective_formula;
                if (formula_result_pending) cell.formulaResultPending = true;
                if (style.underline) cell.underline = true;
                if (style.strikethrough) cell.strikethrough = true;
                if (rawType === 'date' && value) {
                    const date_number = num
                        ?? parse_finite_number_utf8(xml, undefined, v_start, v_end)
                        ?? (typeof raw === 'string' ? iso_to_serial(raw, datemode) : null);
                    if (date_number !== null) cell.numericRaw = date_number;
                }
                if (formula_result_pending) pending_formula_cells.push(row, col);
                if (number_format) cell.numberFormat = number_format;
                if (t === 'd') cell.xlsxIsoDate = true;
                if (richText) cell.richText = richText;
                cells.add_object(row, col, slot, cell);
            },
        });
        // Numbered empty rows are structural worksheet rows. They have no cell
        // callback, but an appended blank row must survive reload and continue
        // to define the physical tail of a non-zero-width worksheet.
        const holds_cell = (owner: { readonly inner_start: number }): boolean => {
            let low = 0;
            let high = filled_owners.length;
            while (low < high) {
                const middle = (low + high) >>> 1;
                if (filled_owners[middle] < owner.inner_start) low = middle + 1;
                else high = middle;
            }
            return filled_owners[low] === owner.inner_start;
        };
        for (const [row, owners] of physical_rows) {
            if (row + 1 > max_row && !owners.every(holds_cell)) max_row = row + 1;
        }
    }

    // Keep ranges sparse for cut replay. Only a one-cell link (`B4`, or
    // `B4:B4`) synthesizes a blank cell when it has no data entry.
    const hyperlinkRanges: WorksheetHyperlinkRange[] = [];
    // Markup-aware on both levels: a `<hyperlink>` inside a comment or CDATA
    // is not a link the sheet declares, and neither is a whole `<hyperlinks>`
    // section that is itself commented out. Attaching one would show the user
    // a link Excel does not — and, worse, disagree with the writer, which
    // locates the live section the same way. The section is small, unlike the
    // `<sheetData>` bodies iter_elements usually walks, so this is free here.
    const links: { scanned: ReturnType<typeof scan_worksheet_hyperlinks>[number]; cell_ref: ReturnType<typeof parse_cell_ref> }[] = [];
    // The record of each cell a link may name, found in one pass over the cells.
    const linked_rows = new Map<number, Map<number, number>>();
    for (const scanned of scan_worksheet_hyperlinks(xml)) {
        const cell_ref = parse_cell_ref(scanned.ref);
        links.push({ scanned, cell_ref });
        const range = cell_ref ? null : parse_link_ref(scanned.ref);
        const row = cell_ref?.row ?? range?.firstRow;
        if (row !== undefined && !linked_rows.has(row)) linked_rows.set(row, new Map());
    }
    if (linked_rows.size > 0) {
        let seen_row = -1;
        let records: Map<number, number> | undefined;
        for (let at = 0; at < cells.length; at++) {
            const row = cells.row(at);
            if (row !== seen_row) {
                seen_row = row;
                records = linked_rows.get(row);
            }
            // A cell written twice is the later record's.
            records?.set(cells.col(at), at);
        }
    }
    for (const { scanned: scanned_link, cell_ref } of links) {
            const ref = scanned_link.ref;
            const range = cell_ref ? null : parse_link_ref(ref);
            const hyperlink = scanned_link_target(scanned_link, sheet_rels);
            if (hyperlink === null) continue;
            // Range links before this one in XML order: a later range over the
            // same cell takes precedence (see cut-links.ts).
            const range_offset = hyperlinkRanges.length;
            let target = cell_ref;
            if (!cell_ref) {
                if (!range) continue;
                hyperlinkRanges.push({ ...range, link: hyperlink });
                if (range.firstRow !== range.lastRow || range.firstColumn !== range.lastColumn) continue;
                // `B4:B4` is the one cell `B4` is, and holds its row the same
                // way: an append must start below it, not on top of it.
                if (range.firstRow + 1 > max_row) max_row = range.firstRow + 1;
                if (range.firstColumn + 1 > max_col) max_col = range.firstColumn + 1;
                // It is also the cell's link, and with no cell of its own,
                // its display is the cell's text, as they are for `B4`.
                target = { row: range.firstRow, col: range.firstColumn };
            }
            const { row, col } = target!;
            const records = linked_rows.get(row)!;
            const at = records.get(col);
            let cell = at === undefined ? undefined : cells.own_object(at);
            if (!cell) {
                // Same in-progress ceiling as the cell loop above — hyperlink
                // refs are attacker-controlled and must not bypass it.
                if (cells.length >= MAX_WORKBOOK_CELLS) {
                    throw new Error(
                        `Spreadsheet has too many cells to open safely (max ${MAX_WORKBOOK_CELLS.toLocaleString()})`
                    );
                }
                // The optional display attribute is the link's text when the
                // cell has no value of its own.
                const display = scanned_link.display;
                cell = display !== null && display !== ''
                    ? { raw: display, formatted: display, bold: false, italic: false }
                    : { raw: null, formatted: '', bold: false, italic: false };
                records.set(col, cells.length);
                cells.add_object(row, col, cells.style_slot(0), cell);
                if (row + 1 > max_row) max_row = row + 1;
                if (col + 1 > max_col) max_col = col + 1;
            }
            cell.hyperlink = hyperlink;
            if (range_offset) cell.hyperlinkRangeOffset = range_offset;
    }

    // A dimension alone does not create rows, but numbered blank `<row>` elements
    // do. Columns still follow the dimension when a cell-free sheet declares one.
    const has_physical_rows = cells.length > 0 || max_row > 0;
    let row_count = !has_physical_rows
        ? 0
        : dim && dim.row_count > 0 ? Math.max(dim.row_count, max_row) : max_row;
    let col_count = !has_physical_rows
        ? 0
        : dim && dim.col_count > 0 ? Math.max(dim.col_count, max_col) : max_col;
    // A dimension that would spend the rest of the workbook's cell budget is
    // treated like one past the caps: the cells present decide the extent.
    if (
        (row_count > max_row || col_count > max_col)
        && budget.total_cells + row_count * col_count > MAX_WORKBOOK_CELLS
    ) {
        row_count = max_row;
        col_count = max_col;
    }

    // Validate final shape (catches cells beyond the caps and merge count)
    assert_safe_sheet_shape(budget, row_count, col_count, merges.length);

    // Every formula's cell and every data table cell, in row-major order. Listed
    // once the shape is known to hold every cell.
    const sorted_formula_cells = new Set<number>(opaque_formula_cells);
    if (cells.holds_formulas) {
        visit_live_records(cells, row_count, col_count, (at, row, col) => {
            if (cells.has_formula(at)) sorted_formula_cells.add(row * SHEET_COLUMN_SPAN + col);
        });
    }
    for (const number of Float64Array.from(sorted_formula_cells).sort()) {
        formula_cells.push(Math.floor(number / SHEET_COLUMN_SPAN), number % SHEET_COLUMN_SPAN);
    }

    // Clamp merges to the validated bounds. They stay ranges: covered cells
    // are answered by a range lookup, never expanded one by one.
    const normalized_merges: MergeRange[] = [];
    // Some generators write a `<mergeCell>` twice. An exact duplicate covers
    // nothing new, so it is dropped here, before the overlap check, and the
    // grid's index and the writer's follower check (which tolerates repeats)
    // see the same coverage. Ranges that overlap only in part still refuse.
    const seen_merges = new Set<string>();
    for (const m of merges) {
        const key = `${m.startRow}:${m.startCol}:${m.endRow}:${m.endCol}`;
        if (seen_merges.has(key)) continue;
        seen_merges.add(key);
        if (m.startRow >= row_count || m.startCol >= col_count) continue;
        if (m.startRow > m.endRow || m.startCol > m.endCol) continue;
        if (m.endRow < 0 || m.endCol < 0) continue;

        const sr = Math.max(0, m.startRow);
        const er = Math.min(row_count - 1, m.endRow);
        const sc = Math.max(0, m.startCol);
        const ec = Math.min(col_count - 1, m.endCol);
        if (sr > er || sc > ec) continue;

        normalized_merges.push({ startRow: sr, startCol: sc, endRow: er, endCol: ec });
    }
    assert_safe_merge_ranges(budget, normalized_merges);
    const merged_cells = new MergeIndex(normalized_merges);

    return {
        table: cells,
        merged_cells,
        merges: normalized_merges,
        hyperlinkRanges,
        formula_dependencies,
        three_d_formula_dependencies,
        formula_cache,
        structured_formula_names,
        structured_formula_references: packed_structured_formula_references,
        formula_cells,
        pending_formula_cells,
        row_count,
        col_count,
    };
}

// --- Merge Range / Column Helpers ---

function parse_merge_range(range_str: string): MergeRange | null {
    // Cell references are case-insensitive; the writer reads `a1:b1` as a
    // merge, so the grid must too or it shows a follower the save refuses.
    const match = range_str.match(/^([A-Za-z]+)(\d+):([A-Za-z]+)(\d+)$/);
    if (!match) return null;

    return {
        startCol: col_letter_to_index(match[1].toUpperCase()),
        startRow: parseInt(match[2], 10) - 1,
        endCol: col_letter_to_index(match[3].toUpperCase()),
        endRow: parseInt(match[4], 10) - 1,
    };
}

function col_letter_to_index(letters: string): number {
    let index = 0;
    for (let i = 0; i < letters.length; i++) {
        index = index * 26 + (letters.charCodeAt(i) - 64);
    }
    return index - 1;
}

// --- Public API ---

/**
 * The parsed .xlsx container plus the global tables every worksheet needs:
 * sheet entries (name + relationship id), the rels map, shared strings, styles
 * (fonts/xfs/format_map), date system and a fresh per-workbook cell budget.
 * Shared by the densifying `parse_xlsx` and the streaming `parse_xlsx_streaming`
 * so the container validation and global-table reads are byte-identical across
 * both paths (mirrors `open_workbook` on the .xls side).
 */
interface OpenedXlsxWorkbook {
    layout?: LayoutFormulaGraph;
    tables: TableDependencies;
    groups: GroupContext;
    names?: DefinedNameCollector;
    zip: ZipPackage;
    present_entries: ResolvedWorksheet[];
    sst: ParsedXlsxString[];
    fonts: FontEntry[];
    xfs: XfEntry[];
    format_map: Map<number, string>;
    datemode: DateMode;
    budget: WorkbookBudget;
}

function open_xlsx_workbook(buffer: Uint8Array | ZipPackage): OpenedXlsxWorkbook {
    let zip: ZipPackage;
    try {
        zip = buffer instanceof ZipPackage ? buffer : ZipPackage.open(buffer);
    } catch {
        throw new Error('Not a valid .xlsx file');
    }

    // Parse workbook structure
    const workbook_bytes = get_entry_bytes(zip, '/xl/workbook.xml');
    if (!workbook_bytes?.length) throw new Error('No workbook data found in .xlsx file');
    const workbook_xml = utf8_text(workbook_bytes);

    const { sheets: sheet_entries, datemode } = parse_workbook_xml(workbook_xml);
    assert_safe_sheet_count(sheet_entries.length);

    const present_entries = resolve_worksheet_parts(zip, sheet_entries);

    // Parse shared strings (may be absent for workbooks with no string cells)
    const sst_xml = get_entry_text(zip, '/xl/sharedStrings.xml');
    const sst = sst_xml
        ? parse_shared_strings(sst_xml, zip.compressed_size('/xl/sharedStrings.xml') ?? 0)
        : [];

    // Parse styles
    const styles_xml = get_entry_text(zip, '/xl/styles.xml');
    const { fonts, xfs, format_map } = styles_xml
        ? parse_styles(styles_xml)
        : { fonts: [], xfs: [], format_map: new Map<number, string>() };

    const budget = create_workbook_budget();

    const sheet_names = present_entries.map(s => s.entry.name);
    const layout = sheet_names.length > 1 || workbook_xml.includes('definedName')
        ? new LayoutFormulaGraph(sheet_names) : undefined;
    const names = workbook_xml.includes('definedName')
        ? defined_name_collector(workbook_bytes, sheet_entries.map(s => s.name), sheet_names, layout)
        : undefined;
    const groups = group_context(zip, workbook_bytes);
    const tables = new TableDependencies(zip, present_entries);
    return { zip, present_entries, sst, fonts, xfs, format_map, datemode, budget, names, groups, tables, layout };
}

/** Read and parse one worksheet's own `.rels` part (hyperlink targets live
 *  there). Absent part -> empty map, which is the common case. */
function worksheet_rels(
    zip: ZipPackage,
    sheet_path: string,
): Map<string, OoxmlRelationship> {
    const rels_xml = get_entry_text(zip, `/${rels_path_for_part(sheet_path)}`);
    return rels_xml ? parse_relationships(rels_xml) : new Map();
}

export async function parse_xlsx(buffer: Uint8Array): Promise<{ data: WorkbookData; warnings: string[] }> {
    const { zip, present_entries, sst, fonts, xfs, format_map, datemode, budget, names, groups, tables, layout } =
        open_xlsx_workbook(buffer);

    // Parse each worksheet
    const sheets: SheetData[] = [];
    const workings: WorksheetWorking[] = [];

    const sheet_names = present_entries.map(({ entry }) => entry.name);

    for (let sheet_index = 0; sheet_index < present_entries.length; sheet_index += 1) {
        const { entry, path: sheet_path } = present_entries[sheet_index];

        const ws_content = get_entry_bytes(zip, `/${sheet_path}`);
        if (!ws_content) {
            // Empty or missing sheet
            sheets.push({
                name: entry.name,
                worksheetId: entry.worksheetId,
                rows: [],
                merges: [],
                columnCount: 0,
                rowCount: 0,
            });
            continue;
        }

        const working = parse_worksheet_core(
            worksheet_scan_input(ws_content), sst, xfs, fonts, format_map, datemode, budget,
            worksheet_rels(zip, sheet_path), sheet_index, sheet_names, tables, groups, names, layout,
        );
        workings.push(working);

        sheets.push({
            name: entry.name,
            worksheetId: entry.worksheetId,
            rows: densify(packed_to_working(working)),
            merges: working.merges,
            columnCount: working.col_count,
            rowCount: working.row_count,
            ...(working.formula_dependencies.length
                ? { formulaDependencies: working.formula_dependencies }
                : {}),
            formulaCache: working.formula_cache,
            ...(working.three_d_formula_dependencies.length
                ? { optionalFormulaDependencies: working.three_d_formula_dependencies }
                : {}),
            ...(working.structured_formula_references.length ? {
                structuredFormulaReferences: {
                    names: working.structured_formula_names,
                    references: working.structured_formula_references,
                },
            } : {}),
            ...(working.formula_cells.length
                ? { formulaCells: working.formula_cells }
                : {}),
            ...(working.pending_formula_cells.length
                ? { pendingFormulaCells: working.pending_formula_cells }
                : {}),
        });
    }

    prune_optional_formula_dependencies(budget, workings.map(w => w.three_d_formula_dependencies),
        workings.map(w => w.formula_cache.onEdit));
    tables.finish();
    for (const sheet of sheets) finish_formula_cache(budget, sheet);
    if (sheets.length) {
        const first = sheets[0].formulaCache ??= { onEdit: [], outputs: [] };
        first.groupsCovered = true;
        if (layout) first.layout = layout.inputs;
        if (names) first.names = names.graph;
    }
    return { data: { sheets, hasFormatting: packed_has_formatting(workings) }, warnings: [] };
}

// The streaming and dense readers publish the same optional records.
function finish_formula_cache(budget: WorkbookBudget, sheet: SheetData | StreamingSheet): void {
    if (sheet.optionalFormulaDependencies?.length === 0) delete sheet.optionalFormulaDependencies;
    const cache = sheet.formulaCache;
    if (!cache) return;
    if (cache.ranges) {
        prune_optional_formula_dependencies(budget, [cache.ranges], [cache.onEdit]);
        if (!cache.ranges.length) delete cache.ranges;
    }
    if (!cache.onEdit.length && !cache.outputs.length && !cache.ranges && !cache.superseded
        && !cache.unknownOutput && !cache.dynamic && !cache.tables && !cache.tablesUnknown && !cache.tableOwners && !cache.groupInputs) delete sheet.formulaCache;
}

// --- Streaming API (direct-to-builder; no densified intermediate) ---

/**
 * Parse an .xlsx into per-sheet meta + a fill function, never materializing the
 * intermediate (CellData|null)[][]. Lets a consumer build its own columnar store
 * directly, eliminating the transient 2x representation peak (Task A7).
 */
export async function parse_xlsx_streaming(buffer: Uint8Array | ZipPackage): Promise<StreamingWorkbook> {
    const { zip, present_entries, sst, fonts, xfs, format_map, datemode, budget, names, groups, tables, layout } =
        open_xlsx_workbook(buffer);

    const sheets: StreamingSheet[] = [];
    // Computed per sheet rather than over a list of every sheet's working set,
    // so each sheet's cells and merges are released once its store is filled.
    let formatted_cell: FormattedCell | undefined;
    const three_d: number[][] = [];
    const on_edit: number[][] = [];

    const sheet_names = present_entries.map(({ entry }) => entry.name);

    for (let sheet_index = 0; sheet_index < present_entries.length; sheet_index += 1) {
        const { entry, path: sheet_path } = present_entries[sheet_index];

        const ws_content = get_entry_bytes(zip, `/${sheet_path}`);
        if (!ws_content) {
            sheets.push({
                name: entry.name,
                worksheetId: entry.worksheetId,
                rowCount: 0,
                columnCount: 0,
                merges: [],
                fill: () => {},
            });
            continue;
        }

        const working = parse_worksheet_core(
            worksheet_scan_input(ws_content), sst, xfs, fonts, format_map, datemode, budget,
            worksheet_rels(zip, sheet_path), sheet_index, sheet_names, tables, groups, names, layout,
        );
        // The working set holds packed values and decoded text, no view of the part.
        release_bytes(ws_content);
        if (formatted_cell === undefined) {
            const cell = first_formatted_cell(working);
            if (cell !== undefined) formatted_cell = { sheetIndex: sheet_index, ...cell };
        }
        three_d.push(working.three_d_formula_dependencies);
        on_edit.push(working.formula_cache.onEdit);
        const sheet = make_streaming_sheet(
            entry.name,
            working,
            working.merges,
            entry.worksheetId,
            working.formula_dependencies,
            working.structured_formula_references.length ? {
                names: working.structured_formula_names,
                references: working.structured_formula_references,
            } : undefined,
            working.formula_cells,
            working.pending_formula_cells,
            working.three_d_formula_dependencies,
        );
        sheet.formulaCache = working.formula_cache;
        sheets.push(sheet);
    }

    prune_optional_formula_dependencies(budget, three_d, on_edit);
    tables.finish();
    for (const sheet of sheets) finish_formula_cache(budget, sheet);
    if (sheets.length) {
        const first = sheets[0].formulaCache ??= { onEdit: [], outputs: [] };
        first.groupsCovered = true;
        if (layout) first.layout = layout.inputs;
        if (names) first.names = names.graph;
    }
    return {
        sheets,
        hasFormatting: formatted_cell !== undefined,
        ...(formatted_cell === undefined ? {} : { formattedCell: formatted_cell }),
        warnings: [],
    };
}

/**
 * Literal cells just written to a workbook, as a parse of the whole file reads
 * them, without reading the worksheets they are in: a literal's value and
 * style need only the workbook's own tables. `zip` is the written package,
 * and each `xml` an unprefixed `<c>` of its worksheet, holding no formula.
 */
export function parse_written_cells(
    zip: ZipPackage,
    worksheets: readonly {
        readonly path: string;
        readonly cells: readonly { readonly row: number; readonly col: number; readonly xml: string }[];
    }[],
): Pick<XlsxSavedSheetCells, 'extent' | 'cells'>[] {
    const workbook = get_entry_bytes(zip, '/xl/workbook.xml');
    if (workbook === null) throw new Error('No workbook data found in .xlsx file');
    const { datemode } = parse_workbook_xml(utf8_text(workbook));
    const styles_xml = get_entry_text(zip, '/xl/styles.xml');
    const { fonts, xfs, format_map } = styles_xml
        ? parse_styles(styles_xml)
        : { fonts: [], xfs: [], format_map: new Map<number, string>() };
    const sst = shared_strings_named_by(zip, worksheets.flatMap(({ cells }) => cells.map(({ xml }) => xml)));
    return worksheets.map(({ path, cells }) => {
        const xml = '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
            + cells.map((cell) => `<row r="${cell.row + 1}">${cell.xml}</row>`).join('')
            + '</sheetData></worksheet>';
        const { table } = parse_worksheet_core(
            worksheet_scan_input(Buffer.from(xml, 'utf8')), sst, xfs, fonts, format_map, datemode,
            create_workbook_budget(), new Map(), 0, [''], new TableDependencies(zip, []), group_context(zip, workbook),
        );
        const parsed: XlsxSavedCell[] = [];
        for (let at = 0; at < table.length; at++) {
            parsed.push({
                row: table.row(at), col: table.col(at),
                cell: render_cell(table.cell(at)), formatted: table.has_formatting(at),
            });
        }
        const written = get_entry_bytes(zip, path);
        const dimension = written === null ? null : parse_dimension(worksheet_scan_input(written));
        return {
            ...(dimension === null ? {} : { extent: { rows: dimension.row_count, columns: dimension.col_count } }),
            cells: parsed,
        };
    });
}

/** The shared string table with only the items `cells` name read; the rest are blank. Throws when a cell names its item in a way not read here. */
function shared_strings_named_by(zip: ZipPackage, cells: readonly string[]): ParsedXlsxString[] {
    const named = new Set<number>();
    for (const cell of cells) {
        if (!/^<c[^>]* t="s"/.test(cell)) continue;
        const index = /^<c[^>]*><v>\s*(\d{1,10})\s*</.exec(cell)?.[1];
        if (index === undefined) throw new Error('A shared string index was not read');
        named.add(Number(index));
    }
    const sst: ParsedXlsxString[] = [];
    const xml = named.size === 0 ? null : get_entry_text(zip, '/xl/sharedStrings.xml');
    if (xml !== null) iter_elements(xml, 'si', (_open, inner) => {
        sst.push(named.has(sst.length) ? parse_xlsx_string_item(inner) : '');
    });
    return sst;
}
