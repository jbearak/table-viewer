/**
 * Read a stored `<c>` into a {@link StoredCell}, and write one back.
 *
 * Reading is strict: anything the structured shape can't say exactly (a
 * shared or array formula, an attribute it doesn't know, a comment or an
 * element from another namespace) reads as undefined, and that cell gets no
 * receipt to restore from. Writing re-encodes every name, attribute and text,
 * so a stored cell that came back from the webview can't add markup.
 */
import {
    decode_xml,
    decode_xstring,
    encode_xml_attr,
    escape_xstring,
    strip_illegal_xml_chars,
    xml_attributes,
} from './ooxml-xml';
import {
    own_stored_cell,
    type StoredCell,
    type StoredXmlContent,
    type StoredXmlElement,
} from './stored-cell';

/** The prefix of a qualified name, colon included (`'x:'`), or `''`. */
export function qualified_prefix(name: string): string {
    const colon = name.indexOf(':');
    return colon === -1 ? '' : name.slice(0, colon + 1);
}

interface ParsedElement {
    readonly name: string;
    readonly attributes: readonly (readonly [string, string])[];
    readonly children: (ParsedElement | string)[];
}

const TAG = /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/y;

/**
 * The elements and text of an XML fragment, every name in `prefix`
 * (stripped), or undefined for anything else: a comment, CDATA, a processing
 * instruction, unbalanced tags, a namespace declaration, or a name outside
 * that prefix.
 */
function parse_fragment(xml: string, prefix: string): (ParsedElement | string)[] | undefined {
    const root: ParsedElement = { name: '', attributes: [], children: [] };
    const stack: ParsedElement[] = [root];
    const local = (name: string): string | undefined => {
        if (!name.startsWith(prefix)) return undefined;
        const rest = name.slice(prefix.length);
        return rest === '' || rest.includes(':') ? undefined : rest;
    };
    let position = 0;
    while (position < xml.length) {
        const at = xml.indexOf('<', position);
        if (at === -1 || at > position) {
            const end = at === -1 ? xml.length : at;
            stack[stack.length - 1]!.children.push(decode_xml(xml.slice(position, end)));
            position = end;
            continue;
        }
        TAG.lastIndex = at;
        const match = TAG.exec(xml);
        if (match === null) return undefined;
        position = TAG.lastIndex;
        const [, closing, qname, attribute_text, self_closing] = match;
        const name = local(qname!);
        if (name === undefined) return undefined;
        if (closing === '/') {
            if (self_closing === '/' || attribute_text!.trim() !== '') return undefined;
            const open = stack.pop();
            if (open === undefined || open === root || open.name !== name) return undefined;
            continue;
        }
        let attributes: [string, string][];
        try {
            attributes = xml_attributes(`<${qname}${attribute_text}>`);
        } catch {
            return undefined;
        }
        if (attributes.some(([key]) => key === 'xmlns' || key.startsWith('xmlns:'))) return undefined;
        const element: ParsedElement = { name, attributes, children: [] };
        stack[stack.length - 1]!.children.push(element);
        if (self_closing !== '/') stack.push(element);
    }
    return stack.length === 1 ? root.children : undefined;
}

/**
 * String item content as stored children. A `<t>`'s text is ST_Xstring, kept
 * as the text it reads as (`_x005F_` and the like expanded), as everywhere
 * else the webview sees text; writing escapes it again.
 */
function stored_xml(nodes: readonly (ParsedElement | string)[], parent = ''): StoredXmlContent[] {
    return nodes.map((node): StoredXmlContent => typeof node === 'string'
        ? parent === 't' ? decode_xstring(node) : node
        : {
            n: node.name,
            ...(node.attributes.length === 0 ? {} : { a: node.attributes }),
            ...(node.children.length === 0 ? {} : { c: stored_xml(node.children, node.name) }),
        });
}

/** Only text: the element's character data, or undefined when it holds elements. */
function text_only(element: ParsedElement): string | undefined {
    let text = '';
    for (const child of element.children) {
        if (typeof child !== 'string') return undefined;
        text += child;
    }
    return text;
}

/** A shared string item's `<si>` inner XML as stored children, in the table's own `prefix`. */
export function parse_string_item(inner: string, prefix: string): readonly StoredXmlContent[] | undefined {
    const nodes = parse_fragment(inner, prefix);
    if (nodes === undefined) return undefined;
    const cell = own_stored_cell({ t: 's', v: '0', si: stored_xml(nodes) });
    return cell?.si;
}

/**
 * A stored `<c>` (its opening tag, qualified name and inner XML) as a
 * {@link StoredCell}, or undefined when the shape can't say it exactly.
 * `shared_item` gives the children of shared string item `index` (undefined
 * when the table has none there).
 */
export function parse_stored_cell(
    open: string,
    name: string,
    inner: string,
    shared_item: (index: number) => readonly StoredXmlContent[] | undefined,
): StoredCell | undefined {
    const prefix = qualified_prefix(name);
    const cell: Record<string, unknown> = {};
    let attributes: [string, string][];
    try {
        attributes = xml_attributes(open);
    } catch {
        return undefined;
    }
    for (const [key, value] of attributes) {
        if (key === 'r') continue;
        if (key === 's') {
            if (!/^\s*\d{1,10}\s*$/.test(value)) return undefined;
            cell.s = Number(value);
        } else if (key === 't' || key === 'cm' || key === 'vm' || key === 'ph') {
            cell[key] = value;
        } else {
            return undefined;
        }
    }
    const nodes = parse_fragment(inner, prefix);
    if (nodes === undefined) return undefined;
    for (const node of nodes) {
        if (typeof node === 'string') {
            if (node.trim() !== '') return undefined;
            continue;
        }
        if (node.name in cell) return undefined;
        if (node.name === 'f' || node.name === 'v') {
            // A formula with attributes is a shared, array or data table one.
            if (node.attributes.length > 0) return undefined;
            const text = text_only(node);
            if (text === undefined) return undefined;
            cell[node.name] = text;
        } else if (node.name === 'is') {
            if (node.attributes.length > 0) return undefined;
            cell.is = stored_xml(node.children);
        } else {
            return undefined;
        }
    }
    if (cell.t === 's' && typeof cell.v === 'string' && /^\s*\d{1,10}\s*$/.test(cell.v)) {
        const item = shared_item(Number(cell.v));
        if (item === undefined) return undefined;
        cell.si = item;
    }
    return own_stored_cell(cell);
}

function encode_text(text: string): string {
    return strip_illegal_xml_chars(
        text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#13;'),
    );
}

function element_xml(node: StoredXmlElement, prefix: string): string {
    const name = `${prefix}${node.n}`;
    const attributes = (node.a ?? []).map(([key, value]) => ` ${key}="${encode_xml_attr(value)}"`).join('');
    if (node.c === undefined || node.c.length === 0) return `<${name}${attributes}/>`;
    return `<${name}${attributes}>${content_xml(node.c, prefix, node.n)}</${name}>`;
}

function content_xml(nodes: readonly StoredXmlContent[], prefix: string, parent = ''): string {
    return nodes.map((node) => typeof node !== 'string'
        ? element_xml(node, prefix)
        : encode_text(parent === 't' ? escape_xstring(node) : node)).join('');
}

/**
 * The `<c>` that stores `cell` at `ref`, every name in `prefix`. Validated
 * again first, so a caller can't hand it a shape {@link own_stored_cell}
 * refuses.
 */
export function stored_cell_xml(ref: string, stored: StoredCell, prefix: string): string {
    const cell = own_stored_cell(stored);
    if (cell === undefined) throw new Error('A restored cell is not a stored cell this version can write.');
    const q = (local: string): string => `${prefix}${local}`;
    const attributes = (cell.s === undefined ? '' : ` s="${cell.s}"`)
        + (cell.t === undefined ? '' : ` t="${cell.t}"`)
        + (cell.cm === undefined ? '' : ` cm="${cell.cm}"`)
        + (cell.vm === undefined ? '' : ` vm="${cell.vm}"`)
        + (cell.ph === undefined ? '' : ` ph="${cell.ph}"`);
    const inner = (cell.f === undefined ? '' : `<${q('f')}>${encode_text(cell.f)}</${q('f')}>`)
        + (cell.v === undefined ? '' : `<${q('v')}>${encode_text(cell.v)}</${q('v')}>`)
        + (cell.is === undefined ? '' : `<${q('is')}>${content_xml(cell.is, prefix)}</${q('is')}>`);
    return inner === ''
        ? `<${q('c')} r="${ref}"${attributes}/>`
        : `<${q('c')} r="${ref}"${attributes}>${inner}</${q('c')}>`;
}
