/**
 * Find text in cells: the matching rule and the scan over a paged grid.
 *
 * Pure. The grid supplies chunk planning, loading, and each cell's displayed
 * text, so the walk order, wrap, staleness, and load-failure rules are tested
 * here without React or a grid. See
 * docs/superpowers/specs/2026-11-12-find-in-cells-design.md.
 */

/** A grid cell in display coordinates. */
export interface FindPosition {
    readonly row: number;
    readonly column: number;
}

export type FindDirection = 1 | -1;

export type FindScanResult =
    | { readonly kind: 'match'; readonly position: FindPosition }
    /** A full lap read every cell and none matched. `skipped`: some rows were
     *  too large to post, so their text was not searched. */
    | { readonly kind: 'none'; readonly skipped?: true }
    /** The scan ended without reading every cell: stale, or rows failed to load. */
    | { readonly kind: 'stopped' };

/**
 * A case-insensitive substring test, folded with `toLocaleLowerCase` like the
 * Contains filter. The query is folded once; an empty query matches nothing.
 */
export function find_matcher(query: string): ((text: string) => boolean) | undefined {
    if (query === '') return undefined;
    const needle = query.toLocaleLowerCase();
    return (text) => text !== '' && text.toLocaleLowerCase().includes(needle);
}

/** Inclusive grid-row range of one chunk. */
export interface FindChunk {
    readonly start: number;
    readonly end: number;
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
    /** The chunk containing `row`, extending from it in `direction`. */
    readonly plan_chunk: (row: number, direction: FindDirection) => FindChunk;
    /** Make the chunk's rows readable. Resolves a release callback, or false when
     *  the rows could not be loaded (the loader released whatever it held), or
     *  'repaged' when the loader's pages shrank mid-load: the chunk was planned
     *  by the old page size, so it is planned again. */
    readonly load_chunk: (chunk: FindChunk) => Promise<(() => void) | false | 'repaged'>;
    /** Moves when the loader's pages shrink, dropping the rows a loaded chunk
     *  was read from; the chunk is then loaded again before the next read. */
    readonly paging_revision?: () => number;
    readonly text_at: (position: FindPosition) => string;
    readonly is_stale: () => boolean;
    /**
     * Whether the loaded rows are outdated (the file changed on disk). Asked
     * after each yield: a chunk already loaded is not read on from then.
     */
    readonly is_unavailable?: () => boolean;
    /** Lets the UI breathe; called every `yield_every` cells tested. */
    readonly yield_to_ui: () => Promise<void>;
    readonly yield_every?: number;
}

const DEFAULT_YIELD_EVERY = 20_000;

/**
 * How many times in a row a scan plans and loads a chunk again because the
 * loader's pages shrank, before it stops rather than spin. Each repage makes
 * the pages smaller, and a chunk that loads resets the count, so a sheet whose
 * rows grow heavier as it goes can repage many times in one pass.
 */
export const MAX_REPAGE_RETRIES = 8;

/**
 * Walk every cell once in row-major display order from the start, wrapping at
 * the end, and stop at the first match. Chunks are loaded one at a time and
 * released before the next loads.
 */
export async function scan_for_match(input: FindScanInput): Promise<FindScanResult> {
    const { row_count, column_count, direction } = input;
    const total = row_count * column_count;
    if (total === 0) return { kind: 'none' };
    const yield_every = input.yield_every ?? DEFAULT_YIELD_EVERY;
    const first = first_index(input, total);
    let chunk: FindChunk | undefined;
    let release: (() => void) | undefined;
    let since_yield = 0;
    let revision = 0;
    let repages = 0;
    try {
        for (let step = 0; step < total; step++) {
            const index = mod(first + direction * step, total);
            const row = Math.floor(index / column_count);
            if (chunk !== undefined && input.paging_revision !== undefined && input.paging_revision() !== revision) {
                // The rows this chunk was read from were dropped (after a
                // yield): read none of them, load the chunk again.
                if (++repages > MAX_REPAGE_RETRIES) return { kind: 'stopped' };
                chunk = undefined;
            }
            if (chunk === undefined || row < chunk.start || row > chunk.end) {
                release?.();
                release = undefined;
                for (;;) {
                    chunk = clamp_chunk(input.plan_chunk(row, direction), row, row_count);
                    const loaded = await input.load_chunk(chunk);
                    if (input.is_stale()) {
                        if (typeof loaded === 'function') loaded();
                        return { kind: 'stopped' };
                    }
                    if (loaded === false) return { kind: 'stopped' };
                    if (loaded !== 'repaged') {
                        release = loaded;
                        repages = 0;
                        break;
                    }
                    if (++repages > MAX_REPAGE_RETRIES) return { kind: 'stopped' };
                }
                revision = input.paging_revision?.() ?? 0;
            }
            const position = { row, column: index % column_count };
            if (input.matches(input.text_at(position))) return { kind: 'match', position };
            if (++since_yield >= yield_every) {
                since_yield = 0;
                await input.yield_to_ui();
                if (input.is_stale() || input.is_unavailable?.() === true) return { kind: 'stopped' };
            }
        }
        return { kind: 'none' };
    } finally {
        release?.();
    }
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
    return input.inclusive ? index : mod(index + direction, total);
}

/** A planner bug must not stall the walk: the chunk always holds `row`. */
function clamp_chunk(chunk: FindChunk, row: number, row_count: number): FindChunk {
    const start = Math.max(0, Math.min(chunk.start, row));
    const end = Math.min(row_count - 1, Math.max(chunk.end, row));
    return { start, end };
}

function mod(value: number, size: number): number {
    return ((value % size) + size) % size;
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
