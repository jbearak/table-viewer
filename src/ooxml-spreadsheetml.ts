import { get_attr, namespace_declarations } from './ooxml-xml';
import {
    direct_child_elements, find_first_element_by_local_name, opening_tag_text, type QualifiedElementSpan,
} from './ooxml-worksheet-scan';

export const SPREADSHEETML_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
export const STRICT_SPREADSHEETML_NS = 'http://purl.oclc.org/ooxml/spreadsheetml/main';

function local_name(qname: string): string {
    return qname.slice(qname.lastIndexOf(':') + 1);
}

export function qname_prefix(qname: string): string {
    const colon = qname.indexOf(':');
    return colon === -1 ? '' : qname.slice(0, colon);
}

export function is_spreadsheetml(namespace: string): boolean {
    return namespace === SPREADSHEETML_NS || namespace === STRICT_SPREADSHEETML_NS;
}

/** A direct worksheet child's namespace, from its own or the root's declarations.
 *  The root's are lexed once by the caller: re-reading the root tag for every
 *  child was quadratic in a crafted root's length times its child count. */
export function child_namespace(
    child_qname: string,
    child_open: string,
    root_qname: string,
    root_declarations: ReadonlyMap<string, string | null>,
): string {
    const prefix = qname_prefix(child_qname);
    const attribute = prefix === '' ? 'xmlns' : `xmlns:${prefix}`;
    const declared = get_attr(child_open, attribute) ?? root_declarations.get(prefix) ?? null;
    if (declared !== null) return declared;
    // Matches the cell writer: an undeclared, unprefixed worksheet is SpreadsheetML.
    return prefix === '' && qname_prefix(root_qname) === '' ? SPREADSHEETML_NS : '';
}

/**
 * The workbook's own SpreadsheetML `<definedName>` elements: those of the
 * first `<definedNames>` child of `<workbook>` in SpreadsheetML's namespace.
 * A section inside an extension or alternate content, or another
 * vocabulary's element of the same name (kept for an `mc:Ignorable`
 * prefix, say), is not one Excel reads as the workbook's names.
 */
export function workbook_defined_name_elements(raw: Uint8Array, limit = Infinity): QualifiedElementSpan[] {
    const root = find_first_element_by_local_name(raw, 'workbook');
    if (root === null) return [];
    const root_open = opening_tag_text(raw, root.element);
    const root_declarations = namespace_declarations(root_open);
    const section = direct_child_elements(raw, root.element).find((child) => local_name(child.name) === 'definedNames'
        && is_spreadsheetml(child_namespace(child.name, opening_tag_text(raw, child.element), root.name, root_declarations)));
    if (section === undefined) return [];
    const section_open = opening_tag_text(raw, section.element);
    const section_declarations = new Map([...root_declarations, ...namespace_declarations(section_open)]);
    const children = direct_child_elements(raw, section.element, limit);
    if (children.length > limit) return [];
    return children.filter((child) => local_name(child.name) === 'definedName'
        && is_spreadsheetml(child_namespace(
            child.name, opening_tag_text(raw, child.element), section.name, section_declarations,
        )));
}
