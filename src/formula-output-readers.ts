import type { A1FormulaReference as Box } from './xlsx-formula';

const COLUMNS = 16384;
const STEP = 2048;
interface Source {
    readonly exact: Uint32Array;
    readonly ranges: Uint32Array;
}

/** Lazy per-walk index. A reader intersects a possible spill iff its
 * bottom-right corner is southeast of the anchor. Bucket by last column,
 * sorted by last row. Each reader leaves its bucket at most once, even
 * when a spill reaches another spill higher up or farther left. */
export class SpillReaders {
    private readonly buckets = new Map<number, number[]>();
    private readonly max = new Int32Array(COLUMNS * 2).fill(-1);

    constructor(private readonly source: Source) {}

    private row(id: number): number {
        return id < 0 ? this.source.exact[~id] : this.source.ranges[id + 2];
    }

    *build(): Generator<void> {
        const { exact, ranges } = this.source;
        const add = (col: number, id: number) => {
            const bucket = this.buckets.get(col) ?? [];
            bucket.push(id);
            this.buckets.set(col, bucket);
        };
        // Point records already arrive in row order.
        for (let i = 0; i < exact.length; i += 3) {
            add(exact[i + 1], ~i);
            if (i % STEP === 0) yield;
        }
        for (let i = 0; i < ranges.length; i += 5) {
            add(ranges[i + 3], i);
            if (i % STEP === 0) yield;
        }
        for (const [col, bucket] of this.buckets) {
            if (bucket.at(-1)! >= 0) bucket.sort((a, b) => this.row(a) - this.row(b));
            this.max[COLUMNS + col] = this.row(bucket.at(-1)!);
        }
        for (let i = COLUMNS - 1; i; i--) this.max[i] = Math.max(this.max[i * 2], this.max[i * 2 + 1]);
    }

    *visit(box: Pick<Box, 'firstRow' | 'firstColumn'>, accept: (ordinal: number) => void, node = 1, start = 0, end = COLUMNS): Generator<void> {
        if (end <= box.firstColumn || this.max[node] < box.firstRow) return;
        if (end - start === 1) {
            const bucket = this.buckets.get(start)!;
            while (bucket.length && this.row(bucket.at(-1)!) >= box.firstRow) {
                const id = bucket.pop()!;
                accept(id < 0 ? this.source.exact[~id + 2] : this.source.ranges[id + 4]);
                if (bucket.length % STEP === 0) yield;
            }
            this.max[node] = bucket.length ? this.row(bucket.at(-1)!) : -1;
            return;
        }
        const mid = (start + end) >>> 1;
        yield* this.visit(box, accept, node * 2, start, mid);
        yield* this.visit(box, accept, node * 2 + 1, mid, end);
        this.max[node] = Math.max(this.max[node * 2], this.max[node * 2 + 1]);
    }
}

/** Overflow path for large fixed groups. Sweep readers by last row and
 * insert every output starting no later than that row. The maximum ending
 * row over the reader's column interval decides the remaining overlap test.
 * Cost depends on records and rectangles, never the area of an output. */
export function* visit_large_outputs(
    { exact, ranges }: Source, boxes: Box[], accept: (ordinal: number) => void,
): Generator<void> {
    const covered = new Int32Array(COLUMNS * 2).fill(-1);
    const max = new Int32Array(COLUMNS * 2).fill(-1);
    function visit(left: number, right: number, insert = -1, node = 1, start = 0, end = COLUMNS - 1): number {
        if (left > end || right < start) return -1;
        if (left <= start && right >= end) {
            if (insert >= 0) {
                covered[node] = Math.max(covered[node], insert);
                max[node] = Math.max(max[node], insert);
            }
            return max[node];
        }
        const mid = (start + end) >>> 1;
        const result = Math.max(covered[node], visit(left, right, insert, node * 2, start, mid),
            visit(left, right, insert, node * 2 + 1, mid + 1, end));
        if (insert >= 0) max[node] = Math.max(max[node], insert);
        return result;
    }
    boxes.sort((a, b) => a.firstRow - b.firstRow);
    const order = Array.from({ length: ranges.length / 5 }, (_, i) => i * 5)
        .sort((a, b) => ranges[a + 2] - ranges[b + 2]);
    let next = 0, work = 0;
    for (let p = 0, r = 0; p < exact.length || r < order.length;) {
        const point = r === order.length || (p < exact.length && exact[p] <= ranges[order[r] + 2]);
        const i = point ? p : order[r];
        const row = point ? exact[i] : ranges[i + 2];
        while (next < boxes.length && boxes[next].firstRow <= row) {
            const box = boxes[next++];
            visit(box.firstColumn, box.lastColumn, box.lastRow);
            if (++work % STEP === 0) yield;
        }
        if (point) {
            if (visit(exact[i + 1], exact[i + 1]) >= row) accept(exact[i + 2]);
            p += 3;
        } else {
            if (visit(ranges[i + 1], ranges[i + 3]) >= ranges[i]) accept(ranges[i + 4]);
            r++;
        }
        if (++work % STEP === 0) yield;
    }
}
