import type { MergeRange } from '../types';

/** A merge range in source coordinates (inclusive bounds). */
export interface MergeEntry {
    startRow: number;
    startCol: number;
    endRow: number;
    endCol: number;
}

/**
 * Fast lookups over a sheet's merge ranges. Rendering, hit-testing, and
 * selection are handled natively by the vendored grid's own resolver; this
 * index serves the application-owned paths that see merges before or without a
 * grid round-trip — guarded copy (blanking covered cells), Tab traversal and
 * editor commit navigation (skipping covered cells), and multiline auto-grow
 * (measuring a vertical merge's whole block). The .xlsx reader uses it too, to
 * tell covered cells from blank ones. Pure and synchronous.
 *
 * Merges stay ranges: memory is proportional to the merge count, never to
 * merged area, so one sheet-sized merge costs as little as a two-cell one.
 * Ranges are sorted by first row under a max-last-row segment tree; a lookup
 * visits only the ranges whose rows contain the queried row, in O(log n + k)
 * with no allocation.
 *
 * Overlapping ranges (which Excel rejects, but other sources may supply)
 * resolve to the last listed, as the per-cell map this replaced did.
 */
export class MergeIndex {
    private readonly size: number;
    /** Entries sorted by start row. */
    private readonly entries: MergeEntry[];
    /** Original list position of each sorted entry; the larger wins overlaps. */
    private readonly order: Int32Array;
    private readonly starts: Int32Array;
    /** Leaf count of the segment tree (a power of two). */
    private readonly leaves: number;
    /** Max end row per segment-tree node; leaves past `size` hold -1. */
    private readonly max_end: Int32Array;

    constructor(merges: readonly MergeRange[]) {
        const n = merges.length;
        this.size = n;
        const positions = Array.from({ length: n }, (_, i) => i)
            .sort((a, b) => merges[a].startRow - merges[b].startRow || a - b);
        this.entries = positions.map((i) => {
            const m = merges[i];
            return { startRow: m.startRow, startCol: m.startCol, endRow: m.endRow, endCol: m.endCol };
        });
        this.order = Int32Array.from(positions);
        this.starts = Int32Array.from(this.entries, (e) => e.startRow);
        let leaves = 1;
        while (leaves < n) leaves *= 2;
        this.leaves = leaves;
        this.max_end = new Int32Array(leaves * 2).fill(-1);
        for (let i = 0; i < n; i++) this.max_end[leaves + i] = this.entries[i].endRow;
        for (let node = leaves - 1; node >= 1; node--) {
            this.max_end[node] = Math.max(this.max_end[node * 2], this.max_end[node * 2 + 1]);
        }
    }

    /** The merge anchored exactly at (row, col), or null. */
    is_anchor(row: number, col: number): MergeEntry | null {
        // Fast path for the common no-merge sheet (CSV, most xlsx), which runs
        // once per visible cell on every draw.
        if (this.size === 0) return null;
        const found = this.find(row, col, true);
        return found < 0 ? null : this.entries[found];
    }

    /** The merge (row, col) is part of, anchor or covered, or null. */
    entry_at(row: number, col: number): MergeEntry | null {
        if (this.size === 0) return null;
        const found = this.find(row, col, false);
        return found < 0 ? null : this.entries[found];
    }

    /** True when (row, col) is inside a merge but is not its anchor. */
    is_covered(row: number, col: number): boolean {
        if (this.size === 0) return false;
        const found = this.find(row, col, false);
        if (found < 0) return false;
        const e = this.entries[found];
        return !(e.startRow === row && e.startCol === col);
    }

    /**
     * `is_covered` for one row, for callers that ask about many of its
     * columns. The merges on the row are found once and sorted by first
     * column, so each column costs a binary search instead of a walk over
     * every merge on the row. Overlapping merges on the row fall back to
     * `is_covered`, which resolves them to the last listed.
     */
    row_lookup(row: number): (col: number) => boolean {
        if (this.size === 0) return () => false;
        let lo = 0;
        let hi = this.size;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (this.starts[mid] <= row) lo = mid + 1;
            else hi = mid;
        }
        const found: MergeEntry[] = [];
        if (lo > 0) this.collect(1, 0, this.leaves, lo, row, found);
        if (found.length === 0) return () => false;
        found.sort((a, b) => a.startCol - b.startCol);
        const first = Int32Array.from(found, (e) => e.startCol);
        for (let i = 1; i < found.length; i++) {
            if (found[i].startCol <= found[i - 1].endCol) return (col) => this.is_covered(row, col);
        }
        return (col) => {
            let left = 0;
            let right = first.length;
            while (left < right) {
                const mid = (left + right) >>> 1;
                if (first[mid] <= col) left = mid + 1;
                else right = mid;
            }
            if (left === 0) return false;
            const e = found[left - 1];
            return col <= e.endCol && !(e.startRow === row && e.startCol === col);
        };
    }

    /** Every entry in sorted positions [0, limit) whose rows contain `row`. */
    private collect(node: number, node_lo: number, node_hi: number, limit: number, row: number, out: MergeEntry[]): void {
        if (node_lo >= limit || this.max_end[node] < row) return;
        if (node >= this.leaves) {
            out.push(this.entries[node_lo]);
            return;
        }
        const mid = (node_lo + node_hi) >>> 1;
        this.collect(node * 2, node_lo, mid, limit, row, out);
        this.collect(node * 2 + 1, mid, node_hi, limit, row, out);
    }

    /** Sorted index of the last-listed entry containing (row, col), or -1. */
    private find(row: number, col: number, anchor_only: boolean): number {
        // Entries [0, limit) start at or above `row`.
        let lo = 0;
        let hi = this.size;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (this.starts[mid] <= row) lo = mid + 1;
            else hi = mid;
        }
        if (lo === 0) return -1;
        return this.visit(1, 0, this.leaves, lo, row, col, anchor_only, -1);
    }

    private visit(
        node: number,
        node_lo: number,
        node_hi: number,
        limit: number,
        row: number,
        col: number,
        anchor_only: boolean,
        best: number,
    ): number {
        if (node_lo >= limit || this.max_end[node] < row) return best;
        if (node >= this.leaves) {
            const e = this.entries[node_lo];
            const hit = anchor_only
                ? e.startRow === row && e.startCol === col
                : col >= e.startCol && col <= e.endCol;
            return hit && (best < 0 || this.order[node_lo] > this.order[best]) ? node_lo : best;
        }
        const mid = (node_lo + node_hi) >>> 1;
        best = this.visit(node * 2, node_lo, mid, limit, row, col, anchor_only, best);
        return this.visit(node * 2 + 1, mid, node_hi, limit, row, col, anchor_only, best);
    }
}
