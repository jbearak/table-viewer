import { createHash } from 'node:crypto';
import { shallow_tree, type Node } from './ooxml-element-tree';
import { is_spreadsheetml, qname_prefix, SPREADSHEETML_NS } from './ooxml-spreadsheetml';
import {
    find_tag_end, index_of_bytes, is_self_closing, opening_tag_text, utf8_text, xml_character_data, type Span,
} from './ooxml-worksheet-scan';
import type { OoxmlRelationship } from './ooxml-relationships';
import { decode_xstring, get_attr, namespace_declarations, xml_attributes } from './ooxml-xml';
import { parse_cell_ref } from './parse-xlsx';
import { root_open_tag } from './xlsx-cell-write';
import { parse_link_ref, scan_worksheet_hyperlinks } from './xlsx-hyperlink-write';

// A stored row can contain much more than the grid renders. Compare the XML
// tree, normalizing only representations the writer or Excel can interchange.
type Attribute = [namespace: string, local: string, value: string];
interface Element {
    ns: string;
    name: string;
    attrs: Attribute[];
    content: (Element | string)[];
}
const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const MC_NS = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const XSI_NS = 'http://www.w3.org/2001/XMLSchema-instance';
const ELEMENT_ONLY = new Set(['row', 'c', 'is', 'si', 'r', 'rPr', 'rPh', 'extLst']);
const AC_NS = 'http://schemas.microsoft.com/office/spreadsheetml/2009/9/ac';
const KNOWN_NAMESPACES = new Set([XML_NS, AC_NS, XSI_NS, MC_NS]);
const ROW_FLAGS = new Set(['hidden', 'customHeight', 'customFormat', 'collapsed', 'thickTop', 'thickBot', 'ph']);

function digest(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// Opaque values may contain names in another language. In particular the
// minus in an XPath such as 1e1-t:item is legal inside an XML name. Look
// for declared prefixes in the literal value instead of tokenizing it.
class Scope {
    private readonly bindings: Map<string, string | null>;
    private readonly prefix_count: number;
    private readonly prefix_length: number;
    private scope_digest?: string;

    constructor(tag: string, private readonly parent?: Scope) {
        this.bindings = namespace_declarations(tag);
        this.prefix_count = (parent?.prefix_count ?? 0) + this.bindings.size;
        this.prefix_length = parent?.prefix_length ?? 0;
        for (const [prefix, uri] of this.bindings) {
            this.prefix_length += prefix.length;
            // Don't repeat a long URI on every descendant.
            if (uri && !KNOWN_NAMESPACES.has(uri) && !is_spreadsheetml(uri)) {
                this.bindings.set(prefix, digest(uri));
            }
        }
    }

    private all_bindings(): string {
        const parent = this.parent?.all_bindings() ?? '';
        if (!this.bindings.size) return parent;
        return this.scope_digest ??= digest([parent, [...this.bindings].sort(by_prefix)]);
    }

    resolve(prefix: string): string {
        const uri = this.bindings.get(prefix);
        if (uri != null) return uri;
        if (this.parent) return this.parent.resolve(prefix);
        if (prefix === 'xml') return XML_NS;
        if (prefix === '') return SPREADSHEETML_NS;
        throw new Error('Unknown namespace prefix');
    }

    opaque(value: string): string {
        // Bound matching across the entire ancestor chain. In a large
        // scope keep all declarations, hashed once. Either way the row
        // receives just a fixed-size digest per field.
        if (this.prefix_count > 64 || this.prefix_length > 1024) return digest([value, this.all_bindings()]);
        const used = new Map<string, string>();
        for (let scope: Scope | undefined = this; scope; scope = scope.parent) {
            for (const prefix of scope.bindings.keys()) {
                if (prefix && value.includes(prefix) && !used.has(prefix)) used.set(prefix, this.resolve(prefix));
            }
        }
        return digest([value, this.resolve(''), [...used].sort(by_prefix)]);
    }
}

function by_prefix([left]: [string, unknown], [right]: [string, unknown]): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

function read_element(xml: Uint8Array, node: Node, parent: Scope, preserve_space: boolean): Element {
    const tag = utf8_text(xml, node.start, node.tag_end + 1);
    const scope = new Scope(tag, parent);
    const ns = scope.resolve(qname_prefix(tag.slice(1).split(/[\s/>]/u, 1)[0]));
    const attrs: Attribute[] = [];
    for (const [key, value] of xml_attributes(tag)) {
        if (key === 'xmlns' || key.startsWith('xmlns:')) continue;
        const prefix = qname_prefix(key);
        const uri = prefix ? scope.resolve(prefix) : '';
        const local = prefix ? key.slice(prefix.length + 1) : key;
        if (uri === XML_NS && local === 'space') preserve_space = value === 'preserve';
        if ((uri === MC_NS && (local === 'Ignorable' || local === 'MustUnderstand'))
            || (ns === MC_NS && node.local === 'Choice' && !uri && local === 'Requires')) {
            const namespaces = value.trim().split(/\s+/u).map((name) => scope.resolve(name));
            attrs.push([uri, local, JSON.stringify(namespaces)]);
        } else if (uri === XSI_NS && local === 'type') {
            // Unlike ordinary text, this attribute names a type in scope.
            const type = value.trim();
            attrs.push([uri, local, JSON.stringify([scope.resolve(qname_prefix(type)), type.slice(type.indexOf(':') + 1)])]);
        } else {
            const opaque = (!is_spreadsheetml(ns) && !uri) || (uri && uri !== XML_NS && uri !== AC_NS);
            attrs.push([uri, local, opaque ? scope.opaque(value) : value]);
        }
    }
    attrs.sort(([a, b], [c, d]) => a < c ? -1 : a > c ? 1 : b < d ? -1 : b > d ? 1 : 0);
    const content: Element['content'] = [];
    let position = node.tag_end + 1;
    const ignore_indent = !preserve_space && is_spreadsheetml(ns) && ELEMENT_ONLY.has(node.local);
    const text_until = (end: number) => {
        if (end <= position) return;
        const text = xml_character_data(xml, position, end);
        if (text === '' || (ignore_indent && /^[ \t\n\r]+$/u.test(text))) return;
        content.push(!is_spreadsheetml(ns) ? scope.opaque(text)
            : node.local === 't' ? decode_xstring(text) : text);
    };
    for (const child of node.children) {
        text_until(child.start);
        content.push(read_element(xml, child, scope, preserve_space));
        position = is_self_closing(xml, child.start, child.tag_end)
            ? child.tag_end + 1 : find_tag_end(xml, child.inner_end) + 1;
    }
    text_until(node.inner_end);
    const element = { ns, name: node.local, attrs, content };
    if (node.local === 't' && is_spreadsheetml(ns)) normalize_space(element);
    return element;
}

function normalize_space(text: Element): void {
    if (text.content.some((item) => typeof item !== 'string' || item !== item.trim())) return;
    text.attrs = text.attrs.filter(([ns, name]) => ns !== XML_NS || name !== 'space');
}

// Equal decimal spellings share a key without rounding through a JS double.
// Even values as close as 1e-320 and 1.00001e-320 must remain distinct.
function decimal(text: string): unknown {
    const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d{1,9}))?$/u.exec(text);
    if (!match || (!match[2] && !match[3])) return text;
    const fraction = match[3] ?? '';
    const digits = (match[2] + fraction).replace(/^0+/u, '');
    if (!digits) return [0];
    let end = digits.length;
    while (digits[end - 1] === '0') end--;
    return [match[1] === '-', digits.slice(0, end), Number(match[4] ?? 0) - fraction.length + digits.length - end];
}

/**
 * A row height as the writer would print it (`String(Number(...))`), when
 * that is exactly the same decimal: `18.0` and ` 18 ` read as `18`. The writer's own
 * spelling, and anything that doesn't round-trip exactly, stays as written.
 */
function height_spelling(text: string): string {
    // An attribute value's surrounding XML whitespace is not part of the number.
    const trimmed = text.replace(/^[ \t\n\r]+|[ \t\n\r]+$/gu, '');
    const number = Number(trimmed);
    if (!Number.isFinite(number)) return text;
    const written = String(number);
    if (written === text) return text;
    return JSON.stringify(decimal(written)) === JSON.stringify(decimal(trimmed)) ? written : text;
}

function is_element(element: Element | string, ns: string, name: string): element is Element {
    return typeof element !== 'string' && element.ns === ns && element.name === name;
}

function attr(element: Element, key: string): string | undefined {
    return element.attrs.find(([ns, name]) => !ns && name === key)?.[2];
}

function string_digest(item: Element): string {
    return digest([item.attrs, item.content]);
}

function cell_key(cell: Element, shared: ReadonlyMap<number, string>, default_style: boolean): unknown {
    const type = attr(cell, 't') ?? 'n';
    const formula = cell.content.some((child) => is_element(child, cell.ns, 'f'));
    const is_string = !formula && (type === 's' || type === 'inlineStr' || type === 'str');
    const attrs = cell.attrs.filter(([ns, name, value]) => {
        if (ns) return true;
        if (name === 't') return !formula && !is_string && value !== 'n';
        return !(name === 's' && default_style && value === '0');
    });
    // Clearing an edit can leave an unstyled, empty cell at a formerly absent coordinate.
    if (!cell.content.length && !is_string && attrs.every(([ns, name]) => !ns && name === 'r')) return undefined;
    const content: unknown[] = [];
    for (const child of cell.content) {
        if (is_string && type === 'inlineStr' && is_element(child, cell.ns, 'is')) {
            content.push(['string', string_digest(child)]);
            continue;
        }
        if (!is_element(child, cell.ns, 'v')) {
            content.push(child);
            continue;
        }
        // Recalculation may change or remove the cache. An extension
        // attribute or child would be more than a cached scalar.
        if (formula && !child.attrs.length && child.content.every((item) => typeof item === 'string')) continue;
        const text = child.content[0] ?? '';
        if (typeof text !== 'string' || child.content.length > 1) throw new Error('Invalid stored cell value');
        if (type === 's') {
            const hash = /^\d+$/u.test(text.trim()) ? shared.get(Number(text)) : undefined;
            if (!hash || child.attrs.length) throw new Error('Unknown shared string');
            content.push(['string', hash]);
        } else if (type === 'str') {
            const t = { ...child, name: 't', content: text ? [decode_xstring(text)] : [] };
            normalize_space(t);
            content.push(['string', string_digest({ ...child, attrs: [], content: [t] })]);
        } else if (type === 'n') {
            content.push(['number', child.attrs, decimal(text)]);
        } else {
            content.push(child);
        }
    }
    return [attrs, content];
}

// A shallow_tree depth limit normally discards deeper descendants. A receipt
// must never silently omit them. Real row and string structures are shallow.
const MAX_DEPTH = 32;
function check_depth(depth: number): boolean {
    if (depth > MAX_DEPTH) throw new Error('Row XML too deep to compare');
    return true;
}

/** Read only the requested items into the result, releasing each tree on close. */
function shared_digests(xml: Uint8Array, wanted: ReadonlySet<number>): Map<number, string> {
    const hashes = new Map<number, string>();
    const root_tag = root_open_tag(xml, xml.length);
    const scope = new Scope(root_tag);
    const preserve = get_attr(root_tag, 'xml:space') === 'preserve';
    let index = -1;
    let root: Node | undefined;
    const tree = shallow_tree(xml, MAX_DEPTH + 1, {
        keep: (name, ns, depth, parent) => {
            if (depth !== 2) return check_depth(depth);
            root = parent;
            if (name !== 'si' || ns !== parent?.namespace) return false;
            index++;
            return wanted.has(index);
        },
        retain: (node) => {
            if (node !== root?.children[0]) return true;
            hashes.set(index, string_digest(read_element(xml, node, scope, preserve)));
            return false;
        },
    });
    if (!tree || tree.local !== 'sst' || (tree.namespace && !is_spreadsheetml(tree.namespace))) {
        throw new Error('Invalid shared strings');
    }
    return hashes;
}

// The writer removes every one-cell rectangle with its row. A singleton
// (`ref="A4"`) is the cell's own link, which the receipt's cells already
// carry, so only its label is added here: in the reader it can also
// supply text for an absent cell. A range spelling (`ref="A4:A4"`) is no
// cell's link, so everything it holds is added: label, destination and
// tooltip. Undefined `key`: its relationship could not be read.
type LinkLabel = {
    column: number;
    singleton: boolean;
    key: unknown[] | undefined;
};

/** The worksheet's relationships, read the checked way: throws when they can't be. */
export type WorksheetRelationshipsReader = () => ReadonlyMap<string, OoxmlRelationship>;

function link_labels(
    sheet: Uint8Array,
    read_rels: WorksheetRelationshipsReader,
): Map<number, LinkLabel[]> {
    const labels = new Map<number, LinkLabel[]>();
    if (index_of_bytes(sheet, 'hyperlink') === -1) return labels;
    let rels: ReadonlyMap<string, OoxmlRelationship> | null | undefined;
    const relationship = (id: string): unknown[] | undefined => {
        // Read once per worksheet, a failure included: a sheet of many
        // range links must not read an unreadable part once for each.
        if (rels === undefined) {
            try {
                rels = read_rels();
            } catch {
                rels = null;
            }
        }
        if (rels === null) return undefined;
        const rel = rels.get(id);
        return rel === undefined ? ['missing', id] : [rel.type, rel.target, rel.external];
    };
    for (const { ref, display, r_id, location, tooltip } of scan_worksheet_hyperlinks(sheet)) {
        const singleton = parse_cell_ref(ref) !== null;
        if (singleton && display === null) continue;
        const area = parse_link_ref(ref);
        if (!area || area.firstRow !== area.lastRow || area.firstColumn !== area.lastColumn) continue;
        const list = labels.get(area.firstRow) ?? [];
        let key: unknown[] | undefined = [display];
        if (!singleton) {
            const destination = r_id === null ? null : relationship(r_id);
            key = destination === undefined ? undefined : [display, destination, location, tooltip];
        }
        list.push({ column: area.firstColumn, singleton, key });
        labels.set(area.firstRow, list);
    }
    return labels;
}

/**
 * Marks a digest of the current form. A receipt digest without it was
 * recorded by the first form (#479), which saw neither a range-spelled
 * one-cell link nor equal spellings of a row height or flag.
 */
export const ROW_DIGEST_PREFIX = '2:';

export interface RowXmlDigestReader {
    /** The digest a receipt records now, with {@link ROW_DIGEST_PREFIX}. Null: unreadable. */
    readonly current: (xml: Uint8Array, source_row: number) => string | null;
    /**
     * The digest the first form recorded for the row as it is now, for a
     * receipt that form wrote. `unverifiable` when the row carries a
     * range-spelled one-cell link: that form never saw one, so it can't
     * tell one Save appended into from one added after.
     */
    readonly first_form: (xml: Uint8Array, source_row: number) => string | null | 'unverifiable';
    /**
     * Whether the row carries a one-cell link spelled as a range. The writer
     * never spells one that way, so such a link was not written by a Save.
     * True when the worksheet's links can't be read.
     */
    readonly range_linked: (source_row: number) => boolean;
}

/** One reader per worksheet. Only a row using shared strings needs their part. */
export function row_xml_digest_reader(
    sheet: Uint8Array,
    data: Span,
    wanted: ReadonlySet<number>,
    read_shared: () => Uint8Array | null,
    read_rels: WorksheetRelationshipsReader,
): RowXmlDigestReader {
    let labels: ReturnType<typeof link_labels>;
    try {
        labels = link_labels(sheet, read_rels);
    } catch {
        return { current: () => null, first_form: () => null, range_linked: () => true };
    }
    const worksheet = root_open_tag(sheet, data.start);
    const sheet_data = opening_tag_text(sheet, data);
    const preserve = (get_attr(sheet_data, 'xml:space') ?? get_attr(worksheet, 'xml:space')) === 'preserve';
    const scope = new Scope(sheet_data, new Scope(worksheet));
    let shared = new Map<number, string>();
    if (wanted.size) {
        try {
            const strings = read_shared();
            if (strings) shared = shared_digests(strings, wanted);
        } catch {
            // Only rows whose cells need a missing item are unverifiable.
        }
    }
    const read = (xml: Uint8Array, source_row: number, first_form: boolean): string | null | 'unverifiable' => {
        try {
            const tree = shallow_tree(xml, MAX_DEPTH + 1, { keep: (_, __, depth) => check_depth(depth) });
            if (!tree) return null;
            const row = read_element(xml, tree, scope, preserve);
            if (!is_spreadsheetml(row.ns) || row.name !== 'row') return null;
            let attrs = row.attrs.filter(([ns, name, value]) => {
                if (ns) return !(ns === AC_NS && name === 'dyDescent');
                if (name === 'spans' || (name === 'outlineLevel' && value === '0')) return false;
                return !(ROW_FLAGS.has(name) && (value === 'false' || value === '0'));
            });
            if (!first_form) {
                // Spellings the format reader takes as the same value, in
                // the form the writer emits.
                attrs = attrs.map(([ns, name, value]): Attribute => {
                    if (ns) return [ns, name, value];
                    if (ROW_FLAGS.has(name) && value === 'true') return [ns, name, '1'];
                    if (name === 'ht') return [ns, name, height_spelling(value)];
                    return [ns, name, value];
                });
            }
            const default_style = (attr(row, 's') ?? '0') === '0';
            const content = [];
            for (const child of row.content) {
                const key = is_element(child, row.ns, 'c') ? cell_key(child, shared, default_style) : child;
                if (key !== undefined) content.push(key);
            }
            const links = labels.get(source_row);
            if (!links) return digest([row.ns, attrs, content]);
            if (first_form && links.some(({ singleton }) => !singleton)) return 'unverifiable';
            if (links.some(({ key }) => key === undefined)) return null;
            const present = new Set<number>();
            for (const child of row.content) {
                if (!is_element(child, row.ns, 'c')) continue;
                const address = parse_link_ref(attr(child, 'r')?.toUpperCase() ?? '');
                if (address?.firstRow === source_row) present.add(address.firstColumn);
            }
            const displays = links.map(({ column, singleton, key }) =>
                [column, ...key!.slice(0, 1), singleton, singleton && present.has(column), ...key!.slice(1)]);
            return digest([row.ns, attrs, content, displays]);
        } catch {
            // Keep Save available, but never authorize removal from a partial read.
            return null;
        }
    };
    return {
        current: (xml, source_row) => {
            const value = read(xml, source_row, false);
            return value === null || value === 'unverifiable' ? null : ROW_DIGEST_PREFIX + value;
        },
        first_form: (xml, source_row) => read(xml, source_row, true),
        range_linked: (source_row) => labels.get(source_row)?.some(({ singleton }) => !singleton) ?? false,
    };
}
