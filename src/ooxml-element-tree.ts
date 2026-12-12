import { namespace_declarations } from './ooxml-xml';
import {
    find_tag_end, ignorable_ranges, index_of_bytes, is_self_closing, is_tag_boundary, utf8_text,
} from './ooxml-worksheet-scan';

/** One element of the shallow tree a reader builds. */
export interface Node {
    readonly local: string;
    readonly namespace: string;
    readonly start: number;
    readonly tag_end: number;
    inner_end: number;
    readonly children: Node[];
    /** The namespace each prefix ('' for the default) is bound to at this element. */
    readonly scope: ReadonlyMap<string, string>;
}

const EMPTY_SCOPE: ReadonlyMap<string, string> = new Map();

interface TreeOptions {
    /** Count live records, including those hidden inside unsupported wrappers. */
    readonly records?: {
        readonly name: string;
        readonly namespaces: ReadonlySet<string>;
        readonly matches?: (tag: string) => boolean;
        readonly limit: number;
        count: number;
    };
    /**
     * Whether an element within `max_depth` becomes a node (its descendants
     * then have no parent node and are dropped too). `tag` decodes its
     * opening tag. All are kept by default.
     */
    readonly keep?: (local: string, namespace: string, depth: number, parent: Node | undefined, tag: () => string) => boolean;
    /** Drop a subtree on close, after examining all of its descendants. */
    readonly retain?: (node: Node) => boolean;
    /** Which nodes need the namespace bindings for their attributes. */
    readonly scope?: (local: string) => boolean;
    /**
     * Read an unclosed `<br>` as empty, as HTML does: Excel writes one in a
     * VML textbox.
     */
    readonly void_br?: boolean;
}

/**
 * The elements down to `max_depth` (the root is depth 1), every tag paired on
 * a stack so a nested element of the same name never ends its parent early.
 * Comments, CDATA and processing instructions are opaque; tag ends are found
 * quote-aware. Undefined when the tags don't pair.
 */
export function shallow_tree(xml: Uint8Array, max_depth: number, options: TreeOptions = {}): Node | undefined {
    const ranges = ignorable_ranges(xml, 0, xml.length);
    const stack: { name: string; node?: Node; prefixes: string[] }[] = [];
    const bindings = new Map<string, string[]>();
    const unbind = (prefixes: readonly string[]) => {
        for (const prefix of prefixes) {
            const uris = bindings.get(prefix)!;
            uris.pop();
            // An expired prefix costs later siblings nothing.
            if (uris.length === 0) bindings.delete(prefix);
        }
    };
    const is_br = (name: string) => options.void_br === true && /^(?:[^:]+:)?br$/i.test(name);
    const finish = (node: Node | undefined, end: number) => {
        if (!node) return;
        node.inner_end = end;
        if (options.retain && stack.length && !options.retain(node)) stack.at(-1)!.node!.children.pop();
    };
    let root: Node | undefined;
    let position = 0;
    let range = 0;
    let extension_depth = 0;
    while (position < xml.length) {
        const at = index_of_bytes(xml, '<', position);
        if (at === -1) break;
        // This walk never goes backwards, even with a comment between every pair of tags.
        while (range < ranges.length && ranges.end_at(range) <= at) range++;
        if (range < ranges.length && ranges.start_at(range) <= at) {
            position = ranges.end_at(range);
            continue;
        }
        const first = xml[at + 1];
        if (first === 0x21 || first === 0x3f) {
            position = at + 1;
            continue;
        }
        if (first === 0x2f) {
            const tag_end = find_tag_end(xml, at + 2, xml.length);
            if (tag_end === -1) return undefined;
            const name = utf8_text(xml, at + 2, tag_end).trim();
            while (stack.length > 0 && stack[stack.length - 1].name !== name && is_br(stack[stack.length - 1].name)) {
                unbind(stack.pop()!.prefixes);
            }
            const frame = stack.pop();
            if (frame === undefined || frame.name !== name) return undefined;
            if (stack.length < extension_depth) extension_depth = 0;
            unbind(frame.prefixes);
            finish(frame.node, at);
            position = tag_end + 1;
            continue;
        }
        let name_end = at + 1;
        while (name_end < xml.length && !is_tag_boundary(xml[name_end])) name_end += 1;
        const tag_end = find_tag_end(xml, name_end, xml.length);
        if (tag_end === -1) return undefined;
        position = tag_end + 1;
        const name = utf8_text(xml, at + 1, name_end);
        const records = options.records;
        const self_closing = is_self_closing(xml, at, tag_end);
        const depth = stack.length + 1;
        const prefixes: string[] = [];
        let node: Node | undefined;
        // Track bindings even below the retained tree to detect live records
        // inside wrappers. Extension payloads can contain arbitrary markup.
        if (!extension_depth && (depth <= max_depth || records)) {
            const tag = utf8_text(xml, at, tag_end + 1);
            for (const [prefix, uri] of namespace_declarations(tag)) {
                const uris = bindings.get(prefix) ?? [];
                uris.push(uri ?? '');
                bindings.set(prefix, uris);
                prefixes.push(prefix);
            }
            const colon = name.indexOf(':');
            const uris = bindings.get(colon === -1 ? '' : name.slice(0, colon));
            const local = colon === -1 ? name : name.slice(colon + 1);
            const namespace = uris === undefined || uris.length === 0 ? '' : uris[uris.length - 1];
            if (records?.namespaces.has(namespace)) {
                if (local === 'extLst' && !self_closing) extension_depth = depth;
                if (local === records.name && (!records.matches || records.matches(tag))) {
                    if (++records.count > records.limit) return undefined;
                }
            }
            const parent = stack.length === 0 ? undefined : stack[stack.length - 1].node;
            const reachable = stack.length === 0 || parent !== undefined;
            if (depth <= max_depth && reachable && (options.keep?.(local, namespace, depth, parent, () => tag) ?? true)) {
                node = {
                    local,
                    namespace,
                    start: at,
                    tag_end,
                    inner_end: tag_end + 1,
                    children: [],
                    scope: options.scope?.(local) !== true ? EMPTY_SCOPE : new Map([...bindings].flatMap(([prefix, bound]) =>
                        bound.length === 0 ? [] : [[prefix, bound[bound.length - 1]] as [string, string]])),
                };
                if (parent !== undefined) parent.children.push(node);
                else {
                    if (root !== undefined) return undefined;
                    root = node;
                }
            }
        }
        if (self_closing) {
            finish(node, tag_end + 1);
            unbind(prefixes);
            continue;
        }
        stack.push({ name, ...(node === undefined ? {} : { node }), prefixes });
    }
    while (stack.length > 0 && is_br(stack[stack.length - 1].name)) stack.pop();
    return stack.length === 0 ? root : undefined;
}
