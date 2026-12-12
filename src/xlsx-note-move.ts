/**
 * Reading and moving a worksheet's legacy notes: the `<comment ref>` entries of
 * its comments part, the matching Note shapes of its VML drawing, and the
 * geometry a note box's `Anchor` is written in.
 *
 * Everything here reads bytes and returns spans; the package writer splices.
 * A reader returns undefined when it cannot prove what it found (unpaired
 * tags, an element in the wrong namespace or place), and the caller then
 * refuses only if a note on that worksheet has to move.
 */

import { decode_xml, get_attr, namespace_declarations } from './ooxml-xml';
import {
    find_tag_end,
    ignorable_ranges,
    indexOf_live,
    is_self_closing,
    is_tag_boundary,
    utf8_text,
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

interface TreeOptions {
    /**
     * Whether an element within `max_depth` becomes a node (its descendants
     * then have no parent node and are dropped too). `tag` decodes its
     * opening tag. All are kept by default.
     */
    readonly keep?: (local: string, namespace: string, depth: number, parent: Node | undefined, tag: () => string) => boolean;
    /** Record each node's namespace scope (only `legacyDrawing` reading needs it). */
    readonly scope?: boolean;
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
        for (const prefix of prefixes) bindings.get(prefix)!.pop();
    };
    const is_br = (name: string) => options.void_br === true && /^(?:[^:]+:)?br$/i.test(name);
    let root: Node | undefined;
    let position = 0;
    while (position < xml.length) {
        const at = indexOf_live(xml, '<', position, ranges, xml.length);
        if (at === -1) break;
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
        const self_closing = is_self_closing(xml, at, tag_end);
        const depth = stack.length + 1;
        const prefixes: string[] = [];
        let node: Node | undefined;
        if (depth <= max_depth) {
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
            const parent = stack.length === 0 ? undefined : stack[stack.length - 1].node;
            const reachable = stack.length === 0 || parent !== undefined;
            if (reachable && (options.keep?.(local, namespace, depth, parent, () => tag) ?? true)) {
                node = {
                    local,
                    namespace,
                    start: at,
                    tag_end,
                    inner_end: tag_end + 1,
                    children: [],
                    scope: options.scope !== true ? new Map() : new Map([...bindings].flatMap(([prefix, bound]) =>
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

export interface CommentRef {
    readonly row: number;
    readonly col: number;
    /** The byte span of the `ref` attribute's value. */
    readonly value_start: number;
    readonly value_end: number;
    /** The author its `authorId` names, when there is one (null: unreadable). */
    readonly author?: string | null;
}

/**
 * An element's text content as XML reads it: comments and processing
 * instructions dropped, CDATA taken as written, entities decoded. Null when
 * it holds an element, whose text this doesn't read.
 */
function element_text(inner: string): string | null {
    let out = '';
    for (const part of inner.split(/(<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>)/)) {
        if (part.startsWith('<!--') || part.startsWith('<?')) continue;
        if (part.startsWith('<![CDATA[')) out += part.slice(9, -3);
        else if (part.includes('<')) return null;
        else out += decode_xml(part);
    }
    return out;
}

/**
 * Every `<comment ref>` of a comments part, as SpreadsheetML places it
 * (`comments/commentList/comment`), or undefined when that can't be read.
 */
export function scan_comment_refs(xml: Uint8Array): CommentRef[] | undefined {
    const root = shallow_tree(xml, 3);
    if (root === undefined || root.local !== 'comments' || !SPREADSHEETML.has(root.namespace)) return undefined;
    const out: CommentRef[] = [];
    const authors: (string | null)[] = [];
    for (const list of root.children) {
        if (list.local !== 'authors' || !SPREADSHEETML.has(list.namespace)) continue;
        for (const author of list.children) {
            if (author.local !== 'author' || !SPREADSHEETML.has(author.namespace)) continue;
            authors.push(element_text(utf8_text(xml, author.tag_end + 1, author.inner_end)));
        }
    }
    for (const list of root.children) {
        if (list.local !== 'commentList' || !SPREADSHEETML.has(list.namespace)) continue;
        for (const comment of list.children) {
            if (comment.local !== 'comment' || !SPREADSHEETML.has(comment.namespace)) continue;
            const tag = open_tag(xml, comment);
            const value = attribute_value_span(tag, 'ref');
            const cell = value === undefined ? undefined : parse_a1(decode_xml(tag.slice(value.start, value.end)));
            if (value === undefined || cell === undefined) return undefined;
            const prefix = Buffer.byteLength(tag.slice(0, value.start), 'utf8');
            const length = Buffer.byteLength(tag.slice(value.start, value.end), 'utf8');
            const author_id = Number(get_attr(tag, 'authorId') ?? NaN);
            const author = Number.isInteger(author_id) ? authors[author_id] : undefined;
            out.push({
                ...cell,
                value_start: comment.start + prefix,
                value_end: comment.start + prefix + length,
                ...(author === undefined ? {} : { author }),
            });
        }
    }
    return out;
}

/**
 * The relationship ids of a worksheet's `<legacyDrawing>` elements (its notes'
 * VML drawing), read where SpreadsheetML places them: children of the root,
 * with the id in the relationships namespace. Undefined when the worksheet's
 * tags don't pair or an id can't be read.
 */
export function worksheet_legacy_drawing_ids(xml: Uint8Array): string[] | undefined {
    const root = shallow_tree(xml, 2, { scope: true });
    if (root === undefined || root.local !== 'worksheet' || !SPREADSHEETML.has(root.namespace)) return undefined;
    const ids: string[] = [];
    for (const child of root.children) {
        if (child.local !== 'legacyDrawing' || !SPREADSHEETML.has(child.namespace)) continue;
        const tag = open_tag(xml, child);
        const found: string[] = [];
        for (const match of tag.matchAll(/\s([^\s=:<>/]+):id\s*=\s*(["'])/g)) {
            if (!outside_quotes(tag, match.index!)) continue;
            const uri = child.scope.get(match[1]);
            if (uri === undefined || !RELATIONSHIPS.has(uri)) continue;
            const start = match.index! + match[0].length;
            const end = tag.indexOf(match[2], start);
            if (end === -1) return undefined;
            found.push(decode_xml(tag.slice(start, end)));
        }
        if (found.length !== 1) return undefined;
        ids.push(found[0]);
    }
    return ids;
}

/** The span of one exact (unprefixed) attribute's value in an opening tag. */
function attribute_value_span(tag: string, name: string): { start: number; end: number } | undefined {
    const pattern = new RegExp(`[\\s]${name}\\s*=\\s*(["'])`, 'g');
    let found: { start: number; end: number } | undefined;
    for (const match of tag.matchAll(pattern)) {
        // Only a match outside every other attribute's quoted value counts.
        if (!outside_quotes(tag, match.index!)) continue;
        if (found !== undefined) return undefined;
        const start = match.index! + match[0].length;
        const end = tag.indexOf(match[1], start);
        if (end === -1) return undefined;
        found = { start, end };
    }
    return found;
}

function outside_quotes(tag: string, index: number): boolean {
    let quote: string | undefined;
    for (let at = 0; at < index; at += 1) {
        const char = tag[at];
        if (quote === undefined && (char === '"' || char === "'")) quote = char;
        else if (char === quote) quote = undefined;
    }
    return quote === undefined;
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
 * Other shapes (buttons, the shape type, the layout) are skipped.
 */
export function scan_vml_notes(xml: Uint8Array): VmlNote[] | undefined {
    const root = shallow_tree(xml, 4, { void_br: true });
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
        if (rows.length !== 1 || cols.length !== 1 || anchors.length > 1) return undefined;
        const integer = (node: Node) => {
            const text = utf8_text(xml, node.tag_end + 1, node.inner_end);
            return /^\s*\d+\s*$/.test(text) ? Number(text) : undefined;
        };
        const row = integer(rows[0]);
        const col = integer(cols[0]);
        if (row === undefined || col === undefined || row >= 1_048_576 || col >= 16_384) return undefined;
        let anchor: VmlNote['anchor'];
        if (anchors.length === 1) {
            const start = anchors[0].tag_end + 1;
            const end = anchors[0].inner_end;
            const values = utf8_text(xml, start, end).split(',').map((part: string) => part.trim());
            if (values.length !== 8 || values.some((value: string) => !/^\d{1,7}$/.test(value))) return undefined;
            const numbers = values.map(Number);
            const [left_col, left_off, top_row, top_off, right_col, right_off, bottom_row, bottom_off] = numbers;
            // A box inside the sheet, its right and bottom edges not before
            // its left and top: anything else Excel never writes.
            const valid = right_col <= LAST_COLUMN && bottom_row <= LAST_ROW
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
    return out;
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
    return value === null || value === undefined || value.trim() === '' ? fallback : Number(value);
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
 * The sheet's geometry from `<sheetFormatPr>`, `<cols>` and each `<row ht>`
 * (hidden columns and rows are zero wide), for a default font whose widest
 * digit is `digit_width` pixels (7 for Calibri 11). Undefined when the
 * worksheet can't be read. Sparse: work grows with the number of `<col>` and
 * custom-height `<row>` elements, not the sheet size.
 */
export function worksheet_geometry_reader(xml: Uint8Array): ((digit_width: number) => SheetGeometry) | undefined {
    const tags = geometry_tags(xml);
    if (tags === undefined) return undefined;
    const format = tags.format ?? '';
    const default_width = number_attr(format, 'defaultColWidth', NaN);
    const base_width = number_attr(format, 'baseColWidth', 8);
    const default_height_points = number_attr(format, 'defaultRowHeight', 15);
    const point_pixels = (points: number) => Math.round((points * 96) / 72);
    const shown_row = Number.isFinite(default_height_points) && default_height_points >= 0
        ? point_pixels(default_height_points) : 20;
    // `zeroHeight`: a row the sheet doesn't write is hidden.
    const default_row = /^(1|true)$/.test(get_attr(format, 'zeroHeight') ?? '') ? 0 : shown_row;
    // Excel's limits: 255 characters wide, 409 points tall. A sheet that
    // claims more can't be laid out as Excel would.
    // A 255-character column is stored with its padding: 255.7109375.
    const too_wide = (width: number) => Number.isFinite(width) && width > 256;
    const too_tall = (height: number) => Number.isFinite(height) && height > 409.5;
    if (too_wide(default_width) || too_wide(base_width) || too_tall(default_height_points)) return undefined;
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
        if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min) continue;
        const width = number_attr(tag, 'width', NaN);
        if (too_wide(width)) return undefined;
        const hidden = /^(1|true)$/.test(get_attr(tag, 'hidden') ?? '');
        for (let col = unset(min - 1); col < Math.min(max, LAST_COLUMN + 1); col = unset(col + 1)) {
            column_chars[col] = width >= 0 ? width : NaN;
            column_hidden[col] = hidden ? 1 : 0;
            next[col] = col + 1;
        }
    }

    // Rows: only those with their own height or hidden, sorted. Row heights
    // are in points, whatever the font.
    const custom: { row: number; height: number }[] = [];
    for (const { number: r, tag } of tags.rows) {
        if (!Number.isInteger(r) || r < 1 || r > LAST_ROW + 1) continue;
        const hidden = /^(1|true)$/.test(get_attr(tag, 'hidden') ?? '');
        const ht = number_attr(tag, 'ht', NaN);
        if (too_tall(ht)) return undefined;
        if (!hidden && !Number.isFinite(ht) && default_row === shown_row) continue;
        custom.push({ row: r - 1, height: hidden ? 0 : Number.isFinite(ht) ? point_pixels(Math.max(0, ht)) : shown_row });
    }
    custom.sort((left, right) => left.row - right.row);
    const rows: number[] = [];
    const extra: number[] = [0];
    for (const { row, height } of custom) {
        if (rows.length > 0 && rows[rows.length - 1] === row) continue;
        rows.push(row);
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
    const height_of = (row: number) => row_y(row + 1) - row_y(row);
    const row_at = (y: number) => {
        let low = 0;
        for (let high = LAST_ROW; low < high;) {
            const middle = Math.floor((low + high + 1) / 2);
            if (row_y(middle) <= y) low = middle;
            else high = middle - 1;
        }
        while (low < LAST_ROW && height_of(low) === 0) low += 1;
        return { row: low, offset: Math.max(0, Math.min(y - row_y(low), Math.max(0, height_of(low) - 1))) };
    };

    return (digit_width) => {
        const width_pixels = (characters: number) =>
            Math.trunc(((256 * characters + Math.trunc(128 / digit_width)) / 256) * digit_width);
        const default_column = Number.isFinite(default_width) && default_width >= 0
            ? width_pixels(default_width)
            // Excel pads the base width in digits by five pixels and rounds
            // up to a multiple of eight: 8 Calibri 11 digits make 64 pixels.
            : Number.isFinite(base_width) && base_width >= 0
                ? Math.ceil((Math.trunc(base_width * digit_width) + 5) / 8) * 8
                : 64;
        // Columns: one width per column, 16,384 of them at most.
        const widths = new Float64Array(LAST_COLUMN + 1);
        for (let col = 0; col <= LAST_COLUMN; col += 1) {
            const chars = column_chars[col];
            widths[col] = column_hidden[col] === 1 ? 0 : Number.isNaN(chars) ? default_column : width_pixels(chars);
        }
        const column_edges = new Float64Array(LAST_COLUMN + 2);
        for (let col = 0; col <= LAST_COLUMN; col += 1) column_edges[col + 1] = column_edges[col] + widths[col];
        return {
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
                return { col: low, offset: Math.max(0, Math.min(x - column_edges[low], Math.max(0, widths[low] - 1))) };
            },
            row_at,
            width: column_edges[LAST_COLUMN + 1],
            height: row_y(LAST_ROW + 1),
        };
    };
}

/** {@link worksheet_geometry_reader} for one digit width; throws when unreadable. */
export function worksheet_geometry(xml: Uint8Array, digit_width = MAX_DIGIT_WIDTH): SheetGeometry {
    const reader = worksheet_geometry_reader(xml);
    if (reader === undefined) throw new Error('The worksheet could not be read');
    return reader(digit_width);
}

/**
 * A note box's `Anchor` (left column, offset, top row, offset, right column,
 * offset, bottom row, offset) moved with its note from one cell to another:
 * the box keeps its pixel size and its place relative to the cell, and is
 * slid back inside the sheet if it would leave it. A box with a corner in a
 * hidden row or column (where its offset has no pixels), or one that can't
 * keep its size where it lands (rows hidden by default), moves by whole
 * cells instead, as Excel moves a shape with its cells. Undefined when an
 * offset runs past the edge of its own shown cell, in this geometry, or the
 * shifted box would leave the sheet.
 */
export function moved_anchor(
    values: readonly number[],
    geometry: SheetGeometry,
    from: { readonly row: number; readonly col: number },
    to: { readonly row: number; readonly col: number },
): number[] | undefined {
    const [left_col, left_off, top_row, top_off, right_col, right_off, bottom_row, bottom_off] = values;
    const column_width = (col: number) => geometry.column_x(col + 1) - geometry.column_x(col);
    const row_height = (row: number) => geometry.row_y(row + 1) - geometry.row_y(row);
    const sizes = [column_width(left_col), row_height(top_row), column_width(right_col), row_height(bottom_row)];
    const offsets = [left_off, top_off, right_off, bottom_off];
    if (offsets.some((offset, index) => sizes[index] > 0 && offset > sizes[index])) return undefined;
    const by_cells = () => {
        const shift = [to.col - from.col, 0, to.row - from.row, 0, to.col - from.col, 0, to.row - from.row, 0];
        const out = values.map((value, index) => value + shift[index]);
        if (out[0] < 0 || out[4] > LAST_COLUMN || out[2] < 0 || out[6] > LAST_ROW) return undefined;
        // An offset can't run past the shown cell it lands in; in a hidden
        // one it is kept, as the source kept it.
        const clip = (offset: number, size: number) => size > 0 ? Math.min(offset, size) : offset;
        out[1] = clip(out[1], column_width(out[0]));
        out[5] = clip(out[5], column_width(out[4]));
        out[3] = clip(out[3], row_height(out[2]));
        out[7] = clip(out[7], row_height(out[6]));
        return out;
    };
    if (offsets.some((offset, index) => sizes[index] === 0 && offset > 0)) return by_cells();
    const left = geometry.column_x(left_col) + left_off;
    const top = geometry.row_y(top_row) + top_off;
    const width = Math.max(0, geometry.column_x(right_col) + right_off - left);
    const height = Math.max(0, geometry.row_y(bottom_row) + bottom_off - top);
    let x = left + geometry.column_x(to.col) - geometry.column_x(from.col);
    let y = top + geometry.row_y(to.row) - geometry.row_y(from.row);
    const clamped_x = Math.max(0, Math.min(x, geometry.width - 1 - width));
    const clamped_y = Math.max(0, Math.min(y, geometry.height - 1 - height));
    // A box that would leave the shown sheet short of the grid's edge (rows
    // hidden by default end it early) moves by cells, not back up the sheet.
    if (clamped_x !== x || clamped_y !== y) {
        const shifted = by_cells();
        if (shifted !== undefined) return shifted;
    }
    x = clamped_x;
    y = clamped_y;
    const start_x = geometry.column_at(Math.max(0, x));
    const start_y = geometry.row_at(Math.max(0, y));
    const end_x = geometry.column_at(Math.max(0, x) + width);
    const end_y = geometry.row_at(Math.max(0, y) + height);
    const out = [start_x.col, start_x.offset, start_y.row, start_y.offset, end_x.col, end_x.offset, end_y.row, end_y.offset];
    if (out.some((value) => !Number.isSafeInteger(value) || value < 0)) return undefined;
    const moved_left = geometry.column_x(start_x.col) + start_x.offset;
    const moved_top = geometry.row_y(start_y.row) + start_y.offset;
    if (geometry.column_x(end_x.col) + end_x.offset - moved_left !== width
        || geometry.row_y(end_y.row) + end_y.offset - moved_top !== height) return by_cells();
    return out;
}

/**
 * The default font's widest digit in pixels, read from where the drawing's
 * own boxes sit: a box's `margin-left` and `width` in points and its `Anchor`
 * name the same pixels only for the font Excel laid the sheet out with. The
 * width that agrees with the most of them, 7 (Calibri 11) on a tie or when
 * no box says.
 */
export function inferred_digit_width(
    geometry_for: (digit_width: number) => SheetGeometry,
    samples: readonly NoteBoxSample[],
): number {
    if (samples.length === 0) return MAX_DIGIT_WIDTH;
    // One margin on boxes at different places (Apache POI writes 59.25pt on
    // every box) says nothing about the font.
    if (samples.length > 1 && samples.every(({ left_points }) => left_points === samples[0].left_points)
        && samples.some(({ values }) => values[0] !== samples[0].values[0] || values[1] !== samples[0].values[1])) {
        return MAX_DIGIT_WIDTH;
    }
    let best = MAX_DIGIT_WIDTH;
    let best_score = -1;
    const near = (pixels: number, points: number) => Math.abs(pixels - (points * 4) / 3) < 0.5;
    for (const digit_width of [MAX_DIGIT_WIDTH, ...Array.from({ length: 63 }, (_, index) => index + 1)]) {
        const geometry = geometry_for(digit_width);
        let score = 0;
        for (const { values, left_points, width_points } of samples) {
            const left = geometry.column_x(values[0]) + values[1];
            if (near(left, left_points)) score += 1;
            if (width_points !== undefined && near(geometry.column_x(values[4]) + values[5] - left, width_points)) score += 1;
        }
        if (score > best_score) {
            best = digit_width;
            best_score = score;
        }
    }
    return best;
}

/** What one box's style says of where it is, beside its `Anchor` values. */
export interface NoteBoxSample {
    readonly values: readonly number[];
    readonly left_points: number;
    readonly width_points?: number;
}

/** A Note shape's `margin-left` in points, when its style gives one. */
export function style_left_points(style: string): number | undefined {
    const match = /(?:^|;)\s*margin-left\s*:\s*(-?[0-9.]+)\s*pt/i.exec(style);
    return match === null ? undefined : Number(match[1]);
}

/** A Note shape's `width` in points, when its style gives one. */
export function style_width_points(style: string): number | undefined {
    const match = /(?:^|;)\s*width\s*:\s*([0-9.]+)\s*pt/i.exec(style);
    return match === null ? undefined : Number(match[1]);
}

/**
 * A Note shape's `style` with its `margin-left` and `margin-top` (the box's
 * top-left corner in points, which Excel writes alongside the `Anchor`) set
 * to where `values` place it. Other units, and every other property, are
 * left as written.
 */
export function moved_shape_style(style: string, values: readonly number[], geometry: SheetGeometry): string {
    const points = (pixels: number) => String(Number((pixels * 0.75).toFixed(2)));
    const left = points(geometry.column_x(values[0]) + values[1]);
    const top = points(geometry.row_y(values[2]) + values[3]);
    return style
        .replace(/(^|;)(\s*margin-left\s*:\s*)-?[0-9.]+(\s*pt)/i, (_m, lead, name, unit) => `${lead}${name}${left}${unit}`)
        .replace(/(^|;)(\s*margin-top\s*:\s*)-?[0-9.]+(\s*pt)/i, (_m, lead, name, unit) => `${lead}${name}${top}${unit}`);
}

/** `values` written back into an `Anchor`'s text, keeping its separators. */
export function anchor_text(original: string, values: readonly number[]): string {
    let index = 0;
    return original.replace(/\d+/g, () => String(values[index++]));
}
