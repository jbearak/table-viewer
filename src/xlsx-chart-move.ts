/** Chart formulas name concrete cells, including when written without '$'.
 * Caches, drawing geometry and all non-source XML stay as stored. */
import { shallow_tree, type Node } from './ooxml-element-tree';
import { part_name_key, rels_path_for_part, scan_relationships_document } from './ooxml-relationships';
import { get_attr } from './ooxml-xml';
import { index_of_bytes, utf8_text } from './ooxml-worksheet-scan';
import {
    MAX_WORKBOOK_FILE_BYTES, MAX_WORKBOOK_FORMULA_REFERENCES, MAX_XLSX_FORMULA_CHARACTERS,
} from './spreadsheet-safety';
import { apply_utf8_splices, encode_xml } from './xlsx-cell-write';
import {
    a1_column_letters, a1_formula_reference_at, find_sheet_index, formula_delimiters_balanced,
    chart_formula_tokens, parenthesis_depth_exceeds, type FormulaReferenceIssue, type FormulaReferenceToken,
} from './xlsx-formula';
import { AreaIndex } from './xlsx-rule-index';
import type { RuleMoves } from './xlsx-rule-move';
import {
    CHART_EX_RELATIONSHIP, element_formula_text, formula_targets, relationship_key, resolve_target,
    workbook_defined_names, xml_byte_encoding,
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
    full: Ref[];
    formula: Ref[];
    paired: boolean;
}

interface Source {
    start: number;
    end: number;
    text: string;
    scope?: Scope;
    refs: readonly Ref[];
}

const DRAWING = new Set([
    'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing',
    'http://schemas.openxmlformats.org/drawingml/2006/chartDrawing',
    'http://purl.oclc.org/ooxml/drawingml/spreadsheetDrawing',
    'http://purl.oclc.org/ooxml/drawingml/chartDrawing',
]);
const ART = new Set([
    'http://schemas.openxmlformats.org/drawingml/2006/main',
    'http://purl.oclc.org/ooxml/drawingml/main',
]);
const anchors = new Set(['twoCellAnchor', 'oneCellAnchor', 'absoluteAnchor', 'relSizeAnchor', 'absSizeAnchor']);

// Only the graphicData of a drawing frame embeds a chart. In particular,
// never descend into vendor extension payloads or nonvisual properties.
// Compatibility wrappers are transparent to the path on either branch.
function drawingPath() {
    const path: string[] = [];
    return (local: string, ns: string, depth: number) => {
        const parent = path[depth - 1];
        if (ns === MC && ['AlternateContent', 'Choice', 'Fallback'].includes(local)) {
            path[depth] = parent;
            return true;
        }
        path[depth] = local;
        if (depth === 1) return DRAWING.has(ns) && (local === 'wsDr' || local === 'userShapes');
        if (DRAWING.has(ns)) {
            if (anchors.has(local)) return parent === 'wsDr' || parent === 'userShapes';
            return (local === 'graphicFrame' || local === 'grpSp') && (anchors.has(parent) || parent === 'grpSp');
        }
        if (ART.has(ns)) return local === 'graphic' && parent === 'graphicFrame'
            || local === 'graphicData' && parent === 'graphic';
        return CHART.has(ns) && local === 'chart' && parent === 'graphicData';
    };
}

const pairedScopes = new Set(['numRef', 'strRef', 'multiLvlStrRef', 'val', 'cat', 'xVal', 'yVal', 'bubbleSize', 'tx']);
interface Slot {
    start: number;
    inner_start: number;
    inner_end: number;
    end: number;
    scope?: Scope;
    kind?: 'full' | 'formula';
}
// Discover only the relationships needed to resolve hosts. Discard each
// XML node on close, including all formatting, caches and source formulas.
function linkedIds(xml: Uint8Array, chart: boolean, path: string): Set<string> {
    const link = chart ? 'userShapes' : 'chart';
    const ids = new Set<string>();
    const root = shallow_tree(xml, Infinity, {
        keep: chart ? undefined : drawingPath(),
        scope: local => local === link,
        retain(node) {
            if (node.local === link && CHART.has(node.namespace)) relationshipId(xml, node, ids);
            return false;
        },
    });
    if (!root) unreadable(path, 'cannot read the chart or drawing');
    return ids;
}

// A full or filtered reference can follow its visible sibling. Hold at
// most one such group until its closing tag. Ordinary sources, including
// thousands of custom labels, can be processed independently on close.
function scanSources(xml: Uint8Array, path: string, visit: (group: Slot[]) => void): void {
    const coupled = index_of_bytes(xml, 'fullRef') >= 0 || index_of_bytes(xml, 'formulaRef') >= 0;
    interface Frame {
        scope?: Scope;
        group?: Slot[];
        kind?: Slot['kind'];
        children: number;
        child?: string;
    }
    const stack: Frame[] = [];
    const root = shallow_tree(xml, Infinity, {
        keep(local, ns) {
            const parent = stack.at(-1);
            let scope = parent?.scope, group = parent?.group, kind = parent?.kind;
            if (CHART.has(ns)) {
                const paired = pairedScopes.has(local);
                if (coupled && (paired || local === 'ser' || (!scope && local === 'ext'))) {
                    scope = { parent: scope, full: [], formula: [], paired };
                    group ??= [];
                }
                if (local === 'fullRef') kind = 'full';
                if (local === 'formulaRef') kind = 'formula';
            }
            stack.push({ scope, group, kind, children: 0 });
            return true;
        },
        retain(node) {
            const { scope, group, kind, children, child } = stack.pop()!;
            const parent = stack.at(-1)!;
            if (children || slot(node)) {
                parent.children++;
                parent.child = node.local;
            }
            if (slot(node)) {
                if (wrappers.has(node.local) && children) {
                    if (children !== 1 || child !== 'sqref') unreadable(path, 'unreadable full chart reference');
                } else {
                    const source = { start: node.start, inner_start: node.tag_end + 1, inner_end: node.inner_end,
                        end: node.inner_end, scope, kind };
                    if (group) group.push(source);
                    else visit([source]);
                }
            }
            if (group?.length && group !== parent.group) visit(group);
            return false;
        },
    });
    if (!root || root.local !== 'chartSpace' || !CHART.has(root.namespace)) {
        unreadable(path, 'cannot read the chart or drawing');
    }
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

function sources(
    xml: Uint8Array, group: Slot[], hosts: Hosts, moves: RuleMoves, names: ReadonlySet<string>,
): Source[] {
    let remaining = MAX_WORKBOOK_FORMULA_REFERENCES;
    const result: Source[] = [];
    for (const slot of group) {
        const text = element_formula_text(xml, slot);
        if (!text?.trim() || text.replace(/^=/, '').length > MAX_XLSX_FORMULA_CHARACTERS
            || !formula_delimiters_balanced(text) || parenthesis_depth_exceeds(text)) {
            if (text && !mayReadCut(text, hosts, moves)) continue;
            return moves.refuse('has an unreadable chart source formula');
        }
        const { references: refs, issues, invalid } = chart_formula_tokens(text, moves.names, names);
        if (issues.some(issue => affected(text, issue, hosts, moves)) || invalid && mayReadCut(text, hosts, moves)) {
            return moves.refuse('has a chart source that cannot safely follow the cut');
        }
        remaining -= refs.length;
        if (remaining < 0) return moves.refuse('has too many references in one linked chart source group');
        if (slot.kind) slot.scope?.[slot.kind].push(...refs);
        result.push({ start: slot.inner_start, end: slot.inner_end, text, scope: slot.scope, refs });
    }
    return result;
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

type Box = ReturnType<typeof area>;
interface Anchor { box: Box; order: number }

function boxKey(b: Box): string {
    return `${b.firstRow}:${b.firstColumn}:${b.lastRow}:${b.lastColumn}`;
}

// A union member is an independent operand, even inside a larger member.
// Exact matches take precedence. Only visible subsets need a spatial query.
class Anchors {
    private readonly exact = new Map<string, Anchor>();
    private tree?: AreaIndex<Anchor>;

    add(anchor: Anchor): void {
        this.exact.set(boxKey(anchor.box), anchor);
    }

    private combined?: Anchors;

    // Use the same spatial ordering for equal-size enclosing ranges as
    // for a single worksheet. Comparing two independent winners loses
    // that ordering. Each sheet in a scope shares the same local set.
    including(local: Anchors): Anchors {
        if (!this.combined) {
            this.combined = new Anchors();
            for (const a of this.exact.values()) this.combined.add(a);
            for (const a of local.exact.values()) this.combined.add(a);
        }
        return this.combined;
    }

    find(box: Box, moves: RuleMoves): Anchor | undefined {
        moves.charge();
        const exact = this.exact.get(boxKey(box));
        if (exact) return exact;
        this.tree ??= new AreaIndex([...this.exact.values()]);
        let best: Anchor | undefined;
        const better = () => best ? best.order - 1 : Infinity;
        for (const hit of this.tree.query(moves, b => contains(b, box), -Infinity, better)) best = hit;
        return best;
    }
}

// A fullRef governs filtered formulaRef/levelRef representations too.
// Without a fullRef, formulaRef itself supplies the complete source.
function translations(group: Source[], hosts: Hosts, moves: RuleMoves): Map<Ref, Delta> {
    const local = group.some(s => s.refs.some(ref => ref.sheetName === undefined));
    const owners = local ? hosts() : undefined;
    const unknown = owners?.has(-1);
    const sheets = unknown ? [...moves.names.keys()] : owners ? [...owners] : [];
    // A paired scope can disagree on only some of the shared drawing's
    // worksheets. Keep that set as one mask (at most 64 worksheets).
    const bit = (sheet: number) => 1n << BigInt(sheet);
    const all = local ? sheets.reduce((mask, sheet) => mask | bit(sheet), 0n) : 1n;
    const inconsistent = new Map<Scope, bigint>();
    const indexes = new Map<Scope, Map<number | undefined, Anchors>>();
    const anchors = (scope: Scope) => {
        let bySheet = indexes.get(scope);
        if (bySheet) return bySheet;
        bySheet = new Map<number | undefined, Anchors>();
        for (const ref of scope.full.length ? scope.full : scope.formula) {
            const index = ref.sheetName === undefined ? undefined : find_sheet_index(moves.names, ref.sheetName);
            const box = area(ref);
            const order = -(box.lastRow - box.firstRow + 1) * (box.lastColumn - box.firstColumn + 1);
            const set = bySheet.get(index) ?? new Anchors();
            set.add({ box, order });
            bySheet.set(index, set);
        }
        indexes.set(scope, bySheet);
        return bySheet;
    };
    const result = new Map<Ref, Delta>();
    const moving = new Map<Ref, bigint>();
    for (const source of group) for (const ref of source.refs) {
        const box = area(ref);
        const resolve = (sheet: number, onHost: boolean, mask: bigint) => {
            if (!mask) return;
            let origin: Anchor | undefined;
            // Charge deep nesting in batches. Normal series have just
            // a role, a reference and the series itself.
            let depth = 0;
            for (let scope = source.scope; scope; scope = scope.parent) {
                if (++depth % 8 === 0) moves.charge(8);
                if (!scope.full.length && !scope.formula.length) continue;
                const index = anchors(scope);
                const fixed = index.get(sheet);
                const relative = onHost ? index.get(undefined) : undefined;
                const candidates = fixed && relative ? fixed.including(relative) : fixed ?? relative;
                origin = candidates?.find(box, moves);
                if (origin) break;
                if (scope.paired) {
                    inconsistent.set(scope, (inconsistent.get(scope) ?? 0n) | mask);
                    break;
                }
            }
            const delta = moves.absolute(sheet, origin?.box ?? box);
            if (!delta.row && !delta.col) return;
            const previous = result.get(ref);
            // A disagreement matters only if the pair is not subsequently
            // held still on every moving host.
            result.set(ref, previous && (previous.row !== delta.row || previous.col !== delta.col) ? still : delta);
            moving.set(ref, (moving.get(ref) ?? 0n) | mask);
        };
        if (ref.sheetName === undefined) {
            for (const host of sheets) {
                moves.charge();
                resolve(host, true, bit(host));
            }
        } else {
            // A qualified source depends on its host only when an
            // unqualified anchor could resolve to this very sheet.
            const sheet = find_sheet_index(moves.names, ref.sheetName);
            const same = local && sheet >= 0 ? all & bit(sheet) : 0n;
            resolve(sheet, true, same);
            resolve(sheet, false, all ^ same);
        }
    }
    for (const source of group) {
        let active = all;
        for (let scope = source.scope; scope && inconsistent.size; scope = scope.parent) {
            moves.charge();
            active &= ~(inconsistent.get(scope) ?? 0n);
        }
        for (const ref of source.refs) {
            const shifted = active & (moving.get(ref) ?? 0n);
            if (!shifted) result.delete(ref);
            else if (shifted !== all || result.get(ref) === still || unknown && ref.sheetName === undefined) {
                return moves.refuse('has no unambiguous worksheet for an unqualified chart source');
            }
        }
    }
    return result;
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
    return rewriteChart(xml, path, () => hosts, moves);
}

function rewriteChart(
    xml: Uint8Array, path: string, hosts: Hosts, moves: RuleMoves, names: ReadonlySet<string> = new Set(),
): Uint8Array {
    moves.at(`chart "${path}"`);
    const edits: { start: number; end: number; text: string }[] = [];
    scanSources(xml, path, slots => {
        const group = sources(xml, slots, hosts, moves, names);
        const deltas = translations(group, hosts, moves);
        for (const source of group) {
            const text = rewrite(source, deltas, moves);
            if (text === source.text) continue;
            const encoded = encode_xml(text);
            moves.reserve(Math.max(0, Buffer.byteLength(encoded) - (source.end - source.start)));
            edits.push({ start: source.start, end: source.end, text: encoded });
        }
    });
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
        const stored = zip.find_part_name(part_name_key(part)) ?? zip.find_part_name(part);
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
    workbook?: { sheets: readonly { rId: string }[]; hasCuts: boolean; names?: readonly { key: string }[] },
): { path: string; bytes: Uint8Array }[] {
    // The writer already has the move list. Keep its spatial index lazy on
    // workbooks without charts, and skip discovery entirely for plain edits.
    if (!(workbook?.hasCuts ?? getMoves().hasCuts)) return [];
    if (!workbook) {
        const raw = readable(zip.read('/xl/workbook.xml')!);
        workbook = { sheets: parse_workbook_xml(utf8_text(raw)).sheets, names: workbook_defined_names(raw), hasCuts: true };
    }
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
    for (const path of links(zip, 'xl/workbook.xml', new Set(workbook.sheets.map(s => s.rId)), ['chartsheet'])) {
        sheet(path, -1, readable(zip.read(path)!));
    }
    // Map iteration includes the nodes discovered during the walk. Most
    // charts have no relationships, so only read them in the rewrite pass.
    for (const part of graph.values()) {
        const { path, chart } = part;
        if (chart && !zip.has(rels_path_for_part(path))) continue;
        const ids = linkedIds(readable(zip.read(path)!), chart, path);
        const kinds = chart ? ['chartUserShapes'] : ['chart', CHART_EX_RELATIONSHIP];
        for (const target of links(zip, path, ids, kinds)) discover(target, !chart).parents.push(part);
    }
    const changes: { path: string; bytes: Uint8Array }[] = [];
    const names = new Set(workbook.names?.map(name => name.key));
    for (const part of graph.values()) {
        if (!part.chart) continue;
        const raw = zip.read(part.path)!;
        const xml = readable(raw);
        const moves = getMoves();
        const bytes = rewriteChart(xml, part.path, () => hostsOf(part, moves), moves, names);
        if (bytes === xml) continue;
        checkEncoding(raw, part.path);
        changes.push({ path: '/' + part.path, bytes });
    }
    return changes;
}
