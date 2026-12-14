/**
 * The Saves this window made, as the files they read and wrote and the cells
 * whose stored `<c>` they changed on each worksheet, as each Save's receipt
 * lists them (`SavedCellsReceipt`). Every other cell holds in the file a Save
 * wrote what it held in the one it read. A copy, or a state history recorded,
 * that names only cells a Save left alone therefore still means the same in
 * the file it wrote.
 *
 * Only Saves that change no rows or columns and rewrite nothing they don't
 * list are recorded: a cut rewrites formulas that refer to what it moved, a
 * renamed column the formulas that name it, and either breaks the chain.
 */
import type { SavedCellsReceipt, WorksheetTarget } from '../types';

export interface OwnSaveTransition {
    readonly before: string;
    readonly after: string;
    /** The cells whose stored `<c>` the Save changed, keyed `row:col`, by worksheet index. */
    readonly written: ReadonlyMap<number, ReadonlySet<string>>;
}

/**
 * The transition a Save's receipt proves: none where the receipt leaves out
 * a worksheet the Save wrote, or the Save rewrote cells it does not list.
 */
export function own_save_transition(
    receipt: SavedCellsReceipt | undefined,
    saved: readonly WorksheetTarget[],
    index_of: (target: WorksheetTarget) => number | undefined,
): OwnSaveTransition | undefined {
    if (receipt === undefined) return undefined;
    const written = new Map<number, ReadonlySet<string>>();
    for (const worksheet of receipt.worksheets) {
        const index = index_of(worksheet);
        if (index === undefined || !worksheet.exact) return undefined;
        written.set(index, new Set(worksheet.changed.map(({ row, col }) => `${row}:${col}`)));
    }
    for (const worksheet of saved) {
        const index = index_of(worksheet);
        if (index === undefined || !written.has(index)) return undefined;
    }
    return { before: receipt.before, after: receipt.after, written };
}

/** Whether none of `cells` is among the cells the chain wrote on `sheet_index`. */
export function chain_leaves_cells(
    chain: readonly OwnSaveTransition[],
    sheet_index: number,
    cells: readonly string[],
): boolean {
    return chain.every((hop) => {
        const written = hop.written.get(sheet_index);
        return written === undefined || cells.every((cell) => !written.has(cell));
    });
}

const MAX_TRANSITIONS = 32;

export interface OwnSaveTransitions {
    record(transition: OwnSaveTransition): void;
    /**
     * The Saves from the file `from` to the file `to`, in order: empty when
     * they are the same file, undefined when this window did not make every
     * Save between them.
     */
    chain(from: string, to: string | undefined): readonly OwnSaveTransition[] | undefined;
}

export function create_own_save_transitions(): OwnSaveTransitions {
    const by_before = new Map<string, OwnSaveTransition>();
    return {
        record(transition) {
            by_before.delete(transition.before);
            by_before.set(transition.before, transition);
            while (by_before.size > MAX_TRANSITIONS) {
                const oldest = by_before.keys().next().value;
                if (oldest === undefined) break;
                by_before.delete(oldest);
            }
        },
        chain(from, to) {
            if (to === undefined) return undefined;
            const hops: OwnSaveTransition[] = [];
            let at = from;
            while (at !== to) {
                const hop = by_before.get(at);
                if (hop === undefined || hops.length >= MAX_TRANSITIONS) return undefined;
                hops.push(hop);
                at = hop.after;
            }
            return hops;
        },
    };
}
