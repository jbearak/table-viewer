/** Chart formulas name concrete cells, including when written without '$'.
 * Caches, drawing geometry and all non-source XML stay as stored. */
import { shallow_tree, type Node } from './ooxml-element-tree';
import { rels_path_for_part, scan_relationships_document } from './ooxml-relationships';
import { get_attr } from './ooxml-xml';
import { index_of_bytes, utf8_text } from './ooxml-worksheet-scan';
import { MAX_WORKBOOK_FILE_BYTES, MAX_XLSX_FORMULA_CHARACTERS } from './spreadsheet-safety';
import { apply_utf8_splices, encode_xml } from './xlsx-cell-write';
import {
    a1_column_letters, a1_formula_reference_at, find_sheet_index, formula_delimiters_balanced,
    formula_reference_tokens, parenthesis_depth_exceeds, type FormulaReferenceIssue, type FormulaReferenceToken,
} from './xlsx-formula';
import type { RuleMoves } from './xlsx-rule-move';
import {
    CHART_EX_RELATIONSHIP, element_formula_text, formula_targets, relationship_key, resolve_target, xml_byte_encoding,
} from './xlsx-structural-support';
import { parse_workbook_xml } from './parse-xlsx';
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

type Hosts = () => ReadonlySet<number>;
type Ref = FormulaReferenceToken;

interface Scope {
    parent?: Scope;
    anchors: Ref[];
    reference: boolean;
}

interface Source {
    start: number;
    end: number;
    text: string;
    scope?: Scope;
    refs: readonly Ref[];
}

// Discard cache points on close. Keep only the paths to chart sources.
function scanPart(xml: Uint8Array, chart: boolean, ids: Set<string>): Node | undefined {
    const link = chart ? 'userShapes' : 'chart';
    const root = shallow_tree(xml, Infinity, {
        scope: local => local === link,
        retain(node) {
            if (node.local === link && CHART.has(node.namespace)) relationshipId(xml, node, ids);
            return chart && (node.children.length > 0 || slot(node));
        },
    });
    if (chart && (!root || root.local !== 'chartSpace' || !CHART.has(root.namespace))) return;
    return root;
}

function hostAffected(hosts: Hosts, moves: RuleMoves): boolean {
    for (const host of hosts()) {
        moves.charge();
        if (host === -1 || moves.hasMoves(host)) return true;
    }
    return false;
}

// For unsupported operands, refuse only if this cut can reach them.
function affected(text: string, issue: FormulaReferenceIssue, hosts: Hosts, moves: RuleMoves): boolean {
    const operand = text.slice(issue.start, issue.end);
    const tail = operand.slice(operand.lastIndexOf('!') + 1);
    // S1:Other!A1 can also lex as a range from cell S1.
    const span = issue.kind === 'mixedSheets' && issue.worksheets.length === 3 && issue.worksheets[0] === undefined;
    const sheets = span ? issue.worksheets.slice(1) : issue.worksheets;
    if (span || issue.kind === 'threeDimensional') {
        const [first, last] = sheets.map(s => s === undefined ? -1 : find_sheet_index(moves.names, s));
        const cells = a1_formula_reference_at(tail, 0);
        const known = first >= 0 && last >= 0;
        for (const i of moves.cutSheets()) {
            moves.charge();
            if (known && (i < Math.min(first, last) || i > Math.max(first, last))) continue;
            if (!cells || cells.length !== tail.length) return true;
            const d = moves.absolute(i, cells.reference);
            if (d.row || d.col) return true;
        }
        return false;
    }
    const rc = issue.kind === 'r1c1' && /^R(\d+)C(\d+)$/i.exec(tail);
    const touches = (sheet: number) => {
        if (!rc) return moves.hasMoves(sheet);
        const row = +rc[1] - 1, col = +rc[2] - 1;
        const d = moves.absolute(sheet, { firstRow: row, lastRow: row, firstColumn: col, lastColumn: col });
        return !!(d.row || d.col);
    };
    return !sheets.length || sheets.some(s => {
        if (s !== undefined) return touches(find_sheet_index(moves.names, s));
        const owners = hosts();
        for (const host of owners.has(-1) ? moves.cutSheets() : owners) {
            moves.charge();
            if (touches(host)) return true;
        }
        return false;
    });
}

function mayReadCut(text: string, hosts: Hosts, moves: RuleMoves): boolean {
    const targets = formula_targets(text);
    return targets.everySheet || [...targets.sheets].some(s => moves.hasMoves(find_sheet_index(moves.names, s)))
        || ((targets.unqualified || !targets.sheets.size) && hostAffected(hosts, moves));
}

function operands(text: string, hosts: Hosts, moves: RuleMoves): readonly Ref[] {
    // Preserve offsets into the original text. [0] means this workbook,
    // unlike [1] etc. A '?' can continue a defined name (even B2?).
    // Some producers omit quotes around a spaced sheet name.
    let input = text.replaceAll('?', '_').replace(/(^|[=,(\s])('?)\[0\](?=[^!(),]*!)/g, '$1   $2')
        .replace(/(\d)#(?=\s*(?:[,)]|$))/g, '$1 ');
    const bang = input.indexOf('!');
    const prefix = bang < 0 ? '' : input.slice(0, bang).trimStart().replace(/^=/, '').trimStart();
    const spaced = prefix.includes(' ') && find_sheet_index(moves.names, prefix) >= 0;
    if (spaced) input = input.replace(prefix, '_'.repeat(prefix.length));
    const { references, issues } = formula_reference_tokens(input, { includeSpillAnchors: true });
    if (issues.some(issue => affected(input, issue, hosts, moves))) {
        return moves.refuse('has a chart source that cannot safely follow the cut');
    }
    if (!issues.length && !validSource(input, references) && mayReadCut(input, hosts, moves)) {
        return moves.refuse('has a chart source that cannot safely follow the cut');
    }
    if (spaced && references[0]?.sheetName === '_'.repeat(prefix.length)) {
        return [{ ...references[0], sheetName: prefix }, ...references.slice(1)];
    }
    return references;
}

function sources(xml: Uint8Array, root: Node, hosts: Hosts, moves: RuleMoves): Source[][] {
    const groups: Source[][] = [];
    const pending: { node: Node; group?: Source[]; scope?: Scope; full: boolean }[] = [{ node: root, full: false }];
    while (pending.length) {
        let { node, scope, group, full } = pending.pop()!;
        if (CHART.has(node.namespace)) {
            const reference = ['numRef', 'strRef', 'multiLvlStrRef'].includes(node.local);
            if (reference || ['ser', 'val', 'cat', 'xVal', 'yVal', 'bubbleSize', 'tx'].includes(node.local)
                || (!scope && node.local === 'ext')) {
                scope = { parent: scope, anchors: [], reference };
                if (!group) {
                    group = [];
                    groups.push(group);
                }
            }
        }
        if (slot(node)) {
            full ||= node.local === 'fullRef' || node.local === 'formulaRef';
            if (!wrappers.has(node.local) || !node.children.length) {
                const start = node.tag_end + 1, end = node.inner_end;
                const text = element_formula_text(xml, { start: node.start, inner_start: start, inner_end: end, end });
                if (!text?.trim() || text.replace(/^=/, '').length > MAX_XLSX_FORMULA_CHARACTERS
                    || !formula_delimiters_balanced(text) || parenthesis_depth_exceeds(text)) {
                    if (text && !mayReadCut(text, hosts, moves)) continue;
                    return moves.refuse('has an unreadable chart source formula');
                }
                const refs = operands(text, hosts, moves);
                if (full) scope?.anchors.push(...refs);
                const source = { start, end, text, scope, refs };
                if (group) group.push(source);
                else groups.push([source]);
                continue;
            }
            if (node.children.length !== 1 || node.children[0].local !== 'sqref') {
                return moves.refuse('has an unreadable full chart reference');
            }
        }
        for (const child of node.children) pending.push({ node: child, group, scope, full });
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
    const token = /(?:'(?:[^']|'')+'|\[[^\]]+\][^!(),]*|[\p{L}\p{N}\p{M}_.?\\]+)!|"(?:[^"]|"")*"|\[.+\]/gu;
    // Mask quoted constants, qualifiers and structured column lists before
    // checking the separators of a union.
    const bare = rest.trim().replace(/^=/, '').replaceAll('#REF!', 'Ref')
        .replace(token, t => t.endsWith('!') ? '' : 'Name');
    return bare.replace(/[()]/g, '').split(',').every(part =>
        /^(?:[\p{L}_\\][\p{L}\p{N}\p{M}_.?\\]*|#REF!|\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?)$/u.test(part.trim()));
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

function contains(a: ReturnType<typeof area>, b: ReturnType<typeof area>): boolean {
    return a.firstColumn <= b.firstColumn && a.lastColumn >= b.lastColumn
        && a.firstRow <= b.firstRow && a.lastRow >= b.lastRow;
}

// A filtered series can put a full source beside a visible range, on the
// enclosing value/category, or on the series. Match each union member to
// its enclosing area. Equivalent Choice/Fallback operands share a shift.
function shifts(group: Source[], host: number, moves: RuleMoves): Map<Ref, Delta> {
    const sheet = (ref: Ref) => ref.sheetName === undefined ? host : find_sheet_index(moves.names, ref.sheetName);
    const result = new Map<Ref, Delta>();
    const blocked = new Set<Ref>();
    for (const source of group) {
        for (const ref of source.refs) {
            const index = sheet(ref), box = area(ref);
            let origin: Ref | undefined;
            const other: Ref[] = [];
            for (let scope = source.scope; scope; scope = scope.parent) {
                for (const anchor of scope.anchors) {
                    moves.charge();
                    const bounds = area(anchor);
                    if (!contains(bounds, box)) continue;
                    if (sheet(anchor) !== index) other.push(anchor);
                    else if (!origin || contains(bounds, area(origin))) origin = anchor;
                }
            }
            if (!origin && other.length) {
                // The visible and full spellings refer to different sheets.
                blocked.add(ref);
                for (const anchor of other) blocked.add(anchor);
            }
            const delta = moves.absolute(index, origin ? area(origin) : box);
            const scope = source.scope;
            if (!origin && !other.length && scope?.reference && scope.anchors.length && (delta.row || delta.col)) {
                return moves.refuse('has inconsistent visible and full chart references');
            }
            result.set(ref, delta);
        }
    }
    for (const ref of blocked) result.set(ref, still);
    return result;
}

function translations(group: Source[], hosts: Hosts, moves: RuleMoves): Map<Ref, Delta> {
    if (!group.some(s => s.refs.some(ref => ref.sheetName === undefined))) return shifts(group, -1, moves);
    const owners = hosts();
    const unknown = owners.has(-1);
    let result: Map<Ref, Delta> | undefined;
    for (const host of unknown ? moves.names.keys() : owners) {
        const current = shifts(group, host, moves);
        for (const [ref, d] of current) {
            moves.charge();
            const prev = result?.get(ref);
            if ((unknown && ref.sheetName === undefined && (d.row || d.col))
                || (prev && (prev.row !== d.row || prev.col !== d.col))) {
                return moves.refuse('has no unambiguous worksheet for an unqualified chart source');
            }
        }
        result = current;
    }
    return result ?? new Map();
}

function rewrite(source: Source, deltas: Map<Ref, Delta>, moves: RuleMoves): string {
    let out = '', cursor = 0;
    for (const ref of source.refs) {
        const delta = deltas.get(ref) ?? still;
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
): Uint8Array {
    if (!moves.hasCuts) return xml;
    const root = scanPart(xml, true, new Set());
    if (!root) return unreadable(path, 'cannot read the chart');
    return rewriteChart(xml, path, () => hosts, moves, root);
}

function rewriteChart(xml: Uint8Array, path: string, hosts: Hosts, moves: RuleMoves, root: Node): Uint8Array {
    moves.at(`chart "${path}"`);
    const edits: { start: number; end: number; text: string }[] = [];
    for (const group of sources(xml, root, hosts, moves)) {
        const deltas = translations(group, hosts, moves);
        for (const source of group) {
            const text = rewrite(source, deltas, moves);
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

function unreadable(path: string, what: string): never {
    throw new Error(`Can't save this cut: ${what} in "${path}". Undo the cut, or move the cells in Excel.`);
}

function readable(raw: Uint8Array): Uint8Array {
    const { encoding } = xml_byte_encoding(raw);
    return encoding === 'utf-8' ? raw : Buffer.from(new TextDecoder(encoding).decode(raw));
}

// A relationship table can contain old, unused records. Only a live,
// namespace-qualified id selects a target. An unmatched id selects nothing.
function links(zip: ZipPackage, path: string, ids: Set<string>, kinds: string[]): string[] {
    if (!ids.size) return [];
    const rels = rels_path_for_part(path);
    const raw = zip.read(rels);
    if (!raw) return [];
    const doc = scan_relationships_document(utf8_text(readable(raw)));
    if (!doc) return unreadable(rels, 'cannot read chart relationships');
    const seen = new Set<string>(), duplicates = new Set<string>();
    const result = new Map<string, string>();
    for (const { openTag } of doc.relationships) {
        const id = get_attr(openTag, 'Id') ?? '';
        if (!ids.has(id)) continue;
        if (seen.has(id)) duplicates.add(id);
        seen.add(id);
        const kind = relationship_key(get_attr(openTag, 'Type') ?? '');
        if (!kinds.includes(kind) || get_attr(openTag, 'TargetMode') === 'External') continue;
        const target = get_attr(openTag, 'Target');
        if (!target) return unreadable(rels, 'incomplete chart relationship');
        const part = resolve_target(path, target);
        const stored = zip.find_part_name(part);
        if (!stored) return unreadable(rels, `missing chart or drawing part "${part}"`);
        result.set(id, stored);
    }
    for (const id of duplicates) if (result.has(id)) unreadable(rels, 'ambiguous chart relationships');
    return [...new Set(result.values())];
}

function relationshipId(xml: Uint8Array, node: Node, ids: Set<string>): void {
    const tag = utf8_text(xml, node.start, node.tag_end + 1);
    for (const [prefix, uri] of node.scope) {
        if (!prefix || relationship_key(uri + '/id') !== 'id') continue;
        const id = get_attr(tag, prefix + ':id');
        if (id) ids.add(id);
    }
}

const MAIN = new Set([
    'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
    'http://purl.oclc.org/ooxml/spreadsheetml/main',
]);
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';

function drawingIds(xml: Uint8Array): Set<string> {
    const ids = new Set<string>();
    if (index_of_bytes(xml, 'drawing') < 0) return ids;
    // Normally the drawing is a direct child. Avoid decoding every cell's
    // attributes just to find it at the end of a large worksheet.
    shallow_tree(xml, index_of_bytes(xml, 'AlternateContent') < 0 ? 2 : Infinity, {
        keep: (local, ns, depth) => depth === 1 || ns === MC || (local === 'drawing' && MAIN.has(ns)),
        scope: local => local === 'drawing',
        retain(node) {
            if (node.local === 'drawing' && MAIN.has(node.namespace)) relationshipId(xml, node, ids);
            return false;
        },
    });
    return ids;
}

interface Part {
    path: string;
    chart: boolean;
    direct: Set<number>;
    parents: Part[];
    resolved?: ReadonlySet<number>;
}

// Follow parent edges only for unqualified operands. Charts of one drawing
// share its host set, even when the drawing appears on hundreds of sheets.
function hostsOf(part: Part, moves: RuleMoves): ReadonlySet<number> {
    if (part.resolved) return part.resolved;
    if (!part.parents.length) return part.direct;
    if (part.chart && part.parents.length === 1) return hostsOf(part.parents[0], moves);
    const hosts = new Set<number>(), seen = new Set<Part>();
    const pending = [part];
    while (pending.length) {
        const current = pending.pop()!;
        if (seen.has(current)) continue;
        seen.add(current);
        moves.charge(1 + current.direct.size + current.parents.length);
        for (const host of current.direct) hosts.add(host);
        for (const parent of current.parents) pending.push(parent);
    }
    part.resolved = hosts;
    return hosts;
}

/** Discover each reachable part once, including cycles through user shapes.
 * Keep the reverse edges until all hosts are known, then rewrite each chart. */
export function moved_chart_parts(
    zip: ZipPackage, parts: readonly { path: string }[], worksheet: (index: number) => Uint8Array,
    getMoves: () => RuleMoves, checkEncoding: (raw: Uint8Array, path: string) => void,
    workbook?: { sheets: readonly { rId: string }[]; hasCuts: boolean },
): { path: string; bytes: Uint8Array }[] {
    // The writer already has the move list. Keep its spatial index lazy on
    // workbooks without charts, and skip discovery entirely for plain edits.
    if (!(workbook?.hasCuts ?? getMoves().hasCuts)) return [];
    const sheets = workbook?.sheets ?? parse_workbook_xml(zip.read_text('/xl/workbook.xml')!).sheets;
    const graph = new Map<string, Part>();
    const discover = (path: string, chart: boolean) => {
        const existing = graph.get(path);
        if (existing && existing.chart !== chart) unreadable(path, 'one part is both a chart and a drawing');
        if (existing) return existing;
        const part: Part = { path, chart, direct: new Set(), parents: [] };
        graph.set(path, part);
        return part;
    };
    const sheet = (path: string, host: number, xml: Uint8Array) => {
        const ids = drawingIds(xml);
        if (!ids.size) return;
        for (const target of links(zip, path, ids, ['drawing'])) discover(target, false).direct.add(host);
    };
    parts.forEach(({ path }, host) => sheet(path, host, worksheet(host)));
    for (const path of links(zip, 'xl/workbook.xml', new Set(sheets.map(s => s.rId)), ['chartsheet'])) {
        sheet(path, -1, readable(zip.read(path)!));
    }
    const charts: { part: Part; raw: Uint8Array; xml: Uint8Array; root: Node }[] = [];
    // Map iteration includes the nodes discovered during the walk.
    for (const part of graph.values()) {
        const { path, chart } = part;
        const raw = zip.read(path)!;
        const xml = readable(raw);
        const ids = new Set<string>();
        const root = scanPart(xml, chart, ids);
        if (!root) unreadable(path, 'cannot read the chart or drawing');
        if (chart) charts.push({ part, raw, xml, root });
        const kinds = chart ? ['chartUserShapes'] : ['chart', CHART_EX_RELATIONSHIP];
        for (const target of links(zip, path, ids, kinds)) discover(target, !chart).parents.push(part);
    }
    const changes: { path: string; bytes: Uint8Array }[] = [];
    for (const { part, raw, xml, root } of charts) {
        const moves = getMoves();
        const bytes = rewriteChart(xml, part.path, () => hostsOf(part, moves), moves, root);
        if (bytes === xml) continue;
        checkEncoding(raw, part.path);
        changes.push({ path: '/' + part.path, bytes });
    }
    return changes;
}
