import { createHash } from 'node:crypto';
import { shallow_tree, type Node } from './ooxml-element-tree';
import { is_spreadsheetml, qname_prefix, SPREADSHEETML_NS } from './ooxml-spreadsheetml';
import { find_tag_end, is_self_closing, utf8_text, xml_character_data } from './ooxml-worksheet-scan';
import { decode_xstring, namespace_declarations, xml_attributes } from './ooxml-xml';
import { root_open_tag } from './xlsx-cell-write';

// A stored row can contain much more than the grid renders. Compare the XML
// tree, normalizing only representations the writer or Excel can interchange.
type Attribute = [namespace: string, local: string, value: string];
interface Element {
    ns: string;
    name: string;
    attrs: Attribute[];
    content: (Element | string)[];
}
type Scope = (prefix: string) => string;
const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const AC_NS = 'http://schemas.microsoft.com/office/spreadsheetml/2009/9/ac';
const ROW_FLAGS = new Set(['hidden', 'customHeight', 'customFormat', 'collapsed', 'thickTop', 'thickBot', 'ph']);

function digest(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function document_scope(prefix: string): string {
    if (prefix === 'xml') return XML_NS;
    if (prefix === '') return SPREADSHEETML_NS;
    throw new Error('Unknown namespace prefix');
}

function scope_at(tag: string, parent: Scope): Scope {
    const bindings = namespace_declarations(tag);
    // Repeating a very long namespace URI on every descendant can dwarf the
    // original part. Represent each nonstandard URI once, at its declaration.
    for (const [prefix, uri] of bindings) {
        if (uri && uri !== XML_NS && uri !== AC_NS && !is_spreadsheetml(uri)) bindings.set(prefix, digest(uri));
    }
    return bindings.size === 0 ? parent : (prefix) => bindings.get(prefix) ?? parent(prefix);
}

function read_element(xml: Uint8Array, node: Node, parent: Scope): Element {
    const tag = utf8_text(xml, node.start, node.tag_end + 1);
    const scope = scope_at(tag, parent);
    const ns = scope(qname_prefix(tag.slice(1).split(/[\s/>]/u, 1)[0]));
    const attrs: Attribute[] = [];
    for (const [key, value] of xml_attributes(tag)) {
        if (key === 'xmlns' || key.startsWith('xmlns:')) continue;
        const prefix = qname_prefix(key);
        attrs.push(prefix ? [scope(prefix), key.slice(prefix.length + 1), value] : ['', key, value]);
    }
    attrs.sort(([a, b], [c, d]) => a < c ? -1 : a > c ? 1 : b < d ? -1 : b > d ? 1 : 0);
    const content: Element['content'] = [];
    let position = node.tag_end + 1;
    const text_until = (end: number) => {
        if (end <= position) return;
        const text = xml_character_data(xml, position, end);
        if (text === '' || (node.children.length && /^[ \t\n\r]+$/u.test(text))) return;
        content.push(node.local === 't' && is_spreadsheetml(ns) ? decode_xstring(text) : text);
    };
    for (const child of node.children) {
        text_until(child.start);
        content.push(read_element(xml, child, scope));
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
    const scope = scope_at(root_open_tag(xml, xml.length), document_scope);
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
            hashes.set(index, string_digest(read_element(xml, node, scope)));
            return false;
        },
    });
    if (!tree || tree.local !== 'sst' || (tree.namespace && !is_spreadsheetml(tree.namespace))) {
        throw new Error('Invalid shared strings');
    }
    return hashes;
}

/** One reader per worksheet. Only a row using shared strings needs their part. */
export function row_xml_digest_reader(
    worksheet: string,
    sheet_data: string,
    wanted: ReadonlySet<number>,
    read_shared: () => Uint8Array | null,
): (xml: Uint8Array) => string | null {
    const scope = scope_at(sheet_data, scope_at(worksheet, document_scope));
    let shared = new Map<number, string>();
    if (wanted.size) {
        try {
            const strings = read_shared();
            if (strings) shared = shared_digests(strings, wanted);
        } catch {
            // Only rows whose cells need a missing item are unverifiable.
        }
    }
    return (xml) => {
        try {
            const tree = shallow_tree(xml, MAX_DEPTH + 1, { keep: (_, __, depth) => check_depth(depth) });
            if (!tree) return null;
            const row = read_element(xml, tree, scope);
            if (!is_spreadsheetml(row.ns) || row.name !== 'row') return null;
            const attrs = row.attrs.filter(([ns, name, value]) => {
                if (ns) return !(ns === AC_NS && name === 'dyDescent');
                if (name === 'spans' || (name === 'outlineLevel' && value === '0')) return false;
                return !(ROW_FLAGS.has(name) && (value === 'false' || value === '0'));
            });
            const default_style = (attr(row, 's') ?? '0') === '0';
            const content = [];
            for (const child of row.content) {
                const key = is_element(child, row.ns, 'c') ? cell_key(child, shared, default_style) : child;
                if (key !== undefined) content.push(key);
            }
            return digest([row.ns, attrs, content]);
        } catch {
            // Keep Save available, but never authorize removal from a partial read.
            return null;
        }
    };
}
