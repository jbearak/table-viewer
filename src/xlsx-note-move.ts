/**
 * Reading and moving a worksheet's notes and threaded comments: the `<comment ref>` entries of
 * its comments part, the matching Note shapes of its VML drawing, and the
 * geometry a note box's `Anchor` is written in.
 *
 * Everything here reads bytes and returns spans; the package writer splices.
 * A reader returns undefined when it cannot prove what it found (unpaired
 * tags, an element in the wrong namespace or place), and the caller then
 * refuses only if a note on that worksheet has to move.
 */

import { decode_xml, decode_xstring, get_attr, namespace_declarations } from './ooxml-xml';
import {
    find_tag_end,
    ignorable_ranges,
    index_of_bytes,
    is_self_closing,
    is_tag_boundary,
    utf8_text,
    xml_character_data,
} from './ooxml-worksheet-scan';

const SPREADSHEETML = new Set([
    'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
    'http://purl.oclc.org/ooxml/spreadsheetml/main',
]);
const VML = 'urn:schemas-microsoft-com:vml';
const RELATIONSHIPS = new Set([
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
    'http://purl.oclc.org/ooxml/officeDocument/relationships',
]);
const EXCEL_VML = 'urn:schemas-microsoft-com:office:excel';

/** One element of the shallow tree a reader builds. */
interface Node {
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
        count: number;
    };
    /**
     * Whether an element within `max_depth` becomes a node (its descendants
     * then have no parent node and are dropped too). `tag` decodes its
     * opening tag. All are kept by default.
     */
    readonly keep?: (local: string, namespace: string, depth: number, parent: Node | undefined, tag: () => string) => boolean;
    /** Which nodes record their namespace scope (only `legacyDrawing` reading needs it). */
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
function shallow_tree(xml: Uint8Array, max_depth: number, options: TreeOptions = {}): Node | undefined {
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
            if (frame.node !== undefined) frame.node.inner_end = at;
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
                    if (++records.count > MAX_WORKSHEET_NOTES) return undefined;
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
            unbind(prefixes);
            continue;
        }
        stack.push({ name, ...(node === undefined ? {} : { node }), prefixes });
    }
    while (stack.length > 0 && is_br(stack[stack.length - 1].name)) stack.pop();
    return stack.length === 0 ? root : undefined;
}

function open_tag(xml: Uint8Array, node: Node): string {
    return utf8_text(xml, node.start, node.tag_end + 1);
}

const A1 = /^\$?([A-Za-z]{1,3})\$?([1-9][0-9]{0,6})$/;

function parse_a1(text: string): { row: number; col: number } | undefined {
    const match = A1.exec(text.trim());
    if (!match) return undefined;
    let col = 0;
    for (const letter of match[1].toUpperCase()) col = col * 26 + letter.charCodeAt(0) - 64;
    const row = Number(match[2]) - 1;
    return row < 1_048_576 && col <= 16_384 ? { row, col: col - 1 } : undefined;
}

export const MAX_WORKSHEET_NOTES = 1_048_576;
const THREADED_COMMENTS = 'http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments';
const GUID = /\{[\da-fA-F]{8}-[\da-fA-F]{4}-[\da-fA-F]{4}-[\da-fA-F]{4}-[\da-fA-F]{12}\}/;

interface RefSpan {
    readonly row: number;
    readonly col: number;
    readonly value_start: number;
    readonly value_end: number;
}

interface CommentAuthor {
    readonly name: string;
    readonly markers: ReadonlySet<string>;
}

export interface CommentRef extends RefSpan {
    readonly author?: CommentAuthor;
    /** A preceding legacy comment in this part already names the same thread. */
    readonly secondary: boolean;
    readonly thread?: string;
}

export interface ThreadedComment {
    readonly id?: string;
    /** Undefined on roots, null for an unreadable parent. */
    readonly parent?: string | null;
    readonly ref?: RefSpan;
    /** Byte offset after the last attribute, only when the optional ref is absent. */
    readonly insert_ref_at?: number;
}

function ref_span(node: Node, tag: string): RefSpan | undefined {
    const value = attribute_value_span(tag, 'ref');
    if (!value) return undefined;
    const cell = parse_a1(decode_xml(tag.slice(value.start, value.end)));
    if (!cell) return undefined;
    const start = node.start + Buffer.byteLength(tag.slice(0, value.start));
    return { ...cell, value_start: start, value_end: start + Buffer.byteLength(tag.slice(value.start, value.end)) };
}

/** MS-XLSX 2.3.7.3 ties a placeholder to a root by its author's tc= marker.
 * The banner is optional, and even a matching uid or cell isn't sufficient. */
export function scan_comment_refs(xml: Uint8Array): CommentRef[] | undefined {
    const records = { name: 'comment', namespaces: SPREADSHEETML, count: 0 };
    const root = shallow_tree(xml, 4, {
        records,
        keep: (_, __, depth, parent) => depth < 4 || parent?.local === 'author',
    });
    if (root === undefined || root.local !== 'comments' || !SPREADSHEETML.has(root.namespace)) return undefined;
    const children = (name: string) => root.children.filter((node) => node.local === name && node.namespace === root.namespace);
    const authors = children('authors');
    const lists = children('commentList');
    if (authors.length > 1 || lists.length > 1) return undefined;
    const names: CommentAuthor[] = [];
    const marker = new RegExp('tc=(' + GUID.source + ')', 'g');
    for (const node of authors[0]?.children ?? []) {
        if (node.local !== 'author' || node.namespace !== root.namespace || node.children.length
            || names.length >= MAX_WORKSHEET_NOTES) return undefined;
        const name = decode_xstring(xml_character_data(xml, node.tag_end + 1, node.inner_end));
        const markers = new Set<string>();
        for (const match of name.matchAll(marker)) markers.add(match[1].toUpperCase());
        names.push({ name, markers });
    }
    const out: CommentRef[] = [];
    const seen = new Set<string>();
    for (const node of lists[0]?.children ?? []) {
        if (node.local !== 'comment' || node.namespace !== root.namespace) continue;
        const tag = open_tag(xml, node);
        const ref = ref_span(node, tag);
        if (!ref) return undefined;
        const span = attribute_value_span(tag, 'authorId');
        const index = span && decode_xml(tag.slice(span.start, span.end)).trim();
        const author = index && /^\+?\d+$/.test(index) ? names[Number(index)] : undefined;
        const thread = author?.markers.size === 1 ? author.markers.values().next().value : undefined;
        out.push({ ...ref, author, thread, secondary: thread !== undefined && seen.has(thread) });
        if (thread) seen.add(thread);
    }
    return out.length === records.count ? out : undefined;
}

/** Keep identity even for a record with no usable ref. It can still be a
 * duplicate id, or a reply that would be stranded by moving its parent. */
export function scan_threaded_comments(xml: Uint8Array): ThreadedComment[] | undefined {
    const records = { name: 'threadedComment', namespaces: new Set([THREADED_COMMENTS]), count: 0 };
    const root = shallow_tree(xml, 2, { records });
    if (root?.local !== 'ThreadedComments' || root.namespace !== THREADED_COMMENTS) return undefined;
    const out: ThreadedComment[] = [];
    for (const node of root.children) {
        if (node.local !== 'threadedComment' || node.namespace !== THREADED_COMMENTS) continue;
        const tag = open_tag(xml, node);
        const attrs = tag_attributes(tag);
        if (!attrs) return undefined;
        // A second parentId could hide a reply to a different thread.
        const ids = attrs.filter((attribute) => attribute.name === 'id');
        const parents = attrs.filter((attribute) => attribute.name === 'parentId');
        if (ids.length > 1 || parents.length > 1) return undefined;
        const guid = (span: { start: number; end: number } | undefined) => {
            if (!span) return undefined;
            const value = decode_xml(tag.slice(span.start, span.end)).trim();
            return value.length === 38 && GUID.test(value) ? value.toUpperCase() : null;
        };
        const last = attrs.at(-1);
        const insert_ref_at = last && !attrs.some((attr) => attr.name === 'ref')
            ? node.start + Buffer.byteLength(tag.slice(0, last.end + 1))
            : undefined;
        out.push({ id: guid(ids[0]) ?? undefined, parent: guid(parents[0]), ref: ref_span(node, tag), insert_ref_at });
    }
    return out.length === records.count ? out : undefined;
}

/**
 * The relationship ids of a worksheet's `<legacyDrawing>` elements (its notes'
 * VML drawing), read where SpreadsheetML places them: children of the root,
 * with the id in the relationships namespace. Undefined when the worksheet's
 * tags don't pair or an id can't be read.
 */
export function worksheet_legacy_drawing_ids(xml: Uint8Array): string[] | undefined {
    // More than one drawing link refuses anyway: two scopes are enough.
    let scoped = 0;
    const root = shallow_tree(xml, 2, { scope: (local) => local === 'legacyDrawing' && (scoped += 1) <= 2 });
    if (root === undefined || root.local !== 'worksheet' || !SPREADSHEETML.has(root.namespace)) return undefined;
    const ids: string[] = [];
    for (const child of root.children) {
        if (child.local !== 'legacyDrawing' || !SPREADSHEETML.has(child.namespace)) continue;
        const tag = open_tag(xml, child);
        const found: string[] = [];
        const attributes = tag_attributes(tag);
        if (attributes === undefined) return undefined;
        for (const { name, start, end } of attributes) {
            const colon = name.indexOf(':');
            if (colon === -1 || name.slice(colon + 1) !== 'id') continue;
            const uri = child.scope.get(name.slice(0, colon));
            if (uri !== undefined && RELATIONSHIPS.has(uri)) found.push(decode_xml(tag.slice(start, end)));
        }
        if (found.length !== 1) return undefined;
        ids.push(found[0]);
    }
    return ids;
}

/**
 * Each attribute of an opening tag with its value's span in the tag, read
 * left to right once (a quoted value is consumed whole, so nothing inside it
 * reads as an attribute). Undefined when the tag isn't attributes alone.
 */
function tag_attributes(tag: string): { name: string; start: number; end: number }[] | undefined {
    const out: { name: string; start: number; end: number }[] = [];
    const name_end = /^<[^\s/>]+/.exec(tag);
    if (name_end === null) return undefined;
    const attribute = /\s*([^\s=/>]+)\s*=\s*(["'])/y;
    let position = name_end[0].length;
    for (;;) {
        const rest = /\s*(\/?>)?/y;
        rest.lastIndex = position;
        const tail = rest.exec(tag)!;
        if (tail[1] !== undefined || rest.lastIndex >= tag.length) return out;
        attribute.lastIndex = position;
        const match = attribute.exec(tag);
        if (match === null) return undefined;
        const start = attribute.lastIndex;
        const end = tag.indexOf(match[2], start);
        if (end === -1) return undefined;
        out.push({ name: match[1], start, end });
        position = end + 1;
    }
}

/** The span of one exact (unprefixed) attribute's value in an opening tag. */
function attribute_value_span(tag: string, name: string): { start: number; end: number } | undefined {
    const found = tag_attributes(tag)?.filter((attribute) => attribute.name === name);
    return found?.length === 1 ? { start: found[0].start, end: found[0].end } : undefined;
}

export interface VmlNote {
    readonly row: number;
    readonly col: number;
    /** Byte spans of the `Row` and `Column` elements' content. */
    readonly row_span: { readonly start: number; readonly end: number };
    readonly col_span: { readonly start: number; readonly end: number };
    /** The `Anchor` content's span and its eight integers, when present. */
    readonly anchor?: {
        readonly start: number;
        readonly end: number;
        readonly values: readonly number[];
        /** Whether the box is one this module can move (see {@link scan_vml_notes}). */
        readonly valid: boolean;
    };
    /** Shown all the time (`x:Visible`), not only on hover. */
    readonly visible: boolean;
    /** The span of the shape's `style` attribute value, which repeats the box's place. */
    readonly style?: { readonly start: number; readonly end: number };
}

/**
 * Every Note shape of a VML drawing: a VML `shape` child of the root whose
 * Excel `ClientData` child has `ObjectType="Note"`, with its `Row`, `Column`
 * and `Anchor`. Undefined when the drawing or a Note shape can't be read.
 * Other shapes (buttons, the shape type, the layout) are skipped. A writer
 * relying on the absence of a box must account for every Note ClientData.
 */
export function scan_vml_notes(xml: Uint8Array, require_complete = false): VmlNote[] | undefined {
    const records = {
        name: 'ClientData',
        namespaces: new Set([EXCEL_VML]),
        count: 0,
        matches: (tag: string) => get_attr(tag, 'ObjectType') === 'Note',
    };
    const root = shallow_tree(xml, 5, {
        void_br: true,
        records: require_complete ? records : undefined,
        keep: (_, __, depth, parent) => depth < 5 || parent?.local === 'Row' || parent?.local === 'Column',
    });
    if (root === undefined) return undefined;
    const out: VmlNote[] = [];
    for (const shape of root.children) {
        if (shape.local !== 'shape' || shape.namespace !== VML) continue;
        const data = shape.children.filter((child) => child.local === 'ClientData' && child.namespace === EXCEL_VML);
        if (data.length !== 1) {
            if (data.length > 1) return undefined;
            continue;
        }
        if (get_attr(open_tag(xml, data[0]), 'ObjectType') !== 'Note') continue;
        const field = (local: string) => data[0].children.filter((child) => child.local === local && child.namespace === EXCEL_VML);
        const [rows, cols, anchors, visible] = [field('Row'), field('Column'), field('Anchor'), field('Visible')];
        if (rows.length !== 1 || cols.length !== 1) return undefined;
        const integer = (node: Node) => {
            if (node.children.length) return undefined;
            const text = xml_character_data(xml, node.tag_end + 1, node.inner_end);
            return /^\s*\d+\s*$/.test(text) ? Number(text) : undefined;
        };
        const row = integer(rows[0]);
        const col = integer(cols[0]);
        if (row === undefined || col === undefined || row >= 1_048_576 || col >= 16_384) return undefined;
        let anchor: VmlNote['anchor'];
        if (anchors.length > 1) {
            // Two boxes for one note: only this note can't move.
            anchor = { start: anchors[0].tag_end + 1, end: anchors[0].inner_end, values: [0, 0, 0, 0, 0, 0, 0, 0], valid: false };
        } else if (anchors.length === 1) {
            const start = anchors[0].tag_end + 1;
            const end = anchors[0].inner_end;
            const values = utf8_text(xml, start, end).split(',').map((part: string) => part.trim());
            // A value Excel never writes (a fraction, a sign, eight digits)
            // makes only this note's box unmovable.
            // Cells are whole; offsets may be fractions (XlsxWriter writes
            // 3.5 for a 20.5-pixel row).
            const readable = values.length === 8 && values.every((value: string, index: number) =>
                (index % 2 === 0 ? /^\d{1,7}$/ : /^\d{1,7}(?:\.\d{1,6})?$/).test(value));
            const numbers = readable ? values.map(Number) : [0, 0, 0, 0, 0, 0, 0, 0];
            const [left_col, left_off, top_row, top_off, right_col, right_off, bottom_row, bottom_off] = numbers;
            // A box inside the sheet, its right and bottom edges not before
            // its left and top: anything else Excel never writes.
            const valid = readable && right_col <= LAST_COLUMN && bottom_row <= LAST_ROW
                && (left_col < right_col || (left_col === right_col && left_off <= right_off))
                && (top_row < bottom_row || (top_row === bottom_row && top_off <= bottom_off));
            anchor = { start, end, values: numbers, valid };
        }
        const shape_tag = open_tag(xml, shape);
        const style_value = attribute_value_span(shape_tag, 'style');
        const style = style_value === undefined ? undefined : {
            start: shape.start + Buffer.byteLength(shape_tag.slice(0, style_value.start), 'utf8'),
            end: shape.start + Buffer.byteLength(shape_tag.slice(0, style_value.end), 'utf8'),
        };
        out.push({
            row,
            col,
            ...(style === undefined ? {} : { style }),
            row_span: { start: rows[0].tag_end + 1, end: rows[0].inner_end },
            col_span: { start: cols[0].tag_end + 1, end: cols[0].inner_end },
            ...(anchor === undefined ? {} : { anchor }),
            visible: visible.length > 0,
        });
    }
    return !require_complete || out.length === records.count ? out : undefined;
}

/** Column widths and row heights in pixels, as Excel lays a sheet out. */
export interface SheetGeometry {
    /** Left edge of column `col`, in pixels. */
    column_x(col: number): number;
    /** Top edge of row `row`, in pixels. */
    row_y(row: number): number;
    /** The column holding pixel `x`, and `x`'s offset in it. */
    column_at(x: number): { readonly col: number; readonly offset: number };
    row_at(y: number): { readonly row: number; readonly offset: number };
    readonly width: number;
    readonly height: number;
}

const LAST_COLUMN = 16_383;
const LAST_ROW = 1_048_575;
/** Calibri 11's maximum digit width, which Excel's default style uses. */
const MAX_DIGIT_WIDTH = 7;

/** An attribute's number, or `fallback` when it is missing or blank. */
function number_attr(tag: string, name: string, fallback: number): number {
    const value = get_attr(tag, name);
    if (value === null || value === undefined) return fallback;
    // Present, it must be a decimal number: blank, `0x10`, `1e309` or `abc`
    // lays out nothing.
    const number = /^\s*[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?\s*$/i.test(value) ? Number(value) : NaN;
    if (!Number.isFinite(number)) throw new UnreadableNumber();
    return number;
}


/**
 * The opening tags the geometry reads, where SpreadsheetML places them: the
 * worksheet's `<sheetFormatPr>`, each `<cols>`' `<col>`, and each
 * `<sheetData>` `<row>` with its own height or hidden. Undefined when the
 * worksheet's tags don't pair.
 */
function geometry_tags(xml: Uint8Array): {
    format?: string;
    cols: string[];
    rows: { number: number; tag: string }[];
} | undefined {
    const out: { format?: string; cols: string[]; rows: { number: number; tag: string }[] } = { cols: [], rows: [] };
    let row_number = 0;
    let zero: boolean | undefined;
    const zero_height = () => zero ??= /^(1|true)$/.test(get_attr(out.format ?? '', 'zeroHeight') ?? '');
    const root = shallow_tree(xml, 3, {
        keep: (local, namespace, depth, parent, tag) => {
            if (!SPREADSHEETML.has(namespace)) return false;
            if (depth === 1) return local === 'worksheet';
            if (depth === 2) {
                if (local === 'sheetFormatPr' && out.format === undefined) out.format = tag();
                return local === 'cols' || local === 'sheetData';
            }
            if (parent?.local === 'cols' && local === 'col') out.cols.push(tag());
            else if (parent?.local === 'sheetData' && local === 'row') {
                // A row without `r` follows the one before it.
                const text = tag();
                const r = number_attr(text, 'r', NaN);
                row_number = Number.isInteger(r) ? r : row_number + 1;
                // With `zeroHeight`, a row that is written shows even without
                // a height of its own: every one counts.
                if (/\s(?:ht|hidden)\s*=/.test(text) || zero_height()) out.rows.push({ number: row_number, tag: text });
            }
            return false;
        },
    });
    return root === undefined ? undefined : out;
}

/**
 * What a worksheet stores about its layout: rows in points (the same in any
 * font) and columns in characters of the default font's digits.
 */
export interface SheetLayout {
    /** Pixel geometry for a default font whose widest digit is `digit_width` pixels. */
    geometry(digit_width: number): SheetGeometry;
    /** A column's stored size: columns with equal keys are equally wide in any font. */
    column_key(col: number): string;
    /** A row's stored height: rows with equal keys are equally tall. */
    row_key(row: number): string;
    /**
     * Whether rows `first` to `last` are stored as tall as the rows `shift`
     * further on, in time that grows with the rows given their own height,
     * not the span.
     */
    rows_same(first: number, last: number, shift: number): boolean;
}

/**
 * The widest a column is stored: 255 characters plus the font's padding,
 * under 184/256 of a character for every documented font (Calibri 11's is
 * 182/256: 255.7109375).
 */
const MAX_STORED_WIDTH = 255 + 184 / 256;

/** An attribute Table Viewer can't read as a number where one must be. */
class UnreadableNumber extends Error {}

/**
 * The worksheet's layout from `<sheetFormatPr>`, `<cols>` and its rows
 * (hidden columns and rows are zero wide), or undefined when it can't be read:
 * tags that don't pair, or a size that isn't a number within Excel's limits.
 * Sparse: work grows with the number of `<col>` and custom-height `<row>`
 * elements, not the sheet size.
 */
export function worksheet_layout(xml: Uint8Array): SheetLayout | undefined {
    try {
        return read_layout(xml);
    } catch (error) {
        if (error instanceof UnreadableNumber) return undefined;
        throw error;
    }
}

function read_layout(xml: Uint8Array): SheetLayout | undefined {
    const tags = geometry_tags(xml);
    if (tags === undefined) return undefined;
    const format = tags.format ?? '';
    // Excel's limits: 255 characters wide (stored with its padding), 409
    // points tall.
    const width_attr = (tag: string, name: string, fallback: number) => {
        const value = number_attr(tag, name, fallback);
        if (value > MAX_STORED_WIDTH || value < 0) throw new UnreadableNumber();
        return value;
    };
    const height_attr = (tag: string, name: string, fallback: number) => {
        const value = number_attr(tag, name, fallback);
        if (value > 409.5 || value < 0) throw new UnreadableNumber();
        return value;
    };
    const default_width = width_attr(format, 'defaultColWidth', NaN);
    const base_width = width_attr(format, 'baseColWidth', 8);
    const point_pixels = (points: number) => Math.round((points * 96) / 72);
    const shown_row = point_pixels(height_attr(format, 'defaultRowHeight', 15));
    // `zeroHeight`: a row the sheet doesn't write is hidden.
    const default_row = /^(1|true)$/.test(get_attr(format, 'zeroHeight') ?? '') ? 0 : shown_row;
    // Each column's own width in characters (NaN for the default) and
    // whether it is hidden, the last `<col>` naming a column winning. Spans
    // are applied last first, each column set once (`next` skips set ones),
    // so overlapping spans cost no more than disjoint ones.
    const column_chars = new Float64Array(LAST_COLUMN + 1).fill(NaN);
    const column_hidden = new Uint8Array(LAST_COLUMN + 1);
    const next = new Int32Array(LAST_COLUMN + 2).map((_, index) => index);
    const unset = (col: number): number => {
        let root = col;
        while (next[root] !== root) root = next[root];
        while (next[col] !== root) {
            const following = next[col];
            next[col] = root;
            col = following;
        }
        return root;
    };
    for (let index = tags.cols.length - 1; index >= 0; index -= 1) {
        const tag = tags.cols[index];
        const min = number_attr(tag, 'min', NaN);
        const max = number_attr(tag, 'max', NaN);
        if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min) throw new UnreadableNumber();
        const width = width_attr(tag, 'width', NaN);
        const hidden = /^(1|true)$/.test(get_attr(tag, 'hidden') ?? '');
        for (let col = unset(min - 1); col < Math.min(max, LAST_COLUMN + 1); col = unset(col + 1)) {
            column_chars[col] = width;
            column_hidden[col] = hidden ? 1 : 0;
            next[col] = col + 1;
        }
    }

    // Rows: only those with their own height or hidden (every written one
    // under `zeroHeight`), sorted.
    const custom: { row: number; height: number; key: string }[] = [];
    for (const { number: r, tag } of tags.rows) {
        if (!Number.isInteger(r) || r < 1 || r > LAST_ROW + 1) throw new UnreadableNumber();
        const hidden = /^(1|true)$/.test(get_attr(tag, 'hidden') ?? '');
        const ht = height_attr(tag, 'ht', NaN);
        if (!hidden && Number.isNaN(ht) && default_row === shown_row) continue;
        custom.push({
            row: r - 1,
            height: hidden ? 0 : Number.isNaN(ht) ? shown_row : point_pixels(ht),
            key: hidden ? 'hidden' : Number.isNaN(ht) ? 'written' : String(ht),
        });
    }
    custom.sort((left, right) => left.row - right.row);
    const rows: number[] = [];
    const keys: string[] = [];
    const extra: number[] = [0];
    for (const { row, height, key } of custom) {
        if (rows.length > 0 && rows[rows.length - 1] === row) continue;
        rows.push(row);
        keys.push(key);
        extra.push(extra[extra.length - 1] + height - default_row);
    }
    // How many custom rows lie before `row`.
    const before = (row: number) => {
        let low = 0;
        for (let high = rows.length; low < high;) {
            const middle = (low + high) >>> 1;
            if (rows[middle] < row) low = middle + 1;
            else high = middle;
        }
        return low;
    };
    const row_y = (row: number) => row * default_row + extra[before(row)];
    // A row's stored height: its own in points, or the default.
    const row_key = (row: number) => {
        const index = before(row);
        return rows[index] === row ? keys[index] : 'default';
    };
    const height_of = (row: number) => row_y(row + 1) - row_y(row);
    const row_at = (y: number) => {
        let low = 0;
        for (let high = LAST_ROW; low < high;) {
            const middle = Math.floor((low + high + 1) / 2);
            if (row_y(middle) <= y) low = middle;
            else high = middle - 1;
        }
        while (low < LAST_ROW && height_of(low) === 0) low += 1;
        // Inside the row the offset is exact, fractions included; past the
        // sheet's end it is the last pixel.
        const offset = y < row_y(low + 1) ? y - row_y(low) : height_of(low) - 1;
        return { row: low, offset: Math.max(0, offset) };
    };

    const geometries = new Map<number, SheetGeometry>();
    return {
        // A column without its own width has the default's.
        column_key: (col) => column_hidden[col] === 1 ? 'hidden'
            : !Number.isNaN(column_chars[col]) ? String(column_chars[col])
                : !Number.isNaN(default_width) ? String(default_width) : `base ${base_width}`,
        row_key,
        rows_same: (first, last, shift) => {
            const from = before(first);
            const to = before(last + 1);
            const shifted_from = before(first + shift);
            const shifted_to = before(last + 1 + shift);
            if (to - from !== shifted_to - shifted_from) return false;
            for (let index = 0; index < to - from; index += 1) {
                if (rows[from + index] + shift !== rows[shifted_from + index]
                    || keys[from + index] !== keys[shifted_from + index]) return false;
            }
            return true;
        },
        geometry: (digit_width) => {
            const cached = geometries.get(digit_width);
            if (cached !== undefined) return cached;
            const width_pixels = (characters: number) =>
                Math.trunc(((256 * characters + Math.trunc(128 / digit_width)) / 256) * digit_width);
            // Excel pads the base width in digits (by 5 pixels for 6 to 8
            // pixel digits, 7 for 9 to 12, 9 for 13) and rounds up to a
            // multiple of eight: 8 Calibri 11 digits make 64 pixels.
            const padding = 2 * Math.ceil(digit_width / 4) + 1;
            const default_column = !Number.isNaN(default_width)
                ? width_pixels(default_width)
                : Math.ceil((Math.trunc(base_width * digit_width) + padding) / 8) * 8;
            // Columns: one width per column, 16,384 of them at most.
            const widths = new Float64Array(LAST_COLUMN + 1);
            for (let col = 0; col <= LAST_COLUMN; col += 1) {
                const chars = column_chars[col];
                widths[col] = column_hidden[col] === 1 ? 0 : Number.isNaN(chars) ? default_column : width_pixels(chars);
            }
            const column_edges = new Float64Array(LAST_COLUMN + 2);
            for (let col = 0; col <= LAST_COLUMN; col += 1) column_edges[col + 1] = column_edges[col] + widths[col];
            const geometry: SheetGeometry = {
                column_x: (col) => column_edges[Math.max(0, Math.min(col, LAST_COLUMN + 1))],
                row_y: (row) => row_y(Math.max(0, Math.min(row, LAST_ROW + 1))),
                column_at: (x) => {
                    let low = 0;
                    for (let high = LAST_COLUMN; low < high;) {
                        const middle = (low + high + 1) >>> 1;
                        if (column_edges[middle] <= x) low = middle;
                        else high = middle - 1;
                    }
                    // A zero-width column holds no pixel: skip to the next with width.
                    while (low < LAST_COLUMN && widths[low] === 0) low += 1;
                    const offset = x < column_edges[low + 1] ? x - column_edges[low] : widths[low] - 1;
                    return { col: low, offset: Math.max(0, offset) };
                },
                row_at,
                width: column_edges[LAST_COLUMN + 1],
                height: row_y(LAST_ROW + 1),
            };
            geometries.set(digit_width, geometry);
            return geometry;
        },
    };
}

/** {@link worksheet_layout}'s geometry for one digit width; throws when unreadable. */
export function worksheet_geometry(xml: Uint8Array, digit_width = MAX_DIGIT_WIDTH): SheetGeometry {
    const layout = worksheet_layout(xml);
    if (layout === undefined) throw new Error('The worksheet could not be read');
    return layout.geometry(digit_width);
}

/**
 * The widest digit, in pixels at 96 DPI, of each default font whose Excel
 * layout is known: Calibri 11 (Excel's default), and the fonts XlsxWriter's
 * documentation pairs with a default column width (Aptos Narrow 11 at 64
 * pixels; Arial 11 and ＭＳ Ｐゴシック 11 at 72).
 */
const DIGIT_WIDTHS = new Map([
    ['calibri 11', 7],
    ['aptos narrow 11', 7],
    ['arial 11', 8],
    ['ｍｓ ｐゴシック 11', 8],
]);

/**
 * The workbook's default font (the Normal style's, from its styles part) and
 * its digit width when {@link DIGIT_WIDTHS} knows it. With no styles part,
 * Excel uses Calibri 11.
 */
export function default_font_digit_width(styles: Uint8Array | null): { font: string; digit_width?: number } {
    if (styles === null) return { font: 'Calibri 11', digit_width: MAX_DIGIT_WIDTH };
    const root = shallow_tree(styles, 4);
    const unknown = { font: 'an unreadable font' };
    if (root === undefined || root.local !== 'styleSheet' || !SPREADSHEETML.has(root.namespace)) return unknown;
    const child = (node: Node | undefined, local: string) =>
        node?.children.filter((item) => item.local === local && SPREADSHEETML.has(item.namespace)) ?? [];
    // The Normal style: the cell style with built-in id 0, naming its
    // `cellStyleXfs` entry; the first entry when none says.
    const normal_style = child(child(root, 'cellStyles')[0], 'cellStyle')
        .find((style) => Number(get_attr(open_tag(styles, style), 'builtinId') ?? NaN) === 0);
    const xf_id = normal_style === undefined ? 0 : Number(get_attr(open_tag(styles, normal_style), 'xfId') ?? 0);
    const normal = Number.isInteger(xf_id) ? child(child(root, 'cellStyleXfs')[0], 'xf')[xf_id] : undefined;
    const font_id = normal === undefined ? 0 : Number(get_attr(open_tag(styles, normal), 'fontId') ?? 0);
    const font = Number.isInteger(font_id) ? child(child(root, 'fonts')[0], 'font')[font_id] : undefined;
    if (font === undefined) return unknown;
    const value = (local: string) => {
        const element = child(font, local)[0];
        return element === undefined ? undefined : get_attr(open_tag(styles, element), 'val') ?? undefined;
    };
    const name = value('name') ?? 'Calibri';
    const size = Number(value('sz') ?? 11);
    const label = `${name} ${size}`;
    const digit_width = DIGIT_WIDTHS.get(label.toLowerCase());
    return digit_width === undefined ? { font: label } : { font: label, digit_width };
}

/**
 * A box moved with its note, and how far its top-left corner moved in pixels
 * (`dx` undefined when it shifted by whole columns in a font whose column
 * widths aren't known).
 */
export interface MovedNoteBox {
    readonly values: number[];
    readonly dx: number | undefined;
    readonly dy: number;
}

/**
 * A note box's `Anchor` (left column, offset, top row, offset, right column,
 * offset, bottom row, offset) moved with its note from one cell to another,
 * each axis on its own, as Excel places a note's box beside its cell:
 * - not moved along an axis, the box keeps that axis as written;
 * - otherwise its first corner moves as many cells as the note did, keeping
 *   its offset in that cell, and its far corner keeps the box's size in
 *   pixels (slid back inside the sheet if it would leave it);
 * - past cells stored as large as the ones it spans (in characters or
 *   points, so in any font) that is a shift by whole cells, offsets and all.
 * Columns in pixels need the default font's `digit_width`: 'font' when a
 * move needs it and it isn't known. Undefined when the box can't be moved:
 * an offset past its cell, a box that can't keep its size where it lands
 * (rows hidden by default), or a result outside the grid.
 */
export function moved_note_box(
    values: readonly number[],
    layout: SheetLayout,
    digit_width: number | undefined,
    from: { readonly row: number; readonly col: number },
    to: { readonly row: number; readonly col: number },
): MovedNoteBox | 'font' | undefined {
    const out = [...values];
    let dx: number | undefined = 0;
    let dy = 0;
    const columns = to.col - from.col;
    const rows = to.row - from.row;
    // Rows are the same in every font.
    const rows_geometry = layout.geometry(digit_width ?? MAX_DIGIT_WIDTH);
    const row_height = (row: number) => rows_geometry.row_y(row + 1) - rows_geometry.row_y(row);
    if (columns !== 0) {
        const [left_col, left_off, right_col, right_off] = [values[0], values[1], values[4], values[5]];
        const same = left_col + columns >= 0 && right_col + columns <= LAST_COLUMN && right_col - left_col <= LAST_COLUMN
            && every_in(left_col, right_col, (col) => layout.column_key(col) === layout.column_key(col + columns));
        const geometry = digit_width === undefined ? undefined : layout.geometry(digit_width);
        if (same) {
            // Exact in any font; only how far that is in pixels needs one.
            out[0] = left_col + columns;
            out[4] = right_col + columns;
            dx = geometry === undefined ? undefined : geometry.column_x(out[0]) - geometry.column_x(left_col);
        } else {
            if (geometry === undefined) return 'font';
            const width_of = (col: number) => geometry.column_x(col + 1) - geometry.column_x(col);
            const moved = pixel_move(
                left_col, left_off, right_col, right_off, width_of,
                (col) => geometry.column_x(col), (x) => { const at = geometry.column_at(x); return [at.col, at.offset]; },
                geometry.width, columns,
            );
            if (moved === undefined) return undefined;
            [out[0], out[1], out[4], out[5]] = moved.values;
            dx = moved.delta;
        }
    }
    if (rows !== 0) {
        const [top_row, top_off, bottom_row, bottom_off] = [values[2], values[3], values[6], values[7]];
        const same = top_row + rows >= 0 && bottom_row + rows <= LAST_ROW && bottom_row - top_row <= 65_536
            && layout.rows_same(top_row, bottom_row, rows);
        if (same) {
            out[2] = top_row + rows;
            out[6] = bottom_row + rows;
            dy = rows_geometry.row_y(out[2]) - rows_geometry.row_y(top_row);
        } else {
            const moved = pixel_move(
                top_row, top_off, bottom_row, bottom_off, row_height,
                (row) => rows_geometry.row_y(row), (y) => { const at = rows_geometry.row_at(y); return [at.row, at.offset]; },
                rows_geometry.height, rows,
            );
            if (moved === undefined) return undefined;
            [out[2], out[3], out[6], out[7]] = moved.values;
            dy = moved.delta;
        }
    }
    // Whatever path it took, the box must be one Excel can show.
    const in_grid = out.every((value, index) =>
        (index % 2 === 0 ? Number.isSafeInteger(value) : Number.isFinite(value)) && value >= 0)
        && out[4] <= LAST_COLUMN && out[6] <= LAST_ROW
        && (out[0] < out[4] || (out[0] === out[4] && out[1] <= out[5]))
        && (out[2] < out[6] || (out[2] === out[6] && out[3] <= out[7]))
        && (dx === undefined || Number.isFinite(dx)) && Number.isFinite(dy);
    if (!in_grid) return undefined;
    // In pixels, where the sizes are known: no offset past its shown cell,
    // and the box not inside out. (A hidden cell's offset has no pixels: it
    // stays as the source had it.)
    // Only a moved axis is checked: one left as written stays as written.
    const within = (offset: number, size: number) => size === 0 || offset <= size;
    if (rows !== 0 && (!within(out[3], row_height(out[2])) || !within(out[7], row_height(out[6]))
        || rows_geometry.row_y(out[2]) + out[3] > rows_geometry.row_y(out[6]) + out[7])) return undefined;
    if (columns !== 0 && digit_width !== undefined) {
        const geometry = layout.geometry(digit_width);
        const width_of = (col: number) => geometry.column_x(col + 1) - geometry.column_x(col);
        if (!within(out[1], width_of(out[0])) || !within(out[5], width_of(out[4]))
            || geometry.column_x(out[0]) + out[1] > geometry.column_x(out[4]) + out[5]) return undefined;
    }
    return { values: out, dx, dy };
}

function every_in(first: number, last: number, test: (index: number) => boolean): boolean {
    for (let index = first; index <= last; index += 1) if (!test(index)) return false;
    return true;
}

/**
 * One axis of a box moved `cells` along: its first corner at the same offset
 * in the cell that many along (carried into the next cells if that one is
 * narrower), its far corner where the box's size in pixels puts it.
 * Undefined when an offset runs past its cell or lies in a hidden one, or
 * the size can't be kept where it lands.
 */
function pixel_move(
    start_cell: number, start_off: number, end_cell: number, end_off: number,
    size_of: (cell: number) => number,
    edge: (cell: number) => number,
    at: (pixel: number) => [number, number],
    extent: number,
    cells: number,
): { values: [number, number, number, number]; delta: number } | undefined {
    if (start_off > size_of(start_cell) || end_off > size_of(end_cell)) return undefined;
    const start = edge(start_cell) + start_off;
    const size = edge(end_cell) + end_off - start;
    if (size < 0) return undefined;
    const moved = Math.max(0, Math.min(edge(start_cell + cells) + start_off, extent - 1 - size));
    // Offsets are written to a millionth of a pixel, as the anchor reader
    // reads them back, with no rounding noise from the subtraction.
    const micro = (value: number) => Math.round(value * 1e6) / 1e6;
    const [first, raw_first_off] = at(moved);
    const [last, raw_last_off] = at(moved + size);
    const first_off = micro(raw_first_off);
    const last_off = micro(raw_last_off);
    const placed = edge(first) + first_off;
    const close = (left: number, right: number) => Math.abs(left - right) < 1e-6;
    if (!close(placed, moved) || !close(edge(last) + last_off - placed, size)) return undefined;
    return { values: [first, first_off, last, last_off], delta: micro(placed - start) };
}

/** Pixels in each unit a VML style may give a margin in. */
const UNIT_PER_PIXEL = new Map([['pt', 0.75], ['px', 1], ['in', 1 / 96], ['cm', 2.54 / 96], ['mm', 25.4 / 96]]);

/**
 * A Note shape's `style` with its `margin-left` and `margin-top` (the box's
 * top-left corner, which Excel writes alongside the `Anchor`) moved by `dx`
 * and `dy` pixels in whatever unit each is written, so each keeps its
 * writer's convention. Every other property, and `margin-left` when `dx`
 * is unknown, is left as written. Undefined when a margin that has to move
 * can't be read as a number in a known unit.
 */
export function moved_shape_style(style: string, dx: number | undefined, dy: number): string | undefined {
    return replay_shape_style(style, [{ dx, dy }]);
}

/** Parse each margin once. A previous cut may have clamped the margin at the
 * edge, so applying just the net displacement would put it in the wrong place. */
export function replay_shape_style(
    style: string,
    steps: readonly { dx: number | undefined; dy: number }[],
): string | undefined {
    // A style spelled with character references isn't read: its margin
    // could hide behind one.
    const horizontal = steps.flatMap(({ dx }) => dx ? [dx] : []);
    const vertical = steps.flatMap(({ dy }) => dy ? [dy] : []);
    if (style.includes('&') && (horizontal.length || vertical.length)) return undefined;
    // Only the last declaration on each axis takes effect. Keep earlier
    // declarations verbatim, even when the shape moves through many cells.
    const margins = new Map<string, { start: number; value: string }>();
    for (const match of style.matchAll(/(?:^|;)\s*(margin-left|margin-top)\s*:\s*([^;]*)/gi)) {
        const value = match[2];
        margins.set(match[1].toLowerCase(), { start: match.index + match[0].length - value.length, value });
    }
    let moved = style;
    for (const [name, { start, value }] of [...margins].sort((a, b) => b[1].start - a[1].start)) {
        const shifts = name === 'margin-left' ? horizontal : vertical;
        if (!shifts.length) continue;
        const parsed = /^(-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(\s*)([a-z]*)(\s*)$/i.exec(value);
        const unit = parsed === null ? undefined : UNIT_PER_PIXEL.get((parsed[3] || (Number(parsed[1]) === 0 ? 'px' : '')).toLowerCase());
        if (parsed === null || unit === undefined) return undefined;
        let next = Number(parsed[1]);
        for (const pixels of shifts) {
            next = Number(Math.max(Math.min(0, next), next + pixels * unit).toFixed(15));
            if (!Number.isFinite(next)) return undefined;
        }
        // Fifteen decimals (a double's precision), never an exponent.
        const digits = next.toFixed(15).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '').replace(/^-0$/, '0');
        const replacement = `${digits}${parsed[2]}${parsed[3] || 'px'}${parsed[4]}`;
        moved = moved.slice(0, start) + replacement + moved.slice(start + value.length);
    }
    return moved;
}

/** `values` written back into an `Anchor`'s text, keeping its separators. */
export function anchor_text(original: string, values: readonly number[]): string {
    let index = 0;
    // A value that didn't change keeps its spelling (`015` stays `015`).
    return original.replace(/\d+(?:\.\d+)?/g, (token) => {
        const value = values[index++];
        return Number(token) === value ? token : String(value);
    });
}
