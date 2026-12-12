/** Chart formulas name concrete cells, including when written without '$'.
 * Caches, drawing geometry and all non-source XML stay as stored. */
import { shallow_tree, type Node } from './ooxml-element-tree';
import { rels_path_for_part, scan_relationships_document } from './ooxml-relationships';
import { get_attr } from './ooxml-xml';
import { find_first_element_by_local_name, index_of_bytes, utf8_text } from './ooxml-worksheet-scan';
import { MAX_WORKBOOK_FILE_BYTES, MAX_XLSX_FORMULA_CHARACTERS } from './spreadsheet-safety';
import { apply_utf8_splices, encode_xml } from './xlsx-cell-write';
import {
    a1_column_letters, find_sheet_index, formula_delimiters_balanced, formula_reference_tokens,
    parenthesis_depth_exceeds, type FormulaReferenceToken,
} from './xlsx-formula';
import type { RuleMoves } from './xlsx-rule-move';
import {
    CHART_EX_RELATIONSHIP, element_formula_text, relationship_key, resolve_target, xml_byte_encoding,
} from './xlsx-structural-support';
import type { ZipPackage } from './zip-package';

const CHART = new Set([
    'http://schemas.openxmlformats.org/drawingml/2006/chart',
    'http://purl.oclc.org/ooxml/drawingml/chart',
    'http://schemas.microsoft.com/office/drawing/2014/chartex',
    'http://schemas.microsoft.com/office/drawing/2012/chart',
    'http://schemas.microsoft.com/office/drawing/2014/chart',
]);
const wrappers = new Set(['fullRef', 'levelRef', 'formulaRef']);
const slot = (n: Node) => CHART.has(n.namespace)
    && (n.local === 'f' || n.local === 'sqref' || wrappers.has(n.local));

interface Source {
    start: number;
    end: number;
    text: string;
    full: boolean;
    refs: readonly FormulaReferenceToken[];
}

function linked(xml: Uint8Array, node: Node, ids: ReadonlySet<string>): boolean {
    const tag = utf8_text(xml, node.start, node.tag_end + 1);
    for (const [prefix, uri] of node.scope) {
        if (relationship_key(uri + '/id') === 'id' && ids.has(get_attr(tag, prefix + ':id') ?? '')) return true;
    }
    return false;
}

function sources(xml: Uint8Array, moves: RuleMoves, shapes: ReadonlySet<string>): Source[][] {
    // Discard cache points on close. Keep the paths to source slots so
    // fullRef, formulaRef, levelRef and f share their enclosing reference.
    const root = shallow_tree(xml, Infinity, {
        scope: local => local === 'userShapes',
        retain(n) {
            if (n.local === 'userShapes' && CHART.has(n.namespace) && !linked(xml, n, shapes)) {
                moves.refuse('is missing its user-shapes drawing relationship');
            }
            return n.children.length > 0 || slot(n);
        },
    });
    if (!root || root.local !== 'chartSpace' || !CHART.has(root.namespace)) {
        return moves.refuse('has unreadable chart XML');
    }
    const groups: Source[][] = [];
    const pending: { node: Node; group?: Source[]; full: boolean }[] = [{ node: root, full: false }];
    while (pending.length) {
        let { node, group, full } = pending.pop()!;
        if (CHART.has(node.namespace) && (['numRef', 'strRef', 'multiLvlStrRef'].includes(node.local)
            || (!group && node.local === 'ext'))) {
            group = [];
            groups.push(group);
        }
        if (slot(node)) {
            full ||= node.local === 'fullRef';
            if (!wrappers.has(node.local) || !node.children.length) {
                const start = node.tag_end + 1, end = node.inner_end;
                const text = element_formula_text(xml, { start: node.start, inner_start: start, inner_end: end, end });
                if (!text?.trim() || text.replace(/^=/, '').length > MAX_XLSX_FORMULA_CHARACTERS
                    || !formula_delimiters_balanced(text) || parenthesis_depth_exceeds(text)) {
                    return moves.refuse('has an unreadable chart source formula');
                }
                const { references, issues } = formula_reference_tokens(text, { includeSpillAnchors: true });
                if (issues.length || !validSource(text, references)) {
                    return moves.refuse('has a chart source that cannot safely follow the cut');
                }
                const source = { start, end, text, full, refs: references };
                if (group) group.push(source);
                else groups.push([source]);
                continue;
            }
            if (node.children.length !== 1 || node.children[0].local !== 'sqref') {
                return moves.refuse('has an unreadable full chart reference');
            }
        }
        for (const child of node.children) pending.push({ node: child, group, full });
    }
    return groups;
}

// The lexer deliberately skips names, structured references and external
// workbooks. Accept them as operands, but never silently skip a broken range.
function validSource(text: string, refs: readonly FormulaReferenceToken[]): boolean {
    let rest = '', cursor = 0;
    for (const ref of refs) {
        rest += text.slice(cursor, ref.start) + 'Ref';
        cursor = ref.end + Number(text[ref.end] === '#');
    }
    rest += text.slice(cursor);
    const token = /(?:'(?:[^']|'')+'|\[[^\]]+\][^!(),]*|[\p{L}\p{N}_.\\]+)!|"(?:[^"]|"")*"|\[.+\]/gu;
    // Mask quoted constants, qualifiers and structured column lists before
    // checking the separators of a union.
    const bare = rest.trim().replace(/^=/, '').replaceAll('#REF!', 'Ref')
        .replace(token, t => t.endsWith('!') ? '' : 'Name');
    return bare.replace(/[()]/g, '').split(',').every(part =>
        /^(?:[\p{L}_\\][\p{L}\p{N}_.\\]*|#REF!|\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?)$/u.test(part.trim()));
}

function area(ref: FormulaReferenceToken) {
    const [a, b = a] = ref.corners;
    const r1 = a.row?.value ?? 1, r2 = b.row?.value ?? 1_048_576;
    const c1 = a.column?.value ?? 1, c2 = b.column?.value ?? 16_384;
    return {
        firstRow: Math.min(r1, r2) - 1, lastRow: Math.max(r1, r2) - 1,
        firstColumn: Math.min(c1, c2) - 1, lastColumn: Math.max(c1, c2) - 1,
    };
}

type Delta = { row: number; col: number };
const still: Delta = { row: 0, col: 0 };

function translation(ref: FormulaReferenceToken, hosts: ReadonlySet<number>, moves: RuleMoves): Delta {
    const box = area(ref);
    if (ref.sheetName !== undefined) return moves.absolute(find_sheet_index(moves.names, ref.sheetName), box);
    let result: Delta | undefined;
    // A chartsheet (-1) provides no worksheet context. An unqualified
    // reference can stand there only when no worksheet would change it.
    for (const sheet of hosts.has(-1) ? moves.names.keys() : hosts) {
        moves.charge();
        const d = moves.absolute(sheet, box);
        if ((hosts.has(-1) && (d.row || d.col)) || (result && (result.row !== d.row || result.col !== d.col))) {
            return moves.refuse('has no unambiguous worksheet for an unqualified chart source');
        }
        result = d;
    }
    return result ?? still;
}

function rewrite(source: Source, hosts: ReadonlySet<number>, moves: RuleMoves, forced?: Delta): string {
    let out = '', cursor = 0;
    for (const ref of source.refs) {
        const delta = forced ?? translation(ref, hosts, moves);
        if (!delta.row && !delta.col) continue;
        for (const { column, row } of ref.corners) {
            if (column && delta.col) {
                out += source.text.slice(cursor, column.start) + a1_column_letters(column.value + delta.col);
                cursor = column.end;
            }
            if (row && delta.row) {
                out += source.text.slice(cursor, row.start) + (row.value + delta.row);
                cursor = row.end;
            }
        }
    }
    if (!cursor) return source.text;
    out += source.text.slice(cursor);
    if (out.replace(/^=/, '').length > MAX_XLSX_FORMULA_CHARACTERS) {
        moves.refuse('would exceed Excel’s chart formula length limit');
    }
    return out;
}

export function move_chart_sources(
    xml: Uint8Array, path: string, hosts: ReadonlySet<number>, moves: RuleMoves,
    shapes: ReadonlySet<string> = new Set(),
): Uint8Array {
    moves.at(`chart "${path}"`);
    const edits: { start: number; end: number; text: string }[] = [];
    for (const group of sources(xml, moves, shapes)) {
        const full = group.filter(s => s.full);
        let delta: Delta | undefined;
        if (full.length && group.length > 1) {
            if (full.length !== 1 || full[0].refs.length !== 1) {
                if (group.every(s => !s.refs.length)) continue; // external workbook or defined name
                return moves.refuse('has an ambiguous full chart reference');
            }
            const origin = full[0].refs[0];
            const bounds = area(origin);
            delta = translation(origin, hosts, moves);
            for (const source of group) {
                for (const ref of source.refs) {
                    const b = area(ref);
                    if ((origin.sheetName && ref.sheetName
                        && find_sheet_index(moves.names, origin.sheetName) !== find_sheet_index(moves.names, ref.sheetName))
                        || b.firstColumn < bounds.firstColumn || b.lastColumn > bounds.lastColumn
                        || b.firstRow < bounds.firstRow || b.lastRow > bounds.lastRow) {
                        return moves.refuse('has inconsistent visible and full chart references');
                    }
                }
            }
        }
        for (const source of group) {
            const text = rewrite(source, hosts, moves, delta);
            if (text === source.text) continue;
            const encoded = encode_xml(text);
            moves.reserve(Math.max(0, Buffer.byteLength(encoded) - (source.end - source.start)));
            edits.push({ start: source.start, end: source.end, text: encoded });
        }
    }
    const size = edits.reduce((n, e) => n + Buffer.byteLength(e.text) - (e.end - e.start), xml.length);
    if (size > MAX_WORKBOOK_FILE_BYTES) moves.refuse('would exceed the chart part size limit');
    return apply_utf8_splices(xml, edits);
}

interface Link { id: string; path?: string }

function unreadable(path: string, what: string): never {
    throw new Error(`Can't save this cut: ${what} in "${path}". Undo the cut, or move the cells in Excel.`);
}

/** Read even UTF-16 parts for discovery. Only a changed chart has to
 * pass the package writer's UTF-8 checks on its original bytes. */
function readable(raw: Uint8Array): Uint8Array {
    const { encoding } = xml_byte_encoding(raw);
    return encoding === 'utf-8' ? raw : Buffer.from(new TextDecoder(encoding).decode(raw));
}

function links(zip: ZipPackage, path: string, kinds: string[]): Link[] {
    const rels = rels_path_for_part(path);
    const raw = zip.read(rels);
    if (!raw) return [];
    const doc = scan_relationships_document(utf8_text(readable(raw)));
    if (!doc) return unreadable(rels, 'cannot read chart relationships');
    const ids = new Set<string>(), duplicates = new Set<string>();
    const result: Link[] = [];
    for (const { openTag } of doc.relationships) {
        const id = get_attr(openTag, 'Id') ?? '';
        if (ids.has(id)) duplicates.add(id);
        ids.add(id);
        const kind = relationship_key(get_attr(openTag, 'Type') ?? '');
        if (!kinds.includes(kind)) continue;
        const target = get_attr(openTag, 'Target');
        if (!target || !id) return unreadable(rels, 'incomplete chart relationship');
        if (get_attr(openTag, 'TargetMode') === 'External') result.push({ id });
        else {
            const part = resolve_target(path, target);
            const stored = zip.find_part_name(part);
            if (!stored) return unreadable(rels, `missing chart or drawing part "${part}"`);
            result.push({ id, path: stored });
        }
    }
    if (result.some(link => duplicates.has(link.id))) return unreadable(rels, 'ambiguous chart relationships');
    return result;
}

/** Follow internal package links, never guessed filenames. Cache each
 * adjacency list, but propagate every worksheet host through shared parts. */
export function moved_chart_parts(
    zip: ZipPackage, parts: readonly { path: string }[], worksheet: (index: number) => Uint8Array,
    getMoves: () => RuleMoves, checkEncoding: (raw: Uint8Array, path: string) => void,
): { path: string; bytes: Uint8Array }[] {
    const pending: { path: string; host: number; chart: boolean }[] = [];
    const sheet = (path: string, host: number, xml: Uint8Array) => {
        const drawings = links(zip, path, ['drawing']);
        if (!drawings.length && index_of_bytes(xml, 'drawing') >= 0 && find_first_element_by_local_name(xml, 'drawing')) {
            unreadable(path, 'missing drawing relationship');
        }
        for (const link of drawings) if (link.path) pending.push({ path: link.path, host, chart: false });
    };
    parts.forEach(({ path }, host) => sheet(path, host, worksheet(host)));
    for (const { path } of links(zip, 'xl/workbook.xml', ['chartsheet'])) {
        if (path) sheet(path, -1, readable(zip.read(path)!));
    }
    const visited = new Map<string, { hosts: Set<number>; children: Link[]; chart: boolean }>();
    while (pending.length) {
        const { path, host, chart } = pending.pop()!;
        let part = visited.get(path);
        if (!part) {
            const children = links(zip, path, chart ? ['chartUserShapes'] : ['chart', CHART_EX_RELATIONSHIP]);
            if (!chart) {
                const xml = readable(zip.read(path)!);
                const ids = new Set(children.map(link => link.id));
                const root = shallow_tree(xml, Infinity, {
                    scope: local => local === 'chart',
                    retain(node) {
                        if (node.local === 'chart' && CHART.has(node.namespace) && !linked(xml, node, ids)) {
                            unreadable(path, 'missing chart relationship');
                        }
                        return false;
                    },
                });
                if (!root) unreadable(path, 'cannot read the chart drawing');
            }
            part = { hosts: new Set(), children, chart };
            visited.set(path, part);
        }
        if (part.chart !== chart) unreadable(path, 'one part is both a chart and a drawing');
        if (part.hosts.has(host)) continue;
        part.hosts.add(host);
        for (const link of part.children) if (link.path) pending.push({ path: link.path, host, chart: !chart });
    }
    const changes: { path: string; bytes: Uint8Array }[] = [];
    for (const [path, { chart, hosts, children }] of visited) {
        if (!chart) continue;
        const raw = zip.read(path)!;
        const xml = readable(raw);
        const bytes = move_chart_sources(xml, path, hosts, getMoves(), new Set(children.map(link => link.id)));
        if (bytes === xml) continue;
        checkEncoding(raw, path);
        changes.push({ path: '/' + path, bytes });
    }
    return changes;
}
