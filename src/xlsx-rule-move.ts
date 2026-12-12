/** Cell cuts act on two independent things: the cells a rule covers, and the
 * cells its formulas read. All reads and writes in one gesture are simultaneous. */
import {
    a1_column_letters, a1_formula_reference_at, find_sheet_index, formula_reference_tokens, parenthesis_depth_exceeds,
    type FormulaReferenceAxis, type XlsxFormulaCellMove,
} from './xlsx-formula';
import { type RuleCellRange as Box, type RelativeRule } from './formula-rule-split';
import {
    MAX_WORKBOOK_FILE_BYTES, MAX_WORKBOOK_FORMULA_RANGES, MAX_WORKBOOK_FORMULA_REFERENCES,
    MAX_XLSX_FORMULA_CHARACTERS,
} from './spreadsheet-safety';

const ROWS = 1_048_576;
const COLS = 16_384;
const wrap = (n: number, size: number) => ((n % size) + size) % size;

interface Delta { row: number; col: number }
const still: Delta = { row: 0, col: 0 };

function bounds(boxes: readonly Box[]): Box {
    let firstRow = ROWS, firstColumn = COLS, lastRow = -1, lastColumn = -1;
    for (const b of boxes) {
        firstRow = Math.min(firstRow, b.firstRow);
        firstColumn = Math.min(firstColumn, b.firstColumn);
        lastRow = Math.max(lastRow, b.lastRow);
        lastColumn = Math.max(lastColumn, b.lastColumn);
    }
    return { firstRow, firstColumn, lastRow, lastColumn };
}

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

function intersection(a: Box, b: Box): Box | undefined {
    const firstRow = Math.max(a.firstRow, b.firstRow), lastRow = Math.min(a.lastRow, b.lastRow);
    const firstColumn = Math.max(a.firstColumn, b.firstColumn), lastColumn = Math.min(a.lastColumn, b.lastColumn);
    if (firstRow <= lastRow && firstColumn <= lastColumn) return { firstRow, lastRow, firstColumn, lastColumn };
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

interface Block extends Delta {
    source: Box;
    cells: Box[];
    holes?: Box[];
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

export class RuleMoves {
    private readonly gestures: Map<number, Block[]>[] = [];
    private readonly sources = new Map<number, Window | History>();
    private readonly affected = new Map<number, { bounds: Box; areas: Box[] }>();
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
        const touched = new Map<number, Box[]>();
        for (const [order, groups] of [...orders].sort(([a], [b]) => a - b)) {
            const bySheet = new Map<number, Block[]>();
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
                const blocks = bySheet.get(sheet) ?? [];
                const block = { row, col, source, cells };
                blocks.push(block);
                bySheet.set(sheet, blocks);
                const areas = touched.get(sheet) ?? [];
                for (const cell of cells) areas.push(cell, shift(cell, block));
                touched.set(sheet, areas);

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
            this.gestures.push(bySheet);
        }
        for (const [sheet, areas] of touched) {
            this.affected.set(sheet, { bounds: bounds(areas), areas: coalesce(areas) });
        }
    }

    refuse(reason: string): never {
        throw new Error(`Can't save this cut: ${this.location} ${reason}. Undo the cut, or move the cells in Excel.`);
    }

    at(location: string): void { this.location = location; }

    charge(amount = 1): void {
        this.operations += amount;
        if (this.operations > MAX_WORKBOOK_FORMULA_REFERENCES) this.refuse('requires too much work to move safely');
    }

    reserve(bytes: number): void {
        this.growth += bytes;
        if (this.growth > MAX_WORKBOOK_FILE_BYTES) this.refuse('would expand the worksheet too far');
    }

    hasMoves(sheet: number): boolean { return this.sources.has(sheet); }

    private subtract(boxes: Box[], cut: Box): Box[] {
        this.charge(boxes.length);
        return boxes.flatMap(b => {
            const hit = intersection(b, cut);
            return hit ? outside(b, hit) : [b];
        });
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
        let rest = [b];
        for (const cell of block.cells) {
            rest = this.subtract(rest, cell);
            if (!rest.length) return { order: node.lastOrder, block };
        }
    }

    private absolute(sheet: number, b: Box): Delta {
        const root = this.sources.get(sheet);
        if (!root) return still;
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

    private owners(piece: Piece, blocks: Block[]): (Piece & { delta: Delta })[] {
        let rest = [piece.box];
        const moved: (Piece & { delta: Delta })[] = [];
        // Take sources first, still in old coordinates. A source also under
        // the paste must travel before its replacement arrives.
        for (const block of blocks) {
            if (!intersection(block.source, piece.box)) continue;
            for (const cell of block.cells) {
                this.charge();
                const box = intersection(piece.box, cell);
                if (!box) continue;
                moved.push({ box, values: piece.values, delta: block });
                rest = this.subtract(rest, box);
            }
        }
        for (const block of blocks) {
            if (!intersection(shift(block.source, block), piece.box)) continue;
            for (const cell of block.cells) {
                if (!rest.length) break;
                rest = this.subtract(rest, shift(cell, block));
            }
        }
        return moved.concat(rest.map(box => ({ box, values: piece.values, delta: still })));
    }

    private retarget(piece: Piece, owner: Delta, ref: Operand, blocks: Block[]): Piece[] {
        const moved: Piece[] = [];
        let rest = [piece.box];
        for (const block of blocks) {
            this.charge();
            let hits = readers(piece, ref, block.source);
            if (!hits.length) continue;
            if (block.cells.length > 1) {
                // Both corners must be inside and the range between them
                // must avoid every missing cell, even for mixed references.
                if (!block.holes) {
                    let holes = [block.source];
                    for (const cell of block.cells) holes = this.subtract(holes, cell);
                    block.holes = holes;
                }
                for (const hole of block.holes) {
                    if (!hits.length) break;
                    this.charge();
                    for (const mask of readers(piece, ref, hole, true)) hits = this.subtract(hits, mask);
                }
            }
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
            for (const box of hits) {
                moved.push({ box, values });
                rest = this.subtract(rest, box);
            }
        }
        return moved.concat(rest.map(box => ({ box, values: piece.values })));
    }

    private checkPieces(count: number): void {
        this.peakPieces = Math.max(count, this.peakPieces);
        if (count > MAX_WORKBOOK_FORMULA_RANGES) this.refuse('would create too many rule fragments');
    }

    private replay(rule: RelativeRule, base: Box, values: number[], relative: Operand[]): Piece[] | undefined {
        // Keep the actual footprints separate. A cut from A1 to A3000
        // cannot move any of the 2,998 validations between the two.
        const touched = this.affected.get(rule.worksheet);
        const moveOwner = touched && intersection(base, touched.bounds) && touched.areas.some(area => {
            this.charge();
            return intersection(base, area) && rule.cells.some(box => {
                this.charge();
                return intersection(box, area);
            });
        });
        if (!moveOwner && !relative.length) return;
        let pieces: Piece[] | undefined;
        let envelopes = [{ box: base, values }];
        for (const bySheet of this.gestures) {
            this.charge(1 + relative.length);
            const blocks = moveOwner ? (bySheet.get(rule.worksheet) ?? []).filter(block => {
                const dest = shift(block.source, block);
                return envelopes.some(({ box }) => {
                    this.charge();
                    return intersection(box, block.source) || intersection(box, dest);
                });
            }) : [];
            const targets = relative.filter(ref => bySheet.get(ref.sheet)?.some(block =>
                envelopes.some(piece => {
                    this.charge();
                    return readers(piece, ref, block.source).length > 0;
                })));
            if (!blocks.length && !targets.length) continue;
            pieces ??= rule.cells.map(box => ({ box, values }));
            const next: Piece[] = [];
            for (const piece of pieces) {
                this.charge(1 + blocks.length);
                for (const owner of this.owners(piece, blocks)) {
                    let parts: Piece[] = [owner];
                    for (const ref of targets) {
                        parts = parts.flatMap(part => this.retarget(part, owner.delta, ref, bySheet.get(ref.sheet)!));
                        this.checkPieces(parts.length);
                    }
                    for (const part of parts) next.push({ box: shift(part.box, owner.delta), values: part.values });
                    this.checkPieces(next.length);
                }
            }
            pieces = next;
            if (!pieces.length) break;
            // A split can change the relative offsets. Test subsequent
            // gestures against one envelope per distinct set of offsets.
            const areas = new Map<number[], Box[]>();
            for (const { box, values } of pieces) {
                const boxes = areas.get(values) ?? [];
                boxes.push(box);
                areas.set(values, boxes);
            }
            envelopes = Array.from(areas, ([values, boxes]) => ({ box: bounds(boxes), values }));
        }
        return pieces;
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
