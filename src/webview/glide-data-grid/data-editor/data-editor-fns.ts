import type { DataGridSearchProps } from "../internal/data-grid-search/data-grid-search.js";
import { type GridCell, type GridSelection, type Rectangle } from "../internal/data-grid/data-grid-types.js";
import { getCopyBufferContents, type ClipboardAction, type CopyBuffer } from "./copy-paste.js";

export function expandSelection(
    newVal: GridSelection,
    getCellsForSelection: DataGridSearchProps["getCellsForSelection"],
    rowMarkerOffset: number,
    spanRangeBehavior: "allowPartial" | "default",
    abortController: AbortController
): GridSelection {
    const origVal = newVal;
    if (spanRangeBehavior === "allowPartial" || newVal.current === undefined || getCellsForSelection === undefined)
        return newVal;
    let isFilled = false;
    do {
        if (newVal?.current === undefined) break;
        const r: Rectangle = newVal.current?.range;
        const cells: (readonly GridCell[])[] = [];
        if (r.width > 2) {
            const leftCells = getCellsForSelection(
                {
                    x: r.x,
                    y: r.y,
                    width: 1,
                    height: r.height,
                },
                abortController.signal
            );

            if (typeof leftCells === "function") {
                return origVal;
            }

            cells.push(...leftCells);

            const rightCells = getCellsForSelection(
                {
                    x: r.x + r.width - 1,
                    y: r.y,
                    width: 1,
                    height: r.height,
                },
                abortController.signal
            );

            if (typeof rightCells === "function") {
                return origVal;
            }

            cells.push(...rightCells);
        } else {
            const rCells = getCellsForSelection(
                {
                    x: r.x,
                    y: r.y,
                    width: r.width,
                    height: r.height,
                },
                abortController.signal
            );
            if (typeof rCells === "function") {
                return origVal;
            }
            cells.push(...rCells);
        }

        let left = r.x - rowMarkerOffset;
        let right = r.x + r.width - 1 - rowMarkerOffset;
        for (const row of cells) {
            for (const cell of row) {
                if (cell.span === undefined) continue;
                left = Math.min(cell.span[0], left);
                right = Math.max(cell.span[1], right);
            }
        }

        if (left === r.x - rowMarkerOffset && right === r.x + r.width - 1 - rowMarkerOffset) {
            isFilled = true;
        } else {
            newVal = {
                current: {
                    cell: newVal.current.cell ?? [0, 0],
                    range: {
                        x: left + rowMarkerOffset,
                        y: r.y,
                        width: right - left + 1,
                        height: r.height,
                    },
                    rangeStack: newVal.current.rangeStack,
                },
                columns: newVal.columns,
                rows: newVal.rows,
            };
        }
    } while (!isFilled);
    return newVal;
}

function descape(s: string): string {
    if (s.startsWith('"') && s.endsWith('"')) {
        s = s.slice(1, -1).replace(/""/g, '"');
    }
    return s;
}

export function unquote(str: string): CopyBuffer {
    const enum State {
        None,
        inString,
        inStringPostQuote,
    }

    const result: string[][] = [];
    let current: string[] = [];

    let start = 0;
    let state = State.None;
    str = str.replace(/\r\n/g, "\n");
    let index = 0;
    for (const char of str) {
        switch (state) {
            case State.None:
                if (char === "\t" || char === "\n") {
                    current.push(str.slice(start, index));
                    start = index + 1;

                    if (char === "\n") {
                        result.push(current);
                        current = [];
                    }
                } else if (char === `"` && index === start) {
                    // Only a quote that begins a field opens a quoted field;
                    // one later in the field (an inch mark) is literal text.
                    state = State.inString;
                }
                break;
            case State.inString:
                if (char === `"`) {
                    state = State.inStringPostQuote;
                }
                break;
            case State.inStringPostQuote:
                if (char === '"') {
                    state = State.inString;
                } else if (char === "\t" || char === "\n") {
                    current.push(descape(str.slice(start, index)));
                    start = index + 1;

                    if (char === "\n") {
                        result.push(current);
                        current = [];
                    }
                    state = State.None;
                } else {
                    state = State.None;
                }
                break;
        }

        // `for…of` yields code points but the slices take UTF-16 offsets.
        index += char.length;
    }
    if (str.length === 0) {
        current.push("");
    } else if (start < str.length || current.length > 0) {
        // `current` is non-empty here only after a final tab, whose empty
        // field is still a cell.
        current.push(descape(str.slice(start, str.length)));
    }
    result.push(current);
    return result.map(r => r.map(c => ({ rawValue: c, formatted: c, format: "string" })));
}

export function copyToClipboard(
    cells: readonly (readonly GridCell[])[],
    columnIndexes: readonly number[],
    e?: ClipboardEvent,
    action: ClipboardAction = "copy",
    operationId?: string,
) {
    const copyBuffer = getCopyBufferContents(cells, columnIndexes, action, operationId);

    // eslint-disable-next-line unicorn/consistent-function-scoping
    const copyWithWriteText = (s: string) => {
        void window.navigator.clipboard?.writeText(s);
    };

    const copyWithWrite = (s: string, html: string): boolean => {
        if (window.navigator.clipboard?.write === undefined) return false;
        void window.navigator.clipboard.write([
            new ClipboardItem({
                // eslint-disable-next-line sonarjs/no-duplicate-string
                "text/plain": new Blob([s], { type: "text/plain" }),
                "text/html": new Blob([html], {
                    type: "text/html",
                }),
            }),
        ]);
        return true;
    };

    const copyWithClipboardData = (s: string, html: string) => {
        try {
            if (e === undefined || e.clipboardData === null) throw new Error("No clipboard data");

            // This might fail if we had to await the thunk
            e?.clipboardData?.setData("text/plain", s);
            e?.clipboardData?.setData("text/html", html);
        } catch {
            if (!copyWithWrite(s, html)) {
                copyWithWriteText(s);
            }
        }
    };

    if (window.navigator.clipboard?.write !== undefined || e?.clipboardData !== undefined) {
        void copyWithClipboardData(copyBuffer.textPlain, copyBuffer.textHtml);
    } else {
        void copyWithWriteText(copyBuffer.textPlain);
    }

    e?.preventDefault();
}

/**
 * Checkbox behavior:
 *
 * true + click -> unchecked
 * false + click -> checked
 * indeterminate + click -> checked
 * empty + click -> checked
 */
export function toggleBoolean(data: boolean | null | undefined): boolean | null | undefined {
    return data !== true;
}

/**
 * Fork addition: how a copy reads a selection's ranges (the current range and
 * its `rangeStack`), as Excel copies a multiple selection: the ranges must
 * tile a grid of row spans by column spans, which the copy closes up into one
 * block. Ranges that share their rows join side by side (one row span);
 * ranges that share their columns join top to bottom (one column span); A1,
 * C1, A3 and C3 join as a 2 by 2 block. Spans are in grid order. One range
 * reads as itself. A range inside another adds no cell and is dropped.
 * Anything else, partly overlapping ranges among them, is undefined: Excel's
 * "This action won't work on multiple selections".
 */
export interface JoinedSelectionRanges {
    readonly rowSpans: readonly { readonly y: number; readonly height: number }[];
    readonly columnSpans: readonly { readonly x: number; readonly width: number }[];
}

export function joinSelectionRanges(ranges: readonly Rectangle[]): JoinedSelectionRanges | undefined {
    const contains = (outer: Rectangle, inner: Rectangle) =>
        inner.x >= outer.x
        && inner.y >= outer.y
        && inner.x + inner.width <= outer.x + outer.width
        && inner.y + inner.height <= outer.y + outer.height;
    // Of two equal ranges the first is kept.
    const kept = ranges.filter((range, index) => !ranges.some((other, otherIndex) =>
        otherIndex !== index && contains(other, range) && (!contains(range, other) || otherIndex < index)));
    // The distinct spans on one axis, in order, or undefined when two overlap.
    const spans = (start: (range: Rectangle) => number, size: (range: Rectangle) => number) => {
        const distinct: Rectangle[] = [];
        for (const range of kept) {
            if (!distinct.some(span => start(span) === start(range) && size(span) === size(range))) {
                distinct.push(range);
            }
        }
        distinct.sort((left, right) => start(left) - start(right));
        for (let index = 1; index < distinct.length; index++) {
            const previous = distinct[index - 1];
            if (start(previous) + size(previous) > start(distinct[index])) return undefined;
        }
        return distinct;
    };
    const rows = spans(range => range.y, range => range.height);
    const columns = spans(range => range.x, range => range.width);
    // Kept ranges are distinct, so as many as the grid has blocks fill it.
    if (rows === undefined || columns === undefined || kept.length !== rows.length * columns.length) {
        return undefined;
    }
    return {
        rowSpans: rows.map(({ y, height }) => ({ y, height })),
        columnSpans: columns.map(({ x, width }) => ({ x, width })),
    };
}
