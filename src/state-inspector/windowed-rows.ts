/**
 * Draws a long table's rows only near the part of it that is on screen.
 *
 * Rows differ in height, because a long path wraps, so a row's position cannot
 * be worked out from its index. The rows are cut into blocks instead, one
 * `<tbody>` each. A block near the viewport holds its real rows; any other holds
 * one empty row of about the same height. The browser still lays out the whole
 * list, so any place in it is one jump away. The height is an estimate until the
 * block is first drawn, so where paths wrap unevenly the scrollbar moves a little
 * as rows appear.
 */

const ROWS_PER_BLOCK = 50;

interface RowBlock {
    readonly body: HTMLTableSectionElement;
    /** Index of the block's first row. */
    readonly first: number;
    readonly count: number;
    drawn: boolean;
}

/** The row at the top of the viewport, and how far it is scrolled past. */
export interface RowPlace {
    readonly index: number;
    readonly offset: number;
}

export interface WindowedRows {
    /** Draw what is near the viewport, and drop what no longer is. */
    draw(): void;
    /** Where the list is scrolled to, for handing to the table that replaces it. */
    place(): RowPlace;
}

/** Whether a table of this many rows is ever missing some of them. */
export function rows_are_windowed(count: number): boolean {
    return count > ROWS_PER_BLOCK;
}

/**
 * Fill `table`, already inside `scroller`, with `count` rows.
 *
 * `place` keeps the same row at the top when one table replaces another. A pixel
 * offset would not: the heights of undrawn rows are estimates, and a new table
 * starts with new ones. Without it the list starts at its top.
 */
export function windowed_rows(
    scroller: HTMLElement,
    table: HTMLTableElement,
    count: number,
    build_row: (index: number) => HTMLTableRowElement,
    /** Whether Tab stops at the row. */
    takes_focus: (index: number) => boolean,
    place?: RowPlace,
): WindowedRows {
    const blocks: RowBlock[] = [];
    for (let first = 0; first < count; first += ROWS_PER_BLOCK) {
        const body = document.createElement('tbody');
        blocks.push({ body, first, count: Math.min(ROWS_PER_BLOCK, count - first), drawn: false });
    }
    table.append(...blocks.map((block) => block.body));
    /** What was last clicked in the list. */
    let clicked: Node | null = null;
    table.addEventListener('pointerdown', ({ target }) => { clicked = target as Node; });
    const tab_stops = blocks.filter(({ first, count: rows }) =>
        Array.from({ length: rows }, (_, index) => first + index).some(takes_focus));

    function draw_block(block: RowBlock): void {
        block.body.replaceChildren(
            ...Array.from({ length: block.count }, (_, index) => build_row(block.first + index)),
        );
        block.drawn = true;
    }

    function reserve_block(block: RowBlock, height: number): void {
        const reserved = document.createElement('tr');
        reserved.setAttribute('aria-hidden', 'true');
        reserved.style.height = `${height}px`;
        block.body.replaceChildren(reserved);
        block.drawn = false;
    }

    /** The blocks that should be drawn, given where everything is now. */
    function near_blocks(): Set<RowBlock> {
        const reach = scroller.clientHeight;
        const top = scroller.scrollTop - reach;
        const bottom = scroller.scrollTop + 2 * reach;
        // Tab finds only rows that are drawn. Wherever the list is scrolled to,
        // it has to find the first or last from outside the list, and from
        // inside it the nearest on either side, which protected rows may be far
        // from. Dropping the block with the focus would drop the focus.
        // Clicking a row's text focuses nothing, but Tab goes on from there.
        const holding = (node: Node | null) => blocks.find(({ body }) => body.contains(node));
        const focused = holding(document.activeElement) ?? holding(clicked);
        const kept = [tab_stops[0], tab_stops.at(-1), focused, ...(focused === undefined ? [] : [
            tab_stops.filter((block) => block.first < focused.first).at(-1),
            tab_stops.find((block) => block.first > focused.first),
        ])];
        return new Set(blocks.filter((block) => {
            const start = block.body.offsetTop;
            return (start <= bottom && start + block.body.offsetHeight >= top) || kept.includes(block);
        }));
    }

    /**
     * What is on screen now and is to stay where it is there: the row with the
     * focus, else the first row drawn, else the blank block at the top.
     */
    function held_in_place(): HTMLElement | undefined {
        const bottom = scroller.scrollTop + scroller.clientHeight;
        const shown = (part: HTMLElement): boolean =>
            part.offsetTop < bottom && part.offsetTop + part.offsetHeight > scroller.scrollTop;
        const focused = document.activeElement?.closest('tr');
        if (focused && blocks.some(({ body }) => body.contains(focused)) && shown(focused)) return focused;
        const visible = blocks.filter(({ body }) => shown(body));
        const first_drawn = visible.find((block) => block.drawn);
        return first_drawn === undefined ? visible[0]?.body : Array.from(first_drawn.body.rows).find(shown);
    }

    /** What the last draw left on screen, and the width its paths wrapped at. */
    let drawn: { held: HTMLElement | undefined; held_at: number; at_end: boolean; width: number } | undefined;

    function on_screen(): NonNullable<typeof drawn> {
        const held = held_in_place();
        return {
            held,
            held_at: held === undefined ? 0 : held.offsetTop - scroller.scrollTop,
            at_end: scroller.scrollTop > 0
                && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1,
            width: scroller.clientWidth,
        };
    }

    function draw(): void {
        // At a new width the paths have already wrapped anew, and moved what was
        // on screen, so where it was before is what counts.
        const rewrapped = drawn !== undefined && drawn.width !== scroller.clientWidth;
        const { held, held_at, at_end } = rewrapped ? drawn! : on_screen();
        const hold = (): void => {
            if (held === undefined) return;
            // Rows taller than their estimate would otherwise push the last one
            // out of view for someone who pressed End.
            const top = at_end ? scroller.scrollHeight - scroller.clientHeight : held.offsetTop - held_at;
            if (Math.abs(scroller.scrollTop - top) >= 1) scroller.scrollTop = top;
        };
        if (rewrapped) hold();
        let near = near_blocks();
        // Repeated because rows shorter than their estimate leave room for the
        // next block. It ends because it only ever adds rows.
        for (;;) {
            const missing = [...near].filter((block) => !block.drawn);
            if (missing.length === 0) break;
            missing.forEach(draw_block);
            hold();
            near = near_blocks();
        }
        drawn = on_screen();
        // Every height is read before any is written, so this costs one layout.
        blocks.filter((block) => block.drawn && !near.has(block))
            .map((block) => ({ block, height: block.body.offsetHeight }))
            .forEach(({ block, height }) => reserve_block(block, height));
    }

    const start = blocks[Math.min(blocks.length - 1, Math.floor((place?.index ?? 0) / ROWS_PER_BLOCK))];
    draw_block(start);
    const row_height = start.body.offsetHeight / start.count;
    for (const block of blocks) {
        if (block !== start) reserve_block(block, row_height * block.count);
    }
    // The top is not the first row's own: the table's header is above that row,
    // and stays on screen over whatever is scrolled to it.
    scroller.scrollTop = place === undefined
        ? 0
        : start.body.rows[Math.min(start.count - 1, place.index - start.first)].offsetTop + place.offset;
    draw();

    return {
        draw,
        place() {
            const top = scroller.scrollTop;
            for (const { body, first } of blocks) {
                if (body.offsetTop + body.offsetHeight <= top) continue;
                const rows = Array.from(body.rows);
                const found = rows.findIndex((row) => row.offsetTop + row.offsetHeight > top);
                // None only when rounding puts the block's end past its last row's.
                const index = found < 0 ? rows.length - 1 : found;
                return { index: first + index, offset: top - rows[index].offsetTop };
            }
            return { index: 0, offset: 0 };
        },
    };
}
