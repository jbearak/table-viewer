/**
 * Surgical hyperlink writes into a worksheet's OOXML and its `.rels` part.
 *
 * Same design constraint as xlsx-cell-write.ts: never deserialize the
 * worksheet into a model. The `<hyperlinks>` section is rebuilt (it is small
 * and wholly ours to manage), but everything outside the spliced ranges —
 * the section's position, every other worksheet feature, and every unrelated
 * relationship in the `.rels` part — is copied through verbatim.
 *
 * The unit of edit is one cell's whole link: set (external or internal) or
 * clear. External links live in two places at once — a `<hyperlink r:id=…>`
 * element in the sheet and a `TargetMode="External"` relationship in the
 * sheet's `.rels` — so a set/clear plans both splices together; the caller
 * commits them atomically with the rest of the save (see xlsx-package.ts).
 *
 * Read-side symmetry: parse-xlsx.ts collapses an external Target plus a
 * worksheet `location` attribute into one `target#fragment` string, so the
 * split is not representable in CellHyperlink. The writer therefore always
 * emits the whole target (fragment included) as the relationship Target and
 * never writes a `location` on an external link — semantically equivalent
 * XML that round-trips exactly through our own reader.
 */

import {
    encode_xml_attr,
    get_attr,
} from './ooxml-xml';
import {
    direct_child_elements,
    find_first_element_by_local_name,
    find_tag_end as find_worksheet_tag_end,
    opening_tag_text,
    too_many_children_message,
    utf8_text,
    WORKSHEET_CHILD_LIMITS,
    type QualifiedElementSpan,
} from './ooxml-worksheet-scan';
import {
    parse_relationships,
    scan_relationships_document,
    type OoxmlRelationship,
    STRICT_PACKAGE_RELATIONSHIPS_NS,
    TRANSITIONAL_PACKAGE_RELATIONSHIPS_NS,
} from './ooxml-relationships';
import type { CellHyperlink } from './cell-content';
import {
    replay_rectangle_links,
    split_link_rows,
    type CutLinkMove,
    type LinkRectangle,
} from './cut-link-replay';
import {
    apply_utf8_splices,
    col_index_to_letter,
    writable_worksheet_sheet_data,
} from './xlsx-cell-write';

/** One cell's link edit, in canonical source coordinates (0-based). */
export interface XlsxHyperlinkEdit {
    readonly row: number;
    readonly col: number;
    /** The link to write, or null to clear the cell's link. */
    readonly link: CellHyperlink | null;
    /** Restore the label of a hyperlink whose cell had no stored value. */
    readonly display?: string;
    /**
     * The edit leaves an internal link's location as the cell already had it
     * (a tooltip-only change). Keep the location the worksheet now holds at
     * this cell instead of `link.location`: a row or column change in the
     * same save has already adjusted it, and `link.location` still names the
     * cells from before that change.
     */
    readonly keepLocation?: boolean;
}

/** The two texts a worksheet's hyperlink edits change. `rels_xml` is null when
 *  the `.rels` part needs no change (internal-only edits against a sheet whose
 *  rels are untouched). Whether a returned part must be ADDED to the package
 *  rather than replaced is not reported here: the caller passed the part in, so
 *  it already knows — a null input with a non-null result is a creation. */
export interface HyperlinkWriteResult<T extends Uint8Array | string = Uint8Array> {
    readonly sheet_xml: T;
    readonly rels_xml: string | null;
}

const TRANSITIONAL_HYPERLINK_REL_TYPE
    = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink';
const STRICT_HYPERLINK_REL_TYPE
    = 'http://purl.oclc.org/ooxml/officeDocument/relationships/hyperlink';
const OFFICE_R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const STRICT_OFFICE_R_NS = 'http://purl.oclc.org/ooxml/officeDocument/relationships';
const SPREADSHEET_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const STRICT_SPREADSHEET_NS = 'http://purl.oclc.org/ooxml/spreadsheetml/main';

function local_name(name: string): string {
    return name.slice(name.lastIndexOf(':') + 1);
}

function qname_prefix(name: string): string {
    const colon = name.indexOf(':');
    return colon === -1 ? '' : name.slice(0, colon);
}

export interface ParsedAttribute {
    readonly name: string;
    readonly value: string;
}

export function opening_attributes(open: string): ParsedAttribute[] {
    const out: ParsedAttribute[] = [];
    let cursor = 1;
    while (cursor < open.length && !/[\s/>]/.test(open[cursor])) cursor += 1;
    while (cursor < open.length) {
        while (/\s/.test(open[cursor] ?? '')) cursor += 1;
        if (cursor >= open.length || open[cursor] === '/' || open[cursor] === '>') break;
        const start = cursor;
        while (cursor < open.length && !/[\s=/>]/.test(open[cursor])) cursor += 1;
        const name = open.slice(start, cursor);
        while (/\s/.test(open[cursor] ?? '')) cursor += 1;
        if (open[cursor] !== '=') break;
        cursor += 1;
        while (/\s/.test(open[cursor] ?? '')) cursor += 1;
        const quote = open[cursor];
        if (quote !== '"' && quote !== "'") break;
        const value_start = ++cursor;
        const value_end = open.indexOf(quote, value_start);
        if (value_end === -1) break;
        const encoded_value = open.slice(value_start, value_end);
        out.push({
            name,
            value: get_attr(`<e ${name}=${quote}${encoded_value}${quote}/>`, name) ?? '',
        });
        cursor = value_end + 1;
    }
    return out;
}

function namespace_bindings(
    xml: Uint8Array,
    elements: readonly QualifiedElementSpan[],
): Map<string, string> {
    const bindings = new Map<string, string>();
    for (const element of elements) {
        for (const attr of opening_attributes(opening_tag_text(xml, element.element))) {
            if (attr.name === 'xmlns') bindings.set('', attr.value);
            else if (attr.name.startsWith('xmlns:')) bindings.set(attr.name.slice(6), attr.value);
        }
    }
    return bindings;
}

/** Prefix lookups in scope at one element. */
interface NamespaceScope {
    get(prefix: string): string | undefined;
}

const EMPTY_SCOPE: NamespaceScope = { get: () => undefined };

/**
 * `parent` with one element's own declarations layered on top. Lexes only
 * that element's opening tag: a child scope must not re-read its ancestors,
 * or a root with thousands of declarations costs that much per hyperlink.
 */
function element_scope(
    xml: Uint8Array,
    element: QualifiedElementSpan,
    parent: NamespaceScope,
): NamespaceScope {
    const own = namespace_bindings(xml, [element]);
    if (own.size === 0) return parent;
    return { get: (prefix) => (own.has(prefix) ? own.get(prefix) : parent.get(prefix)) };
}

function element_namespace(
    xml: Uint8Array,
    element: QualifiedElementSpan,
    parent: NamespaceScope,
): string | undefined {
    return element_scope(xml, element, parent).get(qname_prefix(element.name));
}

function is_spreadsheet_namespace(namespace: string | undefined): boolean {
    return namespace === SPREADSHEET_NS || namespace === STRICT_SPREADSHEET_NS;
}

function is_spreadsheet_element(
    xml: Uint8Array,
    element: QualifiedElementSpan,
    parent: NamespaceScope,
    implicit_namespace?: string,
): boolean {
    const namespace = element_namespace(xml, element, parent);
    return is_spreadsheet_namespace(namespace)
        || (namespace === undefined
            && qname_prefix(element.name) === ''
            && is_spreadsheet_namespace(implicit_namespace));
}

interface WorksheetMarkup {
    readonly root: QualifiedElementSpan;
    /** Bindings in scope inside the root element. */
    readonly rootScope: NamespaceScope;
    readonly prefix: string;
    readonly namespace: string;
    readonly implicitNamespace?: string;
}

function worksheet_markup_names(xml: Uint8Array, require_writable = true): WorksheetMarkup {
    if (require_writable) writable_worksheet_sheet_data(xml);
    const root = find_first_element_by_local_name(xml, 'worksheet');
    if (!root) throw new Error('Worksheet has no worksheet element');
    const namespace = element_namespace(xml, root, EMPTY_SCOPE);
    // Minimal test fixtures historically omit the namespace entirely. Treat an
    // unqualified namespace-free root as SpreadsheetML, but never do that for a
    // qualified or explicitly foreign root.
    const effective = namespace ?? (qname_prefix(root.name) === '' ? SPREADSHEET_NS : undefined);
    if (!is_spreadsheet_namespace(effective)) throw new Error('Worksheet root is not SpreadsheetML');
    const raw_prefix = qname_prefix(root.name);
    return {
        root,
        rootScope: element_scope(xml, root, EMPTY_SCOPE),
        prefix: raw_prefix === '' ? '' : `${raw_prefix}:`,
        namespace: effective!,
        ...(namespace === undefined && raw_prefix === ''
            ? { implicitNamespace: effective! }
            : {}),
    };
}


/** `0,0` → `A1`. */
function cell_ref(row: number, col: number): string {
    return `${col_index_to_letter(col)}${row + 1}`;
}

export interface ScannedWorksheetHyperlink {
    /** The verbatim element text — the whole element, including a close tag
     *  when the source spelled it as a container. An untouched link is
     *  re-emitted byte-for-byte from this, so re-emitting only the open tag
     *  would turn `<hyperlink …></hyperlink>` into an unclosed child. */
    readonly element: string;
    /** The rel this element references, if external. */
    readonly r_id: string | null;
    /** As written, with its column letters upper-cased. */
    readonly ref: string;
    /**
     * The element's `display` attribute, which is the cell's *text* when the
     * cell carries no value of its own (see parse-xlsx.ts). A replacement
     * must carry it across: dropping it on a link-only edit would erase the
     * visible text of a cell whose value dimension was never touched.
     */
    readonly display: string | null;
    readonly location: string | null;
    readonly tooltip: string | null;
}

/**
 * The link the reader shows for a scanned element, or null when it shows
 * none: an `r:id` must name an external hyperlink relationship (it could
 * point at an image or OLE part, and a package-internal hyperlink target is
 * malformed), and an element without one needs a `location`. The reader
 * (parse-xlsx.ts) and the writer's choice of which element supplies a
 * cell's text share this, so the two can't disagree about it.
 */
export function scanned_link_target(
    link: ScannedWorksheetHyperlink,
    rels: ReadonlyMap<string, OoxmlRelationship>,
): CellHyperlink | null {
    const tooltip = link.tooltip === null ? {} : { tooltip: link.tooltip };
    if (link.r_id !== null) {
        const rel = rels.get(link.r_id);
        if (!rel || !rel.external || !rel.type.endsWith('/hyperlink')) return null;
        // The optional location is a fragment within the external target
        // (e.g. a bookmark); append it Excel-style.
        const target = link.location ? `${rel.target}#${link.location}` : rel.target;
        return { kind: 'external', target, ...tooltip };
    }
    if (!link.location) return null;
    return { kind: 'internal', location: link.location, ...tooltip };
}

interface HyperlinkSection {
    readonly section: QualifiedElementSpan;
}

function worksheet_hyperlink_section(
    xml: Uint8Array,
    markup: WorksheetMarkup,
): HyperlinkSection | undefined {
    const section = direct_child_elements(xml, markup.root.element).find((candidate) =>
        local_name(candidate.name) === 'hyperlinks'
        && is_spreadsheet_element(
            xml,
            candidate,
            markup.rootScope,
            markup.implicitNamespace,
        ));
    return section === undefined ? undefined : { section };
}

export function namespaced_relationship_id(
    open: string,
    bindings: NamespaceScope,
): string | null {
    for (const attr of opening_attributes(open)) {
        if (local_name(attr.name) !== 'id') continue;
        const prefix = qname_prefix(attr.name);
        if (prefix === '') continue;
        const namespace = bindings.get(prefix);
        if (namespace === OFFICE_R_NS || namespace === STRICT_OFFICE_R_NS) return attr.value;
    }
    return null;
}

/** Reader/writer-shared scan of the authoritative SpreadsheetML hyperlink section. */
export function scan_worksheet_hyperlinks(
    source: Uint8Array | string,
): readonly ScannedWorksheetHyperlink[] {
    const xml = typeof source === 'string' ? Buffer.from(source, 'utf8') : source;
    const markup = worksheet_markup_names(xml, false);
    const located = worksheet_hyperlink_section(xml, markup);
    if (located === undefined) return [];
    return scan_located_worksheet_hyperlinks(xml, markup, located.section);
}

function scan_located_worksheet_hyperlinks(
    xml: Uint8Array,
    markup: WorksheetMarkup,
    section: QualifiedElementSpan,
): readonly ScannedWorksheetHyperlink[] {
    return scan_located_hyperlink_elements(xml, markup, section).map(({ link }) => link);
}

/** A scanned link with where its element sits in the worksheet. */
interface LocatedHyperlink {
    readonly link: ScannedWorksheetHyperlink;
    readonly span: QualifiedElementSpan;
}

function scan_located_hyperlink_elements(
    xml: Uint8Array,
    markup: WorksheetMarkup,
    section: QualifiedElementSpan,
): readonly LocatedHyperlink[] {
    const found: LocatedHyperlink[] = [];
    const section_scope = element_scope(xml, section, markup.rootScope);
    const limit = WORKSHEET_CHILD_LIMITS.get('hyperlink')!;
    const children = direct_child_elements(xml, section.element, limit);
    if (children.length > limit) throw new Error(too_many_children_message('hyperlink', limit));
    for (const child of children) {
        if (local_name(child.name) !== 'hyperlink'
            || !is_spreadsheet_element(
                xml,
                child,
                section_scope,
                markup.implicitNamespace,
            )) continue;
        const open = opening_tag_text(xml, child.element);
        // Excel reads `c1` as `C1`. Folded here, in the scan both the reader
        // and the writer use, so a lowercase link shows on its cell and an
        // edit replaces it instead of adding a second `<hyperlink>` beside it.
        const ref = get_attr(open, 'ref')?.replace(/[a-z]+/g, (letters) => letters.toUpperCase())
            .replace(/^\$?([A-Z]{1,3})\$?(\d+)(?=:|$)/, '$1$2')
            .replace(/:\$?([A-Z]{1,3})\$?(\d+)$/, ':$1$2');
        if (!ref) continue;
        const bindings = element_scope(xml, child, section_scope);
        found.push({
            link: {
                element: utf8_text(xml, child.element.start, child.element.end),
                r_id: namespaced_relationship_id(open, bindings),
                ref,
                display: get_attr(open, 'display'),
                location: get_attr(open, 'location'),
                tooltip: get_attr(open, 'tooltip'),
            },
            span: child,
        });
    }
    return found;
}

/**
 * CT_Worksheet schema order. A new section is inserted after the last present
 * predecessor or before the first present successor.
 */
const WORKSHEET_CHILD_ORDER = [
    'sheetPr', 'dimension', 'sheetViews', 'sheetFormatPr', 'cols', 'sheetData',
    'sheetCalcPr', 'sheetProtection', 'protectedRanges', 'scenarios', 'autoFilter',
    'sortState', 'dataConsolidate', 'customSheetViews', 'mergeCells', 'phoneticPr',
    'conditionalFormatting', 'dataValidations', 'hyperlinks',
    'printOptions', 'pageMargins', 'pageSetup', 'headerFooter', 'rowBreaks',
    'colBreaks', 'customProperties', 'cellWatches', 'ignoredErrors',
    'smartTags', 'drawing', 'legacyDrawing', 'legacyDrawingHF', 'picture',
    'oleObjects', 'controls', 'webPublishItems', 'tableParts', 'extLst',
] as const;

/** The byte offset in `xml` where a new `<hyperlinks>` section belongs. */
function hyperlink_section_insert_pos(
    xml: Uint8Array,
    markup: WorksheetMarkup,
): number {
    const hyperlink_index = WORKSHEET_CHILD_ORDER.indexOf('hyperlinks');
    let after_predecessor: number | undefined;
    for (const child of direct_child_elements(xml, markup.root.element)) {
        if (!is_spreadsheet_element(
            xml,
            child,
            markup.rootScope,
            markup.implicitNamespace,
        )) continue;
        const index = WORKSHEET_CHILD_ORDER.indexOf(
            local_name(child.name) as typeof WORKSHEET_CHILD_ORDER[number],
        );
        if (index === -1) continue;
        if (index > hyperlink_index) return child.element.start;
        if (index < hyperlink_index) after_predecessor = child.element.end;
    }
    if (after_predecessor === undefined) throw new Error('Worksheet has no sheetData element');
    return after_predecessor;
}

function relationship_prefix(
    xml: Uint8Array,
    root: QualifiedElementSpan,
    section: QualifiedElementSpan | undefined,
    spreadsheet_namespace: string,
): { readonly prefix: string; readonly declaration?: { at: number; text: string } } {
    const bindings = namespace_bindings(xml, section === undefined ? [root] : [root, section]);
    for (const [prefix, namespace] of bindings) {
        if (prefix !== '' && (namespace === OFFICE_R_NS || namespace === STRICT_OFFICE_R_NS)) {
            return { prefix };
        }
    }
    let prefix = 'r';
    let suffix = 1;
    while (bindings.has(prefix)) prefix = `r${suffix++}`;
    const tag_end = find_worksheet_tag_end(xml, root.element.start, root.element.inner_start);
    if (tag_end === -1) throw new Error('Worksheet has no worksheet element');
    const namespace = spreadsheet_namespace === STRICT_SPREADSHEET_NS
        ? STRICT_OFFICE_R_NS : OFFICE_R_NS;
    return {
        prefix,
        declaration: {
            at: xml[tag_end - 1] === 0x2f ? tag_end - 1 : tag_end,
            text: ` xmlns:${prefix}="${namespace}"`,
        },
    };
}

/** All relationship IDs of a `.rels` document (any type — new IDs must avoid
 *  every existing one, not just hyperlinks). */
function all_rel_ids(rels_xml: string): Set<string> {
    const ids = new Set<string>();
    const document = scan_relationships_document(rels_xml);
    for (const relationship of document?.relationships ?? []) {
        const id = get_attr(relationship.openTag, 'Id');
        if (id) ids.add(id);
    }
    return ids;
}

/** A fresh `rId<n>` not colliding with any existing ID. */
function fresh_rel_id(used: Set<string>): string {
    let n = 1;
    while (used.has(`rId${n}`)) n += 1;
    const id = `rId${n}`;
    used.add(id);
    return id;
}

function empty_relationships(namespace: string): string {
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`
        + `<Relationships xmlns="${namespace}"/>`;
}

function relationship_element_name(rels_xml: string): string {
    const document = scan_relationships_document(rels_xml);
    if (document === undefined) throw new Error('Malformed relationships part');
    const existing = document.relationships[0]?.name;
    if (existing !== undefined) {
        const prefix = qname_prefix(existing);
        const declaration = prefix === '' ? 'xmlns' : `xmlns:${prefix}`;
        return get_attr(document.rootOpenTag, declaration) === document.namespace
            ? existing
            : `${existing} ${declaration}="${document.namespace}"`;
    }
    const prefix = qname_prefix(document.root.name);
    return prefix === '' ? 'Relationship' : `${prefix}:Relationship`;
}

/** Append `<Relationship>` elements to a `.rels` document, self-closing-root
 *  aware. `additions` are pre-serialized elements. */
function append_relationships(rels_xml: string, additions: readonly string[]): string {
    if (additions.length === 0) return rels_xml;
    const document = scan_relationships_document(rels_xml);
    if (document === undefined) throw new Error('Malformed relationships part');
    const bytes = Buffer.from(rels_xml, 'utf8');
    const text = additions.join('');
    if (document.root.element.inner_start !== document.root.element.end) {
        return utf8_text(apply_utf8_splices(bytes, [{
            start: document.root.element.inner_end,
            end: document.root.element.inner_end,
            text,
        }]));
    }
    const expanded = document.rootOpenTag.replace(/\/\s*>$/, '>');
    return utf8_text(apply_utf8_splices(bytes, [{
        start: document.root.element.start,
        end: document.root.element.end,
        text: `${expanded}${text}</${document.root.name}>`,
    }]));
}

/** Remove the `<Relationship>` elements whose Id is in `ids`, verbatim
 *  otherwise. */
function remove_relationships(rels_xml: string, ids: ReadonlySet<string>): string {
    if (ids.size === 0) return rels_xml;
    const document = scan_relationships_document(rels_xml);
    if (document === undefined) return rels_xml;
    return utf8_text(apply_utf8_splices(
        Buffer.from(rels_xml, 'utf8'),
        document.relationships.flatMap((relationship) => {
            const id = get_attr(relationship.openTag, 'Id');
            return id !== null && ids.has(id) ? [{
                start: relationship.element.start,
                end: relationship.element.end,
                text: '',
            }] : [];
        }),
    ));
}

/**
 * Remove the hyperlink relationships among `ids`: the relationships of
 * hyperlinks a structural save dropped with their cells (design "Coverage",
 * `<hyperlinks>` `ref`). A relationship of any other type is kept, since
 * something other than the dropped hyperlink owns it.
 */
export function remove_hyperlink_relationships(rels_xml: string, ids: ReadonlySet<string>): string {
    if (ids.size === 0) return rels_xml;
    const document = scan_relationships_document(rels_xml);
    if (document === undefined) return rels_xml;
    const hyperlinks = new Set(document.relationships.flatMap((relationship) => {
        const id = get_attr(relationship.openTag, 'Id');
        const type = get_attr(relationship.openTag, 'Type');
        return id !== null && ids.has(id)
            && (type === TRANSITIONAL_HYPERLINK_REL_TYPE || type === STRICT_HYPERLINK_REL_TYPE)
            ? [id]
            : [];
    }));
    return remove_relationships(rels_xml, hyperlinks);
}

/** The `display` text a clear edit is about to delete along with its element. */
export interface ClearedDisplay {
    readonly row: number;
    readonly col: number;
    readonly text: string;
}

/**
 * The `display` texts that *clear* edits would delete along with their elements.
 *
 * `display` is the cell's text when the sheet has no `<c>` for that coordinate
 * (see parse-xlsx.ts), so a clear that removes the element can remove the only
 * copy of the text and the cell reads back blank. A *replacement* is already
 * safe — `apply_hyperlink_edits` carries `displaced_display` onto the new
 * element — so only clears are reported.
 *
 * Deliberately NOT called "orphaned": this layer can see that a text is about
 * to be deleted, but not whether anything else still supplies it. Whether the
 * cell actually depends on it is the worksheet-body question the caller
 * answers, since only it knows whether a `<c>` exists — or is about to, from a
 * value edit in the same save.
 */
export function cleared_display_texts(
    source: Uint8Array | string,
    rels_xml: string | null,
    edits: readonly XlsxHyperlinkEdit[],
): ClearedDisplay[] {
    const sheet_xml = typeof source === 'string' ? Buffer.from(source, 'utf8') : source;
    // Same last-wins canonicalization the splice uses, so the two cannot
    // disagree about which edit governs a cell: a clear followed by a set keeps
    // its display on the replacement and needs no promotion.
    const by_ref = canonical_link_edits(edits, () => undefined);
    let any_clear = false;
    for (const edit of by_ref.values()) if (edit.link === null) { any_clear = true; break; }
    // A set-only batch can never delete a display, so it never pays for the
    // section scan below.
    if (!any_clear) return [];
    const out: ClearedDisplay[] = [];
    const rels = rels_xml === null ? new Map<string, OoxmlRelationship>() : parse_relationships(rels_xml);
    for (const [ref, text] of shown_displays(scan_worksheet_hyperlinks(sheet_xml), rels, 'first')) {
        const edit = by_ref.get(ref);
        if (!edit || edit.link !== null || text === null) continue;
        out.push({ row: edit.row, col: edit.col, text });
    }
    return out;
}

/**
 * Each cell's text from its links, by cell ref: the `display` of the FIRST
 * element the reader shows there, null when that one has none.
 *
 * parse-xlsx synthesizes the cell from the first link it accepts for a
 * coordinate, and a later one only overwrites the cell's `.hyperlink`, never
 * its text. Taking the last instead changed a cell reading `first` into
 * `second`, and invented `second` outright when the first element carried no
 * display at all. Nothing forbids two elements naming one cell, as `B4` and
 * `B4:B4` or as duplicates, so this is not hypothetical.
 *
 * When the reader accepts no element at a cell (e.g. its `r:id` names a
 * relationship a missing or unreadable `.rels` part can't resolve), a stored
 * `display` may still be the only copy of the cell's label, so `fallback`
 * keeps it: the first element's for a clear, the last non-empty one for a
 * replacement, as before the reader's choice was consulted.
 */
function shown_displays(
    links: readonly ScannedWorksheetHyperlink[],
    rels: ReadonlyMap<string, OoxmlRelationship>,
    fallback: 'first' | 'last',
): Map<string, string | null> {
    const shown = new Map<string, string | null>();
    const unshown = new Map<string, string | null>();
    for (const link of links) {
        const ref = link_edit_ref(link.ref);
        if (shown.has(ref)) continue;
        const display = link.display === null || link.display === '' ? null : link.display;
        if (scanned_link_target(link, rels) !== null) shown.set(ref, display);
        else if (fallback === 'first' ? !unshown.has(ref) : display !== null) unshown.set(ref, display);
    }
    for (const [ref, display] of unshown) if (!shown.has(ref)) shown.set(ref, display);
    return shown;
}

/**
 * The text each cell's link gives it, keyed `row:col`, as the reader shows it
 * where the sheet has no `<c>` there: the `display` of the first link it
 * accepts at that one cell (`B4` or `B4:B4`), null when that one has none.
 */
export function shown_link_labels(
    source: Uint8Array | string,
    rels_xml: string | null,
): Map<string, string | null> {
    const rels = rels_xml === null ? new Map<string, OoxmlRelationship>() : parse_relationships(rels_xml);
    const labels = new Map<string, string | null>();
    for (const link of scan_worksheet_hyperlinks(source)) {
        const area = parse_link_ref(link.ref);
        if (area === null || area.firstRow !== area.lastRow || area.firstColumn !== area.lastColumn) continue;
        const key = `${area.firstRow}:${area.firstColumn}`;
        if (labels.has(key) || scanned_link_target(link, rels) === null) continue;
        labels.set(key, link.display === null || link.display === '' ? null : link.display);
    }
    return labels;
}

/**
 * The ref an edit names a scanned link by. The reader shows a one-cell
 * rectangle (`B4:B4`, `B04`) as cell `B4`'s own link, so an edit there
 * replaces or clears it rather than adding a second link beside it.
 */
function link_edit_ref(ref: string): string {
    const area = parse_link_ref(ref);
    return area !== null && area.firstRow === area.lastRow && area.firstColumn === area.lastColumn
        ? cell_ref(area.firstRow, area.firstColumn)
        : ref;
}

/**
 * Collapse edits to one per cell ref, last write winning.
 *
 * Shared by the splice and the display preflight so a duplicate coordinate
 * cannot resolve to one edit in one and a different edit in the other — the
 * preflight would then preserve the text for an edit that never ran.
 *
 * `on_invalid` decides what an out-of-range coordinate means to the caller:
 * the splice throws, while the preflight is only reporting and lets the splice
 * be the one to refuse.
 */
function canonical_link_edits(
    edits: readonly XlsxHyperlinkEdit[],
    on_invalid: (edit: XlsxHyperlinkEdit) => void,
): Map<string, XlsxHyperlinkEdit> {
    const by_ref = new Map<string, XlsxHyperlinkEdit>();
    for (const edit of edits) {
        if (!Number.isSafeInteger(edit.row) || edit.row < 0
            || !Number.isSafeInteger(edit.col) || edit.col < 0) {
            on_invalid(edit);
            continue;
        }
        by_ref.set(cell_ref(edit.row, edit.col), edit);
    }
    return by_ref;
}

/**
 * The reader refuses a sheet with more links than its limit, so writing one
 * would save a workbook that can't be reopened.
 */
function assert_worksheet_link_count(count: number): void {
    const link_limit = WORKSHEET_CHILD_LIMITS.get('hyperlink')!;
    if (count > link_limit) {
        throw new Error(
            `Can't save: this worksheet would have more than ${link_limit.toLocaleString('en-US')} links.`,
        );
    }
}

/**
 * Apply a worksheet's hyperlink edits to its XML and `.rels` text.
 *
 * `rels_xml` is the current `.rels` part text, or null when the sheet has
 * none. Pure: returns the replacement texts, mutates nothing. Duplicate
 * coordinates resolve last-edit-wins, matching apply_cell_edits.
 */
export function apply_hyperlink_edits(
    sheet_xml: string,
    rels_xml: string | null,
    edits: readonly XlsxHyperlinkEdit[],
): HyperlinkWriteResult<string>;
export function apply_hyperlink_edits(
    sheet_xml: Uint8Array,
    rels_xml: string | null,
    edits: readonly XlsxHyperlinkEdit[],
): HyperlinkWriteResult<Uint8Array>;
export function apply_hyperlink_edits(
    source: Uint8Array | string,
    rels_xml: string | null,
    edits: readonly XlsxHyperlinkEdit[],
): HyperlinkWriteResult<Uint8Array | string> {
    if (edits.length === 0) {
        return { sheet_xml: source, rels_xml: null };
    }
    const return_text = typeof source === 'string';
    const sheet_xml = return_text ? Buffer.from(source, 'utf8') : source;
    const markup = worksheet_markup_names(sheet_xml);
    const q = (name: string): string => `${markup.prefix}${name}`;
    // Last edit wins per cell ref.
    const by_ref = canonical_link_edits(edits, () => {
        throw new Error('Invalid hyperlink edit coordinates');
    });

    // Same locator the reader uses, so the two cannot disagree about which
    // `<hyperlinks>` section is the live one.
    const located_section = worksheet_hyperlink_section(sheet_xml, markup);
    const section = located_section?.section;
    const current = section === undefined
        ? []
        : scan_located_worksheet_hyperlinks(sheet_xml, markup, section);
    const section_prefix = section === undefined
        ? markup.prefix
        : qname_prefix(section.name) === '' ? '' : `${qname_prefix(section.name)}:`;
    const hyperlink_name = `${section_prefix}hyperlink`;
    const relationship_name = relationship_prefix(
        sheet_xml,
        markup.root,
        section,
        markup.namespace,
    );

    // Relationship bookkeeping. Only *hyperlink* rels may ever be removed, and
    // only when no surviving element still references them — a drawing rel
    // sharing the file must never be collateral.
    const rels = rels_xml === null ? new Map() : parse_relationships(rels_xml);
    const used_ids = rels_xml === null ? new Set<string>() : all_rel_ids(rels_xml);
    const base_rels = rels_xml ?? empty_relationships(
        markup.namespace === STRICT_SPREADSHEET_NS
            ? STRICT_PACKAGE_RELATIONSHIPS_NS
            : TRANSITIONAL_PACKAGE_RELATIONSHIPS_NS,
    );
    const relationship_element = [...by_ref.values()].some(
        (edit) => edit.link?.kind === 'external',
    ) ? relationship_element_name(base_rels) : 'Relationship';
    const hyperlink_relationship_type = markup.namespace === STRICT_SPREADSHEET_NS
        ? STRICT_HYPERLINK_REL_TYPE
        : TRANSITIONAL_HYPERLINK_REL_TYPE;

    // Build the new element list: untouched elements verbatim (order kept),
    // replaced/added ones serialized fresh in edit order after them.
    const kept: string[] = [];
    const kept_r_ids = new Set<string>();
    const displaced_r_ids = new Set<string>();
    /** The text the replaced links gave their cell, so it survives the rebuild. */
    const displaced_display = shown_displays(current.filter((link) => by_ref.has(link_edit_ref(link.ref))), rels, 'last');
    /** Internal `location` of the element an edit replaces, for `keepLocation`. */
    const displaced_location = new Map<string, string>();
    for (const link of current) {
        const ref = link_edit_ref(link.ref);
        if (by_ref.has(ref)) {
            if (link.r_id) displaced_r_ids.add(link.r_id);
            else if (link.location !== null && link.location !== '') {
                displaced_location.set(ref, link.location);
            }
        } else {
            kept.push(link.element);
            if (link.r_id) kept_r_ids.add(link.r_id);
        }
    }

    const added: string[] = [];
    const new_rel_elements: string[] = [];
    for (const [ref, edit] of by_ref) {
        if (edit.link === null) continue;
        const previous_display = edit.display ?? displaced_display.get(ref) ?? undefined;
        const display = previous_display !== undefined
            ? ` display="${encode_xml_attr(previous_display)}"` : '';
        if (edit.link.kind === 'internal') {
            const tooltip = edit.link.tooltip !== undefined
                ? ` tooltip="${encode_xml_attr(edit.link.tooltip)}"` : '';
            const location = edit.keepLocation === true
                ? displaced_location.get(ref) ?? edit.link.location
                : edit.link.location;
            added.push(
                `<${hyperlink_name} ref="${ref}" location="${encode_xml_attr(location)}"`
                + `${display}${tooltip}/>`,
            );
        } else {
            const r_id = fresh_rel_id(used_ids);
            const tooltip = edit.link.tooltip !== undefined
                ? ` tooltip="${encode_xml_attr(edit.link.tooltip)}"` : '';
            added.push(
                `<${hyperlink_name} ref="${ref}" ${relationship_name.prefix}:id="${r_id}"`
                + `${display}${tooltip}/>`,
            );
            new_rel_elements.push(
                `<${relationship_element} Id="${r_id}" Type="${hyperlink_relationship_type}" `
                + `Target="${encode_xml_attr(edit.link.target)}" TargetMode="External"/>`,
            );
            kept_r_ids.add(r_id);
        }
    }

    // Orphaned hyperlink rels: displaced by an edit AND not referenced by any
    // surviving element AND actually a hyperlink relationship.
    const removed_rel_ids = new Set<string>();
    for (const r_id of displaced_r_ids) {
        if (kept_r_ids.has(r_id)) continue;
        const rel = rels.get(r_id);
        if (rel && (
            rel.type === TRANSITIONAL_HYPERLINK_REL_TYPE
            || rel.type === STRICT_HYPERLINK_REL_TYPE
        )) removed_rel_ids.add(r_id);
    }

    // Splice the worksheet once, even when adding both a section and `xmlns:r`.
    const elements = [...kept, ...added];
    assert_worksheet_link_count(elements.length);
    const sheet_splices: Array<{ start: number; end: number; text: string }> = [];
    if (elements.length === 0) {
        if (section) sheet_splices.push({
            start: section.element.start,
            end: section.element.end,
            text: '',
        });
    } else {
        if (section) {
            const opening = opening_tag_text(sheet_xml, section.element);
            const expanded = opening.replace(/\/\s*>$/, '>');
            const closing = section.element.inner_start === section.element.end
                ? `</${section.name}>`
                : utf8_text(sheet_xml, section.element.inner_end, section.element.end);
            sheet_splices.push({
                start: section.element.start,
                end: section.element.end,
                text: `${expanded}${elements.join('')}${closing}`,
            });
        } else {
            const section_text = `<${q('hyperlinks')}>${elements.join('')}</${q('hyperlinks')}>`;
            const at = hyperlink_section_insert_pos(sheet_xml, markup);
            sheet_splices.push({ start: at, end: at, text: section_text });
        }
    }
    if (new_rel_elements.length > 0 && relationship_name.declaration !== undefined) {
        sheet_splices.push({
            start: relationship_name.declaration.at,
            end: relationship_name.declaration.at,
            text: relationship_name.declaration.text,
        });
    }
    const updated_sheet = apply_utf8_splices(sheet_xml, sheet_splices);

    // Splice the rels.
    let updated_rels: string | null = null;
    if (new_rel_elements.length > 0 || removed_rel_ids.size > 0) {
        updated_rels = append_relationships(
            remove_relationships(base_rels, removed_rel_ids),
            new_rel_elements,
        );
    }

    return {
        sheet_xml: return_text ? utf8_text(updated_sheet) : updated_sheet,
        rels_xml: updated_rels,
    };
}

/** What a save does to a worksheet's own links before its link edits. */
export interface WorksheetLinkReplay {
    /** Only single-cell links can supply a missing cell's display text. */
    readonly changed_singleton?: (row: number, column: number) => void;
    /** Rows removed from the sheet's tail: no link covers them afterwards. */
    readonly clear_rows?: readonly number[];
    /** The save's cuts on this sheet, in the sheet's coordinates. */
    readonly moves?: readonly CutLinkMove[];
    /** For the refusal's message. */
    readonly sheet_name?: string;
}

/** An `A1` or `A1:C3` ref as one rectangle, or null. */
export function parse_link_ref(ref: string): LinkRectangle | null {
    const match = /^([A-Z]{1,3})(\d+)(?::([A-Z]{1,3})(\d+))?$/.exec(ref.trim());
    if (match === null) return null;
    const column = (letters: string): number => {
        let n = 0;
        for (const letter of letters) n = n * 26 + letter.charCodeAt(0) - 64;
        return n - 1;
    };
    const rows = [Number(match[2]) - 1, Number(match[4] ?? match[2]) - 1];
    const columns = [column(match[1]), column(match[3] ?? match[1])];
    if (rows.some((row) => row < 0 || row >= 1_048_576) || columns.some((col) => col >= 16_384)) return null;
    return {
        firstRow: Math.min(...rows),
        lastRow: Math.max(...rows),
        firstColumn: Math.min(...columns),
        lastColumn: Math.max(...columns),
    };
}

/** `A2`, never `A2:A2`. */
function link_ref_text(rect: LinkRectangle): string {
    const first = cell_ref(rect.firstRow, rect.firstColumn);
    return rect.firstRow === rect.lastRow && rect.firstColumn === rect.lastColumn
        ? first
        : `${first}:${cell_ref(rect.lastRow, rect.lastColumn)}`;
}

/** Where the unprefixed `ref` attribute's value sits in an opening tag. */
function ref_value_span(open: string): { start: number; end: number } | null {
    let cursor = 1;
    while (cursor < open.length && !/[\s/>]/.test(open[cursor])) cursor += 1;
    while (cursor < open.length) {
        while (/\s/.test(open[cursor] ?? '')) cursor += 1;
        if (cursor >= open.length || open[cursor] === '/' || open[cursor] === '>') return null;
        const start = cursor;
        while (cursor < open.length && !/[\s=/>]/.test(open[cursor])) cursor += 1;
        const name = open.slice(start, cursor);
        while (/\s/.test(open[cursor] ?? '')) cursor += 1;
        if (open[cursor] !== '=') return null;
        cursor += 1;
        while (/\s/.test(open[cursor] ?? '')) cursor += 1;
        const quote = open[cursor];
        if (quote !== '"' && quote !== "'") return null;
        const value_start = cursor + 1;
        const value_end = open.indexOf(quote, value_start);
        if (value_end === -1) return null;
        if (name === 'ref') return { start: value_start, end: value_end };
        cursor = value_end + 1;
    }
    return null;
}

/**
 * Move a worksheet's own links as a save's cuts and tail removals leave them,
 * verbatim: every attribute, the relationship and `display` are the element's
 * own, and only `ref` changes. Removed tail rows first take the one-cell
 * links on them (see split_link_rows); then the cuts are replayed in gesture order (see cut-link-replay.ts). A link
 * split around a cell becomes one element per rectangle, sharing its
 * relationship; a relationship goes only with the last element naming it.
 *
 * Returns the input unchanged, `rels_xml: null`, when no link moves.
 */
export function replay_worksheet_links(
    source: Uint8Array,
    read_rels: () => string | null,
    replay: WorksheetLinkReplay,
): HyperlinkWriteResult<Uint8Array> {
    const unchanged = { sheet_xml: source, rels_xml: null };
    const moves = (replay.moves ?? []).filter((move) =>
        move.sourceRow !== move.destinationRow || move.sourceColumn !== move.destinationColumn);
    const clear_rows = replay.clear_rows ?? [];
    if (moves.length === 0 && clear_rows.length === 0) return unchanged;
    const markup = worksheet_markup_names(source, false);
    const sections = direct_child_elements(source, markup.root.element).filter((candidate) =>
        local_name(candidate.name) === 'hyperlinks'
        && is_spreadsheet_element(source, candidate, markup.rootScope, markup.implicitNamespace));
    // Updating only the first list could leave links on moved or deleted cells.
    if (sections.length > 1) {
        throw new Error(
            `Can't save: worksheet${replay.sheet_name === undefined ? '' : ` "${replay.sheet_name}"`}`
            + ' has more than one list of links. Repair the worksheet in Excel before saving these changes.',
        );
    }
    const section = sections[0];
    if (section === undefined) return unchanged;
    const located = scan_located_hyperlink_elements(source, markup, section);
    const areas = located.map(({ link }) => parse_link_ref(link.ref));
    const split = split_link_rows(clear_rows);
    const starting = areas.map(area => area === null ? [] : split(area));
    const tail_changed = areas.some((area, i) => area !== null && starting[i][0] !== area);
    const opaque_count = areas.filter(area => area === null).length;
    const replayed = replay_rectangle_links(starting.map((rects) => ({ rects })), moves,
        count => assert_worksheet_link_count(count + opaque_count));
    if (!replayed.touched && !tail_changed) return unchanged;

    const elements_of = (origin: number, rects: readonly LinkRectangle[]): string => {
        const { link, span } = located[origin];
        const open = opening_tag_text(source, span.element);
        const value = ref_value_span(open)!;
        const rest = link.element.slice(open.length);
        return rects.map((rect) =>
            `${open.slice(0, value.start)}${link_ref_text(rect)}${open.slice(value.end)}${rest}`).join('');
    };
    const splices: Array<{ start: number; end: number; text: string }> = [];
    const placed: string[] = [];
    let count = 0;
    const surviving_ids = new Set<string>();
    const original_ids = new Set<string>();
    for (const link of replayed.links) {
        const { link: scanned, span } = located[link.origin];
        if (!link.placed && scanned.r_id !== null) original_ids.add(scanned.r_id);
        // An unreadable ref takes no part, and stays as it is.
        const opaque = areas[link.origin] === null;
        const changed = !opaque && (link.changed || starting[link.origin].length !== 1
            || starting[link.origin][0] !== areas[link.origin]);
        const rects = opaque ? [] : link.rects;
        const survives = opaque || rects.length > 0;
        if (survives && scanned.r_id !== null) surviving_ids.add(scanned.r_id);
        if (changed || link.placed) {
            // Even an element without display can hide another link's label.
            const before = areas[link.origin];
            if (!link.placed && before && before.firstRow === before.lastRow && before.firstColumn === before.lastColumn) {
                replay.changed_singleton?.(before.firstRow, before.firstColumn);
            }
            for (const rect of rects) {
                if (rect.firstRow === rect.lastRow && rect.firstColumn === rect.lastColumn) {
                    replay.changed_singleton?.(rect.firstRow, rect.firstColumn);
                }
            }
        }
        if (link.placed) {
            placed.push(elements_of(link.origin, rects));
            count += 1;
            continue;
        }
        if (!changed) {
            count += 1;
            continue;
        }
        count += rects.length;
        splices.push({ start: span.element.start, end: span.element.end, text: elements_of(link.origin, rects) });
    }
    assert_worksheet_link_count(count);
    if (count === 0) {
        splices.length = 0;
        splices.push({ start: section.element.start, end: section.element.end, text: '' });
    } else if (placed.length > 0) {
        splices.push({ start: section.element.inner_end, end: section.element.inner_end, text: placed.join('') });
    }
    const removed = new Set([...original_ids].filter((id) => !surviving_ids.has(id)));
    const rels_xml = removed.size ? read_rels() : null;
    const next_rels = rels_xml === null
        ? null
        : remove_hyperlink_relationships(rels_xml, removed);
    return {
        sheet_xml: apply_utf8_splices(source, splices),
        rels_xml: next_rels === rels_xml ? null : next_rels,
    };
}
