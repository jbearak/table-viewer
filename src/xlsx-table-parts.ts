import { child_namespace, is_spreadsheetml } from './ooxml-spreadsheetml';
import { namespace_declarations, get_attr as get_xml_attr, decode_xml, iter_elements_markup } from './ooxml-xml';
import {
    index_of_bytes, opening_tag_text, ignorable_ranges, indexOf_live, is_tag_boundary,
    direct_child_elements, find_first_element_by_local_name, type QualifiedElementSpan, utf8_text,
} from './ooxml-worksheet-scan';
import type { ZipPackage } from './zip-package';
import { parse_relationships, rels_path_for_part, resolve_target } from './ooxml-relationships';

const RELATIONSHIP_NAMESPACES: ReadonlySet<string> = new Set([
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
    'http://purl.oclc.org/ooxml/officeDocument/relationships',
]);
const TABLE_REF_RE = /^([A-Za-z]{1,3})(\d+):([A-Za-z]{1,3})(\d+)$/;

export function column_number(letters: string): number {
    let column = 0;
    for (const letter of letters.toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
    return column - 1;
}

const XML_SPACE = /[ \t\r\n]/;
const ATTRIBUTE_NAME_END = /[ \t\r\n=/>"'<]/;

/**
 * Every attribute of one opening tag, values XML-decoded, or null when the tag
 * is malformed. One pass over the tag: a pattern search restarted at each
 * character of an attribute name with no `=`, so 16k such characters cost
 * 124 ms.
 */
function tag_attributes(open: string): Array<{ readonly name: string; readonly value: string }> | null {
    const out: Array<{ name: string; value: string }> = [];
    let cursor = 1;
    while (cursor < open.length && !/[ \t\r\n/>]/.test(open[cursor])) cursor += 1;
    for (;;) {
        while (cursor < open.length && XML_SPACE.test(open[cursor])) cursor += 1;
        if (cursor >= open.length) return null;
        if (open[cursor] === '>' || (open[cursor] === '/' && open[cursor + 1] === '>')) return out;
        const start = cursor;
        while (cursor < open.length && !ATTRIBUTE_NAME_END.test(open[cursor])) cursor += 1;
        if (cursor === start) return null;
        const name = open.slice(start, cursor);
        while (cursor < open.length && XML_SPACE.test(open[cursor])) cursor += 1;
        if (open[cursor] !== '=') return null;
        cursor += 1;
        while (cursor < open.length && XML_SPACE.test(open[cursor])) cursor += 1;
        const quote = open[cursor];
        if (quote !== '"' && quote !== "'") return null;
        const end = open.indexOf(quote, cursor + 1);
        if (end === -1) return null;
        out.push({ name, value: decode_xml(open.slice(cursor + 1, end)) });
        cursor = end + 1;
        if (cursor < open.length && !/[ \t\r\n/>]/.test(open[cursor])) return null;
    }
}

/** Bytes that end a qualified name's prefix when walking back from its colon. */
function is_prefix_byte(code: number): boolean {
    return code !== 0x3c && code !== 0x3e && code !== 0x2f && code !== 0x22 && code !== 0x27
        && code !== 0x3d && code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d;
}

/**
 * How many live opening tags have the local name `local`, under any prefix,
 * in one pass. A prefix longer than 256 bytes is counted without looking for
 * its `<`: counting too many only refuses, and the bound keeps a run like
 * `a:b:c:…` from being walked back over once per match.
 */
function count_live_openers(xml: Uint8Array, local: string): number {
    const ranges = ignorable_ranges(xml, 0, xml.length);
    let count = 0;
    for (let at = indexOf_live(xml, local, 0, ranges); at !== -1; at = indexOf_live(xml, local, at + local.length, ranges)) {
        if (!is_tag_boundary(xml[at + local.length])) continue;
        let before = at - 1;
        if (xml[before] === 0x3a) {
            const floor = Math.max(0, at - 257);
            before -= 1;
            while (before >= floor && is_prefix_byte(xml[before])) before -= 1;
            if (before < floor) {
                count += 1;
                continue;
            }
        }
        if (xml[before] === 0x3c) count += 1;
    }
    return count;
}

const TABLE_RELATIONSHIP_TYPES: ReadonlySet<string> = new Set([
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships/table',
    'http://purl.oclc.org/ooxml/officeDocument/relationships/table',
]);

/** One Excel table's rectangle on its worksheet, 0-based and inclusive. */
export interface ExcelTableRectangle {
    readonly columns: string[];
    /** The table part's opening `<table>` tag, for its name. */
    readonly open: string;
    readonly first_row: number;
    readonly last_row: number;
    readonly first_col: number;
    readonly last_col: number;
    readonly header_rows: number;
    /** The `ref`'s first row as written, where its header rows start. */
    readonly written_first_row: number;
    /** Its calculated column and totals row formulas, decoded. */
    readonly formulas: readonly string[];
    /** Its totals rows, or null when `totalsRowCount` can't be read. */
    readonly totals_rows: number | null;
    /** The table part's name in the package, without a leading slash. */
    readonly part: string;
}

/**
 * Every Excel table on one worksheet, calling `unreadable` (which throws)
 * when any of them cannot be read.
 *
 * Once the sheet mentions `tablePart` anywhere, every table relationship of
 * the sheet is read, whether or not a direct `<tableParts>` names it: one
 * inside `mc:AlternateContent` still makes a table. Each `<tablePart>`, direct
 * or nested, is also followed, its `r:id` matched by namespace rather than by
 * spelling. A table that cannot be read, or a `<tablePart>` that cannot be
 * followed, is unreadable, since where that table sits is then unknown.
 */
export function read_worksheet_excel_tables(
    zip: ZipPackage,
    sheet_path: string,
    xml: Uint8Array,
    unreadable: () => never,
): ExcelTableRectangle[] {
    // A table shows only where some `<tablePart>` names it, at any depth.
    if (index_of_bytes(xml, 'tablePart') === -1) return [];
    // The package finds `SHEET1.XML.RELS` as this sheet's relationships part:
    // OPC part names compare without ASCII case.
    const relationships = parse_relationships(zip.read_text(`/${rels_path_for_part(sheet_path)}`) ?? '');
    const table_ids = new Set<string>();
    for (const [id, relationship] of relationships) {
        if (TABLE_RELATIONSHIP_TYPES.has(relationship.type)) table_ids.add(id);
    }
    // Every live `<tablePart>`, direct or inside `mc:AlternateContent`, must
    // name a table relationship: one that does not leaves a table whose header
    // row is unknown, even beside a direct table that resolves. Its `r:id` is
    // matched by namespace rather than by spelling, each element's own
    // declarations layered over the inherited scope rather than copied into it.
    type Scope = (prefix: string) => string | undefined;
    const scope_of = (element: QualifiedElementSpan, parent: Scope) => {
        const attributes = tag_attributes(opening_tag_text(xml, element.element)) ?? unreadable();
        const own = new Map<string, string>();
        for (const { name, value } of attributes) {
            if (name.startsWith('xmlns:')) own.set(name.slice(6), value);
        }
        const scope: Scope = own.size === 0 ? parent : (prefix) => (own.has(prefix) ? own.get(prefix) : parent(prefix));
        return { attributes, scope };
    };
    const TABLE_CONTAINERS: ReadonlySet<string> = new Set(['tableParts', 'AlternateContent', 'Choice', 'Fallback']);
    const visit = (parent: QualifiedElementSpan, scope: Scope, depth: number): void => {
        for (const child of direct_child_elements(xml, parent.element)) {
            const name = child.name.slice(child.name.lastIndexOf(':') + 1);
            if (name !== 'tablePart' && !TABLE_CONTAINERS.has(name)) continue;
            const own = scope_of(child, scope);
            if (name !== 'tablePart') {
                // Markup compatibility nests a handful deep; more is not a table.
                if (depth >= 8) unreadable();
                visit(child, own.scope, depth + 1);
                continue;
            }
            const id = own.attributes.find(({ name: attribute }) => {
                const colon = attribute.indexOf(':');
                return colon > 0 && attribute.slice(colon + 1) === 'id'
                    && RELATIONSHIP_NAMESPACES.has(own.scope(attribute.slice(0, colon)) ?? '');
            })?.value;
            if (id === undefined || !table_ids.has(id)) unreadable();
            followed += 1;
        }
    };
    let followed = 0;
    const root = find_first_element_by_local_name(xml, 'worksheet');
    if (root !== null) visit(root, scope_of(root, () => undefined).scope, 0);
    // A `<tablePart>` the walk did not reach, under some other wrapper or past
    // markup it could not pair (nested same-name `mc:AlternateContent` ends
    // the outer one early), was never checked: refuse rather than miss it.
    if (followed !== count_live_openers(xml, 'tablePart')) unreadable();

    // Several relationships may name one table part; each part is read once,
    // where a read per relationship inflated it that many times.
    const table_names = new Set<string>();
    for (const id of table_ids) {
        const relationship = relationships.get(id)!;
        if (relationship.external) unreadable();
        table_names.add(zip.find_part_name(resolve_target(sheet_path, relationship.target)) ?? unreadable());
    }
    const tables: ExcelTableRectangle[] = [];
    for (const table_name of table_names) {
        const table = zip.read(`/${table_name}`);
        const table_root = table === null ? null : find_first_element_by_local_name(table, 'table');
        if (table === null || table_root === null) unreadable();
        const open = opening_tag_text(table!, table_root!.element);
        const ref = get_xml_attr(open, 'ref')?.trim().match(TABLE_REF_RE);
        const header_rows_text = get_xml_attr(open, 'headerRowCount') ?? '1';
        if (!ref || !/^\d+$/.test(header_rows_text)) unreadable();
        const [first_row, last_row] = [Number(ref![2]) - 1, Number(ref![4]) - 1];
        const [first_col, last_col] = [column_number(ref![1]), column_number(ref![3])];
        const table_text = utf8_text(table!, 0, table!.length);
        const formulas: string[] = [];
        for (const tag of ['calculatedColumnFormula', 'totalsRowFormula']) {
            iter_elements_markup(table_text, tag, (_open, inner) => {
                const formula = decode_xml(inner).trim().replace(/^=/, '');
                if (formula !== '') formulas.push(formula);
            });
        }
        const totals_rows_text = get_xml_attr(open, 'totalsRowCount') ?? '0';
        const columns: string[] = [];
        // Column names are optional cache information. A malformed name
        // must not change the existing table-header edit checks.
        try {
            const declarations = namespace_declarations(open);
            const section = direct_child_elements(table, table_root.element).find(child =>
                child.name.split(':').at(-1) === 'tableColumns' && is_spreadsheetml(child_namespace(
                    child.name, opening_tag_text(table, child.element), table_root.name, declarations)));
            if (section) {
                const scope = new Map([...declarations, ...namespace_declarations(opening_tag_text(table, section.element))]);
                for (const child of direct_child_elements(table, section.element)) {
                    if (child.name.split(':').at(-1) !== 'tableColumn') continue;
                    const tag = opening_tag_text(table, child.element);
                    if (is_spreadsheetml(child_namespace(child.name, tag, section.name, scope))) {
                        columns.push(get_xml_attr(tag, 'name') ?? '');
                    }
                }
            }
        } catch { columns.length = 0; }
        tables.push({
            columns,
            formulas,
            part: table_name,
            // Unreadable: which rows are data is then unknown (null), and a
            // cut checks the table's formulas instead of moving them.
            totals_rows: /^\d+$/.test(totals_rows_text) ? Number(totals_rows_text) : null,
            open,
            first_row: Math.min(first_row, last_row),
            last_row: Math.max(first_row, last_row),
            first_col: Math.min(first_col, last_col),
            last_col: Math.max(first_col, last_col),
            header_rows: Number(header_rows_text),
            written_first_row: first_row,
        });
    }
    return tables;
}
