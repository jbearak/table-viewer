import { cell_key } from '../cell-key';
import type { CellHyperlink, RichCellFields } from '../cell-content';
import type { SheetMeta } from '../data-source/interface';
import { covers, replay_cell_links } from '../cut-link-replay';
import type { XlsxFormulaCellMove } from '../xlsx-formula';

export type CutLink = CellHyperlink | null | 'unknown';
type ReadCell = (row: number, column: number) => Pick<RichCellFields, 'hyperlink' | 'hyperlinkRangeOffset'> | null | undefined;

function loaded_link(read: ReadCell, row: number, column: number, ranges: SheetMeta['hyperlinkRanges'] = []): CutLink {
    const cell = read(row, column);
    if (cell === undefined) return 'unknown';
    // Save moves the last element covering the source. Only later ranges
    // can supersede the cell's own link.
    const offset = cell?.hyperlinkRangeOffset ?? 0;
    for (let i = ranges.length - 1; i >= offset; i--) {
        const range = ranges[i];
        if (covers(range, row, column)) return range.link;
    }
    return cell?.hyperlink ?? null;
}

// The edit store survives sheet switches. Keep these display hints out of drafts
// and Save: only the original worksheet can supply the complete link element.
const captures = new WeakMap<object, Map<number, Map<string, CutLink>>>();

export function capture_cut_links(
    store: object,
    order: number,
    sources: readonly { row: number; col: number }[],
    replayed: ReadonlyMap<string, CutLink>,
    retained_rows: number,
    read: ReadCell,
    ranges?: SheetMeta['hyperlinkRanges'],
): void {
    const links = new Map<string, CutLink>();
    for (const { row, col } of sources) {
        const key = cell_key(row, col);
        const prior = replayed.get(key);
        const link = prior !== undefined ? prior : row >= retained_rows ? null : loaded_link(read, row, col, ranges);
        // Leave an unloaded source uncaptured so a later page can supply it.
        if (link !== 'unknown') links.set(key, link);
    }
    let gestures = captures.get(store);
    if (gestures === undefined) captures.set(store, gestures = new Map());
    gestures.set(order, links);
}

/** File-side links after cuts, before applying the session's explicit link edits. */
export function replay_grid_links(
    store: object,
    moves: readonly XlsxFormulaCellMove[],
    sheet: number,
    retained_rows: number,
    read: ReadCell,
    ranges?: SheetMeta['hyperlinkRanges'],
): ReadonlyMap<string, CutLink> {
    const gestures = captures.get(store);
    return replay_cell_links<CellHyperlink>(
        moves.filter((move) => move.sheetIndex === sheet).map((move) => ({
            ...move,
            link: gestures?.get(move.order ?? 0)?.get(cell_key(move.sourceRow, move.sourceColumn)),
        })),
        (row, column) => row >= retained_rows ? null : loaded_link(read, row, column, ranges),
    );
}

export function visible_link(
    edit: CellHyperlink | null | undefined,
    moved: CutLink | undefined,
    loaded?: CellHyperlink,
): CellHyperlink | undefined {
    if (edit !== undefined) return edit ?? undefined;
    if (moved === undefined) return loaded;
    return moved === 'unknown' ? undefined : moved ?? undefined;
}
