// Fork addition: native Copy and Cut of a multiple selection (a range with
// ranges kept beside it in `rangeStack`) copy as Excel does, or copy nothing
// and say so. They never copy one range alone.
import * as React from "react";
import { cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
    CompactSelection,
    DataEditor,
    GridCellKind,
    type GridSelection,
    type Rectangle,
} from "../index.js";

vi.mock("../common/resize-detector", () => ({
    useResizeDetector: () => ({ ref: undefined, width: 1000, height: 1000 }),
}));

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

const columns = [{ title: "A", width: 140 }, { title: "B", width: 140 }, { title: "C", width: 140 }];
const values = [["Alpha", "Bravo", "Xray"], ["Charlie", "Delta", "Yankee"], ["Echo", "Foxtrot", "Zulu"]];

function setup(current: NonNullable<GridSelection["current"]>) {
    const onCopyRows = vi.fn();
    const onBeforeCut = vi.fn();
    const onMultipleSelectionsRefused = vi.fn();
    const onSelectionChange = vi.fn();
    function Harness() {
        const [selection, setSelection] = React.useState<GridSelection>({
            current,
            rows: CompactSelection.empty(),
            columns: CompactSelection.empty(),
        });
        return React.createElement(DataEditor, {
            columns,
            rows: values.length,
            getCellsForSelection: true,
            getCellContent: ([column, row]) => ({
                kind: GridCellKind.Text,
                data: values[row][column],
                displayData: values[row][column],
                allowOverlay: false,
            }),
            gridSelection: selection,
            onGridSelectionChange: next => {
                onSelectionChange(next);
                setSelection(next);
            },
            onCopyRows,
            onBeforeCut,
            onMultipleSelectionsRefused,
        });
    }
    render(React.createElement(Harness));
    const canvas = screen.getByTestId("data-grid-canvas");
    vi.spyOn(document, "activeElement", "get").mockReturnValue(canvas);
    const clipboard = (operation: "copy" | "cut") => {
        const written = new Map<string, string>();
        const event = createEvent[operation](window, {
            clipboardData: {
                types: [],
                setData: (type: string, data: string) => written.set(type, data),
            },
        });
        fireEvent(window, event);
        return { written, prevented: event.defaultPrevented };
    };
    return { canvas, clipboard, onBeforeCut, onCopyRows, onMultipleSelectionsRefused, onSelectionChange };
}

const cell = (range: Rectangle, rangeStack: readonly Rectangle[]) => ({
    cell: [range.x, range.y] as const,
    range,
    rangeStack,
});

it.each(["copy", "cut"] as const)(
    "native %s of a range kept beside a cell in other rows copies nothing and says so",
    operation => {
        const kept = { x: 0, y: 0, width: 1, height: 2 };
        const grid = setup({ cell: [0, 0], range: kept, rangeStack: [] });
        // Alt+Right moves the cursor to B1 and keeps A1:A2 selected.
        fireEvent.keyDown(grid.canvas, { key: "ArrowRight", code: "ArrowRight", altKey: true });
        expect(grid.onSelectionChange.mock.lastCall?.[0].current).toEqual({
            cell: [1, 0],
            range: { x: 1, y: 0, width: 1, height: 1 },
            rangeStack: [kept],
        });

        const { written, prevented } = grid.clipboard(operation);
        expect([...written]).toEqual([]);
        expect(prevented).toBe(true);
        expect(grid.onMultipleSelectionsRefused).toHaveBeenCalledWith(operation);
        expect(grid.onCopyRows).not.toHaveBeenCalled();
    }
);

it("native copy joins ranges that share their rows, left to right", () => {
    const right = { x: 1, y: 0, width: 1, height: 2 };
    const grid = setup(cell(right, [{ x: 0, y: 0, width: 1, height: 2 }]));
    const { written } = grid.clipboard("copy");
    expect(written.get("text/plain")).toBe("Alpha\tBravo\nCharlie\tDelta");
    expect(grid.onCopyRows).toHaveBeenCalledWith(expect.objectContaining({
        action: "copy", rows: [{ start: 0, end: 1 }], columns: [0, 1], copied: 2, selected: 2,
    }));
    expect(grid.onMultipleSelectionsRefused).not.toHaveBeenCalled();
});

it("native copy joins ranges that share their columns, top to bottom", () => {
    const top = { x: 0, y: 0, width: 2, height: 1 };
    const grid = setup(cell(top, [{ x: 0, y: 2, width: 2, height: 1 }]));
    const { written } = grid.clipboard("copy");
    expect(written.get("text/plain")).toBe("Alpha\tBravo\nEcho\tFoxtrot");
    expect(grid.onCopyRows).toHaveBeenCalledWith(expect.objectContaining({
        action: "copy", rows: [{ start: 0, end: 0 }, { start: 2, end: 2 }], columns: [0, 1], copied: 2, selected: 2,
    }));
});

it("native cut of ranges that share their rows cuts nothing and says so", () => {
    const right = { x: 1, y: 0, width: 1, height: 2 };
    const grid = setup(cell(right, [{ x: 0, y: 0, width: 1, height: 2 }]));
    const { written } = grid.clipboard("cut");
    expect([...written]).toEqual([]);
    expect(grid.onMultipleSelectionsRefused).toHaveBeenCalledWith("cut");
    expect(grid.onCopyRows).not.toHaveBeenCalled();
});

it("native cut of a cursor inside a kept range cuts nothing and says so", () => {
    const kept = { x: 0, y: 0, width: 2, height: 2 };
    const grid = setup({ cell: [0, 0], range: kept, rangeStack: [] });
    // Alt+Right moves the cursor to B1, inside the kept A1:B2.
    fireEvent.keyDown(grid.canvas, { key: "ArrowRight", code: "ArrowRight", altKey: true });
    expect(grid.onSelectionChange.mock.lastCall?.[0].current).toEqual({
        cell: [1, 0],
        range: { x: 1, y: 0, width: 1, height: 1 },
        rangeStack: [kept],
    });
    // The review probe: the cut ran onBeforeCut and wrote all four cells.
    const { written, prevented } = grid.clipboard("cut");
    expect(prevented).toBe(true);
    expect([...written]).toEqual([]);
    expect(grid.onBeforeCut).not.toHaveBeenCalled();
    expect(grid.onMultipleSelectionsRefused).toHaveBeenCalledWith("cut");
    expect(grid.onCopyRows).not.toHaveBeenCalled();
});

it("native copy of a cursor inside a kept range copies that range", () => {
    const kept = { x: 0, y: 0, width: 2, height: 2 };
    const grid = setup(cell({ x: 1, y: 1, width: 1, height: 1 }, [kept]));
    const { written } = grid.clipboard("copy");
    expect(written.get("text/plain")).toBe("Alpha\tBravo\nCharlie\tDelta");
    expect(grid.onMultipleSelectionsRefused).not.toHaveBeenCalled();
});

it("native copy of partly overlapping ranges copies nothing and says so", () => {
    const grid = setup(cell({ x: 0, y: 1, width: 1, height: 2 }, [{ x: 0, y: 0, width: 1, height: 2 }]));
    const { written } = grid.clipboard("copy");
    expect([...written]).toEqual([]);
    expect(grid.onMultipleSelectionsRefused).toHaveBeenCalledWith("copy");
});

it("native copy closes up ranges that tile a grid on both axes (A1, C1, A3, C3)", () => {
    const one = (x: number, y: number) => ({ x, y, width: 1, height: 1 });
    const grid = setup(cell(one(2, 2), [one(0, 0), one(2, 0), one(0, 2)]));
    const { written } = grid.clipboard("copy");
    expect(written.get("text/plain")).toBe("Alpha\tXray\nEcho\tZulu");
    expect(grid.onCopyRows).toHaveBeenCalledWith(expect.objectContaining({
        action: "copy", rows: [{ start: 0, end: 0 }, { start: 2, end: 2 }], columns: [0, 2], copied: 2, selected: 2,
    }));
    expect(grid.onMultipleSelectionsRefused).not.toHaveBeenCalled();
});

it("native copy of ranges that leave a hole in the grid copies nothing and says so", () => {
    const one = (x: number, y: number) => ({ x, y, width: 1, height: 1 });
    const grid = setup(cell(one(0, 2), [one(0, 0), one(2, 0)]));
    const { written } = grid.clipboard("copy");
    expect([...written]).toEqual([]);
    expect(grid.onMultipleSelectionsRefused).toHaveBeenCalledWith("copy");
});
