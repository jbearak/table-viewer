import type { RenderedCell } from '../../data-source/interface';
import { open_row_page, type LoadedRow } from '../../row-page-codec';

/** A loaded row's cells as an array, up to the row's end. */
export function row_cells(row: LoadedRow): (RenderedCell | null)[] {
    const cells: (RenderedCell | null)[] = [];
    for (let cell = row.cell(0); cell !== undefined; cell = row.cell(cells.length)) cells.push(cell);
    return cells;
}

/** The cells of a posted `rowData.rows`, as the grid reads them. */
export function page_cells(rows: unknown): (RenderedCell | null)[][] {
    const page = open_row_page(rows);
    if (page === undefined) throw new Error('not a packed row page');
    return page.map(row_cells);
}

/** The cells posted in answer to one row request. */
export function posted_cells(messages: readonly unknown[], request_id: string): (RenderedCell | null)[][] {
    const reply = (messages as { type?: string; requestId?: string; rows?: unknown }[])
        .find((message) => message?.type === 'rowData' && message.requestId === request_id);
    if (reply === undefined) throw new Error(`no rows posted for ${request_id}`);
    return page_cells(reply.rows);
}
