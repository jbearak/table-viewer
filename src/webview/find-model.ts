/**
 * Find text in cells: the matching rule and the walk over the grid's cells.
 *
 * Pure. The grid supplies the cells that could match and each one's painted
 * text, so the walk order, wrap, staleness, and stopping rules are tested here
 * without React or a grid. See
 * docs/superpowers/specs/2026-11-12-find-in-cells-design.md.
 */

import { text_fold } from '../text-fold';

/** A grid cell in display coordinates. */
export interface FindPosition {
    readonly row: number;
    readonly column: number;
}

export type FindDirection = 1 | -1;

export type FindScanResult =
    | { readonly kind: 'match'; readonly position: FindPosition }
    /** A full lap covered every cell and none matched. `skipped`: some rows were
     *  too large to post, so their text was not searched. */
    | { readonly kind: 'none'; readonly skipped?: true }
    /** The scan ended without covering every cell: stale, or rows failed to load. */
    | { readonly kind: 'stopped' };

/**
 * A case-insensitive substring test, folded in the window's locale (see
 * text-fold.ts). The query is folded once; an empty query matches nothing.
 */
export function find_matcher(query: string, locale: string): ((text: string) => boolean) | undefined {
    if (query === '') return undefined;
    const fold = text_fold(locale);
    const needle = fold(query);
    return (text) => text !== '' && fold(text).includes(needle);
}

/** A cell that could match, and the text it paints. */
export interface FindCandidate {
    readonly position: FindPosition;
    readonly text: () => string;
    /** Asked once its text matches: whether the grid turns out to show nothing there. */
    readonly shown_empty?: () => Promise<boolean>;
}

export interface FindSpanRead {
    /** In walking order. Every cell up to `reached` that is not here does not match. */
    readonly candidates: Iterable<FindCandidate>;
    /** The last cell of the span this answers for; the walk asks again past it. */
    readonly reached: FindPosition;
}

export interface FindScanInput {
    /** Where the search starts; undefined starts at the first (or last) cell. */
    readonly start: FindPosition | undefined;
    readonly direction: FindDirection;
    /** Whether `start` itself may match (typing) or the search begins one cell past it (Enter). */
    readonly inclusive: boolean;
    readonly row_count: number;
    readonly column_count: number;
    readonly matches: (text: string) => boolean;
    /**
     * The cells from `from` to `to`, both included, that could match, walking
     * in the scan's direction without wrapping. Undefined when they could not
     * be read.
     */
    readonly read_span: (from: FindPosition, to: FindPosition) => Promise<FindSpanRead | undefined>;
    readonly is_stale: () => boolean;
    /** Lets the UI breathe; called every `yield_every` cells tested. */
    readonly yield_to_ui: () => Promise<void>;
    readonly yield_every?: number;
}

const DEFAULT_YIELD_EVERY = 20_000;

/**
 * How many times in a row a chunk of rows is planned and loaded again because
 * the loader's pages shrank, before the operation stops rather than spin. Each
 * repage makes the pages smaller, and a chunk that loads resets the count, so
 * a sheet whose rows grow heavier as it goes can repage many times in one pass.
 */
export const MAX_REPAGE_RETRIES = 8;

/**
 * Cover every cell once in row-major display order from the start, wrapping at
 * the end, and stop at the first match.
 */
export async function scan_for_match(input: FindScanInput): Promise<FindScanResult> {
    const { row_count, column_count, direction } = input;
    const total = row_count * column_count;
    if (total === 0) return { kind: 'none' };
    const yield_every = input.yield_every ?? DEFAULT_YIELD_EVERY;
    const position_of = (index: number): FindPosition => (
        { row: Math.floor(index / column_count), column: index % column_count }
    );
    const index_of = (position: FindPosition): number => position.row * column_count + position.column;
    let since_yield = 0;
    for (const [first, last] of lap_spans(first_index(input, total), direction, total)) {
        let from = first;
        for (;;) {
            const read = await input.read_span(position_of(from), position_of(last));
            if (read === undefined || input.is_stale()) return { kind: 'stopped' };
            const reached = index_of(read.reached);
            if ((reached - from) * direction < 0 || (last - reached) * direction < 0) {
                throw new RangeError('A Find answer lies outside the cells it was asked for');
            }
            for (const candidate of read.candidates) {
                if (input.matches(candidate.text())) {
                    const empty = await candidate.shown_empty?.();
                    if (input.is_stale()) return { kind: 'stopped' };
                    if (empty !== true) return { kind: 'match', position: candidate.position };
                }
                if (++since_yield >= yield_every) {
                    since_yield = 0;
                    await input.yield_to_ui();
                    if (input.is_stale()) return { kind: 'stopped' };
                }
            }
            if (reached === last) break;
            from = reached + direction;
        }
    }
    return { kind: 'none' };
}

/** One lap from `first`, as the spans either side of the wrap: first and last cell, both included. */
function lap_spans(first: number, direction: FindDirection, total: number): [number, number][] {
    const edge = direction === 1 ? total - 1 : 0;
    const spans: [number, number][] = [[first, edge]];
    if (first !== total - 1 - edge) spans.push([total - 1 - edge, first - direction]);
    return spans;
}

function first_index(input: FindScanInput, total: number): number {
    const { start, direction } = input;
    if (
        start === undefined
        || start.row < 0
        || start.row >= input.row_count
        || start.column < 0
        || start.column >= input.column_count
    ) {
        return direction === 1 ? 0 : total - 1;
    }
    const index = start.row * input.column_count + start.column;
    return input.inclusive ? index : (index + direction + total) % total;
}

/** Just enough of a keyboard event to classify the Find chord. */
export interface FindHotkey {
    readonly key: string;
    readonly metaKey: boolean;
    readonly ctrlKey: boolean;
    readonly shiftKey: boolean;
    readonly altKey: boolean;
}

/** Cmd+F or Ctrl+F: exactly one of Meta/Ctrl, no Alt, no Shift. Either platform's
 *  chord is accepted, as for undo, because a webview cannot tell reliably. */
export function is_find_hotkey(event: FindHotkey): boolean {
    if (event.altKey || event.shiftKey) return false;
    if (event.metaKey === event.ctrlKey) return false;
    return event.key.toLowerCase() === 'f';
}
