/** Cell cuts act on two independent things: the cells a rule covers, and the
 * cells its formulas read. All reads and writes in one gesture are simultaneous. */
import {
    a1_column_letters, a1_formula_reference_at, find_sheet_index, formula_reference_tokens, parenthesis_depth_exceeds,
    type FormulaReferenceAxis, type XlsxFormulaCellMove,
} from './xlsx-formula';
import { AreaIndex, bounds, intersection } from './xlsx-rule-index';
import { type RuleCellRange as Box, type RelativeRule } from './formula-rule-split';
import {
    MAX_WORKBOOK_FILE_BYTES, MAX_WORKBOOK_FORMULA_RANGES, MAX_XLSX_FORMULA_CHARACTERS,
} from './spreadsheet-safety';

// Measured 6–18 million index visits and other charged operations per
// second. Allow a few seconds, including large linear replays.
const MAX_SOURCE_MOVE_OPERATIONS = 20_000_000;
const ROWS = 1_048_576;
const COLS = 16_384;
const wrap = (n: number, size: number) => ((n % size) + size) % size;

interface Delta { row: number; col: number }
const still: Delta = { row: 0, col: 0 };

function shift(b: Box, d: Delta): Box {
    return {
        firstRow: b.firstRow + d.row, lastRow: b.lastRow + d.row,
        firstColumn: b.firstColumn + d.col, lastColumn: b.lastColumn + d.col,
    };
}

function contains(a: Box, b: Box): boolean {
    return a.firstRow <= b.firstRow && a.firstColumn <= b.firstColumn
        && a.lastRow >= b.lastRow && a.lastColumn >= b.lastColumn;
}

/** The disjoint strips left around an intersection. */
function outside(b: Box, cut: Box): Box[] {
    const rest: Box[] = [];
    if (cut.firstRow > b.firstRow) rest.push({ ...b, lastRow: cut.firstRow - 1 });
    if (cut.lastRow < b.lastRow) rest.push({ ...b, firstRow: cut.lastRow + 1 });
    if (cut.firstColumn > b.firstColumn) rest.push({ ...cut, firstColumn: b.firstColumn, lastColumn: cut.firstColumn - 1 });
    if (cut.lastColumn < b.lastColumn) rest.push({ ...cut, firstColumn: cut.lastColumn + 1, lastColumn: b.lastColumn });
    return rest;
}

function coalesce(input: Box[]): Box[] {
    const rows: Box[] = [];
    for (const b of input.sort((a, b) => a.firstRow - b.firstRow || a.lastRow - b.lastRow || a.firstColumn - b.firstColumn)) {
        const prev = rows.at(-1);
        if (prev && prev.firstRow === b.firstRow && prev.lastRow === b.lastRow && b.firstColumn <= prev.lastColumn + 1) {
            rows[rows.length - 1] = { ...prev, lastColumn: Math.max(b.lastColumn, prev.lastColumn) };
        } else rows.push(b);
    }
    const out: Box[] = [];
    for (const b of rows.sort((a, b) => a.firstColumn - b.firstColumn || a.lastColumn - b.lastColumn || a.firstRow - b.firstRow)) {
        const prev = out.at(-1);
        if (prev && prev.firstColumn === b.firstColumn && prev.lastColumn === b.lastColumn && b.firstRow <= prev.lastRow + 1) {
            out[out.length - 1] = { ...prev, lastRow: Math.max(b.lastRow, prev.lastRow) };
        } else out.push(b);
    }
    return out;
}

interface Area { box: Box; order: number }
interface Source extends Area { block: Block; extent: Box }

// Row partitions can all straddle an empty column. Check the projected
// column interval once before walking any of those subtrees.
class CutIndex<T extends Area> extends AreaIndex<T> {
    private readonly columns: Uint8Array;

    constructor(entries: T[]) {
        super(entries);
        this.columns = new Uint8Array(this.box.lastColumn + 1);
        for (const { box } of entries) this.columns.fill(1, box.firstColumn, box.lastColumn + 1);
    }

    touchesColumns({ box, values }: Piece, col?: Coordinate): boolean {
        const offset = col ? values[col.slot] : 0;
        if (col?.axis.absolute) return !!this.columns[offset];
        const start = wrap(box.firstColumn + offset, COLS), end = wrap(box.lastColumn + offset, COLS);
        return start <= end ? this.columns.subarray(start, end + 1).includes(1)
            : this.columns.includes(1, start) || this.columns.subarray(0, end + 1).includes(1);
    }
}

interface Block extends Delta {
    source: Box;
    cells: Box[];
    holes?: AreaIndex<Area>;
}

// A tree over consecutive gestures. A long run of one-cell cuts is rejected
// as a unit even if one later gesture moves the whole referenced column.
interface Window {
    lastOrder: number;
    source: Box;
    height: number;
    width: number;
    block?: Block;
    children?: Window[];
}

function windows(entries: Window[], start = 0, end = entries.length): Window {
    if (end === start + 1) return entries[start];
    const mid = (start + end) >>> 1;
    const a = windows(entries, start, mid), b = windows(entries, mid, end);
    return {
        lastOrder: b.lastOrder, source: bounds([a.source, b.source]),
        height: Math.max(a.height, b.height), width: Math.max(a.width, b.width), children: [a, b],
    };
}

// One rectangular cut needs only its own bounds. For multiple cuts,
// look up the history of the top-left cell of each fixed operand.
type History = Map<number, Window | Window[]>;

function sourceWindow(index: Window | History, box: Box): Window | undefined {
    if (!(index instanceof Map)) return index;
    const key = box.firstRow * COLS + box.firstColumn;
    const history = index.get(key);
    if (!Array.isArray(history)) return history;
    const tree = windows(history);
    index.set(key, tree);
    return tree;
}

interface Coordinate {
    axis: FormulaReferenceAxis;
    size: number;
    slot: number;
}

interface Operand {
    sheet: number;
    rows: Coordinate[];
    cols: Coordinate[];
}

interface Piece {
    box: Box;
    values: number[];
}

export interface RuleGroup {
    cells: readonly Box[];
    formulas: string[];
}

/** A coordinate in values is an absolute index or an offset from the cell
 * evaluating the rule. Both use zero-based, wrapped worksheet coordinates. */
function positions(
    axes: Coordinate[], values: number[], lo: number, hi: number, from: number, to: number, overlap: boolean, extent: number,
): [number, number][] {
    // A whole row or column covers every coordinate on its omitted axis.
    if (!axes.length) return overlap || (from === 0 && to === extent - 1) ? [[lo, hi]] : [];
    // Membership changes only as a corner passes an edge, including wrap.
    const cuts = [lo, hi + 1];
    for (const { axis, size, slot } of axes) {
        if (axis.absolute) continue;
        for (const boundary of [0, from, to + 1]) {
            const at = wrap(boundary - values[slot], size);
            if (at > lo && at <= hi) cuts.push(at);
        }
    }
    cuts.sort((a, b) => a - b);
    const result: [number, number][] = [];
    for (let i = 1; i < cuts.length; i++) {
        const start = cuts[i - 1], end = cuts[i] - 1;
        if (end < start) continue;
        const corners = axes.map(({ axis, size, slot }) => axis.absolute ? values[slot] : wrap(start + values[slot], size));
        const low = Math.min(...corners), high = Math.max(...corners);
        if (overlap ? low <= to && high >= from : low >= from && high <= to) result.push([start, end]);
    }
    return result;
}

/** Pull a source rectangle back through a relative reference to the cells
 * whose evaluated operand lies inside it (or intersects a sparse hole). */
function readers(piece: Piece, ref: Operand, source: Box, overlap = false): Box[] {
    const { box, values } = piece;
    const rows = positions(ref.rows, values, box.firstRow, box.lastRow, source.firstRow, source.lastRow, overlap, ROWS);
    const cols = positions(ref.cols, values, box.firstColumn, box.lastColumn, source.firstColumn, source.lastColumn, overlap, COLS);
    return rows.flatMap(([firstRow, lastRow]) => cols.map(([firstColumn, lastColumn]) =>
        ({ firstRow, lastRow, firstColumn, lastColumn })));
}

// A whole operand can only move if its first corner moves. Map that
// corner over the owner interval, including a possible worksheet wrap.
function readsFrom({ box, values }: Piece, ref: Operand, source: Box): boolean {
    const reaches = (coord: Coordinate | undefined, lo: number, hi: number, from: number, to: number) => {
        if (!coord) return from === 0;
        const value = values[coord.slot];
        if (coord.axis.absolute) return value >= from && value <= to;
        const start = wrap(lo + value, coord.size), end = wrap(hi + value, coord.size);
        return start <= end ? start <= to && end >= from : start <= to || end >= from;
    };
    return reaches(ref.rows[0], box.firstRow, box.lastRow, source.firstRow, source.lastRow)
        && reaches(ref.cols[0], box.firstColumn, box.lastColumn, source.firstColumn, source.lastColumn);
}

export class RuleMoves {
    private readonly starts = new Map<number, CutIndex<Source>>();
    private readonly ends = new Map<number, CutIndex<Area>>();
    private readonly sources = new Map<number, Window | History>();
    private readonly fixed = new Map<string, Delta>();
    private growth = 0;
    private location = '';
    /** Work counters also let regression tests measure costs independent of clock speed. */
    operations = 0;
    candidates = 0;
    peakPieces = 0;

    constructor(readonly names: readonly string[], moves: readonly XlsxFormulaCellMove[]) {
        const orders = new Map<number, Map<string, XlsxFormulaCellMove[]>>();
        for (const m of moves) {
            const order = m.order ?? 0;
            const groups = orders.get(order) ?? new Map<string, XlsxFormulaCellMove[]>();
            orders.set(order, groups);
            const key = `${m.sheetIndex}:${m.destinationRow - m.sourceRow}:${m.destinationColumn - m.sourceColumn}`;
            const group = groups.get(key) ?? [];
            group.push(m);
            groups.set(key, group);
        }
        const starts = new Map<number, Source[]>();
        for (const [order, groups] of [...orders].sort(([a], [b]) => a - b)) {
            for (const group of groups.values()) {
                const m = group[0], sheet = m.sheetIndex;
                const row = m.destinationRow - m.sourceRow, col = m.destinationColumn - m.sourceColumn;
                if (!row && !col) continue;
                let firstRow = ROWS, lastRow = -1, firstColumn = COLS, lastColumn = -1;
                for (const cell of group) {
                    firstRow = Math.min(firstRow, cell.sourceRow);
                    lastRow = Math.max(lastRow, cell.sourceRow);
                    firstColumn = Math.min(firstColumn, cell.sourceColumn);
                    lastColumn = Math.max(lastColumn, cell.sourceColumn);
                }
                const source = { firstRow, lastRow, firstColumn, lastColumn };
                const cells = (lastRow - firstRow + 1) * (lastColumn - firstColumn + 1) === group.length
                    ? [source] : coalesce(group.map(cell => ({
                        firstRow: cell.sourceRow, lastRow: cell.sourceRow,
                        firstColumn: cell.sourceColumn, lastColumn: cell.sourceColumn,
                    })));
                const block = { row, col, source, cells };
                const list = starts.get(sheet) ?? [];
                for (const box of cells) list.push({ box, block, order, extent: source });
                starts.set(sheet, list);

                const entry: Window = {
                    lastOrder: order, source, block,
                    height: lastRow - firstRow + 1, width: lastColumn - firstColumn + 1,
                };
                if (orders.size === 1 && groups.size === 1) {
                    this.sources.set(sheet, entry);
                } else {
                    const existing = this.sources.get(sheet);
                    const index: History = existing instanceof Map ? existing : new Map();
                    for (const cell of group) {
                        const key = cell.sourceRow * COLS + cell.sourceColumn;
                        const previous = index.get(key);
                        if (Array.isArray(previous)) previous.push(entry);
                        else index.set(key, previous ? [previous, entry] : entry);
                    }
                    this.sources.set(sheet, index);
                }
            }
        }
        for (const [sheet, entries] of starts) {
            this.starts.set(sheet, new CutIndex(entries));
            this.ends.set(sheet, new CutIndex(entries.map(({ box, order, block }) => ({ box: shift(box, block), order }))));
        }
    }

    refuse(reason: string): never {
        throw new Error(`Can't save this cut: ${this.location} ${reason}. Undo the cut, or move the cells in Excel.`);
    }

    at(location: string): void { this.location = location; }

    charge(amount = 1): void {
        this.operations += amount;
        if (this.operations > MAX_SOURCE_MOVE_OPERATIONS) this.refuse('requires too much work to move safely');
    }

    reserve(bytes: number): void {
        this.growth += bytes;
        if (this.growth > MAX_WORKBOOK_FILE_BYTES) this.refuse('would expand the worksheet too far');
    }

    get hasCuts(): boolean { return this.sources.size > 0; }

    cutSheets(): IterableIterator<number> { return this.sources.keys(); }

    hasMoves(sheet: number): boolean { return this.sources.has(sheet); }

    /** Visit each remaining strip independently. Looking up just one cut
     * per strip keeps a column with many sparse holes out of a cross product. */
    private subtract(box: Box, cuts: Box[]): Box[] {
        if (!cuts.length) return [box];
        if (cuts.length === 1) {
            this.charge();
            const hit = intersection(box, cuts[0]);
            return hit ? outside(box, hit) : [box];
        }
        const index = new AreaIndex(cuts.map(box => ({ box, order: 0 })));
        const pending = [box], rest: Box[] = [];
        while (pending.length) {
            const current = pending.pop()!;
            const hit = index.query(this, b => !!intersection(current, b)).next().value;
            if (!hit) rest.push(current);
            else pending.push(...outside(current, intersection(current, hit.box)!));
        }
        return rest;
    }

    private holes(block: Block): AreaIndex<Area> | undefined {
        if (block.cells.length === 1) return;
        return block.holes ??= new AreaIndex(this.subtract(block.source, block.cells).map(box => ({ box, order: 0 })));
    }

    private next(node: Window, b: Box, after: number): { order: number; block: Block } | undefined {
        this.charge();
        if (node.lastOrder <= after || !contains(node.source, b)
            || node.height <= b.lastRow - b.firstRow || node.width <= b.lastColumn - b.firstColumn) return;
        for (const child of node.children ?? []) {
            const match = this.next(child, b, after);
            if (match) return match;
        }
        const block = node.block;
        if (!block) return;
        this.candidates++;
        if (!this.holes(block)?.query(this, box => !!intersection(b, box)).next().value) {
            return { order: node.lastOrder, block };
        }
    }

    /** Follow a concrete area through whole, same-delta gestures. Chart
     * sources use this path even when their spelling omits dollar signs. */
    absolute(sheet: number, b: Box): Delta {
        const root = this.sources.get(sheet);
        // Do not memoize unrelated labels or other chart sources. A
        // whole-source move must start inside the bounds of the cuts.
        if (!root || !contains(this.starts.get(sheet)!.box, b)) return still;
        const key = `${sheet}:${b.firstRow}:${b.firstColumn}:${b.lastRow}:${b.lastColumn}`;
        const cached = this.fixed.get(key);
        if (cached) return cached;
        let current = b, after = -1;
        for (;;) {
            const node = sourceWindow(root, current);
            if (!node) { this.charge(); break; }
            const hit = this.next(node, current, after);
            if (!hit) break;
            after = hit.order;
            current = shift(current, hit.block);
        }
        const delta = { row: current.firstRow - b.firstRow, col: current.firstColumn - b.firstColumn };
        this.fixed.set(key, delta);
        return delta;
    }

    private owners(piece: Piece, sheet: number, order: number): (Piece & { delta: Delta })[] {
        const touches = (box: Box) => !!intersection(piece.box, box);
        const moved: (Piece & { delta: Delta })[] = [];
        const cuts: Box[] = [];
        // Both queries use the pre-gesture coordinates. A source under
        // the paste travels before the paste replaces it.
        for (const { box, block } of this.starts.get(sheet)?.query(this, touches, order - 1, () => order) ?? []) {
            moved.push({ box: intersection(piece.box, box)!, values: piece.values, delta: block });
            cuts.push(box);
        }
        for (const { box } of this.ends.get(sheet)?.query(this, touches, order - 1, () => order) ?? []) cuts.push(box);
        return moved.concat(this.subtract(piece.box, cuts).map(box => ({ box, values: piece.values, delta: still })));
    }

    private retarget(piece: Piece, owner: Delta, ref: Operand, order: number): Piece[] {
        const moved: Piece[] = [];
        const point = ref.rows.length === 1 && ref.cols.length === 1;
        const targets = new Map<Block, Box[]>();
        for (const { block, box } of this.starts.get(ref.sheet)!.query(this,
            area => readsFrom(piece, ref, area), order - 1, () => order)) {
            if (point) {
                // Membership in a source rectangle is sufficient for a cell.
                const hits = targets.get(block) ?? [];
                hits.push(...readers(piece, ref, box));
                targets.set(block, hits);
            } else if (!targets.has(block)) {
                // The operand can span several adjacent source rectangles.
                // Test both corners, then exclude readers of any gap between them.
                const hits = readers(piece, ref, block.source);
                const holes = hits.length && this.holes(block);
                const masks: Box[] = [];
                if (holes) {
                    for (const hole of holes.query(this, b => readers(piece, ref, b, true).length > 0)) {
                        masks.push(...readers(piece, ref, hole.box, true));
                    }
                }
                targets.set(block, hits.flatMap(hit => this.subtract(hit, masks)));
            }
        }
        for (const [block, hits] of targets) {
            if (!hits.length) continue;
            this.charge(piece.values.length);
            const values = piece.values.slice();
            const follow = (coords: Coordinate[], targetDelta: number, ownerDelta: number) => {
                for (const { slot, size, axis } of coords) {
                    values[slot] = wrap(values[slot] + targetDelta - (axis.absolute ? 0 : ownerDelta), size);
                }
            };
            follow(ref.rows, block.row, owner.row);
            follow(ref.cols, block.col, owner.col);
            for (const box of hits) moved.push({ box, values });
        }
        return moved.concat(this.subtract(piece.box, moved.map(p => p.box)).map(box => ({ box, values: piece.values })));
    }

    private checkPieces(count: number): void {
        this.peakPieces = Math.max(count, this.peakPieces);
        if (count > MAX_WORKBOOK_FORMULA_RANGES) this.refuse('would create too many rule fragments');
    }

    /** The next relevant gesture can move an owner, overwrite it, or move
     * an input. After a split each piece has its own location and offsets. */
    private nextOrder(sheet: number, piece: Piece, relative: Operand[], after: number): number {
        let order = Infinity;
        const through = () => order - 1;
        const touches = (box: Box) => !!intersection(piece.box, box);
        for (const index of [this.starts.get(sheet), this.ends.get(sheet)]) {
            if (!index?.touchesColumns(piece)) continue;
            for (const hit of index.query(this, touches, after, through)) order = hit.order;
        }
        for (const ref of relative) {
            const index = this.starts.get(ref.sheet)!;
            if (ref.cols.length && !index.touchesColumns(piece, ref.cols[0])) continue;
            const point = ref.rows.length === 1 && ref.cols.length === 1;
            const matches = (box: Box, extent: Box) => readsFrom(piece, ref, box)
                && (point || readers(piece, ref, extent).length > 0);
            for (const hit of index.query(this, matches, after, through)) order = hit.order;
        }
        return order;
    }

    private replay(rule: RelativeRule, base: Box, values: number[], relative: Operand[]): Piece[] | undefined {
        const first = this.nextOrder(rule.worksheet, { box: base, values }, relative, -1);
        if (first === Infinity) return;
        const pending = rule.cells.map(box => ({ box, values, after: -1 }));
        const result: Piece[] = [];
        while (pending.length) {
            const piece = pending.pop()!;
            const order = piece.after < 0 && rule.cells.length === 1 ? first
                : this.nextOrder(rule.worksheet, piece, relative, piece.after);
            if (order === Infinity) {
                result.push(piece);
                continue;
            }
            for (const owner of this.owners(piece, rule.worksheet, order)) {
                let parts: Piece[] = [owner];
                for (const ref of relative) {
                    parts = parts.flatMap(part => this.retarget(part, owner.delta, ref, order));
                    this.checkPieces(parts.length);
                }
                for (const part of parts) pending.push({ box: shift(part.box, owner.delta), values: part.values, after: order });
                this.checkPieces(pending.length + result.length);
            }
        }
        return result;
    }

    /** undefined means the original bytes can stand. An empty list removes the rule. */
    move(rule: RelativeRule): RuleGroup[] | undefined {
        if (!this.sources.size) return;
        const base = bounds(rule.cells);
        const values: number[] = [];
        const relative: Operand[] = [];
        let opaque = false, mayReadCut = false, fixedChanged = false;
        const coordinates = rule.formulas.map(text => {
            const slots: Coordinate[] = [];
            if (text.length > MAX_XLSX_FORMULA_CHARACTERS + 1 || parenthesis_depth_exceeds(text)) {
                opaque = mayReadCut = true;
                return slots;
            }
            const { references, issues } = formula_reference_tokens(text, { includeSpillAnchors: true });
            const resolve = (name?: string) => name === undefined ? rule.worksheet : find_sheet_index(this.names, name);
            for (const issue of issues) {
                const sheets = issue.worksheets.map(resolve);
                if (issue.kind === 'threeDimensional') {
                    const [a, b] = sheets;
                    const affected = [...this.sources.keys()].filter(s =>
                        a < 0 || b < 0 || (s >= Math.min(a, b) && s <= Math.max(a, b)));
                    // An absolute area cannot drift when its rule moves.
                    const tail = text.slice(issue.start, issue.end).split('!').at(-1)!;
                    const area = /^\$[A-Z]+\$\d+(?::\$[A-Z]+\$\d+)?$/i.test(tail) && a1_formula_reference_at(tail, 0);
                    if (area && area.length === tail.length && affected.every(sheet => {
                        const delta = this.absolute(sheet, area.reference);
                        return !delta.row && !delta.col;
                    })) continue;
                    if (affected.length) mayReadCut = true;
                } else if (!sheets.length || sheets.some(s => this.hasMoves(s))) mayReadCut = true;
                opaque = true;
            }
            for (const token of references) {
                const ref: Operand = { sheet: resolve(token.sheetName), rows: [], cols: [] };
                const add = (axis: FormulaReferenceAxis | undefined, size: number, origin: number, list: Coordinate[]) => {
                    if (!axis) return;
                    const coordinate = { axis, size, slot: values.length };
                    values.push(wrap(axis.value - 1 - (axis.absolute ? 0 : origin), size));
                    list.push(coordinate);
                    slots.push(coordinate);
                };
                for (const corner of token.corners) {
                    add(corner.column, COLS, base.firstColumn, ref.cols);
                    add(corner.row, ROWS, base.firstRow, ref.rows);
                }
                if (!this.hasMoves(ref.sheet)) continue;
                if ([...ref.rows, ...ref.cols].some(c => !c.axis.absolute)) {
                    relative.push(ref);
                    continue;
                }
                const rows = ref.rows.map(c => values[c.slot]), cols = ref.cols.map(c => values[c.slot]);
                if (!rows.length) rows.push(0, ROWS - 1);
                if (!cols.length) cols.push(0, COLS - 1);
                const delta = this.absolute(ref.sheet, {
                    firstRow: Math.min(...rows), lastRow: Math.max(...rows),
                    firstColumn: Math.min(...cols), lastColumn: Math.max(...cols),
                });
                if (delta.row || delta.col) fixedChanged = true;
                for (const c of ref.rows) values[c.slot] += delta.row;
                for (const c of ref.cols) values[c.slot] += delta.col;
            }
            return slots;
        });

        const replayed = this.replay(rule, base, values, relative);
        if (!replayed && !mayReadCut && !fixedChanged) return;
        const pieces = replayed ?? rule.cells.map(box => ({ box, values }));
        if (!pieces.length) return [];
        const groups = new Map<string, { cells: Box[]; values: number[] }>();
        for (const piece of pieces) {
            this.charge(1 + piece.values.length);
            const key = piece.values.join(',');
            const group = groups.get(key) ?? { cells: [], values: piece.values };
            group.cells.push(piece.box);
            groups.set(key, group);
        }
        const output: RuleGroup[] = [];
        // Check the lower bound on copied text before building the strings.
        const textBytes = rule.formulas.reduce((n, f) => n + Buffer.byteLength(f), 0);
        if ((groups.size - 1) * textBytes > MAX_WORKBOOK_FILE_BYTES) this.refuse('would expand the worksheet too far');
        for (const group of groups.values()) {
            const areas = coalesce(group.cells);
            // A DV rule can have at most 32,767 areas. Each chunk needs
            // its own anchor. The writer checks aggregate and pivot scope.
            for (let start = 0; start < areas.length; start += 32_767) {
                const cells = areas.slice(start, start + 32_767);
                const anchor = bounds(cells);
                if (mayReadCut || (opaque && (base.firstRow !== anchor.firstRow || base.firstColumn !== anchor.firstColumn))) {
                    this.refuse('has a formula reference that cannot safely follow this move');
                }
                const formulas = rule.formulas.map((text, i) => {
                    let out = '', cursor = 0;
                    for (const { axis, size, slot } of coordinates[i]) {
                        const origin = size === ROWS ? anchor.firstRow : anchor.firstColumn;
                        const value = wrap(group.values[slot] + (axis.absolute ? 0 : origin), size) + 1;
                        if (value === axis.value) continue;
                        out += text.slice(cursor, axis.start) + (size === ROWS ? String(value) : a1_column_letters(value));
                        cursor = axis.end;
                    }
                    if (!cursor) return text;
                    out += text.slice(cursor);
                    if (out.replace(/^=/, '').length > MAX_XLSX_FORMULA_CHARACTERS) this.refuse('would exceed Excel’s formula length limit');
                    return out;
                });
                output.push({ cells, formulas });
            }
        }
        if (output.length === 1 && this.sameCoverage(rule.cells, output[0].cells)) {
            if (output[0].formulas.every((text, i) => text === rule.formulas[i])) return undefined;
            output[0].cells = rule.cells;
        }
        return output;
    }

    sameCoverage(a: readonly Box[], b: readonly Box[]): boolean {
        if (a === b) return true;
        const left = coalesce([...a]), right = coalesce([...b]);
        if (left.length === right.length && left.every((box, i) => contains(box, right[i]) && contains(right[i], box))) return true;
        if (!contains(bounds(left), bounds(right)) || !contains(bounds(right), bounds(left))) return false;
        // Signed corners give a sparse 2D difference array. Internal edges
        // cancel even when the same L-shaped set is tiled differently.
        const corners = new Map<number, number>();
        const add = (r: number, c: number, sign: number) => {
            const key = r * (COLS + 1) + c;
            corners.set(key, (corners.get(key) ?? 0) + sign);
        };
        for (const boxes of [left, right]) {
            const sign = boxes === left ? 1 : -1;
            for (const b of boxes) {
                add(b.firstRow, b.firstColumn, sign);
                add(b.firstRow, b.lastColumn + 1, -sign);
                add(b.lastRow + 1, b.firstColumn, -sign);
                add(b.lastRow + 1, b.lastColumn + 1, sign);
            }
        }
        for (const count of corners.values()) if (count !== 0) return false;
        return true;
    }
}
