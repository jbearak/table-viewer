import type { A1FormulaReference as Box } from './xlsx-formula';
import { MAX_WORKBOOK_FORMULA_REFERENCES } from './spreadsheet-safety';

const STEP = 2048;
interface Source {
    readonly exact: Uint32Array;
    readonly ranges: Uint32Array;
}

export function output_walk_budget() {
    return { remaining: 8 * MAX_WORKBOOK_FORMULA_REFERENCES };
}

/** One destructive intersection index per source sheet and walk. Large
 * fixed arrays and possible spills use the same readers, even across
 * waves. Each leaf is a point or range reader, never an output cell. */
export class OutputReaders {
    private readonly size: number;
    private readonly ids: Int32Array;
    private readonly bounds: Int32Array;

    constructor(private readonly source: Source, private readonly budget: { remaining: number }) {
        this.size = source.exact.length / 3 + source.ranges.length / 5;
        this.ids = new Int32Array(this.size);
        this.bounds = new Int32Array(this.size * 8);
    }

    *build(): Generator<void> {
        const { exact, ranges } = this.source;
        const { size, ids, bounds } = this;
        // Stable counting sort by right edge. Points within one column
        // already arrive in row order. Negative IDs identify point offsets.
        let scanned = 0;
        const next = new Uint32Array(16384);
        for (let i = 1; i < exact.length; i += 3) {
            next[exact[i]]++;
            if (++scanned % STEP === 0) yield;
        }
        for (let i = 3; i < ranges.length; i += 5) {
            next[ranges[i]]++;
            if (++scanned % STEP === 0) yield;
        }
        let start = 0;
        for (let i = 0; i < next.length; i++) {
            const count = next[i];
            next[i] = start;
            start += count;
        }
        for (let i = 0; i < exact.length; i += 3) {
            ids[next[exact[i + 1]]++] = ~i;
            if (++scanned % STEP === 0) yield;
        }
        for (let i = 0; i < ranges.length; i += 5) {
            ids[next[ranges[i + 3]]++] = i;
            if (++scanned % STEP === 0) yield;
        }
        for (let leaf = 0; leaf < size; leaf++) {
            const offset = (size + leaf) * 4;
            const id = ids[leaf];
            if (id < 0) {
                bounds[offset] = bounds[offset + 2] = exact[~id];
                bounds[offset + 1] = bounds[offset + 3] = exact[~id + 1];
            } else {
                for (let j = 0; j < 4; j++) bounds[offset + j] = ranges[id + j];
            }
            if ((leaf + 1) % STEP === 0) yield;
        }
        for (let node = size - 1; node > 0; node--) {
            this.update(node);
            if (node % STEP === 0) yield;
        }
    }

    private update(node: number): void {
        const b = this.bounds;
        const i = node * 4, l = i * 2, r = l + 4;
        b[i] = Math.min(b[l], b[r]);
        b[i + 1] = Math.min(b[l + 1], b[r + 1]);
        b[i + 2] = Math.max(b[l + 2], b[r + 2]);
        b[i + 3] = Math.max(b[l + 3], b[r + 3]);
    }

    /** Charge even disjoint nodes. Adversarially overlapping bounds
     * cannot cause an unbounded sequence of unsuccessful searches. */
    *visit(box: Box, accept: (ordinal: number) => void, node = 1): Generator<void, boolean> {
        if (!this.size) return true;
        if (--this.budget.remaining < 0) return false;
        if (this.budget.remaining % STEP === 0) yield;
        const b = this.bounds, i = node * 4;
        if (b[i] > box.lastRow || b[i + 1] > box.lastColumn
            || b[i + 2] < box.firstRow || b[i + 3] < box.firstColumn) return true;
        if (node >= this.size) {
            const id = this.ids[node - this.size];
            accept(id < 0 ? this.source.exact[~id + 2] : this.source.ranges[id + 4]);
            b[i] = b[i + 1] = 0x7fffffff;
            b[i + 2] = b[i + 3] = -1;
            return true;
        }
        if (!(yield* this.visit(box, accept, node * 2))) return false;
        if (!(yield* this.visit(box, accept, node * 2 + 1))) return false;
        this.update(node);
        return true;
    }
}
