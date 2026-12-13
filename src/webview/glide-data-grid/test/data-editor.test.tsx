/* eslint-disable sonarjs/no-duplicate-string */
import * as React from "react";
import { render, fireEvent, screen, act, createEvent, cleanup } from "@testing-library/react";
import {
    CompactSelection,
    DataEditor,
    type DataEditorProps,
    type GridCell,
    GridCellKind,
    type GridSelection,
    isSizedGridColumn,
    type Item,
} from "../index.js";
import type { CustomCell, EditListItem, SizedGridColumn } from "../internal/data-grid/data-grid-types.js";
import type { DataEditorRef } from "../data-editor/data-editor.js";
import { assert } from "../common/support.js";
import { recordTextCopy } from "../data-editor/copy-paste.js";
import { vi, type Mock, expect, describe, test, beforeEach, afterEach } from "vitest";
import type { GridKeyEventArgs } from "../internal/data-grid/event-args.js";

const BOOLEAN_DATA_LOOKUP: (boolean | null | undefined)[] = [true, false, undefined, null];
function getMockBooleanData(row: number): boolean | null | undefined {
    return BOOLEAN_DATA_LOOKUP[row % BOOLEAN_DATA_LOOKUP.length];
}

// Yield through a few animation-frame + macrotask turns so any scheduled
// follow-up work (rAF draw loops, microtask chains, autoscroll) gets a chance
// to run — event-driven, unlike a fixed sleep. Used before negative
// assertions and after scroll events; positive assertions poll with
// vi.waitFor instead.
async function drainEventLoop(): Promise<void> {
    for (let i = 0; i < 3; i++) {
        await new Promise(r => requestAnimationFrame(() => window.setTimeout(r, 0)));
    }
}

function sendClick(el: Element | Node | Document | Window, options?: any, runTimers?: boolean): void {
    fireEvent.mouseDown(el, options);
    if (runTimers === true) vi.runAllTimers();
    fireEvent.mouseUp(el, options);
    if (runTimers === true) vi.runAllTimers();
    fireEvent.click(el, options);
}

function sendTouchClick(el: Element | Node | Document | Window, options?: any): void {
    fireEvent.touchStart(el, options);
    fireEvent.touchEnd(el, {
        ...options,
        changedTouches: options.touches,
    });
    fireEvent.click(el, {
        clientX: options?.touches?.[0]?.clientX,
        clientY: options?.touches?.[0]?.clientY,
        pointerType: "touch",
        ...options,
    });
}

const makeCell = (cell: Item): GridCell => {
    const [col, row] = cell;
    switch (col) {
        case 0: {
            return {
                kind: GridCellKind.RowID,
                allowOverlay: false,
                data: `Data: ${col}, ${row}`,
            };
        }
        case 3: {
            return {
                kind: GridCellKind.Number,
                allowOverlay: true,
                data: 10,
                displayData: `${row}`,
            };
        }
        case 4: {
            return {
                kind: GridCellKind.Drilldown,
                allowOverlay: false,
                data: [
                    {
                        img: "https://cdn.pixabay.com/photo/2017/02/20/18/03/cat-2083492_1280.jpg",
                        text: "Foobar",
                    },
                ],
            };
        }
        case 5: {
            return {
                kind: GridCellKind.Protected,
                allowOverlay: false,
            };
        }
        case 6: {
            return {
                kind: GridCellKind.Bubble,
                allowOverlay: false,
                data: ["Foobar"],
            };
        }
        case 7: {
            return {
                kind: GridCellKind.Boolean,
                allowOverlay: false,
                data: getMockBooleanData(row),
                readonly: row === 5,
            };
        }
        case 8: {
            return {
                kind: GridCellKind.Text,
                allowOverlay: true,
                data: `Data: ${col}, ${row}`,
                displayData: `שלום ${col}, ${row}`,
            };
        }
        case 9: {
            return {
                kind: GridCellKind.Markdown,
                allowOverlay: true,
                data: `# Header: ${col}, ${row}`,
            };
        }
        case 10: {
            return {
                kind: GridCellKind.Uri,
                allowOverlay: true,
                data: `https://example.com/${col}/${row}`,
            };
        }
        // No default
    }
    if (col > 10) {
        throw new Error(`Unexpected column: ${col}`);
    }
    return {
        kind: GridCellKind.Text,
        allowOverlay: true,
        data: `Data: ${col}, ${row}`,
        displayData: `${col}, ${row}`,
        allowWrapping: true,
    };
};

const basicProps: DataEditorProps = {
    columns: [
        {
            title: "A",
            width: 150,
            icon: "headerRowID",
        },
        {
            title: "B",
            width: 160,
            icon: "headerCode",
        },
        {
            title: "C",
            width: 170,
            icon: "headerNumber",
        },
        {
            title: "D",
            width: 180,
            icon: "headerString",
        },
        {
            title: "E",
            width: 40,
            icon: "headerBoolean",
        },
        {
            title: "F",
            width: 50,
            icon: "headerUri",
        },
        {
            title: "G",
            width: 60,
            icon: "headerVideoUri",
        },
        {
            title: "H",
            width: 70,
            icon: "headerEmoji",
        },
        {
            title: "I",
            width: 80,
            icon: "headerImage",
        },
        {
            title: "J",
            width: 90,
            icon: "headerPhone",
        },
        {
            title: "K",
            width: 90,
            icon: "headerPhone",
        },
    ],
    getCellContent: makeCell,
    getCellsForSelection: true,
    groupHeaderHeight: 32,
    headerHeight: 36,
    rowHeight: 32,
    onRowAppended: () => undefined,
    trailingRowOptions: {
        hint: "New row",
        sticky: true,
        tint: true,
    },
    rows: 1000,
};

function getCellCenterPositionForDefaultGrid(cell: Item): [number, number] {
    const [col, row] = cell;

    const xStart = basicProps.columns.slice(0, col).reduce((acc, curr) => acc + (curr as SizedGridColumn).width, 0);
    const xOffset = (basicProps.columns[col] as SizedGridColumn).width / 2;

    const yStart = (basicProps.headerHeight as number) + row * (basicProps.rowHeight as number);
    const yOffset = (basicProps.rowHeight as number) / 2;

    return [xStart + xOffset, yStart + yOffset];
}

function prep(resetTimers: boolean = true) {
    const scroller = document.getElementsByClassName("dvn-scroller").item(0);
    if (scroller !== null) {
        vi.spyOn(scroller, "clientWidth", "get").mockImplementation(() => 1000);
        vi.spyOn(scroller, "clientHeight", "get").mockImplementation(() => 1000);
        vi.spyOn(scroller, "offsetWidth" as any, "get").mockImplementation(() => 1000);
        vi.spyOn(scroller, "offsetHeight" as any, "get").mockImplementation(() => 1000);
    }

    act(() => {
        vi.runAllTimers();
    });
    if (resetTimers) {
        vi.useRealTimers();
    } else {
        act(() => {
            vi.runAllTimers();
        });
    }

    return scroller;
}

const Context: React.FC<React.PropsWithChildren> = p => {
    return (
        <>
            {p.children}
            <div id="portal"></div>
        </>
    );
};

// eslint-disable-next-line react/display-name
const EventedDataEditor = React.forwardRef<DataEditorRef, DataEditorProps>((p, ref) => {
    const [sel, setSel] = React.useState<GridSelection | undefined>(p.gridSelection);
    const [extraRows, setExtraRows] = React.useState(0);

    const onGridSelectionChange = React.useCallback(
        (s: GridSelection) => {
            setSel(s);
            p.onGridSelectionChange?.(s);
        },
        [p]
    );

    const onRowAppened = React.useCallback(() => {
        setExtraRows(cv => cv + 1);
        void p.onRowAppended?.();
    }, [p]);

    return (
        <DataEditor
            {...p}
            ref={ref}
            gridSelection={sel}
            onGridSelectionChange={onGridSelectionChange}
            rows={p.rows + extraRows}
            onRowAppended={p.onRowAppended === undefined ? undefined : onRowAppened}
        />
    );
});

describe("data-editor", () => {
    vi.mock("../common/resize-detector", () => {
        return {
            useResizeDetector: () => ({ ref: undefined, width: 1000, height: 1000 }),
        };
    });

    // beforeAll(() => {
    //     vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((callback: FrameRequestCallback) => {
    //         return setTimeout(callback, 10);
    //     });
    // });

    // afterAll(() => {
    //     vi.restoreAllMocks();
    // });

    beforeEach(() => {
        // delete (window as any).ResizeObserver;
        // window.ResizeObserver = vi.fn().mockImplementation(() => ({
        //     observe: vi.fn(),
        //     unobserve: vi.fn(),
        //     disconnect: vi.fn(),
        // }));

        Element.prototype.scrollTo = vi.fn() as any;
        Element.prototype.scrollBy = vi.fn() as any;
        Object.assign(navigator, {
            clipboard: {
                writeText: vi.fn(() => Promise.resolve()),
                readText: vi.fn(() =>
                    Promise.resolve(`Sunday	Dogs	https://google.com
Monday	Cats	https://google.com
Tuesday	Turtles	https://google.com
Wednesday	Bears	https://google.com
Thursday	"L  ions"	https://google.com
Friday	Pigs	https://google.com
Saturday	"Turkeys and some ""quotes"" and
a new line char ""more quotes"" plus a tab  ."	https://google.com`)
                ),
            },
        });
        Element.prototype.getBoundingClientRect = () => ({
            bottom: 1000,
            height: 1000,
            left: 0,
            right: 1000,
            top: 0,
            width: 1000,
            x: 0,
            y: 0,
            toJSON: () => "",
        });
        Object.defineProperties(HTMLElement.prototype, {
            offsetWidth: {
                get() {
                    return 1000;
                },
            },
        });
        Image.prototype.decode = vi.fn();
    });

    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.restoreAllMocks();
        cleanup();
    });

    test("Focus a11y cell", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep(false);

        const a11ycell = screen.getByTestId("glide-cell-0-5");
        fireEvent.focus(a11ycell);

        expect(spy).toBeCalledWith(
            expect.objectContaining({
                current: expect.objectContaining({ cell: [0, 5] }),
            })
        );
    });

    test("Click a11y cell", async () => {
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} />, {
            wrapper: Context,
        });
        prep(false);

        const a11ycell = screen.getByTestId("glide-cell-0-5");
        fireEvent.click(a11ycell);
    });

    test("emits contextmenu for cell", async () => {
        const spy = vi.fn();
        const spySelection = vi.fn();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onCellContextMenu={spy} onGridSelectionChange={spySelection} />, {
            wrapper: Context,
        });
        const scroller = prep();

        assert(scroller !== null);

        screen.getByTestId("data-grid-canvas");
        fireEvent.contextMenu(scroller, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        expect(spy).toHaveBeenCalledWith([1, 1], expect.anything());
        expect(spySelection).toHaveBeenCalledWith(
            expect.objectContaining({
                current: expect.objectContaining({ cell: [1, 1] }),
            })
        );
    });

    test("emits contextmenu for row marker", async () => {
        const spy = vi.fn();
        const spySelection = vi.fn();

        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                rowMarkers="both"
                onCellContextMenu={spy}
                onGridSelectionChange={spySelection}
            />,
            {
                wrapper: Context,
            }
        );
        const scroller = prep();

        assert(scroller !== null);

        screen.getByTestId("data-grid-canvas");
        fireEvent.contextMenu(scroller, {
            clientX: 10, // Row marker
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        expect(spy).toHaveBeenCalledWith([-1, 1], expect.anything());
    });

    test("emits contextmenu for cell but does not change selection if already selected - rows", async () => {
        const spy = vi.fn();
        const spySelection = vi.fn();

        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                gridSelection={{
                    columns: CompactSelection.empty(),
                    rows: CompactSelection.fromSingleSelection(1),
                }}
                onCellContextMenu={spy}
                onGridSelectionChange={spySelection}
            />,
            {
                wrapper: Context,
            }
        );
        const scroller = prep();

        assert(scroller !== null);

        screen.getByTestId("data-grid-canvas");
        fireEvent.contextMenu(scroller, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        expect(spy).toHaveBeenCalledWith([1, 1], expect.anything());
        expect(spySelection).not.toHaveBeenCalled();
    });

    test("emits contextmenu for cell but does not change selection if already selected - cols", async () => {
        const spy = vi.fn();
        const spySelection = vi.fn();

        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                gridSelection={{
                    columns: CompactSelection.fromSingleSelection(1),
                    rows: CompactSelection.empty(),
                }}
                onCellContextMenu={spy}
                onGridSelectionChange={spySelection}
            />,
            {
                wrapper: Context,
            }
        );
        const scroller = prep();

        assert(scroller !== null);

        screen.getByTestId("data-grid-canvas");
        fireEvent.contextMenu(scroller, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        expect(spy).toHaveBeenCalledWith([1, 1], expect.anything());
        expect(spySelection).not.toHaveBeenCalled();
    });

    test("middle click does not change selection", async () => {
        const spySelection = vi.fn();

        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                gridSelection={{
                    columns: CompactSelection.empty(),
                    rows: CompactSelection.empty(),
                }}
                onGridSelectionChange={spySelection}
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");

        screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
            button: 1,
        });

        expect(spySelection).not.toHaveBeenCalled();
    });

    test("emits contextmenu for cell but does not change selection if already selected - current.cell", async () => {
        const spy = vi.fn();
        const spySelection = vi.fn();

        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                gridSelection={{
                    columns: CompactSelection.empty(),
                    rows: CompactSelection.empty(),
                    current: {
                        cell: [1, 1],
                        range: { x: 1, y: 1, width: 1, height: 1 },
                        rangeStack: [],
                    },
                }}
                onCellContextMenu={spy}
                onGridSelectionChange={spySelection}
            />,
            {
                wrapper: Context,
            }
        );
        const scroller = prep();

        assert(scroller !== null);

        screen.getByTestId("data-grid-canvas");
        fireEvent.contextMenu(scroller, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        expect(spy).toHaveBeenCalledWith([1, 1], expect.anything());
        expect(spySelection).not.toHaveBeenCalled();
    });

    test("emits contextmenu for cell but does not change selection if already selected - current.range", async () => {
        const spy = vi.fn();
        const spySelection = vi.fn();

        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                gridSelection={{
                    columns: CompactSelection.empty(),
                    rows: CompactSelection.empty(),
                    current: {
                        cell: [0, 0],
                        range: { x: 0, y: 0, width: 2, height: 2 },
                        rangeStack: [],
                    },
                }}
                onCellContextMenu={spy}
                onGridSelectionChange={spySelection}
            />,
            {
                wrapper: Context,
            }
        );
        const scroller = prep();

        assert(scroller !== null);

        screen.getByTestId("data-grid-canvas");
        fireEvent.contextMenu(scroller, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        expect(spy).toHaveBeenCalledWith([1, 1], expect.anything());
        expect(spySelection).not.toHaveBeenCalled();
    });

    test("emits contextmenu for cell row markers", async () => {
        const spy = vi.fn();
        const spySelection = vi.fn();

        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                rowMarkers={"both"}
                onCellContextMenu={spy}
                onGridSelectionChange={spySelection}
            />,
            {
                wrapper: Context,
            }
        );
        const scroller = prep();

        assert(scroller !== null);

        screen.getByTestId("data-grid-canvas");
        fireEvent.contextMenu(scroller, {
            clientX: 320, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        expect(spy).toHaveBeenCalledWith([1, 1], expect.anything());
        expect(spySelection).toHaveBeenCalledWith(
            expect.objectContaining({
                current: expect.objectContaining({ cell: [1, 1] }),
            })
        );
    });

    test("Emits cell click", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onCellClicked={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        expect(spy).toHaveBeenCalled();
        expect(spy).toHaveBeenCalledWith([1, 1], expect.anything());
    });

    test("Emits cell clicked with middle button", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onCellClicked={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            button: 1,
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        expect(spy).toHaveBeenCalled();
        expect(spy).toHaveBeenCalledWith([1, 1], expect.anything());
    });

    test("Does not emits cell clicked with back button", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onCellClicked={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            button: 4,
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        expect(spy).not.toHaveBeenCalled();
    });

    test("Emits cell click with touch", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onCellClicked={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendTouchClick(canvas, {
            touches: [
                {
                    clientX: 300, // Col B
                    clientY: 36 + 32 + 16, // Row 1 (0 indexed)
                },
            ],
        });

        expect(spy).toHaveBeenCalled();
        expect(spy).toHaveBeenCalledWith([1, 1], expect.anything());
    });

    test("Emits activated event on double click", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onCellActivated={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        expect(spy).toHaveBeenCalled();
        expect(spy).toHaveBeenCalledWith([1, 1]);
    });

    describe("cellActivationBehavior", () => {
        test("double-click in time", async () => {
            const spy = vi.fn();

            vi.useFakeTimers();
            render(<DataEditor {...basicProps} onCellActivated={spy} cellActivationBehavior="double-click" />, {
                wrapper: Context,
            });
            prep(false);

            const canvas = screen.getByTestId("data-grid-canvas");
            sendClick(canvas, {
                clientX: 300, // Col B
                clientY: 36 + 32 + 16, // Row 1 (0 indexed)
            });

            vi.advanceTimersByTime(400);

            sendClick(canvas, {
                clientX: 300, // Col B
                clientY: 36 + 32 + 16, // Row 1 (0 indexed)
            });

            expect(spy).toHaveBeenCalled();
            expect(spy).toHaveBeenCalledWith([1, 1]);
        });

        test("double-click miss", async () => {
            const spy = vi.fn();

            vi.useFakeTimers();
            render(<DataEditor {...basicProps} onCellActivated={spy} cellActivationBehavior="double-click" />, {
                wrapper: Context,
            });
            prep(false);

            const canvas = screen.getByTestId("data-grid-canvas");
            sendClick(canvas, {
                clientX: 300, // Col B
                clientY: 36 + 32 + 16, // Row 1 (0 indexed)
            });

            vi.advanceTimersByTime(600);

            sendClick(canvas, {
                clientX: 300, // Col B
                clientY: 36 + 32 + 16, // Row 1 (0 indexed)
            });

            expect(spy).not.toHaveBeenCalled();
        });

        test("second-click", async () => {
            const spy = vi.fn();

            vi.useFakeTimers();
            render(<DataEditor {...basicProps} onCellActivated={spy} cellActivationBehavior="second-click" />, {
                wrapper: Context,
            });
            prep(false);

            const canvas = screen.getByTestId("data-grid-canvas");
            sendClick(canvas, {
                clientX: 300, // Col B
                clientY: 36 + 32 + 16, // Row 1 (0 indexed)
            });

            vi.advanceTimersByTime(1600);

            sendClick(canvas, {
                clientX: 300, // Col B
                clientY: 36 + 32 + 16, // Row 1 (0 indexed)
            });

            expect(spy).toHaveBeenCalled();
            expect(spy).toHaveBeenCalledWith([1, 1]);
        });

        test("single-click", async () => {
            const spy = vi.fn();

            vi.useFakeTimers();
            render(<DataEditor {...basicProps} onCellActivated={spy} cellActivationBehavior="single-click" />, {
                wrapper: Context,
            });
            prep(false);

            const canvas = screen.getByTestId("data-grid-canvas");
            sendClick(
                canvas,
                {
                    clientX: 300, // Col B
                    clientY: 36 + 32 + 16, // Row 1 (0 indexed)
                },
                true
            );

            expect(spy).toHaveBeenCalled();
            expect(spy).toHaveBeenCalledWith([1, 1]);
        });
    });

    test("Does not emit activated event on double click with different buttons", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onCellActivated={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            button: 0,
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        sendClick(canvas, {
            button: 1,
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        expect(spy).not.toHaveBeenCalled();
    });

    test("Emits activated event on Enter key", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onCellActivated={spy} />, {
            wrapper: Context,
        });
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        fireEvent.keyDown(canvas, {
            key: "Enter",
        });

        vi.runAllTimers();

        expect(spy).toHaveBeenCalled();
        expect(spy).toHaveBeenCalledWith([1, 1]);
    });

    test("Toggle boolean with Enter key", async () => {
        const spy = vi.fn();
        const editSpy = vi.fn();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onCellActivated={spy} onCellEdited={editSpy} />, {
            wrapper: Context,
        });
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 850, // Col Boolean
            clientY: 36 * 2 + 32 + 16, // Row 2 (0 indexed)
        });

        fireEvent.keyDown(canvas, {
            key: "Enter",
        });

        vi.runAllTimers();

        expect(spy).toHaveBeenCalled();
        expect(spy).toHaveBeenCalledWith([7, 2]);
        expect(editSpy).toHaveBeenCalledWith([7, 2], {
            allowOverlay: false,
            data: true,
            kind: "boolean",
            readonly: false,
        });
    });

    test("Toggling a boolean reports an edit gesture", async () => {
        const editSpy = vi.fn();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onCellsEdited={editSpy} />, {
            wrapper: Context,
        });
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 850, // Col Boolean
            clientY: 36 * 2 + 32 + 16, // Row 2 (0 indexed)
        });

        fireEvent.keyDown(canvas, {
            key: "Enter",
        });

        vi.runAllTimers();

        expect(editSpy).toHaveBeenCalledWith(
            [{ location: [7, 2], value: expect.objectContaining({ data: true }) }],
            "edit"
        );
    });

    test("Emits activated event on Space key", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onCellActivated={spy} />, {
            wrapper: Context,
        });
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        fireEvent.keyDown(canvas, {
            key: " ",
        });

        vi.runAllTimers();

        expect(spy).toHaveBeenCalled();
        expect(spy).toHaveBeenCalledWith([1, 1]);
    });

    test("keyDown and keyUp events include the cell location", async () => {
        let keyDownEvent: GridKeyEventArgs | undefined;
        let keyUpEvent: GridKeyEventArgs | undefined;
        const keyDown = (e: GridKeyEventArgs) => {
            keyDownEvent = e;
        };
        const keyUp = (e: GridKeyEventArgs) => {
            keyUpEvent = e;
        };

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onKeyDown={keyDown} onKeyUp={keyUp} />, {
            wrapper: Context,
        });
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        fireEvent.keyDown(canvas, {
            key: " ",
        });

        fireEvent.keyUp(canvas, {
            key: " ",
        });

        vi.runAllTimers();

        expect(keyDownEvent?.location).toEqual([1, 1]);
        expect(keyUpEvent?.location).toEqual([1, 1]);
    });

    test("Doesn't emit cell click if mouseDown happened in a different cell", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onCellClicked={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        fireEvent.mouseDown(canvas, {
            clientX: 300, // Col B, ends at x = 310
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        fireEvent.mouseUp(canvas, {
            clientX: 320, // Col C, started at x = 310
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        expect(spy).not.toHaveBeenCalled();
    });

    test("Doesn't emit header click if mouseDown happened in a different cell", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onHeaderClicked={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        fireEvent.mouseDown(canvas, {
            clientX: 300, // Col B, ends at x = 310
            clientY: 16, // Header
        });

        fireEvent.mouseUp(canvas, {
            clientX: 320, // Col C, started at x = 310
            clientY: 16, // Header
        });

        expect(spy).not.toHaveBeenCalled();
    });

    test("Uneven rows cell click", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onCellClicked={spy} rowHeight={r => (r % 2 === 0 ? 32 : 64)} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 64 + 16, // Row 1 (0 indexed)
        });

        expect(spy).toHaveBeenCalled();
        expect(spy).toHaveBeenCalledWith([1, 1], expect.anything());
    });

    // Fork test: a row-height callable carrying a prefix index is asked only
    // for the rows near the viewport, never walked over the sheet.
    test("Indexed row heights are not walked over every row", async () => {
        const rows = 1_000_000;
        const tall = (r: number) => (r % 1000 === 1 ? 64 : 32);
        let calls = 0;
        const counted = (r: number) => {
            calls++;
            return tall(r);
        };
        // top(row): 32 a row, plus 32 more for each row r < row with r % 1000 === 1.
        const top = (row: number) => row * 32 + (row <= 1 ? 0 : Math.floor((row - 2) / 1000) + 1) * 32;
        const indexed = Object.assign((r: number) => counted(r), {
            rowHeightIndex: {
                top,
                rowAtY: (y: number) => {
                    if (!(y > 0)) return 0;
                    if (y === Number.POSITIVE_INFINITY) return y;
                    let row = Math.floor(y / 32);
                    while (row > 0 && top(row) > y) row--;
                    while (top(row + 1) <= y) row++;
                    return row;
                },
            },
        });
        vi.useFakeTimers();
        render(<DataEditor {...basicProps} rows={rows} rowHeight={indexed} />, { wrapper: Context });
        prep();
        expect(calls).toBeLessThan(5000);

        // The same callable without its index is walked over every row.
        cleanup();
        vi.useFakeTimers();
        calls = 0;
        render(<DataEditor {...basicProps} rows={rows} rowHeight={counted} />, { wrapper: Context });
        prep();
        expect(calls).toBeGreaterThanOrEqual(rows);
    });

    // Fork test: the scroll height is every row's height added up, with the
    // index as by the walk.
    test("Indexed row heights give the scroll height of every row", async () => {
        // The trailing blank row DataEditor adds after them (row `rows`) is a
        // tall one, so dropping the last row from the sum would show.
        const rows = 1004;
        const height = (r: number) => (r % 7 === 3 ? 48 : 32);
        const top = (row: number) => row * 32 + (row <= 3 ? 0 : Math.floor((row - 4) / 7) + 1) * 16;
        const indexed = Object.assign((r: number) => height(r), {
            rowHeightIndex: { top, rowAtY: (y: number) => Math.max(0, Math.floor(y / 48)) },
        });
        const scroll_height = (rowHeight: DataEditorProps["rowHeight"]) => {
            vi.useFakeTimers();
            render(<DataEditor {...basicProps} rows={rows} rowHeight={rowHeight} />, { wrapper: Context });
            prep();
            const stack = document.querySelector(".dvn-stack");
            let total = 0;
            for (const child of Array.from(stack?.children ?? [])) total += Number.parseFloat((child as HTMLElement).style.height || "0");
            cleanup();
            return total;
        };
        let summed = 0;
        for (let r = 0; r <= rows; r++) summed += height(r);
        // What the scroller adds besides the rows (the header), from a uniform height.
        const besides_rows = scroll_height(32) - (rows + 1) * 32;
        const walked = scroll_height(height);
        expect(walked).toBe(summed + besides_rows);
        expect(scroll_height(indexed)).toBe(walked);
    });

    test("Uneven indexed rows cell click", async () => {
        const spy = vi.fn();
        const height = (r: number) => (r % 2 === 0 ? 32 : 64);
        const top = (row: number) => Math.ceil(row / 2) * 32 + Math.floor(row / 2) * 64;
        const indexed = Object.assign(height, {
            rowHeightIndex: {
                top,
                rowAtY: (y: number) => {
                    let row = 0;
                    while (top(row + 1) <= y) row++;
                    return row;
                },
            },
        });
        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onCellClicked={spy} rowHeight={indexed} />, { wrapper: Context });
        prep();
        sendClick(screen.getByTestId("data-grid-canvas"), { clientX: 300, clientY: 36 + 64 + 16 });
        expect(spy).toHaveBeenCalledWith([1, 1], expect.anything());
    });

    // Fork test: scaling to a root rem other than 16 px wraps the callable,
    // which drops its index; the grid then walks the scaled heights as
    // upstream does and lands clicks where they are.
    test("Indexed rows scaled to rem fall back to the walk", async () => {
        const spy = vi.fn();
        const height = (r: number) => (r % 2 === 0 ? 32 : 64);
        // Deliberately wrong for scaled rows: a grid that read it would misplace the click.
        const top = vi.fn((row: number) => row * 32);
        const rowAtY = vi.fn((y: number) => Math.floor(y / 32));
        const indexed = Object.assign(height, { rowHeightIndex: { top, rowAtY } });
        const computed = window.getComputedStyle.bind(window);
        const style = vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
            const declaration = computed(element, pseudo);
            if (element !== document.documentElement) return declaration;
            return new Proxy(declaration, {
                get(target, key) {
                    if (key === "fontSize") return "20px";
                    const value = Reflect.get(target, key, target);
                    return typeof value === "function" ? value.bind(target) : value;
                },
            });
        });
        try {
            vi.useFakeTimers();
            render(<DataEditor {...basicProps} scaleToRem={true} onCellClicked={spy} rowHeight={indexed} />, {
                wrapper: Context,
            });
            prep();
            // Rows scale by 20 / 16: row 0 is 40 px, row 1 is 80 px, the header 45 px.
            sendClick(screen.getByTestId("data-grid-canvas"), { clientX: 300, clientY: 45 + 40 + 20 });
            expect(spy).toHaveBeenCalledWith([1, 1], expect.anything());
            expect(top).not.toHaveBeenCalled();
            expect(rowAtY).not.toHaveBeenCalled();
        } finally {
            style.mockRestore();
        }
    });

    test("Emits finished editing", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onFinishedEditing={spy} />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        fireEvent.keyDown(canvas, {
            keyCode: 74,
            key: "j",
        });

        const overlay = await screen.findByDisplayValue("j");

        vi.useFakeTimers();
        fireEvent.keyDown(overlay, {
            key: "Enter",
        });

        act(() => {
            vi.runAllTimers();
        });

        expect(spy).toBeCalledWith(
            { allowOverlay: true, allowWrapping: true, data: "j", displayData: "1, 1", kind: "text" },
            [0, 1]
        );
    });

    test("Enter appends when finishing the last data row", async () => {
        const appendSpy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                rows={2}
                onRowAppended={appendSpy}
                gridSelection={{
                    columns: CompactSelection.empty(),
                    rows: CompactSelection.empty(),
                    current: {
                        cell: [1, 1],
                        range: { x: 1, y: 1, width: 1, height: 1 },
                        rangeStack: [],
                    },
                }}
            />,
            { wrapper: Context }
        );
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");
        fireEvent.keyDown(canvas, { keyCode: 74, key: "j" });
        const overlay = await screen.findByDisplayValue("j");

        vi.useFakeTimers();
        fireEvent.keyDown(overlay, { key: "Enter" });
        act(() => {
            vi.runAllTimers();
        });

        expect(appendSpy).toHaveBeenCalledOnce();
    });

    test("Enter honors a per-column append target when row markers are visible", async () => {
        const appendSpy = vi.fn();
        const selectionSpy = vi.fn();
        const columns = basicProps.columns.map((column, index) => index === 1
            ? { ...column, trailingRowOptions: { targetColumn: 0 } }
            : column);
        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                columns={columns}
                rows={2}
                rowMarkers="both"
                onRowAppended={async () => {
                    appendSpy();
                    return { row: 2, ready: () => true };
                }}
                onGridSelectionChange={selectionSpy}
                gridSelection={{
                    columns: CompactSelection.empty(),
                    rows: CompactSelection.empty(),
                    current: {
                        cell: [1, 1],
                        range: { x: 1, y: 1, width: 1, height: 1 },
                        rangeStack: [],
                    },
                }}
            />,
            { wrapper: Context }
        );
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");
        fireEvent.keyDown(canvas, { keyCode: 74, key: "j" });
        const overlay = await screen.findByDisplayValue("j");

        vi.useFakeTimers();
        await act(async () => {
            fireEvent.keyDown(overlay, { key: "Enter" });
            await Promise.resolve();
            vi.runAllTimers();
        });

        expect(appendSpy).toHaveBeenCalledOnce();
        expect(selectionSpy).toHaveBeenCalledWith(expect.objectContaining({
            current: expect.objectContaining({ cell: [0, 2] }),
        }));
    });

    test("activating the trailing row honors a per-column target with row markers", async () => {
        const appendSpy = vi.fn();
        const selectionSpy = vi.fn();
        const columns = basicProps.columns.map((column, index) => index === 1
            ? { ...column, trailingRowOptions: { targetColumn: 0 } }
            : column);
        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                columns={columns}
                rows={2}
                rowMarkers="both"
                onRowAppended={async () => {
                    appendSpy();
                    return { row: 2, ready: () => true };
                }}
                onGridSelectionChange={selectionSpy}
                gridSelection={{
                    columns: CompactSelection.empty(),
                    rows: CompactSelection.empty(),
                    current: {
                        cell: [1, 2],
                        range: { x: 1, y: 2, width: 1, height: 1 },
                        rangeStack: [],
                    },
                }}
            />,
            { wrapper: Context }
        );
        prep();
        vi.useFakeTimers();
        fireEvent.keyDown(screen.getByTestId("data-grid-canvas"), { key: "Enter" });
        await act(async () => {
            await Promise.resolve();
            vi.runAllTimers();
        });

        expect(appendSpy).toHaveBeenCalledOnce();
        expect(selectionSpy).toHaveBeenCalledWith(expect.objectContaining({
            current: expect.objectContaining({ cell: [0, 2] }),
        }));
    });

    test("Does not edit when validation fails", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onCellEdited={spy} validateCell={() => false} />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        fireEvent.keyDown(canvas, {
            keyCode: 74,
            key: "j",
        });

        const overlay = await screen.findByDisplayValue("j");

        vi.useFakeTimers();
        fireEvent.keyDown(overlay, {
            key: "Enter",
        });

        act(() => {
            vi.runAllTimers();
        });

        expect(spy).not.toBeCalled();
    });

    test("Keeps the overlay and selection when a batch edit is refused", async () => {
        const editSpy = vi.fn(() => "refused" as const);
        const finishedSpy = vi.fn();
        const selectionSpy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                onCellsEdited={editSpy}
                onFinishedEditing={finishedSpy}
                onGridSelectionChange={selectionSpy}
            />,
            { wrapper: Context }
        );
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 + 16,
        });
        fireEvent.keyDown(canvas, { keyCode: 74, key: "j" });
        const overlay = await screen.findByDisplayValue("j");
        selectionSpy.mockClear();

        vi.useFakeTimers();
        fireEvent.keyDown(overlay, { key: "Enter" });
        act(() => { vi.runAllTimers(); });

        expect(editSpy).toHaveBeenCalledWith(expect.anything(), "edit");
        expect(document.body.contains(overlay)).toBe(true);
        expect(finishedSpy).not.toHaveBeenCalled();
        expect(selectionSpy).not.toHaveBeenCalled();
    });

    test("Emits header click", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onHeaderClicked={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 16, // Header
        });

        expect(spy).toHaveBeenCalled();
        expect(spy).toHaveBeenCalledWith(1, expect.anything());
    });

    test("Emits header click on touch", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onHeaderClicked={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendTouchClick(canvas, {
            touches: [
                {
                    clientX: 300, // Col B
                    clientY: 16, // Header
                },
            ],
        });

        expect(spy).toHaveBeenCalled();
        expect(spy).toHaveBeenCalledWith(1, expect.anything());
    });

    test("Does emit header click on row marker column", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} rowMarkers="both" onHeaderClicked={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 10, // Col B
            clientY: 16, // Header
        });

        expect(spy).not.toHaveBeenCalled();
    });

    test("Group header sections", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                getGroupDetails={g => ({
                    name: g,
                    icon: "headerCode",
                })}
                columns={basicProps.columns.map(c => ({ ...c, group: "A" }))}
                onGridSelectionChange={spy}
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 16, // GroupHeader
        });

        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledWith({
            columns: CompactSelection.fromSingleSelection([0, 11]),
            rows: CompactSelection.empty(),
        });

        spy.mockClear();

        sendClick(canvas, {
            ctrlKey: true,
            clientX: 300, // Col B
            clientY: 16, // GroupHeader
        });

        expect(spy).toHaveBeenCalled();
        expect(spy).toHaveBeenCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
        });

        spy.mockClear();

        sendClick(canvas, {
            ctrlKey: true,
            clientX: 300, // Col B
            clientY: 16, // GroupHeader
        });

        expect(spy).toHaveBeenCalled();
        expect(spy).toHaveBeenCalledWith({
            rows: CompactSelection.empty(),
            current: undefined,
            columns: CompactSelection.fromSingleSelection([0, 11]),
        });
    });

    test("Rename group header shows", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                columns={basicProps.columns.map(c => ({ ...c, group: c.title }))}
                onGroupHeaderRenamed={spy}
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        fireEvent.mouseMove(canvas, {
            clientX: 300, // Col B
            clientY: 16, // Group Header
        });

        await vi.waitFor(() => expect(canvas.style.cursor).toBe("pointer"));

        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 16, // Group Header
        });

        expect(spy).not.toHaveBeenCalled();
        const groupInput = screen.getByTestId("group-rename-input");
        expect(document.body.contains(groupInput)).toBe(true);

        fireEvent.change(groupInput, {
            target: {
                value: "Test",
            },
        });

        fireEvent.keyDown(groupInput, {
            key: "Enter",
        });

        expect(spy).toHaveBeenCalledWith("B", "Test");
    });

    test("Emits header menu click", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                columns={basicProps.columns.map(c => ({ ...c, hasMenu: true }))}
                onHeaderMenuClick={spy}
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        fireEvent.mouseMove(canvas, {
            clientX: 300, // Col B
            clientY: 16, // Header
        });

        await vi.waitFor(() => expect(canvas.style.cursor).toBe("pointer"));

        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 16, // Header
        });

        expect(spy).toHaveBeenCalled();
        expect(spy).toHaveBeenCalledWith(1, expect.anything());
    });

    test("Emits group header clicked on touch", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                columns={basicProps.columns.map(c => ({ ...c, group: "Main" }))}
                rowMarkers="both"
                onGroupHeaderClicked={spy}
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendTouchClick(canvas, {
            touches: [
                {
                    clientX: 300, // Col B
                    clientY: 16, // Group header
                },
            ],
        });

        expect(spy).toHaveBeenCalled();
        expect(spy).toHaveBeenCalledWith(1, expect.objectContaining({ location: [2, -2] }));
    });

    test("Emits item hover on correct location", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} rowMarkers="both" onItemHovered={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        fireEvent.mouseMove(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        expect(spy).toHaveBeenCalled();
        expect(spy).toHaveBeenCalledWith(expect.objectContaining({ location: [1, 1] }));
    });

    test("Emits mouse move on correct location", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} rowMarkers="both" onMouseMove={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        fireEvent.mouseMove(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        expect(spy).toHaveBeenCalled();
        expect(spy).toHaveBeenCalledWith(expect.objectContaining({ location: [1, 1] }));
    });

    test("Delete cell", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                onDelete={spy}
                gridSelection={{
                    columns: CompactSelection.empty(),
                    rows: CompactSelection.empty(),
                    current: {
                        cell: [2, 2],
                        range: {
                            x: 2,
                            y: 2,
                            height: 1,
                            width: 1,
                        },
                        rangeStack: [],
                    },
                }}
                rowMarkers="both"
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        fireEvent.keyDown(canvas, {
            key: "Delete",
        });

        expect(spy).toHaveBeenCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: {
                cell: [2, 2],
                range: {
                    x: 2,
                    y: 2,
                    height: 1,
                    width: 1,
                },
                rangeStack: [],
            },
        });
    });

    test("Delete cell callback result", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                onDelete={sel => sel}
                onCellEdited={spy}
                gridSelection={{
                    columns: CompactSelection.empty(),
                    rows: CompactSelection.empty(),
                    current: {
                        cell: [2, 2],
                        range: {
                            x: 2,
                            y: 2,
                            height: 1,
                            width: 1,
                        },
                        rangeStack: [],
                    },
                }}
                rowMarkers="both"
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        fireEvent.keyDown(canvas, {
            key: "Delete",
        });

        expect(spy).toHaveBeenCalledWith([2, 2], expect.anything());
    });

    test("Delete custom", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                getCellContent={() => ({
                    kind: GridCellKind.Custom,
                    allowOverlay: true,
                    copyData: "fake",
                    data: "fake",
                })}
                customRenderers={[
                    {
                        draw: () => undefined,
                        isMatch: (c): c is CustomCell => c.kind === GridCellKind.Custom,
                        kind: GridCellKind.Custom,
                        onDelete: spy,
                    },
                ]}
                onDelete={sel => sel}
                gridSelection={{
                    columns: CompactSelection.empty(),
                    rows: CompactSelection.empty(),
                    current: {
                        cell: [2, 2],
                        range: {
                            x: 2,
                            y: 2,
                            height: 1,
                            width: 1,
                        },
                        rangeStack: [],
                    },
                }}
                rowMarkers="both"
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        fireEvent.keyDown(canvas, {
            key: "Delete",
        });

        expect(spy).toHaveBeenCalledWith({ allowOverlay: true, copyData: "fake", data: "fake", kind: "custom" });
    });

    test("Delete row", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                onDelete={spy}
                gridSelection={{
                    columns: CompactSelection.empty(),
                    rows: CompactSelection.fromSingleSelection(2),
                    current: undefined,
                }}
                rowMarkers="both"
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        fireEvent.keyDown(canvas, {
            key: "Delete",
        });

        expect(spy).toHaveBeenCalled();
    });

    test("Delete range", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                onDelete={spy}
                gridSelection={{
                    columns: CompactSelection.empty(),
                    rows: CompactSelection.empty(),
                    current: {
                        cell: [2, 2],
                        range: { x: 2, y: 2, width: 4, height: 10 },
                        rangeStack: [],
                    },
                }}
                rowMarkers="both"
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        fireEvent.keyDown(canvas, {
            key: "Delete",
        });

        expect(spy).toHaveBeenCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: {
                cell: [2, 2],
                range: { x: 2, y: 2, width: 4, height: 10 },
                rangeStack: [],
            },
        });
    });

    test("Fork: one Delete keypress emits one batch across ranges and rows", async () => {
        // The consumer records one undoable action per batch, so a batch per
        // cleared range meant a multi-range Delete took several undos to walk
        // back. One keypress is one gesture.
        const editSpy = vi.fn();

        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                onCellsEdited={editSpy}
                gridSelection={{
                    columns: CompactSelection.empty(),
                    // A whole row on top of a primary range and a secondary one:
                    // three separate deleteRange calls before the fix.
                    rows: CompactSelection.fromSingleSelection(5),
                    current: {
                        // Columns 1 and 2 are ordinary text cells; several others
                        // in this fixture are non-overlay kinds that clear to
                        // nothing, which would make the assertion about the
                        // fixture rather than about the batching.
                        cell: [2, 2],
                        range: { x: 2, y: 2, width: 1, height: 1 },
                        // The first repeats the primary range, proving an
                        // overlap is edited once inside the one emitted batch.
                        rangeStack: [
                            { x: 2, y: 2, width: 1, height: 1 },
                            { x: 1, y: 3, width: 1, height: 1 },
                        ],
                    },
                }}
                rowMarkers="both"
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        fireEvent.keyDown(canvas, {
            key: "Delete",
        });

        expect(editSpy).toHaveBeenCalledTimes(1);
        const [editList, source] = editSpy.mock.calls[0];
        expect(source).toBe("delete");
        // Every region reached the one batch: the two single cells plus the row.
        expect(editList.length).toBeGreaterThan(2);
        const locations = editList.map((item: EditListItem) => item.location);
        expect(new Set(locations.map(([x, y]: [number, number]) => `${x}:${y}`)).size)
            .toBe(locations.length);
        expect(locations).toEqual(expect.arrayContaining([[2, 2], [1, 3]]));
        expect(locations.filter(([, y]: [number, number]) => y === 5).length)
            .toBeGreaterThan(0);
    });

    test("Open and close overlay", async () => {
        vi.useFakeTimers();
        const editSpy = vi.fn();
        render(<DataEditor {...basicProps} onCellEdited={editSpy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        const overlay = await screen.findByDisplayValue("Data: 1, 1");
        expect(document.body.contains(overlay)).toBe(true);

        vi.useFakeTimers();
        fireEvent.keyDown(canvas, {
            key: "Escape",
        });

        act(() => {
            vi.runAllTimers();
        });

        expect(document.body.contains(overlay)).toBe(false);
        expect(editSpy).not.toHaveBeenCalled();
    });

    test("Imperatively dismiss revoked custom overlay without falling back or committing", async () => {
        vi.useFakeTimers();
        const editSpy = vi.fn();
        const ref = React.createRef<DataEditorRef>();
        const CustomEditor = () => (
            <input aria-label="custom cell editor" defaultValue="custom overlay" />
        );
        const rendered = render(
            <DataEditor
                {...basicProps}
                ref={ref}
                onCellEdited={editSpy}
                provideEditor={() => CustomEditor}
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 + 16,
        });
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 + 16,
        });

        const overlay = await screen.findByRole("textbox", { name: "custom cell editor" });
        expect(document.body.contains(overlay)).toBe(true);
        act(() => {
            // GridShell's editability transition changes this provider to
            // undefined. Without an explicit dismissal Glide keeps the overlay
            // alive and swaps in the built-in editor for the old cell value.
            rendered.rerender(
                <DataEditor
                    {...basicProps}
                    ref={ref}
                    onCellEdited={editSpy}
                    provideEditor={() => undefined}
                />
            );
            ref.current?.dismissOverlay();
        });

        expect(document.body.contains(overlay)).toBe(false);
        expect(screen.queryByDisplayValue("Data: 1, 1")).toBeNull();
        expect(editSpy).not.toHaveBeenCalled();
    });

    test("A host that takes the overlay request opens the editor itself, later", async () => {
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        const request = vi.fn(() => true);
        render(<DataEditor {...basicProps} ref={ref} onOverlayOpenRequest={request} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });
        fireEvent.keyDown(canvas, { keyCode: 74, key: "j" });
        fireEvent.keyUp(canvas, { keyCode: 74, key: "j" });

        // Asked with the cell and the key, and nothing opened.
        expect(request).toHaveBeenCalledWith([1, 1], "j");
        expect(screen.queryByDisplayValue("j")).toBeNull();

        // The host opens it when it is ready, with everything typed meanwhile,
        // and is not asked a second time about its own request.
        let opened = false;
        act(() => {
            opened = ref.current?.openOverlay([1, 1], "jk") === true;
        });
        expect(opened).toBe(true);
        expect(request).toHaveBeenCalledTimes(1);
        expect(document.body.contains(screen.getByDisplayValue("jk"))).toBe(true);
    });

    test("A key that types a character on any layout starts an edit, but not with Alt outside ASCII", async () => {
        vi.useFakeTimers();
        const request = vi.fn(() => true);
        render(<DataEditor {...basicProps} onOverlayOpenRequest={request} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });
        // Option+Shift+A on macOS types Å, and is a shortcut; Dead and
        // Process belong to a character still being composed.
        fireEvent.keyDown(canvas, { keyCode: 65, key: "Å", altKey: true, shiftKey: true });
        fireEvent.keyDown(canvas, { keyCode: 69, key: "Dead", altKey: true });
        fireEvent.keyDown(canvas, { keyCode: 229, key: "Process" });
        expect(request).not.toHaveBeenCalled();

        for (const key of ["ж", "é", "Ü"]) fireEvent.keyDown(canvas, { key, shiftKey: key === "Ü" });
        expect(request.mock.calls).toEqual([
            [[1, 1], "ж"],
            [[1, 1], "é"],
            [[1, 1], "Ü"],
        ]);
    });

    test("openOverlay has the editor mounted when it returns, called outside any event", async () => {
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(<DataEditor {...basicProps} ref={ref} onOverlayOpenRequest={() => true} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });
        fireEvent.keyDown(canvas, { keyCode: 74, key: "j" });
        fireEvent.keyUp(canvas, { keyCode: 74, key: "j" });

        // Not wrapped in act: the host opens it when a session grant arrives,
        // and the next key may already be waiting behind that task.
        expect(ref.current?.openOverlay([1, 1], "jk")).toBe(true);
        expect(document.body.contains(screen.getByDisplayValue("jk"))).toBe(true);
    });

    test("openOverlay does nothing for a cell that is not the selected one", async () => {
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(<DataEditor {...basicProps} ref={ref} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        let opened = true;
        act(() => {
            opened = ref.current?.openOverlay([1, 2], "x") === true;
        });
        expect(opened).toBe(false);
        expect(screen.queryByDisplayValue("x")).toBeNull();
    });

    test("A host that declines the overlay request leaves the grid to open it", async () => {
        vi.useFakeTimers();
        const request = vi.fn(() => false);
        render(<DataEditor {...basicProps} onOverlayOpenRequest={request} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });
        fireEvent.keyDown(canvas, { keyCode: 74, key: "j" });
        fireEvent.keyUp(canvas, { keyCode: 74, key: "j" });

        expect(request).toHaveBeenCalledWith([1, 1], "j");
        expect(document.body.contains(screen.getByDisplayValue("j"))).toBe(true);
    });

    // The host's veto (GridShell answers true while a press of Undo or Redo
    // is waiting): every gesture that opens an editor asks first, and one the
    // host took opens nothing, not even the cell's own editor.
    describe("A host that takes the overlay request: no editor for any gesture", () => {
        const cell_b1: [number, number] = [300, 36 + 32 + 16]; // Col B, row 1
        const gestures: Record<string, (canvas: HTMLElement) => void> = {
            "a typed letter": canvas => {
                fireEvent.keyDown(canvas, { keyCode: 74, key: "j" });
                fireEvent.keyUp(canvas, { keyCode: 74, key: "j" });
            },
            Enter: canvas => {
                fireEvent.keyDown(canvas, { keyCode: 13, key: "Enter" });
                fireEvent.keyUp(canvas, { keyCode: 13, key: "Enter" });
            },
            "a double click": canvas => {
                sendClick(canvas, { clientX: cell_b1[0], clientY: cell_b1[1] });
            },
        };
        for (const [name, gesture] of Object.entries(gestures)) {
            for (const taken of [true, false]) {
                test(`${name} with the request ${taken ? "taken" : "declined"}`, async () => {
                    vi.useFakeTimers();
                    const request = vi.fn((_cell: Item, _initial: string | undefined) => taken);
                    render(<DataEditor {...basicProps} onOverlayOpenRequest={request} />, {
                        wrapper: Context,
                    });
                    prep();
                    // A text cell that allows its overlay.
                    expect(basicProps.getCellContent([1, 1])).toMatchObject({
                        kind: GridCellKind.Text,
                        allowOverlay: true,
                    });

                    const canvas = screen.getByTestId("data-grid-canvas");
                    sendClick(canvas, { clientX: cell_b1[0], clientY: cell_b1[1] });
                    expect(screen.queryAllByRole("textbox")).toHaveLength(0);

                    gesture(canvas);

                    expect(request).toHaveBeenCalledTimes(1);
                    expect(request.mock.calls[0]![0]).toEqual([1, 1]);
                    // Checked as the event returns: Glide mounts its overlay
                    // inside the event's own dispatch.
                    expect(screen.queryAllByRole("textbox")).toHaveLength(taken ? 0 : 1);
                    await drainEventLoop();
                    expect(screen.queryAllByRole("textbox")).toHaveLength(taken ? 0 : 1);
                });
            }
        }
    });

    test("Open overlay with keypress", async () => {
        vi.useFakeTimers();
        render(<DataEditor {...basicProps} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        fireEvent.keyDown(canvas, {
            keyCode: 74,
            key: "j",
        });

        fireEvent.keyUp(canvas, {
            keyCode: 74,
            key: "j",
        });

        const overlay = screen.getByDisplayValue("j");
        expect(document.body.contains(overlay)).toBe(true);

        vi.useFakeTimers();
        fireEvent.keyDown(overlay, {
            key: "Escape",
        });

        act(() => {
            vi.runAllTimers();
        });

        expect(document.body.contains(overlay)).toBe(false);
    });

    test("Open overlay with keypress when prior is disabled", async () => {
        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                getCellContent={cell => {
                    const r = basicProps.getCellContent(cell);

                    if (cell[0] === 1 && cell[1] === 0)
                        return {
                            ...r,
                            allowOverlay: false,
                            readonly: true,
                        };

                    return r;
                }}
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        fireEvent.keyDown(canvas, {
            keyCode: 74,
            key: "j",
        });

        fireEvent.keyUp(canvas, {
            keyCode: 74,
            key: "j",
        });

        const overlay = screen.getByDisplayValue("j");
        expect(document.body.contains(overlay)).toBe(true);

        vi.useFakeTimers();
        fireEvent.keyDown(overlay, {
            key: "Escape",
        });

        act(() => {
            vi.runAllTimers();
        });

        expect(document.body.contains(overlay)).toBe(false);
    });

    test("Send edit", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onCellEdited={spy} />, {
            wrapper: Context,
        });
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        act(() => {
            vi.runAllTimers();
        });

        fireEvent.keyDown(canvas, {
            keyCode: 74,
            key: "j",
        });

        fireEvent.keyUp(canvas, {
            keyCode: 74,
            key: "j",
        });

        act(() => {
            vi.runAllTimers();
        });

        const overlay = screen.getByDisplayValue("j");
        expect(document.body.contains(overlay)).toBe(true);

        fireEvent.keyDown(overlay, {
            key: "Enter",
        });

        act(() => {
            vi.runAllTimers();
        });

        expect(spy).toBeCalledWith([1, 1], expect.objectContaining({ data: "j" }));
        expect(document.body.contains(overlay)).toBe(false);
    });

    test("Send edit with click off", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onCellEdited={spy} />, {
            wrapper: Context,
        });
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        act(() => {
            vi.runAllTimers();
        });

        fireEvent.keyDown(canvas, {
            keyCode: 74,
            key: "j",
        });

        fireEvent.keyUp(canvas, {
            keyCode: 74,
            key: "j",
        });

        act(() => {
            vi.runAllTimers();
        });

        const overlay = screen.getByDisplayValue("j");
        expect(document.body.contains(overlay)).toBe(true);

        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 * 5 + 16, // Row 1 (0 indexed)
        });

        act(() => {
            vi.runAllTimers();
        });

        expect(spy).toBeCalledWith([1, 1], expect.objectContaining({ data: "j" }));
        expect(document.body.contains(overlay)).toBe(false);
    });

    test("Send edit with touch off", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<DataEditor {...basicProps} onCellEdited={spy} />, {
            wrapper: Context,
        });
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        act(() => {
            vi.runAllTimers();
        });

        fireEvent.keyDown(canvas, {
            keyCode: 74,
            key: "j",
        });

        fireEvent.keyUp(canvas, {
            keyCode: 74,
            key: "j",
        });

        act(() => {
            vi.runAllTimers();
        });

        const overlay = screen.getByDisplayValue("j");
        expect(document.body.contains(overlay)).toBe(true);

        sendTouchClick(canvas, {
            touches: [
                {
                    clientX: 300, // Col B
                    clientY: 36 + 32 * 5 + 16, // Row 1 (0 indexed)}
                },
            ],
        });

        act(() => {
            vi.runAllTimers();
        });

        expect(spy).toBeCalledWith([1, 1], expect.objectContaining({ data: "j" }));
        expect(document.body.contains(overlay)).toBe(false);
    });

    test("Directly toggle booleans", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(<DataEditor {...basicProps} onCellEdited={spy} ref={ref} />, {
            wrapper: Context,
        });
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");

        // We need to be focused on the grid for booleans to toggle automatically
        act(() => {
            ref.current?.focus();
        });
        act(() => {
            vi.runAllTimers();
        });
        vi.useRealTimers();

        // [7, 0] is a checked boolean
        const [checkedX, checkedY] = getCellCenterPositionForDefaultGrid([7, 0]);

        sendClick(canvas, { clientX: checkedX, clientY: checkedY });

        expect(spy).toBeCalledWith([7, 0], expect.objectContaining({ data: false }));

        // [7, 1] is an unchecked boolean
        const [uncheckedX, uncheckedY] = getCellCenterPositionForDefaultGrid([7, 1]);

        sendClick(canvas, { clientX: uncheckedX, clientY: uncheckedY });

        expect(spy).toBeCalledWith([7, 1], expect.objectContaining({ data: true }));

        // [7, 2] is an indeterminate boolean
        const [indeterminateX, indeterminateY] = getCellCenterPositionForDefaultGrid([7, 2]);

        sendClick(canvas, { clientX: indeterminateX, clientY: indeterminateY });

        expect(spy).toBeCalledWith([7, 2], expect.objectContaining({ data: true }));

        // [7, 3] is an empty boolean
        const [emptyX, emptyY] = getCellCenterPositionForDefaultGrid([7, 3]);

        sendClick(canvas, { clientX: emptyX, clientY: emptyY });

        expect(spy).toBeCalledWith([7, 3], expect.objectContaining({ data: true }));
    });

    test("Directly toggle readonly booleans", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(<DataEditor {...basicProps} onCellEdited={spy} ref={ref} />, {
            wrapper: Context,
        });
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");

        // We need to be focused on the grid for booleans to toggle automatically
        act(() => {
            ref.current?.focus();
        });
        act(() => {
            vi.runAllTimers();
        });
        vi.useRealTimers();

        // [7, 0] is a checked boolean readonly
        const [checkedX, checkedY] = getCellCenterPositionForDefaultGrid([7, 5]);

        sendClick(canvas, { clientX: checkedX, clientY: checkedY });

        expect(spy).not.toBeCalled();
    });

    test("Toggle readonly boolean with space", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(<DataEditor {...basicProps} onCellEdited={spy} ref={ref} />, {
            wrapper: Context,
        });
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");

        // We need to be focused on the grid for booleans to toggle automatically
        act(() => {
            ref.current?.focus();
        });
        act(() => {
            vi.runAllTimers();
        });

        // [7, 0] is a checked boolean readonly
        const [checkedX, checkedY] = getCellCenterPositionForDefaultGrid([7, 5]);

        sendClick(canvas, { clientX: checkedX + 20, clientY: checkedY });

        act(() => {
            vi.runAllTimers();
        });

        fireEvent.keyDown(canvas, {
            key: " ",
        });

        expect(spy).not.toBeCalled();
    });

    test("Ref getBounds", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(<DataEditor {...basicProps} onCellEdited={spy} ref={ref} rowMarkers="both" />, {
            wrapper: Context,
        });
        prep(false);

        act(() => {
            vi.runAllTimers();
        });

        const bounds = ref.current?.getBounds(4, 4);
        expect(bounds).toEqual({
            height: 33,
            width: 41,
            x: 696,
            y: 164,
        });
    });

    test("Ref getBounds entire grid", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(<DataEditor {...basicProps} onCellEdited={spy} ref={ref} rowMarkers="both" />, {
            wrapper: Context,
        });
        const scroller = prep(false);

        assert(scroller !== null);

        act(() => {
            vi.runAllTimers();
        });

        vi.spyOn(scroller, "scrollWidth", "get").mockImplementation(() => 1000);
        vi.spyOn(scroller, "scrollHeight", "get").mockImplementation(() => 1000);

        const bounds = ref.current?.getBounds();
        expect(bounds).toEqual({
            height: 1000,
            width: 1000,
            x: 0,
            y: 0,
        });
    });

    test("Ctrl+Home", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "Home",
            ctrlKey: true,
        });

        expect(spy).toBeCalledWith(expect.objectContaining({ current: expect.objectContaining({ cell: [0, 0] }) }));
    });

    test("Ctrl+End", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "End",
            ctrlKey: true,
        });

        expect(spy).toBeCalledWith(expect.objectContaining({ current: expect.objectContaining({ cell: [10, 1000] }) }));
    });

    test("Ctrl+Shift+Home", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "Home",
            ctrlKey: true,
            shiftKey: true,
        });

        expect(spy).toBeCalledWith(
            expect.objectContaining({
                columns: CompactSelection.empty(),
                current: {
                    cell: [1, 1],
                    range: {
                        height: 2,
                        width: 2,
                        x: 0,
                        y: 0,
                    },
                    rangeStack: [],
                },
                rows: CompactSelection.empty(),
            })
        );
    });

    test("Ctrl+Shift+End", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "End",
            ctrlKey: true,
            shiftKey: true,
        });

        expect(spy).toBeCalledWith(
            expect.objectContaining({
                columns: CompactSelection.empty(),
                current: {
                    cell: [1, 1],
                    range: {
                        height: 999,
                        width: 10,
                        x: 1,
                        y: 1,
                    },
                    rangeStack: [],
                },
                rows: CompactSelection.empty(),
            })
        );
    });

    test("Page down", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "PageDown",
        });

        expect(spy).toBeCalledWith(expect.objectContaining({ current: expect.objectContaining({ cell: [1, 29] }) }));
    });

    test("Page up", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "PageUp",
        });

        expect(spy).toBeCalledWith(expect.objectContaining({ current: expect.objectContaining({ cell: [1, 0] }) }));
    });

    test("Arrow left", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "ArrowLeft",
        });

        expect(spy).toBeCalledWith(expect.objectContaining({ current: expect.objectContaining({ cell: [0, 1] }) }));
    });

    test("Arrow shift left", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            shiftKey: true,
            key: "ArrowLeft",
        });

        expect(spy).toBeCalledWith(
            expect.objectContaining({
                current: expect.objectContaining({ cell: [1, 1], range: { x: 0, y: 1, width: 2, height: 1 } }),
            })
        );
    });

    test("Arrow right", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "ArrowRight",
        });

        expect(spy).toBeCalledWith(expect.objectContaining({ current: expect.objectContaining({ cell: [2, 1] }) }));
    });

    test("Arrow shift right", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            shiftKey: true,
            key: "ArrowRight",
        });

        expect(spy).toBeCalledWith(
            expect.objectContaining({
                current: expect.objectContaining({ cell: [1, 1], range: { x: 1, y: 1, width: 2, height: 1 } }),
            })
        );
    });

    test("Tab navigation", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "Tab",
        });

        expect(spy).toBeCalledWith(expect.objectContaining({ current: expect.objectContaining({ cell: [2, 1] }) }));

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "Tab",
            shiftKey: true,
        });

        expect(spy).toBeCalledWith(expect.objectContaining({ current: expect.objectContaining({ cell: [1, 1] }) }));
    });

    test("Arrow down", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "ArrowDown",
        });

        expect(spy).toBeCalledWith(expect.objectContaining({ current: expect.objectContaining({ cell: [1, 2] }) }));
    });

    test("Arrow up", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "ArrowUp",
        });

        expect(spy).toBeCalledWith(expect.objectContaining({ current: expect.objectContaining({ cell: [1, 1] }) }));
    });

    test("Freeze area reported", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor {...basicProps} freezeTrailingRows={2} freezeColumns={3} onVisibleRegionChanged={spy} />,
            {
                wrapper: Context,
            }
        );
        prep();

        expect(spy).toBeCalledWith(
            expect.objectContaining({
                height: 32,
                width: 8,
                x: 3,
                y: 0,
            }),
            0,
            0,
            expect.objectContaining({
                freezeRegion: {
                    height: 32,
                    width: 3,
                    x: 0,
                    y: 0,
                },
                freezeRegions: [
                    {
                        height: 32,
                        width: 3,
                        x: 0,
                        y: 0,
                    },
                    {
                        height: 2,
                        width: 8,
                        x: 3,
                        y: 998,
                    },
                    {
                        height: 2,
                        width: 3,
                        x: 0,
                        y: 998,
                    },
                ],
                selected: undefined,
            })
        );
    });

    test("Search close", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} showSearch={true} onSearchClose={spy} />, {
            wrapper: Context,
        });
        prep(false);

        const searchClose = screen.getByTestId("search-close-button");
        fireEvent.click(searchClose);
        act(() => {
            vi.runAllTimers();
        });
        expect(spy).toBeCalled();
    });

    test("Trigger search results", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} showSearch={true} onSearchClose={spy} />, {
            wrapper: Context,
        });
        prep();

        vi.useFakeTimers();
        const searchInput = screen.getByTestId("search-input");
        fireEvent.change(searchInput, {
            target: {
                value: "1, 2",
            },
        });
        act(() => {
            vi.advanceTimersByTime(1000);
            vi.runAllTimers();
        });

        const searchResult = screen.getByTestId("search-result-area");

        expect(searchResult.textContent).toBe("111 results");

        fireEvent.keyDown(searchInput, {
            key: "Enter",
        });
        fireEvent.keyDown(searchInput, {
            shiftKey: true,
            key: "Enter",
        });
        fireEvent.keyDown(searchInput, {
            key: "Escape",
        });

        act(() => {
            vi.runAllTimers();
        });

        expect(spy).toHaveBeenCalled();
    });

    test("Copy/paste", async () => {
        const spy = vi.fn();
        const pasteSpy = vi.fn((_target: any, _values: any) => true);
        vi.useFakeTimers();
        render(
            <EventedDataEditor {...basicProps} onGridSelectionChange={spy} onPaste={(target, values) => pasteSpy(target, values)} />,
            {
                wrapper: Context,
            }
        );
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        act(() => {
            vi.runAllTimers();
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "ArrowRight",
            shiftKey: true,
        });

        act(() => {
            vi.runAllTimers();
        });

        expect(spy).toBeCalledWith(
            expect.objectContaining({
                current: expect.objectContaining({ cell: [1, 2], range: { x: 1, y: 2, width: 2, height: 1 } }),
            })
        );

        fireEvent.copy(window);
        act(() => {
            vi.runAllTimers();
        });
        expect(navigator.clipboard.writeText).toBeCalledWith("1, 2\t2, 2");

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "ArrowDown",
        });

        expect(spy).toBeCalledWith(expect.objectContaining({ current: expect.objectContaining({ cell: [1, 3] }) }));

        fireEvent.paste(window);
        act(() => {
            vi.runAllTimers();
        });
        vi.useRealTimers();
        await vi.waitFor(() => expect(pasteSpy).toHaveBeenCalled());
        expect(pasteSpy).toBeCalledWith(
            [1, 3],
            [
                ["Sunday", "Dogs", "https://google.com"],
                ["Monday", "Cats", "https://google.com"],
                ["Tuesday", "Turtles", "https://google.com"],
                ["Wednesday", "Bears", "https://google.com"],
                ["Thursday", "L  ions", "https://google.com"],
                ["Friday", "Pigs", "https://google.com"],
                [
                    "Saturday",
                    'Turkeys and some "quotes" and\na new line char "more quotes" plus a tab  .',
                    "https://google.com",
                ],
            ]
        );
    });

    test("Paste out of range does not crash", async () => {
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onPaste={true} />, {
            wrapper: Context,
        });
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        act(() => {
            vi.runAllTimers();
        });

        fireEvent.keyDown(canvas, {
            key: "ArrowRight",
            ctrlKey: true,
        });

        act(() => {
            vi.runAllTimers();
        });

        fireEvent.paste(window);
        act(() => {
            vi.runAllTimers();
        });
        vi.useRealTimers();
        await drainEventLoop();
    });

    test("rolls back admitted paste rows when the coordinate topology changes", async () => {
        vi.useFakeTimers();
        let resolveAdmission!: (value: { topologyKey: unknown; rollback: () => void }) => void;
        const rollback = vi.fn();
        const admit = vi.fn(() => new Promise<{
            topologyKey: unknown;
            rollback: () => void;
        }>((resolve) => {
            resolveAdmission = resolve;
        }));
        const editSpy = vi.fn(() => true);
        const pasteError = vi.fn();
        const rendered = render(
            <EventedDataEditor
                {...basicProps}
                rows={3}
                pasteTopologyKey="topology-1"
                onPaste={true}
                onPasteRowsNeeded={admit}
                onCellsEdited={editSpy}
                onClipboardPasteError={pasteError}
            />,
            { wrapper: Context }
        );
        prep(false);
        vi.useRealTimers();
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, {
            clientX: 140,
            clientY: 36 + 32 * 2 + 16,
        });

        fireEvent.paste(window);
        await vi.waitFor(() => expect(admit).toHaveBeenCalled());
        rendered.rerender(
            <EventedDataEditor
                {...basicProps}
                rows={3}
                pasteTopologyKey="topology-2"
                onPaste={true}
                onPasteRowsNeeded={admit}
                onCellsEdited={editSpy}
                onClipboardPasteError={pasteError}
            />
        );
        resolveAdmission({ topologyKey: 'topology-self', rollback });

        await vi.waitFor(() => expect(rollback).toHaveBeenCalledTimes(1));
        expect(editSpy).not.toHaveBeenCalled();
        expect(pasteError).toHaveBeenCalledWith(expect.stringContaining("layout changed"));
    });

    test("stops whole, rolling back, a paste whose admitted rows add none to the grid", async () => {
        const rollback = vi.fn();
        const admit = vi.fn(async () => ({ topologyKey: "topology-1", rollback }));
        const editSpy = vi.fn(() => true);
        const pasteError = vi.fn();
        Object.assign(navigator, {
            clipboard: { readText: vi.fn(async () => "one\ntwo") },
        });
        const ref = React.createRef<DataEditorRef>();
        render(
            <DataEditor
                {...basicProps}
                ref={ref}
                rows={3}
                pasteTopologyKey="topology-1"
                gridSelection={{
                    columns: CompactSelection.empty(),
                    rows: CompactSelection.empty(),
                    current: { cell: [1, 2], range: { x: 1, y: 2, width: 1, height: 1 }, rangeStack: [] },
                }}
                onPaste={true}
                onPasteRowsNeeded={admit}
                onCellsEdited={editSpy}
                onClipboardPasteError={pasteError}
            />,
            { wrapper: Context }
        );
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);

        // Admitted, but the grid still has 3 rows: the second pasted row has
        // nowhere to land, so nothing does.
        await ref.current!.emit("paste");
        expect(admit).toHaveBeenCalledOnce();
        expect(rollback).toHaveBeenCalledOnce();
        expect(editSpy).not.toHaveBeenCalled();
        expect(pasteError).toHaveBeenCalledWith("The table layout changed while pasting. No cells were changed.");
    });

    test("rolls back admitted paste rows and says so when the paste throws before it applies", async () => {
        const rollback = vi.fn();
        // The row it admits is rendered before the admission answers.
        let grow = () => {};
        const admit = vi.fn(async () => {
            grow();
            return { topologyKey: "topology-1", rollback };
        });
        const failure = new Error("host failed");
        const editSpy = vi.fn(() => {
            throw failure;
        });
        const pasteError = vi.fn();
        Object.assign(navigator, {
            clipboard: { readText: vi.fn(async () => "one\ntwo") },
        });
        const ref = React.createRef<DataEditorRef>();
        const editor = (rows: number) => (
            <DataEditor
                {...basicProps}
                ref={ref}
                rows={rows}
                pasteTopologyKey="topology-1"
                gridSelection={{
                    columns: CompactSelection.empty(),
                    rows: CompactSelection.empty(),
                    current: { cell: [0, 2], range: { x: 0, y: 2, width: 1, height: 1 }, rangeStack: [] },
                }}
                onPaste={true}
                onPasteRowsNeeded={admit}
                onCellsEdited={editSpy}
                onClipboardPasteError={pasteError}
            />
        );
        const rendered = render(editor(3), { wrapper: Context });
        grow = () => act(() => { rendered.rerender(editor(4)); });
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);

        await expect(ref.current!.emit("paste")).rejects.toBe(failure);
        expect(admit).toHaveBeenCalledOnce();
        expect(editSpy).toHaveBeenCalledOnce();
        expect(rollback).toHaveBeenCalledOnce();
        expect(pasteError).toHaveBeenCalledWith("The paste could not be applied, so nothing was changed.");
    });

    test("a queued paste lands where its host follows the selection at its gesture, below the rows the preceding paste appended", async () => {
        vi.useFakeTimers();
        let resolveAdmission!: (value: { topologyKey: unknown; rollback: () => void }) => void;
        const rollback = vi.fn();
        const admit = vi.fn(() => new Promise<{
            topologyKey: unknown;
            rollback: () => void;
        }>((resolve) => {
            resolveAdmission = resolve;
        }));
        const editSpy = vi.fn((
            _edits: readonly EditListItem[],
            _source: string,
        ) => true);
        const pasteError = vi.fn();
        Object.assign(navigator, {
            clipboard: { readText: vi.fn(async () => "one\ntwo") },
        });
        const selection = {
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: {
                cell: [1, 2] as Item,
                range: { x: 1, y: 2, width: 1, height: 1 },
                rangeStack: [],
            },
        };
        const nextSelection = {
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: {
                cell: [1, 0] as Item,
                range: { x: 1, y: 0, width: 1, height: 1 },
                rangeStack: [],
            },
        };
        const rendered = render(
            <DataEditor
                {...basicProps}
                rows={3}
                pasteTopologyKey="topology-1"
                gridSelection={selection}
                onPaste={true}
                onPasteRowsNeeded={admit}
                onPasteTarget={(target) => target}
                onCellsEdited={editSpy}
                onClipboardPasteError={pasteError}
            />,
            { wrapper: Context }
        );
        prep(false);
        vi.useRealTimers();
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);

        fireEvent.paste(window);
        fireEvent.paste(window);
        await vi.waitFor(() => expect(admit).toHaveBeenCalledOnce());
        rendered.rerender(
            <DataEditor
                {...basicProps}
                rows={4}
                pasteTopologyKey="topology-2"
                gridSelection={nextSelection}
                onPaste={true}
                onPasteRowsNeeded={admit}
                onPasteTarget={(target) => target}
                onCellsEdited={editSpy}
                onClipboardPasteError={pasteError}
            />
        );
        resolveAdmission({ topologyKey: "topology-2", rollback });

        await vi.waitFor(() => expect(editSpy).toHaveBeenCalledTimes(2));
        // Both pastes were made with [1, 2] selected; the selection that moved
        // to [1, 0] since, and the row the first paste appended, move neither.
        expect(editSpy.mock.calls[1]?.[0]).toEqual([
            expect.objectContaining({ location: [1, 2] }),
            expect.objectContaining({ location: [1, 3] }),
        ]);
        expect(pasteError).not.toHaveBeenCalled();
        expect(rollback).not.toHaveBeenCalled();
    });

    test("a delayed paste reads cell metadata only from the committed projection", async () => {
        vi.useFakeTimers();
        let resolveAdmission!: (value: { topologyKey: unknown; rollback: () => void }) => void;
        const rollback = vi.fn();
        const admit = vi.fn(() => new Promise<{
            topologyKey: unknown;
            rollback: () => void;
        }>((resolve) => {
            resolveAdmission = resolve;
        }));
        const editSpy = vi.fn((
            _edits: readonly EditListItem[],
            _source: string,
        ) => true);
        const pasteError = vi.fn();
        Object.assign(navigator, {
            clipboard: { readText: vi.fn(async () => "one\ntwo") },
        });
        const selection = {
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: {
                cell: [0, 2] as Item,
                range: { x: 0, y: 2, width: 1, height: 1 },
                rangeStack: [],
            },
        };
        const cell = (sourceRowOffset: number) => ([col, row]: Item): GridCell => ({
            kind: GridCellKind.Text,
            data: `${col}, ${row}`,
            displayData: `${col}, ${row}`,
            allowOverlay: true,
            clipboardData: {
                source: "sheet",
                location: [col, row],
                gridLocation: [col, row],
                rowIdentity: { kind: "source", sourceRow: row + sourceRowOffset },
            },
        });
        const committedCell = cell(100);
        const abandonedCell = cell(900);
        const never = new Promise<void>(() => undefined);
        const suspended = vi.fn();
        let installAdmittedRows!: () => void;
        let interruptProjection!: () => void;
        function Suspend(): React.JSX.Element {
            suspended();
            throw never;
        }
        function Harness(): React.JSX.Element {
            const [phase, setPhase] = React.useState<"initial" | "admitted" | "interrupted">(
                "initial"
            );
            installAdmittedRows = () => setPhase("admitted");
            interruptProjection = () => setPhase("interrupted");
            const admitted = phase !== "initial";
            return (
                <React.Suspense fallback={null}>
                    <DataEditor
                        {...basicProps}
                        rows={phase === "interrupted" ? 2 : admitted ? 4 : 3}
                        pasteTopologyKey={admitted ? "topology-2" : "topology-1"}
                        gridSelection={selection}
                        getCellContent={phase === "interrupted" ? abandonedCell : committedCell}
                        onPaste={true}
                        onPasteRowsNeeded={admit}
                        onCellsEdited={editSpy}
                        onClipboardPasteError={pasteError}
                    />
                    {phase === "interrupted" ? <Suspend /> : null}
                </React.Suspense>
            );
        }
        render(<Harness />, { wrapper: Context });
        prep(false);
        vi.useRealTimers();
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);

        fireEvent.paste(window);
        await vi.waitFor(() => expect(admit).toHaveBeenCalledOnce());
        await act(async () => installAdmittedRows());
        await act(async () => {
            React.startTransition(() => interruptProjection());
        });
        expect(suspended).toHaveBeenCalled();
        resolveAdmission({ topologyKey: "topology-2", rollback });

        await vi.waitFor(() => expect(editSpy).toHaveBeenCalledOnce());
        expect(editSpy.mock.calls[0]?.[0]).toEqual([
            expect.objectContaining({
                location: [0, 2],
                targetRowIdentity: { kind: "source", sourceRow: 102 },
            }),
            expect.objectContaining({
                location: [0, 3],
                targetRowIdentity: { kind: "source", sourceRow: 103 },
            }),
        ]);
        expect(pasteError).not.toHaveBeenCalled();
        expect(rollback).not.toHaveBeenCalled();
    });

    test("a paste that admitted rows commits through the onCellsEdited rendered with them", async () => {
        // The owner's edit callback reads the rows it knows; the one from the
        // render before the admission has never seen the rows the paste lands on.
        vi.useFakeTimers();
        let resolveAdmission!: (value: { topologyKey: unknown; rollback: () => void }) => void;
        const rollback = vi.fn();
        const admit = vi.fn(() => new Promise<{
            topologyKey: unknown;
            rollback: () => void;
        }>((resolve) => {
            resolveAdmission = resolve;
        }));
        const before = vi.fn((_edits: readonly EditListItem[], _source: string) => true);
        const after = vi.fn((_edits: readonly EditListItem[], _source: string) => true);
        const pasteError = vi.fn();
        Object.assign(navigator, {
            clipboard: { read: undefined, readText: vi.fn(async () => "one\ntwo") },
        });
        const selection = {
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: {
                cell: [1, 2] as Item,
                range: { x: 1, y: 2, width: 1, height: 1 },
                rangeStack: [],
            },
        };
        const rendered = render(
            <DataEditor
                {...basicProps}
                rows={3}
                pasteTopologyKey="topology-1"
                gridSelection={selection}
                onPaste={true}
                onPasteRowsNeeded={admit}
                onCellsEdited={before}
                onClipboardPasteError={pasteError}
            />,
            { wrapper: Context }
        );
        prep(false);
        vi.useRealTimers();
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);

        fireEvent.paste(window);
        await vi.waitFor(() => expect(admit).toHaveBeenCalledOnce());
        rendered.rerender(
            <DataEditor
                {...basicProps}
                rows={4}
                pasteTopologyKey="topology-2"
                gridSelection={selection}
                onPaste={true}
                onPasteRowsNeeded={admit}
                onCellsEdited={after}
                onClipboardPasteError={pasteError}
            />
        );
        resolveAdmission({ topologyKey: "topology-2", rollback });

        await vi.waitFor(() => expect(after).toHaveBeenCalledOnce());
        expect(after.mock.calls[0]?.[0]).toEqual([
            expect.objectContaining({ location: [1, 2] }),
            expect.objectContaining({ location: [1, 3] }),
        ]);
        expect(before).not.toHaveBeenCalled();
        expect(pasteError).not.toHaveBeenCalled();
        expect(rollback).not.toHaveBeenCalled();
    });

    test("a paste waits for the host's admission and runs against the props rendered by then", async () => {
        vi.useFakeTimers();
        Object.assign(navigator, {
            clipboard: { read: undefined, readText: vi.fn(async () => "pasted") },
        });
        let admit!: () => void;
        let pastedSettled = false;
        const admission = vi.fn((pasted: Promise<void>) => {
            void pasted.then(() => {
                pastedSettled = true;
            });
            return new Promise<void>((resolve) => {
                admit = resolve;
            });
        });
        const editSpy = vi.fn(() => true);
        // Not pasteable yet: the host makes the grid editable while it waits.
        const rendered = render(
            <EventedDataEditor
                {...basicProps}
                onPaste={false}
                onPasteAdmission={admission}
                onCellsEdited={editSpy}
            />,
            { wrapper: Context }
        );
        prep(false);
        vi.useRealTimers();
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, { clientX: 140, clientY: 36 + 32 * 2 + 16 });

        fireEvent.paste(window);
        await vi.waitFor(() => expect(admission).toHaveBeenCalledTimes(1));
        await drainEventLoop();
        expect(navigator.clipboard.readText).not.toHaveBeenCalled();
        expect(editSpy).not.toHaveBeenCalled();
        expect(pastedSettled).toBe(false);

        rendered.rerender(
            <EventedDataEditor {...basicProps} onPaste={true} onCellsEdited={editSpy} />
        );
        admit();

        await vi.waitFor(() => expect(editSpy).toHaveBeenCalledTimes(1));
        const [, source] = editSpy.mock.calls[0] as unknown as [readonly EditListItem[], string];
        expect(source).toBe("paste");
        expect(navigator.clipboard.readText).toHaveBeenCalledTimes(1);
        // The host is told the paste has run, so it can let go of a session
        // the paste did not change.
        await vi.waitFor(() => expect(pastedSettled).toBe(true));
    });

    test("a paste whose admission is refused is dropped", async () => {
        vi.useFakeTimers();
        Object.assign(navigator, {
            clipboard: { read: undefined, readText: vi.fn(async () => "pasted") },
        });
        let pastedSettled = false;
        const admission = vi.fn(async (pasted: Promise<void>) => {
            void pasted.then(() => {
                pastedSettled = true;
            });
            return false;
        });
        const editSpy = vi.fn(() => true);
        render(
            <EventedDataEditor
                {...basicProps}
                onPaste={true}
                onPasteAdmission={admission}
                onCellsEdited={editSpy}
            />,
            { wrapper: Context }
        );
        prep(false);
        vi.useRealTimers();
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, { clientX: 140, clientY: 36 + 32 * 2 + 16 });

        fireEvent.paste(window);
        await vi.waitFor(() => expect(admission).toHaveBeenCalledTimes(1));
        await drainEventLoop();

        expect(navigator.clipboard.readText).not.toHaveBeenCalled();
        expect(editSpy).not.toHaveBeenCalled();
        expect(pastedSettled).toBe(true);
    });

    test("a paste aimed elsewhere asks for no admission", async () => {
        vi.useFakeTimers();
        const admission = vi.fn(() => Promise.resolve());
        render(
            <EventedDataEditor {...basicProps} onPaste={true} onPasteAdmission={admission} />,
            { wrapper: Context }
        );
        prep(false);
        vi.useRealTimers();
        // Focus is in some other field: the paste is not the grid's.
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => document.body);

        fireEvent.paste(window);
        await drainEventLoop();

        expect(admission).not.toHaveBeenCalled();
    });

    test("refuses a delayed clipboard read after pending-row topology changes", async () => {
        vi.useFakeTimers();
        let resolveRead!: (value: string) => void;
        Object.assign(navigator, {
            clipboard: {
                read: undefined,
                readText: vi.fn(() => new Promise<string>((resolve) => {
                    resolveRead = resolve;
                })),
            },
        });
        const editSpy = vi.fn(() => true);
        const admit = vi.fn(async () => false);
        const pasteError = vi.fn();
        const rendered = render(
            <EventedDataEditor
                {...basicProps}
                pasteTopologyKey="pending-a,pending-b"
                onPaste={true}
                onPasteRowsNeeded={admit}
                onCellsEdited={editSpy}
                onClipboardPasteError={pasteError}
            />,
            { wrapper: Context }
        );
        prep(false);
        vi.useRealTimers();
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, { clientX: 140, clientY: 36 + 32 * 2 + 16 });

        fireEvent.paste(window);
        await vi.waitFor(() => expect(navigator.clipboard.readText).toHaveBeenCalled());
        rendered.rerender(
            <EventedDataEditor
                {...basicProps}
                pasteTopologyKey="pending-b"
                onPaste={true}
                onPasteRowsNeeded={admit}
                onCellsEdited={editSpy}
                onClipboardPasteError={pasteError}
            />
        );
        resolveRead("one\ntwo");

        await vi.waitFor(() => expect(pasteError).toHaveBeenCalledWith(
            expect.stringContaining("layout changed")
        ));
        expect(admit).not.toHaveBeenCalled();
        expect(editSpy).not.toHaveBeenCalled();
    });

    test("keeps an admitted trailing row for an empty plain-text paste", async () => {
        vi.useFakeTimers();
        let resolveAdmission!: (value: { topologyKey: unknown; rollback: () => void }) => void;
        const rollback = vi.fn();
        const admit = vi.fn(() => new Promise<{
            topologyKey: unknown;
            rollback: () => void;
        }>((resolve) => {
            resolveAdmission = resolve;
        }));
        const editSpy = vi.fn(() => true);
        Object.assign(navigator, {
            clipboard: { readText: vi.fn(async () => "") },
        });
        const trailingSelection = {
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: {
                cell: [0, 3] as Item,
                range: { x: 0, y: 3, width: 1, height: 1 },
                rangeStack: [],
            },
        };
        const rendered = render(
            <EventedDataEditor
                {...basicProps}
                rows={3}
                onRowAppended={async () => undefined}
                pasteTopologyKey="stable-topology"
                gridSelection={trailingSelection}
                onPaste={true}
                onPasteRowsNeeded={admit}
                onCellsEdited={editSpy}
            />,
            { wrapper: Context }
        );
        prep(false);
        vi.useRealTimers();
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);

        fireEvent.paste(window);
        await vi.waitFor(() => expect(admit).toHaveBeenCalledWith(1, 'stable-topology', expect.anything()));
        rendered.rerender(
            <EventedDataEditor
                {...basicProps}
                rows={4}
                onRowAppended={async () => undefined}
                pasteTopologyKey="admitted-topology"
                gridSelection={trailingSelection}
                onPaste={true}
                onPasteRowsNeeded={admit}
                onCellsEdited={editSpy}
            />
        );
        resolveAdmission({ topologyKey: 'admitted-topology', rollback });

        await vi.waitFor(() => expect(editSpy).toHaveBeenCalledOnce());
        // Blank-on-blank is a cell no-op. The owner still receives the batch so
        // it can record the admitted structural row as the paste gesture.
        expect(editSpy).toHaveBeenCalledWith([], "paste", expect.anything());
        expect(rollback).not.toHaveBeenCalled();
    });

    test("Cut cell", async () => {
        const spy = vi.fn();
        const editSpy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} onCellsEdited={editSpy} />, {
            wrapper: Context,
        });
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        act(() => {
            vi.runAllTimers();
        });

        fireEvent.keyDown(canvas, {
            key: "ArrowRight",
            shiftKey: true,
        });

        act(() => {
            vi.runAllTimers();
        });

        fireEvent.cut(window);
        vi.useRealTimers();
        await vi.waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalled());
        expect(navigator.clipboard.writeText).toBeCalledWith("1, 2\t2, 2");
        expect(editSpy).not.toHaveBeenCalled();
    });

    test("cut paste keeps formula references and clears the source in one batch", async () => {
        const source = "workbook-1/sheet-1/projection-1";
        const cell = ([col, row]: Item): GridCell => {
            const clipboardData = {
                source,
                location: [col, row] as const,
                gridLocation: [col, row] as const,
                rowIdentity: { kind: "source" as const, sourceRow: row + 100 },
                ...(col === 1 && row === 2 ? { formula: "=A1+B1" } : {}),
            };
            return {
                kind: GridCellKind.Text,
                data: `${col}, ${row}`,
                displayData: `${col}, ${row}`,
                allowOverlay: true,
                ...(col === 1 && row === 2 ? { copyData: "cached formula result" } : {}),
                clipboardData,
            };
        };
        const editSpy = vi.fn();
        const errorSpy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={cell}
                onPaste={true}
                onCellsEdited={editSpy}
                onClipboardPasteError={errorSpy}
            />,
            { wrapper: Context }
        );
        prep(false);
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 2 + 16,
        });
        fireEvent.keyDown(canvas, { key: "ArrowRight", shiftKey: true });
        const copied = new Map<string, string>();
        fireEvent.cut(window, {
            clipboardData: {
                types: [],
                setData: (type: string, value: string) => copied.set(type, value),
            },
        });
        await vi.waitFor(() => expect(copied.get("text/html")).toContain("data-tv-operation"));
        const html = copied.get("text/html")!;
        Object.assign(navigator, {
            clipboard: {
                read: vi.fn(async () => [{
                    types: ["text/html", "text/plain"],
                    getType: vi.fn(async (type: string) => new Blob(
                        [type === "text/html" ? html : copied.get("text/plain")!],
                        { type },
                    )),
                }]),
            },
        });
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 3 + 16,
        });

        fireEvent.paste(window);
        vi.useRealTimers();
        await vi.waitFor(() => expect(editSpy).toHaveBeenCalled());

        expect(editSpy).toHaveBeenCalledOnce();
        expect(editSpy).toHaveBeenCalledWith([
            expect.objectContaining({
                location: [1, 2],
                targetRowIdentity: { kind: "source", sourceRow: 102 },
                value: expect.objectContaining({ data: "" }),
            }),
            expect.objectContaining({
                location: [2, 2],
                targetRowIdentity: { kind: "source", sourceRow: 102 },
                value: expect.objectContaining({ data: "" }),
            }),
            expect.objectContaining({
                location: [1, 3],
                value: expect.objectContaining({ data: "=A1+B1" }),
                movedFrom: [1, 2],
                movedFromRowIdentity: { kind: "source", sourceRow: 102 },
                targetRowIdentity: { kind: "source", sourceRow: 103 },
            }),
            expect.objectContaining({
                location: [2, 3],
                value: expect.objectContaining({ data: "2, 2" }),
                movedFrom: [2, 2],
                movedFromRowIdentity: { kind: "source", sourceRow: 102 },
                targetRowIdentity: { kind: "source", sourceRow: 103 },
            }),
        ], "paste", expect.anything());

        fireEvent.paste(window);
        await vi.waitFor(() => expect(errorSpy).toHaveBeenCalledWith(
            "This cut is no longer active. Cut the cells again."
        ));
        expect(editSpy).toHaveBeenCalledOnce();
    });

    test("a cut whose clipboard HTML lost its CR moves the original values and formulas", async () => {
        // A sanitizing clipboard re-serializes the HTML, so CR comes back as
        // LF. The cut still matches, and the move writes what was cut.
        const source = "workbook-1/sheet-1/projection-1";
        const cell = ([col, row]: Item): GridCell => {
            const clipboardData = {
                source,
                location: [col, row] as const,
                gridLocation: [col, row] as const,
                rowIdentity: { kind: "source" as const, sourceRow: row + 100 },
                ...(col === 1 && row === 2 ? { formula: '="a\rb"' } : {}),
            };
            const text = col === 2 && row === 2 ? "first\r\nsecond" : `${col}, ${row}`;
            return {
                kind: GridCellKind.Text,
                data: text,
                displayData: text,
                allowOverlay: true,
                clipboardData,
            };
        };
        const editSpy = vi.fn();
        const errorSpy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={cell}
                onPaste={true}
                onCellsEdited={editSpy}
                onClipboardPasteError={errorSpy}
            />,
            { wrapper: Context }
        );
        prep(false);
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 2 + 16,
        });
        fireEvent.keyDown(canvas, { key: "ArrowRight", shiftKey: true });
        const copied = new Map<string, string>();
        fireEvent.cut(window, {
            clipboardData: {
                types: [],
                setData: (type: string, value: string) => copied.set(type, value),
            },
        });
        await vi.waitFor(() => expect(copied.get("text/html")).toContain("data-tv-operation"));
        const html = new DOMParser().parseFromString(copied.get("text/html")!, "text/html").body.innerHTML;
        Object.assign(navigator, {
            clipboard: {
                read: vi.fn(async () => [{
                    types: ["text/html", "text/plain"],
                    getType: vi.fn(async (type: string) => new Blob(
                        [type === "text/html" ? html : copied.get("text/plain")!],
                        { type },
                    )),
                }]),
            },
        });
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 3 + 16,
        });

        fireEvent.paste(window);
        vi.useRealTimers();
        await vi.waitFor(() => expect(editSpy).toHaveBeenCalled());

        expect(errorSpy).not.toHaveBeenCalled();
        expect(editSpy).toHaveBeenCalledWith(expect.arrayContaining([
            expect.objectContaining({
                location: [1, 3],
                value: expect.objectContaining({ data: '="a\rb"' }),
                movedFrom: [1, 2],
            }),
            expect.objectContaining({
                location: [2, 3],
                value: expect.objectContaining({ data: "first\r\nsecond" }),
                movedFrom: [2, 2],
            }),
        ]), "paste", expect.anything());
    });

    test("a paste of this grid's own copy says which cell each value came from", async () => {
        const source = "workbook-1/sheet-1/projection-1";
        const cell = ([col, row]: Item): GridCell => ({
            kind: GridCellKind.Text,
            data: `${col}, ${row}`,
            displayData: `${col}, ${row}`,
            allowOverlay: true,
            clipboardData: {
                source,
                location: [col, row] as const,
                gridLocation: [col, row] as const,
                rowIdentity: { kind: "source" as const, sourceRow: row + 100 },
                ...(col === 1 ? { literal: true as const } : {}),
            },
        });
        const editSpy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={cell}
                onPaste={true}
                onCellsEdited={editSpy}
            />,
            { wrapper: Context }
        );
        prep(false);
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 2 + 16,
        });
        fireEvent.keyDown(canvas, { key: "ArrowRight", shiftKey: true });
        const copied = new Map<string, string>();
        fireEvent.copy(window, {
            clipboardData: {
                types: [],
                setData: (type: string, value: string) => copied.set(type, value),
            },
        });
        await vi.waitFor(() => expect(copied.get("text/html")).toContain("data-tv-operation"));
        const html = copied.get("text/html")!;
        expect(html).toContain('data-tv-literal="1"');
        const pasteHtml = async (payload: string) => {
            Object.assign(navigator, {
                clipboard: {
                    read: vi.fn(async () => [{
                        types: ["text/html", "text/plain"],
                        getType: vi.fn(async (type: string) => new Blob(
                            [type === "text/html" ? payload : copied.get("text/plain")!],
                            { type },
                        )),
                    }]),
                },
            });
            editSpy.mockClear();
            fireEvent.paste(window);
            await vi.waitFor(() => expect(editSpy).toHaveBeenCalled());
        };
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 3 + 16,
        });
        vi.useRealTimers();
        await pasteHtml(html);
        expect(editSpy).toHaveBeenCalledWith([
            expect.objectContaining({
                location: [1, 3],
                copiedFrom: {
                    literal: true,
                    cell: { sourceColumn: 1, rowIdentity: { kind: "source", sourceRow: 102 } },
                },
            }),
            expect.objectContaining({
                location: [2, 3],
                copiedFrom: { cell: { sourceColumn: 2, rowIdentity: { kind: "source", sourceRow: 102 } } },
            }),
        ], "paste", expect.anything());

        // The same HTML from another operation is not this grid's copy.
        await pasteHtml(html.replace(/data-tv-(operation|copy)="[^"]*"/g, 'data-tv-$1="0000000000000000"'));
        expect(editSpy.mock.calls[0][0].every((item: EditListItem) => item.copiedFrom === undefined))
            .toBe(true);
    });

    test("a copy made while a paste waits for admission does not unvouch for it", async () => {
        const source = "workbook-1/sheet-1/projection-1";
        const cell = ([col, row]: Item): GridCell => ({
            kind: GridCellKind.Text,
            data: `${col}, ${row}`,
            displayData: `${col}, ${row}`,
            allowOverlay: true,
            clipboardData: {
                source,
                location: [col, row] as const,
                gridLocation: [col, row] as const,
                rowIdentity: { kind: "source" as const, sourceRow: row },
                // Its formula moves with the paste, not its cached result.
                ...(col === 1 && row === 2 ? { formula: "=A1" } : {}),
            },
        });
        const editSpy = vi.fn(() => true);
        let admit!: () => void;
        const admission = vi.fn(() => new Promise<void>((resolve) => {
            admit = resolve;
        }));
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={cell}
                onPaste={true}
                onCellsEdited={editSpy}
                onPasteAdmission={admission}
            />,
            { wrapper: Context }
        );
        prep(false);
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 2 + 16,
        });
        const copied = new Map<string, string>();
        fireEvent.copy(window, {
            clipboardData: {
                types: [],
                setData: (type: string, value: string) => copied.set(type, value),
            },
        });
        await vi.waitFor(() => expect(copied.get("text/html")).toContain("data-tv-operation"));
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 3 + 16,
        });
        vi.useRealTimers();
        // The event's clipboard data is taken now, before admission.
        fireEvent.paste(window, {
            clipboardData: {
                types: ["text/html", "text/plain"],
                getData: (type: string) => copied.get(type) ?? "",
            },
        });
        await vi.waitFor(() => expect(admission).toHaveBeenCalledOnce());
        // Another copy lands before the paste is admitted.
        const recopied = new Map<string, string>();
        fireEvent.copy(window, {
            clipboardData: {
                types: [],
                setData: (type: string, value: string) => recopied.set(type, value),
            },
        });
        await vi.waitFor(() => expect(recopied.get("text/html")).toContain("data-tv-operation"));
        admit();
        await vi.waitFor(() => expect(editSpy).toHaveBeenCalled());
        expect(editSpy).toHaveBeenCalledWith([expect.objectContaining({
            location: [1, 3],
            value: expect.objectContaining({ data: "=A2" }),
            copiedFrom: { cell: { sourceColumn: 1, rowIdentity: { kind: "source", sourceRow: 2 } } },
        })], "paste", expect.anything());
    });

    test("a paste of its own copy keeps a bare CR the HTML would lose", async () => {
        const source = "workbook-1/sheet-1/projection-1";
        const cell = ([col, row]: Item): GridCell => ({
            kind: GridCellKind.Text,
            data: row === 2 ? "a\rb" : `${col}, ${row}`,
            displayData: row === 2 ? "a\rb" : `${col}, ${row}`,
            allowOverlay: true,
            clipboardData: {
                source,
                location: [col, row] as const,
                gridLocation: [col, row] as const,
                rowIdentity: { kind: "source" as const, sourceRow: row },
            },
        });
        const editSpy = vi.fn(() => true);
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={cell}
                onPaste={true}
                onCellsEdited={editSpy}
            />,
            { wrapper: Context }
        );
        prep(false);
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 2 + 16,
        });
        const copied = new Map<string, string>();
        fireEvent.copy(window, {
            clipboardData: {
                types: [],
                setData: (type: string, value: string) => copied.set(type, value),
            },
        });
        await vi.waitFor(() => expect(copied.get("text/html")).toContain("data-tv-copy"));
        // A sanitizing clipboard re-serializes the HTML, turning the CR into LF.
        const html = new DOMParser().parseFromString(copied.get("text/html")!, "text/html").body.innerHTML;
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 3 + 16,
        });
        vi.useRealTimers();
        fireEvent.paste(window, {
            clipboardData: {
                types: ["text/html", "text/plain"],
                getData: (type: string) => (type === "text/html" ? html : copied.get(type) ?? ""),
            },
        });
        await vi.waitFor(() => expect(editSpy).toHaveBeenCalled());
        expect(editSpy).toHaveBeenCalledWith([expect.objectContaining({
            location: [1, 3],
            value: expect.objectContaining({ data: "a\rb" }),
        })], "paste", expect.anything());
    });

    test("plain text alone is an external paste, even when it matches a copy", async () => {
        const source = "workbook-1/sheet-1/projection-1";
        const cell = ([col, row]: Item): GridCell => ({
            kind: GridCellKind.Text,
            data: `${col}, ${row}`,
            displayData: `${col}, ${row}`,
            allowOverlay: true,
            clipboardData: {
                source,
                location: [col, row] as const,
                gridLocation: [col, row] as const,
                rowIdentity: { kind: "source" as const, sourceRow: row },
                literal: true as const,
            },
        });
        const editSpy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={cell}
                onPaste={true}
                onCellsEdited={editSpy}
            />,
            { wrapper: Context }
        );
        prep(false);
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 2 + 16,
        });
        const copied = new Map<string, string>();
        fireEvent.copy(window, {
            clipboardData: {
                types: [],
                setData: (type: string, value: string) => copied.set(type, value),
            },
        });
        await vi.waitFor(() => expect(copied.get("text/html")).toContain("data-tv-operation"));
        // Another app replaced the HTML; only the same text is left.
        Object.assign(navigator, {
            clipboard: { read: undefined, readText: vi.fn(async () => copied.get("text/plain")) },
        });
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 3 + 16,
        });
        vi.useRealTimers();
        fireEvent.paste(window);
        await vi.waitFor(() => expect(editSpy).toHaveBeenCalled());
        expect(editSpy).toHaveBeenCalledWith([
            expect.not.objectContaining({ copiedFrom: expect.anything() }),
        ], "paste", expect.anything());
    });

    test("a cut of a plain cell carries its literal mark to the move", async () => {
        const source = "workbook-1/sheet-1/projection-1";
        const cell = ([col, row]: Item): GridCell => ({
            kind: GridCellKind.Text,
            data: col === 1 && row === 2 ? "Budget *draft* v2" : `${col}, ${row}`,
            displayData: col === 1 && row === 2 ? "Budget *draft* v2" : `${col}, ${row}`,
            allowOverlay: true,
            clipboardData: {
                source,
                location: [col, row] as const,
                gridLocation: [col, row] as const,
                rowIdentity: { kind: "source" as const, sourceRow: row + 100 },
                ...(col === 1 ? { literal: true as const } : {}),
            },
        });
        const editSpy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={cell}
                onPaste={true}
                onCellsEdited={editSpy}
            />,
            { wrapper: Context }
        );
        prep(false);
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 2 + 16,
        });
        fireEvent.keyDown(canvas, { key: "ArrowRight", shiftKey: true });
        const copied = new Map<string, string>();
        fireEvent.cut(window, {
            clipboardData: {
                types: [],
                setData: (type: string, value: string) => copied.set(type, value),
            },
        });
        await vi.waitFor(() => expect(copied.get("text/html")).toContain("data-tv-operation"));
        const html = copied.get("text/html")!;
        Object.assign(navigator, {
            clipboard: {
                read: vi.fn(async () => [{
                    types: ["text/html", "text/plain"],
                    getType: vi.fn(async (type: string) => new Blob(
                        [type === "text/html" ? html : copied.get("text/plain")!],
                        { type },
                    )),
                }]),
            },
        });
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 3 + 16,
        });
        fireEvent.paste(window);
        vi.useRealTimers();
        await vi.waitFor(() => expect(editSpy).toHaveBeenCalled());
        expect(editSpy).toHaveBeenCalledWith(expect.arrayContaining([
            expect.objectContaining({
                location: [1, 3],
                value: expect.objectContaining({ data: "Budget *draft* v2" }),
                movedFrom: [1, 2],
                copiedFrom: { literal: true },
            }),
        ]), "paste", expect.anything());
    });

    test("a cut of a cell holding a tab still moves", async () => {
        const source = "workbook-1/sheet-1/projection-1";
        const cell = ([col, row]: Item): GridCell => ({
            kind: GridCellKind.Text,
            data: col === 1 && row === 2 ? "a\tb" : `${col}, ${row}`,
            displayData: col === 1 && row === 2 ? "a\tb" : `${col}, ${row}`,
            allowOverlay: true,
            clipboardData: {
                source,
                location: [col, row] as const,
                gridLocation: [col, row] as const,
                rowIdentity: { kind: "source" as const, sourceRow: row + 100 },
            },
        });
        const editSpy = vi.fn();
        const errorSpy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={cell}
                onPaste={true}
                onCellsEdited={editSpy}
                onClipboardPasteError={errorSpy}
            />,
            { wrapper: Context }
        );
        prep(false);
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 2 + 16,
        });
        fireEvent.keyDown(canvas, { key: "ArrowRight", shiftKey: true });
        const copied = new Map<string, string>();
        fireEvent.cut(window, {
            clipboardData: {
                types: [],
                setData: (type: string, value: string) => copied.set(type, value),
            },
        });
        await vi.waitFor(() => expect(copied.get("text/html")).toContain("data-tv-operation"));
        Object.assign(navigator, {
            clipboard: {
                read: vi.fn(async () => [{
                    types: ["text/html", "text/plain"],
                    getType: vi.fn(async (type: string) => new Blob([copied.get(type)!], { type })),
                }]),
            },
        });
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 3 + 16,
        });
        fireEvent.paste(window);
        vi.useRealTimers();
        await vi.waitFor(() => expect(editSpy.mock.calls.length + errorSpy.mock.calls.length).toBeGreaterThan(0));
        expect(errorSpy).not.toHaveBeenCalled();
        expect(editSpy).toHaveBeenCalledWith(expect.arrayContaining([
            expect.objectContaining({
                location: [1, 3],
                value: expect.objectContaining({ data: "a\tb" }),
                movedFrom: [1, 2],
            }),
        ]), "paste", expect.anything());
    });

    test("a copy made while the clipboard is read still vouches for itself", async () => {
        const editSpy = vi.fn(() => true);
        vi.useFakeTimers();
        render(
            <EventedDataEditor {...basicProps} onPaste={true} onCellsEdited={editSpy} />,
            { wrapper: Context }
        );
        prep(false);
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 3 + 16,
        });
        Object.assign(navigator, {
            clipboard: {
                // The copy lands after the paste read the token, before the
                // clipboard read returns, and the clipboard is that copy.
                read: vi.fn(async () => {
                    const text = "Budget *draft* v2";
                    const html = recordTextCopy(
                        text,
                        "elsewhere",
                        [[text]],
                        [{ displayRow: 0 }],
                        [{ displayColumn: 0 }],
                        Uint8Array.from([1]),
                    );
                    return [{
                        types: ["text/html", "text/plain"],
                        getType: vi.fn(async (type: string) =>
                            new Blob([type === "text/html" ? html : text], { type })),
                    }];
                }),
            },
        });
        fireEvent.paste(window);
        vi.useRealTimers();
        await vi.waitFor(() => expect(editSpy).toHaveBeenCalled());
        expect(editSpy).toHaveBeenCalledWith([expect.objectContaining({
            location: [1, 3],
            copiedFrom: { literal: true },
        })], "paste", expect.anything());
    });

    test("a cut's HTML beside other plain text cannot clear the cut's source", async () => {
        const source = "workbook-1/sheet-1/projection-1";
        const cell = ([col, row]: Item): GridCell => ({
            kind: GridCellKind.Text,
            data: `${col}, ${row}`,
            displayData: `${col}, ${row}`,
            allowOverlay: true,
            clipboardData: {
                source,
                location: [col, row] as const,
                gridLocation: [col, row] as const,
                rowIdentity: { kind: "source" as const, sourceRow: row + 100 },
            },
        });
        const editSpy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={cell}
                onPaste={true}
                onCellsEdited={editSpy}
            />,
            { wrapper: Context }
        );
        prep(false);
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 2 + 16,
        });
        fireEvent.keyDown(canvas, { key: "ArrowRight", shiftKey: true });
        const copied = new Map<string, string>();
        fireEvent.cut(window, {
            clipboardData: {
                types: [],
                setData: (type: string, value: string) => copied.set(type, value),
            },
        });
        await vi.waitFor(() => expect(copied.get("text/html")).toContain("data-tv-operation"));
        Object.assign(navigator, {
            clipboard: {
                read: vi.fn(async () => [{
                    types: ["text/html", "text/plain"],
                    getType: vi.fn(async (type: string) => new Blob(
                        [type === "text/html" ? copied.get("text/html")! : "something else"],
                        { type },
                    )),
                }]),
            },
        });
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 3 + 16,
        });
        fireEvent.paste(window);
        vi.useRealTimers();
        await vi.waitFor(() => expect(editSpy).toHaveBeenCalled());
        const [items] = editSpy.mock.calls[0] as unknown as [readonly EditListItem[]];
        expect(items.every(item => item.movedFrom === undefined && item.location[1] === 3)).toBe(true);
    });

    test("a cut pasted back onto its own cell, or onto a cell reading the same, still moves", async () => {
        const source = "workbook-1/sheet-1/projection-1";
        const cell = ([col, row]: Item): GridCell => ({
            kind: GridCellKind.Text,
            data: col === 1 ? "same" : `${col}, ${row}`,
            displayData: col === 1 ? "same" : `${col}, ${row}`,
            allowOverlay: true,
            clipboardData: {
                source,
                location: [col, row] as const,
                gridLocation: [col, row] as const,
                rowIdentity: { kind: "source" as const, sourceRow: row + 100 },
            },
        });
        const editSpy = vi.fn();
        const errorSpy = vi.fn();
        const at = (x: number, y: number): GridSelection => ({
            current: { cell: [x, y], range: { x, y, width: 1, height: 1 }, rangeStack: [] },
            rows: CompactSelection.empty(),
            columns: CompactSelection.empty(),
        });
        const shown = (gridSelection: GridSelection) => (
            <DataEditor
                {...basicProps}
                getCellContent={cell}
                onPaste={true}
                onCellsEdited={editSpy}
                onClipboardPasteError={errorSpy}
                gridSelection={gridSelection}
            />
        );
        vi.useFakeTimers();
        const { rerender } = render(shown(at(1, 2)), { wrapper: Context });
        prep(false);
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        const copied = new Map<string, string>();
        fireEvent.cut(window, {
            clipboardData: {
                types: [],
                setData: (type: string, value: string) => copied.set(type, value),
            },
        });
        await vi.waitFor(() => expect(copied.get("text/html")).toContain("data-tv-operation"));
        const html = copied.get("text/html")!;
        Object.assign(navigator, {
            clipboard: {
                read: vi.fn(async () => [{
                    types: ["text/html", "text/plain"],
                    getType: vi.fn(async (type: string) => new Blob(
                        [type === "text/html" ? html : copied.get("text/plain")!],
                        { type },
                    )),
                }]),
            },
        });
        // B4 also reads "same".
        rerender(shown(at(1, 4)));
        fireEvent.paste(window);
        vi.useRealTimers();
        await vi.waitFor(() => expect(editSpy).toHaveBeenCalled());
        expect(errorSpy).not.toHaveBeenCalled();
        expect(editSpy).toHaveBeenCalledWith(expect.arrayContaining([
            expect.objectContaining({ location: [1, 4], movedFrom: [1, 2] }),
        ]), "paste", expect.anything());

        // A new cut, pasted back onto the cell it was cut from.
        editSpy.mockClear();
        rerender(shown(at(1, 2)));
        const again = new Map<string, string>();
        fireEvent.cut(window, {
            clipboardData: { types: [], setData: (type: string, value: string) => again.set(type, value) },
        });
        await vi.waitFor(() => expect(again.get("text/html")).toContain("data-tv-operation"));
        Object.assign(navigator, {
            clipboard: {
                read: vi.fn(async () => [{
                    types: ["text/html", "text/plain"],
                    getType: vi.fn(async (type: string) => new Blob([again.get(type)!], { type })),
                }]),
            },
        });
        fireEvent.paste(window);
        await vi.waitFor(() => expect(editSpy).toHaveBeenCalled());
        expect(errorSpy).not.toHaveBeenCalled();
        expect(editSpy).toHaveBeenCalledWith([
            expect.objectContaining({ location: [1, 2], movedFrom: [1, 2] }),
        ], "paste", expect.anything());
    });

    test("a refused row cut leaves the last cut on the clipboard pasteable", async () => {
        const source = "workbook-1/sheet-1/projection-1";
        const cell = ([col, row]: Item): GridCell => ({
            kind: GridCellKind.Text,
            data: `${col}, ${row}`,
            displayData: `${col}, ${row}`,
            allowOverlay: true,
            clipboardData: {
                source,
                location: [col, row] as const,
                gridLocation: [col, row] as const,
                rowIdentity: { kind: "source" as const, sourceRow: row + 100 },
            },
        });
        const editSpy = vi.fn();
        const errorSpy = vi.fn();
        const limited = vi.fn();
        const range = (x: number, y: number): GridSelection => ({
            current: { cell: [x, y], range: { x, y, width: 2, height: 1 }, rangeStack: [] },
            rows: CompactSelection.empty(),
            columns: CompactSelection.empty(),
        });
        const shown = (gridSelection: GridSelection) => (
            <DataEditor
                {...basicProps}
                getCellContent={cell}
                onPaste={true}
                onCellsEdited={editSpy}
                onClipboardPasteError={errorSpy}
                maxCopyRows={1}
                onCopyRowsLimited={limited}
                gridSelection={gridSelection}
            />
        );
        vi.useFakeTimers();
        const { rerender } = render(shown(range(1, 2)), { wrapper: Context });
        prep(false);
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        const copied = new Map<string, string>();
        fireEvent.cut(window, {
            clipboardData: {
                types: [],
                setData: (type: string, value: string) => copied.set(type, value),
            },
        });
        await vi.waitFor(() => expect(copied.get("text/html")).toContain("data-tv-operation"));
        const html = copied.get("text/html")!;

        // Two whole rows are more than this grid lets a cut take.
        rerender(shown({
            current: undefined,
            rows: CompactSelection.fromSingleSelection([4, 6]),
            columns: CompactSelection.empty(),
        }));
        fireEvent.cut(window, { clipboardData: { types: [], setData: vi.fn() } });
        await vi.waitFor(() => expect(limited).toHaveBeenCalled());
        expect(limited).toHaveBeenCalledExactlyOnceWith({ action: "cut", selected: 2, copied: 0 });

        Object.assign(navigator, {
            clipboard: {
                read: vi.fn(async () => [{
                    types: ["text/html", "text/plain"],
                    getType: vi.fn(async (type: string) => new Blob(
                        [type === "text/html" ? html : copied.get("text/plain")!],
                        { type },
                    )),
                }]),
            },
        });
        rerender(shown(range(1, 3)));
        fireEvent.paste(window);
        vi.useRealTimers();
        await vi.waitFor(() => expect(editSpy).toHaveBeenCalled());
        expect(errorSpy).not.toHaveBeenCalled();
        expect(editSpy).toHaveBeenCalledWith(expect.arrayContaining([
            expect.objectContaining({ location: [1, 3], movedFrom: [1, 2] }),
        ]), "paste", expect.anything());
    });

    test("refuses a cut after its owner reports a newer source payload", async () => {
        const source = "workbook-1/sheet-1/projection-1";
        const cell = ([col, row]: Item): GridCell => ({
            kind: GridCellKind.Text,
            data: `${col}, ${row}`,
            displayData: `${col}, ${row}`,
            allowOverlay: true,
            clipboardData: {
                source,
                location: [col, row],
                gridLocation: [col, row],
                rowIdentity: { kind: "source", sourceRow: row + 100 },
            },
        });
        const editSpy = vi.fn(() => true);
        const errorSpy = vi.fn();
        vi.useFakeTimers();
        const rendered = render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={cell}
                onPaste={true}
                cutValidationKey="payload-1"
                onCellsEdited={editSpy}
                onClipboardPasteError={errorSpy}
            />,
            { wrapper: Context }
        );
        prep(false);
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, { clientX: 300, clientY: 36 + 32 * 2 + 16 });
        const copied = new Map<string, string>();
        fireEvent.cut(window, {
            clipboardData: {
                types: [],
                setData: (type: string, value: string) => copied.set(type, value),
            },
        });
        await vi.waitFor(() => expect(copied.get("text/html")).toContain("data-tv-operation"));
        rendered.rerender(
            <EventedDataEditor
                {...basicProps}
                getCellContent={cell}
                onPaste={true}
                cutValidationKey="payload-2"
                onCellsEdited={editSpy}
                onClipboardPasteError={errorSpy}
            />
        );
        const html = copied.get("text/html")!;
        Object.assign(navigator, {
            clipboard: {
                read: vi.fn(async () => [{
                    types: ["text/html", "text/plain"],
                    getType: vi.fn(async (type: string) => new Blob(
                        [type === "text/html" ? html : copied.get("text/plain")!],
                        { type },
                    )),
                }]),
            },
        });
        sendClick(canvas, { clientX: 300, clientY: 36 + 32 * 3 + 16 });

        fireEvent.paste(window);
        vi.useRealTimers();
        await vi.waitFor(() => expect(errorSpy).toHaveBeenCalledWith(
            "This cut is no longer active. Cut the cells again."
        ));
        expect(editSpy).not.toHaveBeenCalled();
    });

    test("cut paste clears a merged source through its anchor", async () => {
        const source = "workbook-1/sheet-1/projection-1";
        const cell = ([col, row]: Item): GridCell => ({
            kind: GridCellKind.Text,
            data: `${col}, ${row}`,
            displayData: `${col}, ${row}`,
            allowOverlay: true,
            clipboardData: {
                source,
                location: [col, row],
                gridLocation: [col, row],
            },
        });
        const editSpy = vi.fn();
        const errorSpy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={cell}
                gridSelection={{
                    columns: CompactSelection.empty(),
                    rows: CompactSelection.empty(),
                    current: {
                        cell: [1, 2],
                        range: { x: 1, y: 2, width: 2, height: 1 },
                        rangeStack: [],
                    },
                }}
                mergedRanges={[{ x: 1, y: 2, width: 2, height: 1 }]}
                onPaste={true}
                onCellsEdited={editSpy}
                onClipboardPasteError={errorSpy}
            />,
            { wrapper: Context }
        );
        prep(false);
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        const copied = new Map<string, string>();
        fireEvent.cut(window, {
            clipboardData: {
                types: [],
                setData: (type: string, value: string) => copied.set(type, value),
            },
        });
        await vi.waitFor(() => expect(copied.get("text/html")).toContain("data-tv-operation"));
        const html = copied.get("text/html")!;
        Object.assign(navigator, {
            clipboard: {
                read: vi.fn(async () => [{
                    types: ["text/html", "text/plain"],
                    getType: vi.fn(async (type: string) => new Blob(
                        [type === "text/html" ? html : copied.get("text/plain")!],
                        { type },
                    )),
                }]),
            },
        });
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 3 + 16,
        });

        fireEvent.paste(window);
        vi.useRealTimers();
        await vi.waitFor(() => expect(editSpy).toHaveBeenCalled());

        expect(errorSpy).not.toHaveBeenCalled();
        expect(editSpy).toHaveBeenCalledWith([
            expect.objectContaining({ location: [1, 2], value: expect.objectContaining({ data: "" }) }),
            expect.objectContaining({
                location: [1, 3],
                value: expect.objectContaining({ data: "1, 2" }),
                movedFrom: [1, 2],
            }),
            expect.objectContaining({
                location: [2, 3],
                value: expect.objectContaining({ data: "" }),
                movedFrom: [2, 2],
            }),
        ], "paste", expect.anything());
    });

    test("Paste custom cell does not crash", async () => {
        vi.useFakeTimers();

        // eslint-disable-next-line unicorn/consistent-function-scoping
        const alwaysCustomCell = (_cell: Item): GridCell => {
            return {
                kind: GridCellKind.Custom,
                allowOverlay: true,
                data: "custom-cell-data",
                copyData: "custom-cell-copy-data",
            };
        };

        const spy = vi.fn();

        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={alwaysCustomCell}
                customRenderers={[
                    {
                        kind: GridCellKind.Custom,
                        draw: () => true,
                        onPaste: spy,
                        isMatch: (_cell: CustomCell): _cell is CustomCell => true,
                    },
                ]}
            />,
            {
                wrapper: Context,
            }
        );
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        act(() => {
            vi.runAllTimers();
        });

        fireEvent.paste(window);
        act(() => {
            vi.runAllTimers();
        });
        vi.useRealTimers();
        await vi.waitFor(() => expect(spy).toHaveBeenCalled());

        expect(spy).toBeCalledWith(expect.anything(), "custom-cell-data");
    });

    test("CustomCell onClick", async () => {
        vi.useFakeTimers();

        const onClickSpy = vi.fn();

        // eslint-disable-next-line unicorn/consistent-function-scoping, sonarjs/no-identical-functions
        const alwaysCustomCell = (_cell: Item): GridCell => {
            return {
                kind: GridCellKind.Custom,
                allowOverlay: true,
                data: "custom-cell-data",
                copyData: "custom-cell-copy-data",
            };
        };

        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={alwaysCustomCell}
                customRenderers={[
                    {
                        kind: GridCellKind.Custom,
                        draw: () => true,
                        onClick: onClickSpy,
                        isMatch: (_cell: CustomCell): _cell is CustomCell => true,
                    },
                ]}
            />,
            {
                wrapper: Context,
            }
        );
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);

        // mouse down col b row 2
        fireEvent.mouseDown(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 2 + 16,
        });

        // mouse move col b row 3
        fireEvent.mouseMove(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 2 + 16,
            buttons: 1,
        });

        // mouse up
        fireEvent.mouseUp(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 2 + 16,
        });

        act(() => {
            vi.runAllTimers();
        });

        expect(onClickSpy).toBeCalled();
    });

    test("CustomCell onClick fires with same restriction as onCellClicked", async () => {
        vi.useFakeTimers();

        const onClickSpy = vi.fn();

        // eslint-disable-next-line unicorn/consistent-function-scoping, sonarjs/no-identical-functions
        const alwaysCustomCell = (_cell: Item): GridCell => {
            return {
                kind: GridCellKind.Custom,
                allowOverlay: true,
                data: "custom-cell-data",
                copyData: "custom-cell-copy-data",
            };
        };

        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={alwaysCustomCell}
                customRenderers={[
                    {
                        kind: GridCellKind.Custom,
                        draw: () => true,
                        onClick: onClickSpy,
                        isMatch: (_cell: CustomCell): _cell is CustomCell => true,
                    },
                ]}
            />,
            {
                wrapper: Context,
            }
        );
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);

        // mouse down col b row 2
        fireEvent.mouseDown(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 2 + 16,
        });

        // mouse move col b row 3
        fireEvent.mouseMove(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 3 + 16,
            buttons: 1,
        });

        // mouse up
        fireEvent.mouseUp(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 3 + 16,
        });

        act(() => {
            vi.runAllTimers();
        });

        expect(onClickSpy).not.toBeCalled();
    });

    test("onCellsEdited blocks onCellEdited", async () => {
        const spy = vi.fn();
        const editSpy = vi.fn(() => true);
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onCellEdited={spy} onCellsEdited={editSpy} />, {
            wrapper: Context,
        });
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        act(() => {
            vi.runAllTimers();
        });

        fireEvent.paste(window);
        act(() => {
            vi.runAllTimers();
        });
        vi.useRealTimers();
        await drainEventLoop();
        expect(spy).not.toBeCalled();
        expect(editSpy).toHaveBeenCalledWith(expect.anything(), "paste", expect.anything());
    });

    test("Copy/paste with simple getCellsForSelection", async () => {
        const spy = vi.fn();
        const pasteSpy = vi.fn((_target: any, _values: any) => true);
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                getCellsForSelection={true}
                onGridSelectionChange={spy}
                onPaste={(target, values) => pasteSpy(target, values)}
            />,
            {
                wrapper: Context,
            }
        );
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        act(() => {
            vi.runAllTimers();
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "ArrowRight",
            shiftKey: true,
        });

        expect(spy).toBeCalledWith(
            expect.objectContaining({
                current: expect.objectContaining({ cell: [1, 2], range: { x: 1, y: 2, width: 2, height: 1 } }),
            })
        );

        fireEvent.copy(window);
        act(() => {
            vi.runAllTimers();
        });
        expect(navigator.clipboard.writeText).toBeCalledWith("1, 2\t2, 2");

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "ArrowDown",
        });

        expect(spy).toBeCalledWith(expect.objectContaining({ current: expect.objectContaining({ cell: [1, 3] }) }));

        fireEvent.paste(window);
        act(() => {
            vi.runAllTimers();
        });
        vi.useRealTimers();
        await vi.waitFor(() => expect(pasteSpy).toHaveBeenCalled());
        expect(pasteSpy).toBeCalledWith(
            [1, 3],
            [
                ["Sunday", "Dogs", "https://google.com"],
                ["Monday", "Cats", "https://google.com"],
                ["Tuesday", "Turtles", "https://google.com"],
                ["Wednesday", "Bears", "https://google.com"],
                ["Thursday", "L  ions", "https://google.com"],
                ["Friday", "Pigs", "https://google.com"],
                [
                    "Saturday",
                    'Turkeys and some "quotes" and\na new line char "more quotes" plus a tab  .',
                    "https://google.com",
                ],
            ]
        );
    });

    test("Copy rows", async () => {
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                rowMarkers="both"
                gridSelection={{
                    current: undefined,
                    rows: CompactSelection.fromSingleSelection([3, 4]),
                    columns: CompactSelection.empty(),
                }}
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);

        fireEvent.copy(window);
        await vi.waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalled());
        expect(navigator.clipboard.writeText).toBeCalledWith(
            "Data: 0, 3\t1, 3\t2, 3\t3\tFoobar\t************\tFoobar\t\tשלום 8, 3\t# Header: 9, 3\thttps://example.com/10/3"
        );
    });

    test("Copy rows reads no more rows than maxCopyRows, and says so", async () => {
        vi.useFakeTimers();
        const limited = vi.fn();
        const copyRows = vi.fn();
        const getCellContent = vi.fn(basicProps.getCellContent);
        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={getCellContent}
                rowMarkers="both"
                maxCopyRows={2}
                onCopyRowsLimited={limited}
                onCopyRows={copyRows}
                gridSelection={{
                    current: undefined,
                    rows: CompactSelection.fromSingleSelection([3, 7]),
                    columns: CompactSelection.empty(),
                }}
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);

        getCellContent.mockClear();
        fireEvent.copy(window);
        await vi.waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalled());
        const copied = vi.mocked(navigator.clipboard.writeText).mock.calls[0][0];
        expect(copied.split("\n").map(line => line.split("\t")[0])).toEqual(["Data: 0, 3", "Data: 0, 4"]);
        expect(new Set(getCellContent.mock.calls.map(([[, row]]) => row))).toEqual(new Set([3, 4]));
        // A clipped copy is said with its rows; onCopyRowsLimited is for a refused cut.
        expect(copyRows).toHaveBeenCalledExactlyOnceWith({
            action: "copy", rows: [{ start: 3, end: 4 }], columns: basicProps.columns.map((_, i) => i),
            copied: 2, selected: 4,
        });
        expect(limited).not.toHaveBeenCalled();
    });

    test("A native copy reports the rows it read, as runs, with the rows selected", async () => {
        vi.useFakeTimers();
        const copiedRows = vi.fn();
        render(
            <EventedDataEditor
                {...basicProps}
                rowMarkers="both"
                maxCopyRows={3}
                onCopyRows={copiedRows}
                gridSelection={{
                    current: undefined,
                    rows: CompactSelection.fromSingleSelection([1, 3]).add(5).add([7, 9]),
                    columns: CompactSelection.empty(),
                }}
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);

        fireEvent.copy(window);
        await vi.waitFor(() => expect(copiedRows).toHaveBeenCalled());
        expect(copiedRows).toHaveBeenCalledExactlyOnceWith({
            action: "copy", rows: [{ start: 1, end: 2 }, { start: 5, end: 5 }],
            columns: basicProps.columns.map((_, i) => i), copied: 3, selected: 5,
        });
    });

    // A merge whose anchor row the host has not loaded reads blank, as the
    // host's getCellContent gives it. The clipboard keeps that blank (the
    // payload and its paste identity are unchanged), and the rows and columns
    // it reads are reported so the host can say they were unloaded. The
    // payload assertions come first: they hold with or without the report.
    test.each([
        ["an unloaded anchor", true, "\t\n\t\n\t"],
        ["a loaded anchor", false, "1, 2\t\n\t\n\t"],
    ])("A merged range copy with %s writes the anchor as read and reports its rows", async (_name, blank, text) => {
        vi.useFakeTimers();
        const copiedRows = vi.fn();
        const getCellContent = (cell: Item): GridCell => blank && cell[0] === 1 && cell[1] === 2
            ? { kind: GridCellKind.Text, data: "", displayData: "", allowOverlay: false }
            : basicProps.getCellContent(cell);
        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={getCellContent}
                mergedRanges={[{ x: 1, y: 2, width: 2, height: 3 }]}
                onCopyRows={copiedRows}
                gridSelection={{
                    columns: CompactSelection.empty(),
                    rows: CompactSelection.empty(),
                    current: { cell: [1, 2], range: { x: 1, y: 2, width: 2, height: 3 }, rangeStack: [] },
                }}
            />,
            { wrapper: Context }
        );
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        const copied = new Map<string, string>();
        fireEvent.copy(window, {
            clipboardData: {
                types: [],
                setData: (type: string, value: string) => copied.set(type, value),
            },
        });
        await vi.waitFor(() => expect(copied.get("text/plain")).toBeDefined());
        expect(copied.get("text/plain")).toBe(text);
        if (blank) expect(copied.get("text/html")).not.toContain("1, 2");
        else expect(copied.get("text/html")).toContain("1, 2");
        expect(copiedRows).toHaveBeenCalledExactlyOnceWith({
            action: "copy", rows: [{ start: 2, end: 4 }], columns: [1, 2], copied: 3, selected: 3,
        });
    });

    // A cut of rows the host has not loaded would carry their blanks, and its
    // paste would write them over the destination while the source keeps its
    // values. The host refuses it through onCopyRows: nothing is written, no
    // cut is armed and onBeforeCut does not run (it would put back pre-Save
    // values), so a paste takes what the clipboard already held.
    test.each([
        ["refused", false, "prior"],
        ["allowed", true, "\t\n\t"],
    ])("A native cut the host has %s", async (_name, allow, written) => {
        vi.useFakeTimers();
        const copyRows = vi.fn(() => allow);
        const beforeCut = vi.fn();
        const editSpy = vi.fn();
        const getCellContent = (cell: Item): GridCell => cell[1] === 1 || cell[1] === 2
            ? { kind: GridCellKind.Text, data: "", displayData: "", allowOverlay: false }
            : basicProps.getCellContent(cell);
        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={getCellContent}
                onCopyRows={copyRows}
                onBeforeCut={beforeCut}
                onPaste={true}
                onCellsEdited={editSpy}
                gridSelection={{
                    columns: CompactSelection.empty(),
                    rows: CompactSelection.empty(),
                    current: { cell: [1, 1], range: { x: 1, y: 1, width: 2, height: 2 }, rangeStack: [] },
                }}
            />,
            { wrapper: Context }
        );
        prep(false);
        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);
        const clipboard = new Map<string, string>([["text/plain", "prior"]]);
        fireEvent.cut(window, {
            clipboardData: {
                types: [],
                setData: (type: string, value: string) => clipboard.set(type, value),
            },
        });
        Object.assign(navigator, {
            clipboard: {
                read: vi.fn(async () => [{
                    types: [...clipboard.keys()],
                    getType: vi.fn(async (type: string) => new Blob([clipboard.get(type)!], { type })),
                }]),
            },
        });
        sendClick(canvas, { clientX: 300, clientY: 36 + 32 * 5 + 16 });
        fireEvent.paste(window);
        vi.useRealTimers();
        await vi.waitFor(() => expect(editSpy).toHaveBeenCalled());
        const pasted = editSpy.mock.calls.flatMap(([edits]) => edits as EditListItem[]);
        expect(clipboard.get("text/plain")).toBe(written);
        expect(beforeCut).toHaveBeenCalledTimes(allow ? 1 : 0);
        if (!allow) {
            expect(pasted).toEqual([expect.objectContaining({ value: expect.objectContaining({ data: "prior" }) })]);
        }
        expect(copyRows).toHaveBeenCalledExactlyOnceWith({
            action: "cut", rows: [{ start: 1, end: 2 }], columns: [1, 2], copied: 2, selected: 2,
        });
    });

    test("A native copy the host refuses through onCopyRows reads and writes nothing", async () => {
        vi.useFakeTimers();
        const copyRows = vi.fn((): boolean => false);
        const getCellContent = vi.fn(basicProps.getCellContent);
        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={getCellContent}
                onCopyRows={copyRows}
                gridSelection={{
                    current: {
                        cell: [0, 0],
                        range: { x: 0, y: 0, width: 2, height: 2 },
                        rangeStack: [],
                    },
                    rows: CompactSelection.empty(),
                    columns: CompactSelection.empty(),
                }}
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);

        getCellContent.mockClear();
        // Refused synchronously, so the browser's own copy is prevented too.
        expect(fireEvent.copy(window)).toBe(false);
        expect(copyRows).toHaveBeenCalledExactlyOnceWith({
            action: "copy", rows: [{ start: 0, end: 1 }], columns: [0, 1], copied: 2, selected: 2,
        });
        expect(getCellContent).not.toHaveBeenCalled();
        expect(navigator.clipboard.writeText).not.toHaveBeenCalled();

        // Allowed: the copy runs as before.
        copyRows.mockReturnValue(true);
        fireEvent.copy(window);
        await vi.waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalled());
    });

    test("Cut rows past maxCopyRows cuts nothing, and says so", async () => {
        vi.useFakeTimers();
        const limited = vi.fn();
        const getCellContent = vi.fn(basicProps.getCellContent);
        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={getCellContent}
                rowMarkers="both"
                maxCopyRows={2}
                onCopyRowsLimited={limited}
                gridSelection={{
                    current: undefined,
                    rows: CompactSelection.fromSingleSelection([3, 7]),
                    columns: CompactSelection.empty(),
                }}
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);

        getCellContent.mockClear();
        fireEvent.cut(window);
        await vi.waitFor(() => expect(limited).toHaveBeenCalled());
        expect(limited).toHaveBeenCalledExactlyOnceWith({ action: "cut", selected: 4, copied: 0 });
        expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
        expect(getCellContent).not.toHaveBeenCalled();
    });

    test("Copy cols", async () => {
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                gridSelection={{
                    columns: CompactSelection.fromSingleSelection([3, 6]),
                    rows: CompactSelection.empty(),
                    current: undefined,
                }}
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        vi.spyOn(document, "activeElement", "get").mockImplementation(() => canvas);

        fireEvent.copy(window);
        await vi.waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalled());
        expect(navigator.clipboard.writeText).toBeCalled();
    });

    test("Hover header does not fetch invalid cell", async () => {
        const spy = vi.fn(basicProps.getCellContent);

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} rowMarkers="both" getCellContent={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");

        spy.mockClear();

        fireEvent.mouseMove(canvas, {
            clientX: 300, // Col B
            clientY: 16, // Header
        });

        expect(spy).not.toHaveBeenCalled();
    });

    test("Blit does not crash vertical scroll", async () => {
        vi.useFakeTimers();
        render(<DataEditor {...basicProps} />, {
            wrapper: Context,
        });
        const scroller = prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        fireEvent.mouseMove(canvas, {
            clientX: 300, // Col B
            clientY: 16, // Header
        });

        await vi.waitFor(() => expect(canvas.style.cursor).toBe("pointer"));

        if (scroller !== null) {
            vi.spyOn(scroller, "scrollWidth", "get").mockImplementation(() =>
                basicProps.columns.map(c => (isSizedGridColumn(c) ? c.width : 150)).reduce((pv, cv) => pv + cv, 0)
            );
            vi.spyOn(scroller, "scrollHeight", "get").mockImplementation(() => 1000 * 32 + 36);
            vi.spyOn(scroller, "scrollLeft", "get").mockImplementation(() => 0);
            vi.spyOn(scroller, "scrollTop", "get").mockImplementation(() => 55);
            fireEvent.scroll(scroller);
        }

        await drainEventLoop();

        if (scroller !== null) {
            vi.spyOn(scroller, "scrollWidth", "get").mockImplementation(() =>
                basicProps.columns.map(c => (isSizedGridColumn(c) ? c.width : 150)).reduce((pv, cv) => pv + cv, 0)
            );
            vi.spyOn(scroller, "scrollHeight", "get").mockImplementation(() => 1000 * 32 + 36);
            vi.spyOn(scroller, "scrollLeft", "get").mockImplementation(() => 0);
            vi.spyOn(scroller, "scrollTop", "get").mockImplementation(() => 0);
            fireEvent.scroll(scroller);
        }

        await drainEventLoop();

        expect(document.body.contains(canvas)).toBe(true);
    });

    test("Blit does not crash horizontal scroll", async () => {
        vi.useFakeTimers();
        render(
            <DataEditor
                highlightRegions={[
                    {
                        color: "#12345623",
                        range: {
                            x: 2,
                            y: 2,
                            width: 3,
                            height: 10,
                        },
                    },
                ]}
                {...basicProps}
            />,
            {
                wrapper: Context,
            }
        );
        const scroller = prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        fireEvent.mouseMove(canvas, {
            clientX: 300, // Col B
            clientY: 16, // Header
        });

        await vi.waitFor(() => expect(canvas.style.cursor).toBe("pointer"));

        if (scroller !== null) {
            vi.spyOn(scroller, "scrollWidth", "get").mockImplementation(() =>
                basicProps.columns.map(c => (isSizedGridColumn(c) ? c.width : 150)).reduce((pv, cv) => pv + cv, 0)
            );
            vi.spyOn(scroller, "scrollHeight", "get").mockImplementation(() => 1000 * 32 + 36);
            vi.spyOn(scroller, "scrollLeft", "get").mockImplementation(() => 55);
            vi.spyOn(scroller, "scrollTop", "get").mockImplementation(() => 0);
            fireEvent.scroll(scroller);
        }

        await drainEventLoop();

        if (scroller !== null) {
            vi.spyOn(scroller, "scrollWidth", "get").mockImplementation(() =>
                basicProps.columns.map(c => (isSizedGridColumn(c) ? c.width : 150)).reduce((pv, cv) => pv + cv, 0)
            );
            vi.spyOn(scroller, "scrollHeight", "get").mockImplementation(() => 1000 * 32 + 36);
            vi.spyOn(scroller, "scrollLeft", "get").mockImplementation(() => 0);
            vi.spyOn(scroller, "scrollTop", "get").mockImplementation(() => 0);
            fireEvent.scroll(scroller);
        }

        await drainEventLoop();

        expect(document.body.contains(canvas)).toBe(true);
    });

    test("New row", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                onRowAppended={spy}
                trailingRowOptions={{
                    hint: "New Row",
                    sticky: true,
                }}
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        vi.useFakeTimers();
        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 990, // Trailing row
        });

        expect(spy).toHaveBeenCalled();

        act(() => {
            vi.runAllTimers();
        });

        expect(Element.prototype.scrollTo).toHaveBeenCalled();
    });

    test("Click row marker", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} rowMarkers="both" />, {
            wrapper: Context,
        });
        prep();

        vi.useFakeTimers();
        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 10, // Row marker
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        expect(spy).toHaveBeenCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.fromSingleSelection(2),
            current: undefined,
        });
    });

    test("Shift click row marker", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} rowMarkers="both" />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            clientX: 10, // Row marker
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        spy.mockClear();

        sendClick(canvas, {
            shiftKey: true,
            clientX: 10, // Row marker
            clientY: 36 + 32 * 5 + 16, // Row 2 (0 indexed)
        });

        expect(spy).toHaveBeenCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.fromSingleSelection([2, 6]),
            current: undefined,
        });
    });

    test("Drag click row marker", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} rowMarkers="both" />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        fireEvent.mouseDown(canvas, {
            clientX: 10, // Row marker
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        spy.mockClear();

        fireEvent.mouseMove(canvas, {
            shiftKey: true,
            clientX: 10, // Row marker
            clientY: 36 + 32 * 5 + 16, // Row 2 (0 indexed)
            buttons: 1,
        });

        fireEvent.mouseUp(canvas, {
            shiftKey: true,
            clientX: 10, // Row marker
            clientY: 36 + 32 * 5 + 16, // Row 2 (0 indexed)
        });

        expect(spy).toHaveBeenCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.fromSingleSelection([2, 6]),
            current: undefined,
        });
    });

    test("Shift click row marker - no multi-select", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor {...basicProps} rowSelect={"single"} onGridSelectionChange={spy} rowMarkers="both" />,
            {
                wrapper: Context,
            }
        );
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            clientX: 10, // Row marker
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        spy.mockClear();

        sendClick(canvas, {
            shiftKey: true,
            clientX: 10, // Row marker
            clientY: 36 + 32 * 5 + 16, // Row 2 (0 indexed)
        });

        expect(spy).toHaveBeenCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.fromSingleSelection(5),
            current: undefined,
        });
    });

    test("Ctrl click row marker", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} rowMarkers="both" />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            clientX: 10, // Row marker
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        spy.mockClear();

        sendClick(canvas, {
            ctrlKey: true,
            clientX: 10, // Row marker
            clientY: 36 + 32 * 5 + 16, // Row 2 (0 indexed)
        });

        expect(spy).toHaveBeenCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.fromSingleSelection(2).add(5),
            current: undefined,
        });

        spy.mockClear();

        sendClick(canvas, {
            ctrlKey: true,
            clientX: 10, // Row marker
            clientY: 36 + 32 * 5 + 16, // Row 2 (0 indexed)
        });

        expect(spy).toHaveBeenCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.fromSingleSelection(2),
            current: undefined,
        });
    });

    test("Ctrl click row marker - no multi", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor {...basicProps} rowSelect={"single"} onGridSelectionChange={spy} rowMarkers="both" />,
            {
                wrapper: Context,
            }
        );
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            clientX: 10, // Row marker
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        spy.mockClear();

        sendClick(canvas, {
            ctrlKey: true,
            clientX: 10, // Row marker
            clientY: 36 + 32 * 5 + 16, // Row 2 (0 indexed)
        });

        expect(spy).toHaveBeenCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.fromSingleSelection(5),
            current: undefined,
        });

        spy.mockClear();

        sendClick(canvas, {
            ctrlKey: true,
            clientX: 10, // Row marker
            clientY: 36 + 32 * 5 + 16, // Row 2 (0 indexed)
        });

        expect(spy).toHaveBeenCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: undefined,
        });
    });

    test("Shift click grid selection", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        spy.mockClear();

        sendClick(canvas, {
            shiftKey: true,
            clientX: 400, // Col C
            clientY: 36 + 32 * 6 + 16, // Row 6 (0 indexed)
        });

        expect(spy).toHaveBeenCalledWith(
            expect.objectContaining({
                current: {
                    cell: [1, 2],
                    range: {
                        x: 1,
                        y: 2,
                        width: 2,
                        height: 5,
                    },
                    rangeStack: [],
                },
            })
        );
    });

    test("Fill down", async () => {
        const spy = vi.fn();
        const multiSpy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                keybindings={{
                    downFill: true,
                }}
                onCellsEdited={multiSpy}
                onCellEdited={spy}
            />,
            {
                wrapper: Context,
            }
        );
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        sendClick(canvas, {
            shiftKey: true,
            clientX: 400, // Col C
            clientY: 36 + 32 * 6 + 16, // Row 6 (0 indexed)
        });

        fireEvent.keyDown(canvas, {
            keyCode: 68,
            ctrlKey: true,
        });

        expect(spy).toHaveBeenCalledTimes(8);
        expect(multiSpy).toHaveBeenCalledWith(expect.anything(), "fill");
    });

    test("Fill right", async () => {
        const spy = vi.fn();
        const multiSpy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                keybindings={{ rightFill: true }}
                onCellEdited={spy}
                onCellsEdited={multiSpy}
            />,
            {
                wrapper: Context,
            }
        );
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        sendClick(canvas, {
            shiftKey: true,
            clientX: 400, // Col C
            clientY: 36 + 32 * 6 + 16, // Row 6 (0 indexed)
        });

        fireEvent.keyDown(canvas, {
            keyCode: 82,
            ctrlKey: true,
        });

        expect(spy).toHaveBeenCalledTimes(5);
        expect(multiSpy).toHaveBeenCalledWith(expect.anything(), "fill");
    });

    test("Clear selection", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        spy.mockClear();

        sendClick(canvas, {
            shiftKey: true,
            clientX: 400, // Col C
            clientY: 36 + 32 * 6 + 16, // Row 6 (0 indexed)
        });

        spy.mockClear();

        fireEvent.keyDown(canvas, {
            key: "Escape",
        });

        expect(spy).toBeCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: undefined,
        });
    });

    test("Delete range", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onCellEdited={spy} />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        spy.mockClear();

        sendClick(canvas, {
            shiftKey: true,
            clientX: 400, // Col C
            clientY: 36 + 32 * 6 + 16, // Row 6 (0 indexed)
        });

        fireEvent.keyDown(canvas, {
            key: "Delete",
        });

        expect(spy).toBeCalledTimes(10);
    });

    test("Click out of bounds", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor {...basicProps} columns={basicProps.columns.slice(0, 2)} onGridSelectionChange={spy} />,
            {
                wrapper: Context,
            }
        );
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            clientX: 100, // Col A
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        sendClick(canvas, {
            shiftKey: true,
            clientX: 200, // Col B
            clientY: 36 + 32 * 6 + 16, // Row 6 (0 indexed)
        });

        spy.mockClear();

        sendClick(canvas, {
            shiftKey: true,
            clientX: 700, // OOB
            clientY: 36 + 32 * 6 + 16, // Row 6 (0 indexed)
        });

        expect(spy).toBeCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: undefined,
        });
    });

    test("Delete Column", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onCellEdited={spy} />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 16, // Header
        });

        fireEvent.keyDown(canvas, {
            key: "Delete",
        });

        expect(spy).toBeCalledTimes(1000);
    });

    // Fork change: a header drag moves the selected block of columns, and
    // only when the press lands inside that selection.
    const columnBlockSelection = (start: number, end: number): GridSelection => ({
        columns: CompactSelection.fromSingleSelection([start, end + 1]),
        rows: CompactSelection.empty(),
        current: undefined,
    });

    function headerGesture(canvas: HTMLElement, fromX: number, toX: number) {
        fireEvent.mouseDown(canvas, { clientX: fromX, clientY: 16 });
        fireEvent.mouseMove(canvas, { clientX: (fromX + toX) / 2, clientY: 16, buttons: 1 });
        fireEvent.mouseMove(canvas, { clientX: toX, clientY: 16, buttons: 1 });
        fireEvent.mouseUp(canvas, { clientX: toX, clientY: 16 });
        fireEvent.click(canvas, { clientX: toX, clientY: 16 });
    }

    test("DND Columns moves the selected block to the column it lands before", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor {...basicProps} gridSelection={columnBlockSelection(1, 1)} onColumnMoved={spy} />,
            { wrapper: Context }
        );
        prep();
        // Column B's header, released over the left half of column A.
        headerGesture(screen.getByTestId("data-grid-canvas"), 300, 50);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toBeCalledWith({ start: 1, end: 1 }, 0);
    });

    test("DND Columns lands after the column whose right half the pointer is over", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor {...basicProps} gridSelection={columnBlockSelection(0, 1)} onColumnMoved={spy} />,
            { wrapper: Context }
        );
        prep();
        // Columns A and B, released over the right half of column C (310..480).
        headerGesture(screen.getByTestId("data-grid-canvas"), 100, 450);
        expect(spy).toBeCalledWith({ start: 0, end: 1 }, 3);
    });

    test("DND Columns from an unselected header keeps drag-to-select and moves nothing", async () => {
        const spy = vi.fn();
        const selections = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                gridSelection={columnBlockSelection(2, 2)}
                onGridSelectionChange={selections}
                onColumnMoved={spy}
            />,
            { wrapper: Context }
        );
        prep();
        headerGesture(screen.getByTestId("data-grid-canvas"), 300, 50);
        expect(spy).not.toHaveBeenCalled();
        expect(selections).toHaveBeenCalled();
    });

    test("DND Columns refused by onColumnProposeMove does not move", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                gridSelection={columnBlockSelection(1, 1)}
                onColumnMoved={spy}
                onColumnProposeMove={() => false}
            />,
            { wrapper: Context }
        );
        prep();
        headerGesture(screen.getByTestId("data-grid-canvas"), 300, 50);
        expect(spy).not.toHaveBeenCalled();
    });

    test("DND Columns does not arm when canMoveColumns refuses the block", async () => {
        const spy = vi.fn();
        const selections = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                gridSelection={columnBlockSelection(1, 1)}
                onGridSelectionChange={selections}
                onColumnMoved={spy}
                canMoveColumns={() => false}
            />,
            { wrapper: Context }
        );
        prep();
        headerGesture(screen.getByTestId("data-grid-canvas"), 300, 50);
        expect(spy).not.toHaveBeenCalled();
        expect(selections).toHaveBeenCalled();
    });

    test("Resize Column", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onColumnMoved={spy} onColumnResize={spy} />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        fireEvent.mouseDown(canvas, {
            clientX: 310, // Col B Right Edge
            clientY: 16, // Header
        });

        fireEvent.mouseMove(canvas, {
            clientX: 350,
            clientY: 16,
            buttons: 1,
        });

        fireEvent.mouseUp(canvas, {
            clientX: 350,
            clientY: 16,
        });

        fireEvent.click(canvas, {
            clientX: 350,
            clientY: 16,
        });

        expect(spy).toBeCalledWith({ icon: "headerCode", title: "B", width: 160 }, 200, 1, 200);
    });

    test("Auto Resize Column", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onColumnResize={spy} />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        fireEvent.mouseDown(canvas, {
            clientX: 310, // Col B Right Edge
            clientY: 16, // Header
        });

        fireEvent.mouseUp(canvas, {
            clientX: 310,
            clientY: 16,
        });

        fireEvent.mouseDown(canvas, {
            clientX: 310, // Col B Right Edge
            clientY: 16, // Header
        });

        fireEvent.mouseUp(canvas, {
            clientX: 310,
            clientY: 16,
        });

        fireEvent.click(canvas, {
            clientX: 310,
            clientY: 16,
        });

        expect(spy).toBeCalledWith({ icon: "headerCode", title: "B", width: 160 }, 50, 1, 50);
    });

    test("Auto Resize Column honors the auto width maximum", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={() => ({
                    kind: GridCellKind.Text,
                    allowOverlay: true,
                    data: "x".repeat(1000),
                    displayData: "x".repeat(1000),
                })}
                maxColumnWidth={500}
                maxColumnAutoWidth={80}
                onColumnResize={spy}
            />,
            { wrapper: Context }
        );
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        fireEvent.mouseDown(canvas, {
            clientX: 310,
            clientY: 16,
        });
        fireEvent.mouseUp(canvas, {
            clientX: 310,
            clientY: 16,
        });
        fireEvent.mouseDown(canvas, {
            clientX: 310,
            clientY: 16,
        });
        fireEvent.mouseUp(canvas, {
            clientX: 310,
            clientY: 16,
        });
        fireEvent.click(canvas, {
            clientX: 310,
            clientY: 16,
        });

        expect(spy).toBeCalledWith({ icon: "headerCode", title: "B", width: 160 }, 80, 1, 80);
    });

    test("Auto Resize Column Ref", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(<EventedDataEditor {...basicProps} ref={ref} onColumnResize={spy} />, {
            wrapper: Context,
        });
        prep();

        ref.current?.remeasureColumns(CompactSelection.fromSingleSelection(1));

        expect(spy).toBeCalledWith({ icon: "headerCode", title: "B", width: 160 }, 50, 1, 50);
    });

    test("Resize Column End Called", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onColumnResize={vi.fn()} onColumnResizeEnd={spy} />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        fireEvent.mouseDown(canvas, {
            clientX: 310, // Col B Right Edge
            clientY: 16, // Header
        });

        fireEvent.mouseMove(canvas, {
            clientX: 350,
            clientY: 16,
            buttons: 1,
        });

        fireEvent.mouseUp(canvas, {
            clientX: 350,
            clientY: 16,
        });

        fireEvent.click(canvas, {
            clientX: 350,
            clientY: 16,
        });

        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toBeCalledWith({ icon: "headerCode", title: "B", width: 160 }, 200, 1, 200);
    });

    test("Resize column end called correct number of times", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                onColumnResize={vi.fn()}
                onColumnResizeEnd={spy}
                gridSelection={{
                    columns: CompactSelection.fromSingleSelection(3),
                    rows: CompactSelection.empty(),
                }}
            />,
            {
                wrapper: Context,
            }
        );
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        fireEvent.mouseDown(canvas, {
            clientX: 310, // Col B Right Edge
            clientY: 16, // Header
        });

        fireEvent.mouseMove(canvas, {
            clientX: 350,
            clientY: 16,
            buttons: 1,
        });

        fireEvent.mouseUp(canvas, {
            clientX: 350,
            clientY: 16,
        });

        fireEvent.click(canvas, {
            clientX: 350,
            clientY: 16,
        });

        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toBeCalledWith({ icon: "headerCode", title: "B", width: 160 }, 200, 1, 200);
    });

    // Fork change: the columns can change while a border is held (a column
    // insert undone from the keyboard). A held column that is no longer there
    // still gets its end call, with the column as it was pressed, so the
    // consumer can close its gesture; nothing reads a column that is gone.
    test("Resize column whose column is gone while its border is held", async () => {
        const resize = vi.fn();
        const resizeEnd = vi.fn();
        vi.useFakeTimers();
        const props = { ...basicProps, onColumnResize: resize, onColumnResizeEnd: resizeEnd };
        const rendered = render(<EventedDataEditor {...props} />, { wrapper: Context });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        fireEvent.mouseDown(canvas, { clientX: 310, clientY: 16 }); // Col B right edge
        fireEvent.mouseMove(canvas, { clientX: 330, clientY: 16, buttons: 1 });
        expect(resize).toHaveBeenLastCalledWith({ icon: "headerCode", title: "B", width: 160 }, 180, 1, 180);

        rendered.rerender(<EventedDataEditor {...props} columns={basicProps.columns.slice(0, 1)} />);
        expect(() => {
            fireEvent.mouseMove(canvas, { clientX: 350, clientY: 16, buttons: 1 });
            fireEvent.mouseUp(canvas, { clientX: 350, clientY: 16 });
        }).not.toThrow();
        expect(resizeEnd).toHaveBeenCalledTimes(1);
        expect(resizeEnd).toHaveBeenCalledWith({ icon: "headerCode", title: "B", width: 160 }, 200, 1, 200);
    });

    test("Resize column whose selected neighbours are gone while its border is held", async () => {
        const resize = vi.fn();
        const resizeEnd = vi.fn();
        vi.useFakeTimers();
        const props = {
            ...basicProps,
            gridSelection: {
                columns: CompactSelection.fromSingleSelection([0, 3]),
                rows: CompactSelection.empty(),
                current: undefined,
            },
            onColumnResize: resize,
            onColumnResizeEnd: resizeEnd,
        };
        const rendered = render(<EventedDataEditor {...props} />, { wrapper: Context });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        fireEvent.mouseDown(canvas, { clientX: 150, clientY: 16 }); // Col A right edge
        rendered.rerender(<EventedDataEditor {...props} columns={basicProps.columns.slice(0, 1)} />);
        expect(() => {
            fireEvent.mouseMove(canvas, { clientX: 170, clientY: 16, buttons: 1 });
            fireEvent.mouseUp(canvas, { clientX: 170, clientY: 16 });
        }).not.toThrow();
        // Only the column still there is named: the move's call, and none
        // for the selection's other columns, which are gone.
        expect(resize.mock.calls.map(call => call[2])).toEqual([0]);
        expect(resizeEnd.mock.calls.map(call => call[2])).toEqual([0]);
    });

    test("Resize Multiple Column", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                gridSelection={{
                    columns: CompactSelection.fromSingleSelection([0, 5]),
                    rows: CompactSelection.empty(),
                    current: undefined,
                }}
                onColumnResize={spy}
            />,
            {
                wrapper: Context,
            }
        );
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        fireEvent.mouseDown(canvas, {
            clientX: 310, // Col B Right Edge
            clientY: 16, // Header
        });

        fireEvent.mouseMove(canvas, {
            clientX: 350,
            clientY: 16,
            buttons: 1,
        });

        fireEvent.mouseUp(canvas, {
            clientX: 350,
            clientY: 16,
        });

        fireEvent.click(canvas, {
            clientX: 350,
            clientY: 16,
        });

        expect(spy).toBeCalledTimes(5);
    });

    test("Resize Last Column", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                columns={basicProps.columns.slice(0, 2)}
                onColumnMoved={spy}
                onColumnResize={spy}
            />,
            {
                wrapper: Context,
            }
        );
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        fireEvent.mouseDown(canvas, {
            clientX: 314, // Col B Right Edge
            clientY: 16, // Header
        });

        fireEvent.mouseMove(canvas, {
            clientX: 350,
            clientY: 16,
            buttons: 1,
        });

        fireEvent.mouseUp(canvas, {
            clientX: 350,
            clientY: 16,
        });

        fireEvent.click(canvas, {
            clientX: 350,
            clientY: 16,
        });

        expect(spy).toBeCalledWith({ icon: "headerCode", title: "B", width: 160 }, 200, 1, 200);
    });

    test("Resize Last Column holds scroll width until the drag ends", () => {
        vi.useFakeTimers();
        const columns = basicProps.columns.slice(0, 2) as SizedGridColumn[];
        const ResizeHarness: React.FC = () => {
            const [currentColumns, setCurrentColumns] = React.useState(columns);
            return (
                <EventedDataEditor
                    {...basicProps}
                    columns={currentColumns}
                    overscrollX={8}
                    onColumnResize={(_, width, index) => {
                        setCurrentColumns(current =>
                            current.map((column, at) => (at === index ? { ...column, width } : column))
                        );
                    }}
                />
            );
        };

        render(<ResizeHarness />, { wrapper: Context });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");
        const widthPadder = document.querySelector<HTMLElement>(".dvn-stack > div");
        expect(widthPadder?.style.width).toBe("318px");

        fireEvent.mouseDown(canvas, {
            clientX: 310,
            clientY: 16,
        });
        fireEvent.mouseMove(canvas, {
            clientX: 360,
            clientY: 16,
            buttons: 1,
        });
        expect(widthPadder?.style.width).toBe("368px");

        fireEvent.mouseMove(canvas, {
            clientX: 250,
            clientY: 16,
            buttons: 1,
        });

        // The column is now 100px wide, but the peak 368px scroll range remains
        // so reversing an edge-scrolled drag cannot cancel the pointer delta.
        expect(widthPadder?.style.width).toBe("368px");

        fireEvent.mouseUp(canvas, {
            clientX: 250,
            clientY: 16,
        });
        expect(widthPadder?.style.width).toBe("258px");
    });

    test("Resize Last Column keeps growing while held at the viewport edge", async () => {
        vi.useFakeTimers();
        const widths: number[] = [];
        const resizeEnd = vi.fn();
        const columns: SizedGridColumn[] = [
            { title: "A", width: 500 },
            { title: "B", width: 494 },
        ];
        const ResizeHarness: React.FC = () => {
            const [currentColumns, setCurrentColumns] = React.useState(columns);
            return (
                <EventedDataEditor
                    {...basicProps}
                    columns={currentColumns}
                    overscrollX={32}
                    maxColumnWidth={2000}
                    onColumnResize={(_, width, index) => {
                        widths.push(width);
                        setCurrentColumns(current =>
                            current.map((column, at) => (at === index ? { ...column, width } : column))
                        );
                    }}
                    onColumnResizeEnd={resizeEnd}
                />
            );
        };

        render(<ResizeHarness />, { wrapper: Context });
        const scroller = prep();
        expect(scroller).not.toBeNull();
        const cancelAnimationFrame = vi.spyOn(window, "cancelAnimationFrame");
        const canvas = screen.getByTestId("data-grid-canvas");

        fireEvent.mouseDown(canvas, {
            clientX: 994,
            clientY: 16,
        });
        fireEvent.mouseMove(canvas, {
            clientX: 999,
            clientY: 16,
            buttons: 1,
        });

        // Cross the entire fixed runway. This proves the stationary pointer is
        // being serviced by repeated edge-scroll frames, not just one tick.
        await vi.waitFor(() => {
            expect(scroller?.scrollLeft).toBeGreaterThan(32);
            expect(widths.at(-1)).toBeGreaterThan(531);
        });

        fireEvent.keyDown(window, { key: "Escape" });
        expect(resizeEnd).toHaveBeenCalledTimes(1);
        expect(cancelAnimationFrame).toHaveBeenCalledTimes(1);
        cancelAnimationFrame.mockRestore();
    });

    test("Resize Last Column stops polling when a controlled width does not advance", () => {
        vi.useFakeTimers();
        const resizeEnd = vi.fn();
        render(
            <EventedDataEditor
                {...basicProps}
                columns={[
                    { title: "A", width: 500 },
                    { title: "B", width: 494 },
                ]}
                overscrollX={32}
                maxColumnWidth={2000}
                onColumnResizeEnd={resizeEnd}
            />,
            { wrapper: Context }
        );
        const scroller = prep();
        expect(scroller).not.toBeNull();
        const canvas = screen.getByTestId("data-grid-canvas");

        let scrollLeft = 0;
        Object.defineProperty(scroller, "scrollLeft", {
            configurable: true,
            get: () => scrollLeft,
            set: value => {
                scrollLeft = Math.min(4, Number(value));
            },
        });
        const frames: FrameRequestCallback[] = [];
        const requestAnimationFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => {
            frames.push(callback);
            return frames.length;
        });

        fireEvent.mouseDown(canvas, { clientX: 994, clientY: 16 });
        fireEvent.mouseMove(canvas, { clientX: 999, clientY: 16, buttons: 1 });
        let timestamp = 0;
        for (let frameCount = 0; frameCount < 5 && frames.length > 0; frameCount++) {
            const frame = frames.shift();
            act(() => frame?.(timestamp += 1000 / 60));
        }

        expect(frames).toHaveLength(0);
        expect(requestAnimationFrame).toHaveBeenCalledTimes(2);
        expect(scrollLeft).toBe(4);
        fireEvent.mouseUp(canvas, { clientX: 999, clientY: 16 });
        expect(resizeEnd).toHaveBeenCalledWith(expect.anything(), 503, 1, 503);
        requestAnimationFrame.mockRestore();
    });

    test.each(["mouseup", "blur", "pointercancel"] as const)(
        "Resize Last Column commits once and cancels edge scrolling on %s",
        interruption => {
            vi.useFakeTimers();
            const resizeEnd = vi.fn();
            render(
                <EventedDataEditor
                    {...basicProps}
                    columns={[
                        { title: "A", width: 500 },
                        { title: "B", width: 494 },
                    ]}
                    overscrollX={32}
                    onColumnResize={vi.fn()}
                    onColumnResizeEnd={resizeEnd}
                />,
                { wrapper: Context }
            );
            prep();
            const cancelAnimationFrame = vi.spyOn(window, "cancelAnimationFrame");
            const canvas = screen.getByTestId("data-grid-canvas");
            fireEvent.mouseDown(canvas, { clientX: 994, clientY: 16 });
            fireEvent.mouseMove(canvas, { clientX: 999, clientY: 16, buttons: 1 });

            if (interruption === "mouseup") {
                fireEvent.mouseUp(canvas, { clientX: 999, clientY: 16 });
            } else {
                window.dispatchEvent(new Event(interruption));
                window.dispatchEvent(new Event(interruption));
            }

            expect(resizeEnd).toHaveBeenCalledTimes(1);
            expect(cancelAnimationFrame).toHaveBeenCalled();
            cancelAnimationFrame.mockRestore();
        }
    );

    test.each([0, 2])(
        "Resize Last Column commits when a later move reports buttons=%i without the primary button",
        buttons => {
            vi.useFakeTimers();
            const resizeEnd = vi.fn();
            render(
                <EventedDataEditor
                    {...basicProps}
                    columns={[
                        { title: "A", width: 500 },
                        { title: "B", width: 494 },
                    ]}
                    overscrollX={32}
                    onColumnResize={vi.fn()}
                    onColumnResizeEnd={resizeEnd}
                />,
                { wrapper: Context }
            );
            prep();
            const cancelAnimationFrame = vi.spyOn(window, "cancelAnimationFrame");
            const canvas = screen.getByTestId("data-grid-canvas");
            fireEvent.mouseDown(canvas, { clientX: 994, clientY: 16 });
            fireEvent.mouseMove(canvas, { clientX: 999, clientY: 16, buttons: 1 });

            fireEvent.mouseMove(window, { clientX: 999, clientY: 16, buttons });
            fireEvent.mouseMove(window, { clientX: 999, clientY: 16, buttons });

            expect(resizeEnd).toHaveBeenCalledTimes(1);
            expect(cancelAnimationFrame).toHaveBeenCalled();
            cancelAnimationFrame.mockRestore();
        }
    );

    test("Resize Last Column cancels edge scrolling on unmount", () => {
        vi.useFakeTimers();
        const resizeEnd = vi.fn();
        const view = render(
            <EventedDataEditor
                {...basicProps}
                columns={[
                    { title: "A", width: 500 },
                    { title: "B", width: 494 },
                ]}
                overscrollX={32}
                onColumnResize={vi.fn()}
                onColumnResizeEnd={resizeEnd}
            />,
            { wrapper: Context }
        );
        prep();
        const cancelAnimationFrame = vi.spyOn(window, "cancelAnimationFrame");
        const canvas = screen.getByTestId("data-grid-canvas");
        fireEvent.mouseDown(canvas, { clientX: 994, clientY: 16 });
        fireEvent.mouseMove(canvas, { clientX: 999, clientY: 16, buttons: 1 });

        view.unmount();

        expect(cancelAnimationFrame).toHaveBeenCalled();
        expect(resizeEnd).not.toHaveBeenCalled();
        cancelAnimationFrame.mockRestore();
    });

    // Fork change: a marker drag moves rows only when the press lands inside
    // the current contiguous row selection, and moves that whole block.
    describe("row move", () => {
        const blockSelection = (start: number, end: number): GridSelection => ({
            columns: CompactSelection.empty(),
            rows: CompactSelection.fromSingleSelection([start, end + 1]),
            current: undefined,
        });

        /** Press a row marker at `fromY`, move to `toY`, release, and click: one marker gesture. */
        function markerGesture(canvas: HTMLElement, fromY: number, toY: number, press: Partial<MouseEventInit> = {}) {
            fireEvent.mouseDown(canvas, { clientX: 10, clientY: fromY, ...press });
            fireEvent.mouseMove(canvas, { clientX: 10, clientY: toY, buttons: 1, ...press });
            fireEvent.mouseUp(canvas, { clientX: 10, clientY: toY, ...press });
            fireEvent.click(canvas, { clientX: 10, clientY: toY, ...press });
        }

        /** Selection changes and clicks a gesture reports, with or without row moves wired. */
        function recordGesture(
            withRowMove: boolean,
            selection: GridSelection | undefined,
            fromY: number,
            toY: number,
            press: Partial<MouseEventInit> = {}
        ) {
            const selections = vi.fn();
            const clicks = vi.fn();
            const moved = vi.fn();
            vi.useFakeTimers();
            const view = render(
                <EventedDataEditor
                    {...basicProps}
                    rowMarkers="clickable-number"
                    gridSelection={selection}
                    onGridSelectionChange={selections}
                    onCellClicked={(cell: Item) => clicks(cell)}
                    onRowMoved={withRowMove ? moved : undefined}
                />,
                { wrapper: Context }
            );
            prep();
            markerGesture(screen.getByTestId("data-grid-canvas"), fromY, toY, press);
            view.unmount();
            return {
                selections: selections.mock.calls.map(([s]) => [
                    [...(s as GridSelection).rows],
                    (s as GridSelection).current?.cell,
                ]),
                clicks: clicks.mock.calls,
                moved: moved.mock.calls,
            };
        }

        test("moves the whole selected block when the press is inside it", () => {
            const moved = vi.fn();
            vi.useFakeTimers();
            render(
                <EventedDataEditor
                    {...basicProps}
                    rowMarkers="clickable-number"
                    gridSelection={blockSelection(5, 9)}
                    onRowMoved={moved}
                />,
                { wrapper: Context }
            );
            prep();
            // Row 8's marker, released in the upper half of row 11.
            markerGesture(screen.getByTestId("data-grid-canvas"), 300, 400);
            expect(moved).toHaveBeenCalledTimes(1);
            expect(moved).toHaveBeenCalledWith({ start: 5, end: 9 }, 11);
        });

        test("lands after the row whose lower half the pointer is over", () => {
            const moved = vi.fn();
            vi.useFakeTimers();
            render(
                <EventedDataEditor
                    {...basicProps}
                    rowMarkers="clickable-number"
                    gridSelection={blockSelection(5, 9)}
                    onRowMoved={moved}
                />,
                { wrapper: Context }
            );
            prep();
            // Row 1 spans y 68..100; y 95 is its lower half, so the block lands before row 2.
            markerGesture(screen.getByTestId("data-grid-canvas"), 300, 95);
            expect(moved).toHaveBeenCalledWith({ start: 5, end: 9 }, 2);
        });

        test("keeps drag-to-select from an unselected marker exactly as without row moves", () => {
            const plain = recordGesture(false, blockSelection(5, 9), 500, 600);
            const wired = recordGesture(true, blockSelection(5, 9), 500, 600);
            expect(wired.moved).toEqual([]);
            expect(wired.selections).toEqual(plain.selections);
            expect(wired.clicks).toEqual(plain.clicks);
            expect(plain.selections.length).toBeGreaterThan(0);
        });

        test("replays a press inside the block that never moves as an ordinary marker click", () => {
            const plain = recordGesture(false, blockSelection(5, 9), 300, 305);
            const wired = recordGesture(true, blockSelection(5, 9), 300, 305);
            expect(wired.moved).toEqual([]);
            expect(wired.selections).toEqual(plain.selections);
            expect(wired.clicks).toEqual(plain.clicks);
            expect(plain.selections).toEqual([[[8], undefined]]);
        });

        test("keeps a modified press inside the block an ordinary press", () => {
            const plain = recordGesture(false, blockSelection(5, 9), 300, 400, { shiftKey: true });
            const wired = recordGesture(true, blockSelection(5, 9), 300, 400, { shiftKey: true });
            expect(wired.moved).toEqual([]);
            expect(wired.selections).toEqual(plain.selections);
        });

        test("does not arm for a selection that is not one interval", () => {
            const selection: GridSelection = {
                columns: CompactSelection.empty(),
                rows: CompactSelection.fromSingleSelection([5, 7]).add([8, 10]),
                current: undefined,
            };
            const plain = recordGesture(false, selection, 300, 400);
            const wired = recordGesture(true, selection, 300, 400);
            expect(wired.moved).toEqual([]);
            expect(wired.selections).toEqual(plain.selections);
        });

        test("does not arm when canMoveRows refuses the block", () => {
            const moved = vi.fn();
            const selections = vi.fn();
            vi.useFakeTimers();
            render(
                <EventedDataEditor
                    {...basicProps}
                    rowMarkers="clickable-number"
                    gridSelection={blockSelection(5, 9)}
                    onGridSelectionChange={selections}
                    canMoveRows={() => false}
                    onRowMoved={moved}
                />,
                { wrapper: Context }
            );
            prep();
            markerGesture(screen.getByTestId("data-grid-canvas"), 300, 400);
            expect(moved).not.toHaveBeenCalled();
            expect(selections).toHaveBeenCalled();
        });

        test("refuses a drop the proposal rejects, with the not-allowed cursor", async () => {
            const moved = vi.fn();
            const propose = vi.fn((_rows: { start: number; end: number }, before: number) => before !== 11);
            vi.useFakeTimers();
            render(
                <EventedDataEditor
                    {...basicProps}
                    rowMarkers="clickable-number"
                    gridSelection={blockSelection(5, 9)}
                    onRowMoved={moved}
                    onRowProposeMove={propose}
                />,
                { wrapper: Context }
            );
            prep();
            const canvas = screen.getByTestId("data-grid-canvas");
            fireEvent.mouseDown(canvas, { clientX: 10, clientY: 300 });
            fireEvent.mouseMove(canvas, { clientX: 10, clientY: 400, buttons: 1 });
            expect(propose).toHaveBeenCalledWith({ start: 5, end: 9 }, 11);
            await vi.waitFor(() => expect(canvas.style.cursor).toBe("not-allowed"));
            fireEvent.mouseMove(canvas, { clientX: 10, clientY: 470, buttons: 1 });
            await vi.waitFor(() => expect(canvas.style.cursor).toBe("grabbing"));
            fireEvent.mouseMove(canvas, { clientX: 10, clientY: 400, buttons: 1 });
            fireEvent.mouseUp(canvas, { clientX: 10, clientY: 400 });
            expect(moved).not.toHaveBeenCalled();
        });

        test("proposes -1 over the header", () => {
            const propose = vi.fn(() => true);
            const moved = vi.fn();
            vi.useFakeTimers();
            render(
                <EventedDataEditor
                    {...basicProps}
                    rowMarkers="clickable-number"
                    gridSelection={blockSelection(5, 9)}
                    onRowMoved={moved}
                    onRowProposeMove={propose}
                />,
                { wrapper: Context }
            );
            prep();
            markerGesture(screen.getByTestId("data-grid-canvas"), 300, 20);
            expect(propose).toHaveBeenLastCalledWith({ start: 5, end: 9 }, -1);
            expect(moved).toHaveBeenCalledWith({ start: 5, end: 9 }, -1);
        });

        test("drops nothing for a move that leaves the block in place", () => {
            const moved = vi.fn();
            vi.useFakeTimers();
            render(
                <EventedDataEditor
                    {...basicProps}
                    rowMarkers="clickable-number"
                    gridSelection={blockSelection(5, 9)}
                    onRowMoved={moved}
                />,
                { wrapper: Context }
            );
            prep();
            // Row 5's marker, released over row 9's upper half: still inside the block.
            markerGesture(screen.getByTestId("data-grid-canvas"), 200, 330);
            expect(moved).not.toHaveBeenCalled();
        });

        test("lands at the end, not on the trailing append row, when dropped over it", () => {
            const moved = vi.fn();
            vi.useFakeTimers();
            render(
                <EventedDataEditor
                    {...basicProps}
                    rows={12}
                    rowMarkers="clickable-number"
                    gridSelection={blockSelection(5, 9)}
                    onRowMoved={moved}
                />,
                { wrapper: Context }
            );
            prep();
            // Rows 0-11 end at y 420; the trailing append row follows them.
            markerGesture(screen.getByTestId("data-grid-canvas"), 300, 440);
            expect(moved).toHaveBeenCalledWith({ start: 5, end: 9 }, 12);
        });

        test("targets the visible bottom edge, not the worksheet end, while rows remain below", () => {
            // 1,000 rows under a sticky append row (y 968-1000): row 29
            // (y 964-996) is the bottom edge of the visible data rows.
            for (const releaseY of [1100, 985]) {
                const moved = vi.fn();
                vi.useFakeTimers();
                const view = render(
                    <EventedDataEditor
                        {...basicProps}
                        rowMarkers="clickable-number"
                        gridSelection={blockSelection(5, 9)}
                        onRowMoved={moved}
                    />,
                    { wrapper: Context }
                );
                prep();
                markerGesture(screen.getByTestId("data-grid-canvas"), 300, releaseY);
                expect(moved).toHaveBeenCalledWith({ start: 5, end: 9 }, 29);
                view.unmount();
            }
        });

        test("lands at the end when the last row ends exactly at the visible bottom edge", () => {
            // Header 40 + 31 rows of 30 end at y 970, the sticky append row's top.
            const moved = vi.fn();
            vi.useFakeTimers();
            render(
                <EventedDataEditor
                    {...basicProps}
                    rows={31}
                    headerHeight={40}
                    rowHeight={30}
                    rowMarkers="clickable-number"
                    gridSelection={blockSelection(5, 9)}
                    onRowMoved={moved}
                />,
                { wrapper: Context }
            );
            prep();
            markerGesture(screen.getByTestId("data-grid-canvas"), 300, 1100);
            expect(moved).toHaveBeenCalledWith({ start: 5, end: 9 }, 31);
        });

        test("finds the bottom edge from the visible rows, not from a far-away target", async () => {
            const moved = vi.fn();
            const propose = vi.fn(() => true);
            vi.useFakeTimers();
            render(
                <EventedDataEditor
                    {...basicProps}
                    rowMarkers="clickable-number"
                    gridSelection={blockSelection(940, 944)}
                    onRowMoved={moved}
                    onRowProposeMove={propose}
                />,
                { wrapper: Context }
            );
            const scroller = prep();
            // Scroll so row 937 is the first visible row (30,000 px down).
            if (scroller !== null) {
                vi.spyOn(scroller, "scrollHeight", "get").mockImplementation(() => 1000 * 32 + 36);
                vi.spyOn(scroller, "scrollTop", "get").mockImplementation(() => 30_000);
                fireEvent.scroll(scroller);
            }
            await drainEventLoop();
            const canvas = screen.getByTestId("data-grid-canvas");
            const measured = vi.spyOn(Element.prototype, "getBoundingClientRect");
            // Row 942, then over the header (a -1 target), then below the grid.
            fireEvent.mouseDown(canvas, { clientX: 10, clientY: 36 + 5 * 32 });
            fireEvent.mouseMove(canvas, { clientX: 10, clientY: 20, buttons: 1 });
            expect(propose).toHaveBeenLastCalledWith({ start: 940, end: 944 }, -1);
            measured.mockClear();
            fireEvent.mouseMove(canvas, { clientX: 10, clientY: 1100, buttons: 1 });
            // One walk across the visible rows at most, not across the 937 above them.
            expect(measured.mock.calls.length).toBeLessThan(100);
            fireEvent.mouseUp(canvas, { clientX: 10, clientY: 1100 });
            const before = moved.mock.calls[0]?.[1] as number;
            expect(before).toBeGreaterThan(960);
            expect(before).toBeLessThan(970);
            measured.mockRestore();
        });

        test("Escape abandons an active move", () => {
            const moved = vi.fn();
            vi.useFakeTimers();
            render(
                <EventedDataEditor
                    {...basicProps}
                    rowMarkers="clickable-number"
                    gridSelection={blockSelection(5, 9)}
                    onRowMoved={moved}
                />,
                { wrapper: Context }
            );
            prep();
            const canvas = screen.getByTestId("data-grid-canvas");
            fireEvent.mouseDown(canvas, { clientX: 10, clientY: 300 });
            fireEvent.mouseMove(canvas, { clientX: 10, clientY: 400, buttons: 1 });
            fireEvent.keyDown(window, { key: "Escape" });
            fireEvent.mouseUp(canvas, { clientX: 10, clientY: 400 });
            expect(moved).not.toHaveBeenCalled();
        });
    });

    test("Select range with mouse", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        fireEvent.mouseDown(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 * 2 + 16, // Row 2
        });

        spy.mockClear();
        fireEvent.mouseMove(canvas, {
            clientX: 600, // Col B
            clientY: 36 + 32 * 12 + 16, // Row 2
            buttons: 1,
        });

        expect(spy).toBeCalledWith(
            expect.objectContaining({
                current: { cell: [1, 2], range: { height: 11, width: 3, x: 1, y: 2 }, rangeStack: [] },
            })
        );

        fireEvent.mouseUp(canvas, {
            clientX: 600, // Col B
            clientY: 36 + 32 * 12 + 16, // Row 2
        });
    });

    test("Select range with mouse middle click fails", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            button: 0,
            clientX: 300, // Col B
            clientY: 36 + 32 * 2 + 16, // Row 2
        });

        fireEvent.mouseDown(canvas, {
            button: 1,
            clientX: 300, // Col B
            clientY: 36 + 32 * 2 + 16, // Row 2
        });

        spy.mockClear();
        fireEvent.mouseMove(canvas, {
            clientX: 600, // Col B
            clientY: 36 + 32 * 12 + 16, // Row 2
            buttons: 1,
        });

        expect(spy).not.toBeCalled();

        fireEvent.mouseUp(canvas, {
            clientX: 600, // Col B
            clientY: 36 + 32 * 12 + 16, // Row 2
        });
    });

    test("Select all", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                experimental={{ renderStrategy: "double-buffer" }}
                rowMarkers="both"
                onGridSelectionChange={spy}
            />,
            {
                wrapper: Context,
            }
        );
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            clientX: 10,
            clientY: 10,
        });

        expect(spy).toBeCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.fromSingleSelection([0, 1000]),
            current: undefined,
        });

        sendClick(canvas, {
            clientX: 10,
            clientY: 10,
        });

        expect(spy).toBeCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: undefined,
        });
    });

    test("Draggable", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                rowMarkers="both"
                onDragStart={e => {
                    spy(e);
                    e.setData("text/plain", "payload");
                }}
                isDraggable={true}
            />,
            {
                wrapper: Context,
            }
        );
        const scroller = prep();
        // const canvas = screen.getByTestId("data-grid-canvas");

        if (scroller !== null) {
            const mockDownEv = createEvent.mouseDown(scroller);
            fireEvent(scroller, mockDownEv);
            expect(mockDownEv.defaultPrevented).toBe(false);

            const mockEv = createEvent.dragStart(scroller);
            Object.assign(mockEv, {
                clientX: 100,
                clientY: 100,
                dataTransfer: {
                    setData: () => undefined,
                    setDragImage: () => undefined,
                    effectAllowed: null,
                },
            });
            fireEvent(scroller, mockEv);
        }

        expect(spy).toHaveBeenCalled();
    });

    test("Click cell does not double-emit selectedrows/columns", async () => {
        const gridSelectionSpy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={gridSelectionSpy} />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        expect(gridSelectionSpy).toBeCalledWith(
            expect.objectContaining({
                current: expect.objectContaining({ cell: [1, 2], range: { height: 1, width: 1, x: 1, y: 2 } }),
            })
        );
        gridSelectionSpy.mockClear();

        fireEvent.keyDown(canvas, {
            key: "Escape",
        });

        expect(gridSelectionSpy).toBeCalledWith({
            rows: CompactSelection.empty(),
            columns: CompactSelection.empty(),
        });
    });

    test("Span expansion", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();

        const getCellContent: (typeof basicProps)["getCellContent"] = c => {
            const [col, row] = c;

            if (row === 3 && col >= 2 && col <= 3) {
                return {
                    ...basicProps.getCellContent([2, 3]),
                    span: [2, 3] as const,
                };
            }

            return basicProps.getCellContent(c);
        };

        render(
            <EventedDataEditor
                {...basicProps}
                getCellContent={getCellContent}
                getCellsForSelection={true}
                onGridSelectionChange={spy}
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 350, // Col C
            clientY: 36 + 32 * 2 + 16, // Row 2 (0 indexed)
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            shiftKey: true,
            key: "ArrowDown",
        });

        expect(spy).toBeCalledWith(
            expect.objectContaining({
                current: expect.objectContaining({ cell: [2, 2], range: { x: 2, y: 2, width: 2, height: 2 } }),
            })
        );

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "ArrowDown",
        });

        expect(spy).toBeCalledWith(
            expect.objectContaining({
                current: expect.objectContaining({ cell: [2, 3], range: { x: 2, y: 3, width: 2, height: 1 } }),
            })
        );
    });

    test("Imperative Handle works", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(<EventedDataEditor ref={ref} {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();

        act(() => {
            void ref.current?.emit("delete");
            void ref.current?.emit("fill-right");
            void ref.current?.emit("fill-down");
            void ref.current?.emit("copy");
            void ref.current?.emit("paste");

            ref.current?.scrollTo(5, 10);
            ref.current?.updateCells([{ cell: [0, 0] }]);
        });
    });

    test("Imperative scrollTo false fire", async () => {
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(<EventedDataEditor ref={ref} {...basicProps} rows={10_000} />, {
            wrapper: Context,
        });
        prep(false);

        act(() => {
            ref.current?.scrollTo(5, 10);
        });
        act(() => {
            vi.runAllTimers();
        });
        expect(Element.prototype.scrollTo).not.toBeCalled();
    });

    test("Imperative scrollTo cell", async () => {
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(<EventedDataEditor ref={ref} {...basicProps} rows={10_000} />, {
            wrapper: Context,
        });
        prep(false);

        act(() => {
            ref.current?.scrollTo(5, 500);
        });
        act(() => {
            vi.runAllTimers();
        });
        expect(Element.prototype.scrollTo).toBeCalledWith(0, 15_101);
    });

    test("Imperative scrollTo can prefer the start of an oversized cell", async () => {
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(
            <EventedDataEditor
                ref={ref}
                {...basicProps}
                columns={[
                    { title: "A", width: 150 },
                    { title: "B", width: 1200 },
                ]}
            />,
            { wrapper: Context }
        );
        prep(false);

        act(() => {
            ref.current?.scrollTo(1, 0, "both", 0, 0, {
                hAlign: "start-if-oversized",
            });
        });

        expect(Element.prototype.scrollTo).toBeCalledWith(150, 0);
    });

    test("Imperative oversized-start preference leaves a fitting visible cell in place", async () => {
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(<EventedDataEditor ref={ref} {...basicProps} />, {
            wrapper: Context,
        });
        prep(false);

        act(() => {
            ref.current?.scrollTo(1, 0, "both", 0, 0, {
                hAlign: "start-if-oversized",
            });
        });

        expect(Element.prototype.scrollTo).not.toHaveBeenCalled();
    });

    test("Imperative scrollTo pixel", async () => {
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(<EventedDataEditor ref={ref} {...basicProps} rows={10_000} />, {
            wrapper: Context,
        });
        prep(false);

        act(() => {
            ref.current?.scrollTo(5, {
                amount: 1500,
                unit: "px",
            });
        });
        act(() => {
            vi.runAllTimers();
        });
        expect(Element.prototype.scrollTo).toBeCalledWith(0, 533);
    });

    test("Imperative scrollTo pixel start", async () => {
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(<EventedDataEditor ref={ref} {...basicProps} rows={10_000} />, {
            wrapper: Context,
        });
        prep(false);

        act(() => {
            ref.current?.scrollTo(
                5,
                {
                    amount: 1500,
                    unit: "px",
                },
                undefined,
                undefined,
                undefined,
                {
                    vAlign: "start",
                }
            );
        });
        act(() => {
            vi.runAllTimers();
        });
        expect(Element.prototype.scrollTo).toBeCalledWith(0, 1464);
    });

    test("Imperative scrollTo pixel center", async () => {
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(<EventedDataEditor ref={ref} {...basicProps} rows={10_000} />, {
            wrapper: Context,
        });
        prep(false);

        act(() => {
            ref.current?.scrollTo(
                5,
                {
                    amount: 1500,
                    unit: "px",
                },
                undefined,
                undefined,
                undefined,
                {
                    vAlign: "center",
                }
            );
        });
        act(() => {
            vi.runAllTimers();
        });
        expect(Element.prototype.scrollTo).toBeCalledWith(0, 998.5);
    });

    test("Imperative scrollTo pixel end", async () => {
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(<EventedDataEditor ref={ref} {...basicProps} rows={10_000} />, {
            wrapper: Context,
        });
        prep(false);

        act(() => {
            ref.current?.scrollTo(
                5,
                {
                    amount: 1500,
                    unit: "px",
                },
                undefined,
                undefined,
                undefined,
                {
                    vAlign: "end",
                }
            );
        });
        act(() => {
            vi.runAllTimers();
        });
        expect(Element.prototype.scrollTo).toBeCalledWith(0, 533);
    });

    test("Imperative damage gets right cell", async () => {
        const spy = vi.fn(basicProps.getCellContent);
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(<EventedDataEditor ref={ref} {...basicProps} rowMarkers="number" getCellContent={spy} />, {
            wrapper: Context,
        });
        prep();

        spy.mockClear();
        act(() => {
            ref.current?.updateCells([{ cell: [1, 0] }]);
        });

        expect(spy).toBeCalledWith([1, 0]);
    });

    test("On-scroll does not spuriously fire on select", async () => {
        const spy = vi.fn(basicProps.getCellContent);
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(<EventedDataEditor ref={ref} {...basicProps} rowMarkers="number" getCellContent={spy} />, {
            wrapper: Context,
        });
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 965,
        });

        act(() => {
            vi.runAllTimers();
        });

        expect(Element.prototype.scrollTo).not.toBeCalled();
    });

    test("Keyboard scroll with controlled selection does not double fire", async () => {
        const spy = vi.fn(basicProps.getCellContent);
        vi.useFakeTimers();
        const ref = React.createRef<DataEditorRef>();
        render(<EventedDataEditor ref={ref} {...basicProps} rowMarkers="number" getCellContent={spy} />, {
            wrapper: Context,
        });
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 965,
        });

        act(() => {
            vi.runAllTimers();
        });

        // make sure we clear the mock in case a spurios scroll was emitted (test above)
        (Element.prototype.scrollTo as Mock).mockClear();

        fireEvent.keyDown(canvas, { key: "ArrowDown" });
        fireEvent.keyUp(canvas, { key: "ArrowDown" });

        act(() => {
            vi.runAllTimers();
        });

        expect(Element.prototype.scrollTo).toBeCalledTimes(1);
    });

    test("Ctrl Arrow keys", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "ArrowDown",
            ctrlKey: true,
        });

        const cols = basicProps.columns.length;

        expect(spy).toBeCalledWith(expect.objectContaining({ current: expect.objectContaining({ cell: [1, 999] }) }));

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "ArrowRight",
            ctrlKey: true,
        });

        expect(spy).toBeCalledWith(
            expect.objectContaining({ current: expect.objectContaining({ cell: [cols - 1, 999] }) })
        );

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "ArrowUp",
            ctrlKey: true,
        });

        expect(spy).toBeCalledWith(
            expect.objectContaining({ current: expect.objectContaining({ cell: [cols - 1, 0] }) })
        );

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "ArrowLeft",
            ctrlKey: true,
        });

        expect(spy).toBeCalledWith(expect.objectContaining({ current: expect.objectContaining({ cell: [0, 0] }) }));

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "ArrowDown",
            ctrlKey: true,
            shiftKey: true,
        });

        expect(spy).toBeCalledWith(
            expect.objectContaining({
                current: expect.objectContaining({ cell: [0, 0], range: { x: 0, y: 0, width: 1, height: 1000 } }),
            })
        );

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "ArrowRight",
            ctrlKey: true,
            shiftKey: true,
        });

        expect(spy).toBeCalledWith(
            expect.objectContaining({
                current: expect.objectContaining({ cell: [0, 0], range: { x: 0, y: 0, width: cols, height: 1000 } }),
            })
        );
    });

    test("Select range with mouse going out of bounds", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        const columns = basicProps.columns.slice(0, 2);
        render(<EventedDataEditor {...basicProps} columns={columns} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        fireEvent.mouseDown(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 * 2 + 16, // Row 2
        });

        spy.mockClear();
        fireEvent.mouseMove(canvas, {
            clientX: 600, // Col B
            clientY: 36 + 32 * 12 + 16, // Row 2
            buttons: 1,
        });

        expect(spy).toBeCalledWith(
            expect.objectContaining({
                current: expect.objectContaining({ cell: [1, 2], range: { height: 11, width: 1, x: 1, y: 2 } }),
            })
        );

        fireEvent.mouseUp(canvas, {
            clientX: 600, // Col B
            clientY: 36 + 32 * 12 + 16, // Row 2
        });
    });

    test("Select all keybind", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} keybindings={{ selectAll: true }} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        fireEvent.keyDown(canvas, {
            key: "a",
            keyCode: 65,
            ctrlKey: true,
        });

        expect(spy).toHaveBeenCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: {
                cell: [0, 0],
                range: {
                    x: 0,
                    y: 0,
                    width: 11,
                    height: 1000,
                },
                rangeStack: [],
            },
        });
    });

    test("Select column with blending", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                rowSelectionBlending="mixed"
                columnSelectionBlending="mixed"
                rangeSelectionBlending="mixed"
                onGridSelectionChange={spy}
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: " ",
            ctrlKey: true,
        });

        expect(spy).toHaveBeenCalledWith({
            columns: CompactSelection.fromSingleSelection(1),
            rows: CompactSelection.empty(),
            current: {
                cell: [1, 1],
                range: {
                    x: 1,
                    y: 1,
                    width: 1,
                    height: 1,
                },
                rangeStack: [],
            },
        });
    });

    test("Select column", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: " ",
            ctrlKey: true,
        });

        expect(spy).toHaveBeenCalledWith({
            columns: CompactSelection.fromSingleSelection(1),
            rows: CompactSelection.empty(),
            current: undefined,
        });
    });

    test("Select row with blending", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                rowSelectionBlending="mixed"
                columnSelectionBlending="mixed"
                rangeSelectionBlending="mixed"
                onGridSelectionChange={spy}
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: " ",
            shiftKey: true,
        });

        expect(spy).toHaveBeenCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.fromSingleSelection(1),
            current: {
                cell: [1, 1],
                range: {
                    x: 1,
                    y: 1,
                    width: 1,
                    height: 1,
                },
                rangeStack: [],
            },
        });
    });

    test("Select row", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: " ",
            shiftKey: true,
        });

        expect(spy).toHaveBeenCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.fromSingleSelection(1),
            current: undefined,
        });
    });

    test("Select range with mouse then permissive move", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        fireEvent.mouseDown(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 * 2 + 16, // Row 2
        });

        fireEvent.mouseMove(canvas, {
            clientX: 600, // Col B
            clientY: 36 + 32 * 12 + 16, // Row 2
            buttons: 1,
        });

        fireEvent.mouseUp(canvas, {
            clientX: 600, // Col B
            clientY: 36 + 32 * 12 + 16, // Row 2
        });

        spy.mockClear();

        fireEvent.keyDown(canvas, {
            key: "ArrowLeft",
            altKey: true,
        });

        expect(spy).toBeCalledWith(
            expect.objectContaining({
                current: {
                    cell: [0, 2],
                    range: { height: 1, width: 1, x: 0, y: 2 },
                    rangeStack: [{ height: 11, width: 3, x: 1, y: 2 }],
                },
            })
        );
    });

    test("Does not emits header menu click when move", async () => {
        const spy = vi.fn();

        vi.useFakeTimers();
        render(
            <DataEditor
                {...basicProps}
                columns={basicProps.columns.map(c => ({ ...c, hasMenu: true }))}
                onHeaderMenuClick={spy}
            />,
            {
                wrapper: Context,
            }
        );
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        fireEvent.mouseMove(canvas, {
            clientX: 300, // Col B
            clientY: 16 + 200, // Not Header
        });

        await drainEventLoop();

        fireEvent.mouseDown(canvas, {
            clientX: 300, // Col B
            clientY: 16 + 200, // Not Header
        });

        fireEvent.mouseMove(canvas, {
            clientX: 300, // Col B
            clientY: 16, // Header
            buttons: 1,
        });

        fireEvent.mouseUp(canvas, {
            clientX: 300, // Col B
            clientY: 16, // Header
        });

        expect(spy).not.toHaveBeenCalled();
    });

    test("Dragging header disables vertical autoscroll", async () => {
        const spy = Element.prototype.scrollBy as Mock;
        spy.mockClear();

        vi.useFakeTimers();
        render(<DataEditor {...basicProps} />, {
            wrapper: Context,
        });
        prep();

        const canvas = screen.getByTestId("data-grid-canvas");
        fireEvent.mouseDown(canvas, {
            clientX: 300, // Col B
            clientY: 16, // Header
        });

        fireEvent.mouseMove(canvas, {
            clientX: 300, // Col B
            clientY: 0,
            buttons: 1,
        });

        await drainEventLoop();

        fireEvent.mouseUp(canvas, {
            clientX: 300, // Col B
            clientY: 0,
        });

        expect(spy).not.toHaveBeenCalled();
    });

    test("Use fill handle", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onCellEdited={spy} fillHandle={true} />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            clientX: 290, // Col A
            clientY: 36 + 30, // Row 2
        });

        fireEvent.mouseDown(canvas, {
            clientX: 308, // Col A
            clientY: 36 + 30, // Row 2
        });

        fireEvent.mouseMove(canvas, {
            clientX: 308, // Col A
            clientY: 36 + 32 * 2 + 16, // Row 2
            buttons: 1,
        });

        fireEvent.mouseUp(canvas, {
            clientX: 308, // Col A
            clientY: 36 + 32 * 2 + 16, // Row 2
        });

        fireEvent.click(canvas, {
            clientX: 308, // Col A
            clientY: 36 + 32 * 2 + 16, // Row 2
        });

        expect(spy).toBeCalledTimes(2);
    });

    test("Use fill handle diagonal", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onCellEdited={spy} fillHandle={true} />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            clientX: 290, // Col A
            clientY: 36 + 30, // Row 2
        });

        fireEvent.mouseDown(canvas, {
            clientX: 308, // Col A
            clientY: 36 + 30, // Row 2
        });

        fireEvent.mouseMove(canvas, {
            clientX: 360,
            clientY: 36 + 32 * 5 + 16, // Row 5
            buttons: 1,
        });

        fireEvent.mouseUp(canvas, {
            clientX: 360,
            clientY: 36 + 32 * 5 + 16, // Row 5
        });

        fireEvent.click(canvas, {
            clientX: 360,
            clientY: 36 + 32 * 5 + 16, // Row 5
        });

        expect(spy).toBeCalledTimes(5);
    });

    test("onFillPattern", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} onFillPattern={spy} fillHandle={true} />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            clientX: 290, // Col A
            clientY: 36 + 30, // Row 2
        });

        fireEvent.mouseDown(canvas, {
            clientX: 308, // Col A
            clientY: 36 + 30, // Row 2
        });

        fireEvent.mouseMove(canvas, {
            clientX: 360,
            clientY: 36 + 32 * 5 + 16, // Row 5
            buttons: 1,
        });

        fireEvent.mouseUp(canvas, {
            clientX: 360,
            clientY: 36 + 32 * 5 + 16, // Row 5
        });

        fireEvent.click(canvas, {
            clientX: 360,
            clientY: 36 + 32 * 5 + 16, // Row 5
        });

        expect(spy).toBeCalledTimes(1);
    });

    test("Use fill handle into blank", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(<EventedDataEditor {...basicProps} rows={3} onCellEdited={spy} fillHandle={true} />, {
            wrapper: Context,
        });
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            clientX: 290,
            clientY: 36 + 30,
        });

        fireEvent.mouseDown(canvas, {
            clientX: 308,
            clientY: 36 + 30,
        });

        fireEvent.mouseMove(canvas, {
            clientX: 308,
            clientY: 36 + 32 * 5 + 16,
            buttons: 1,
        });

        fireEvent.mouseUp(canvas, {
            clientX: 308,
            clientY: 36 + 32 * 5 + 16,
        });

        fireEvent.click(canvas, {
            clientX: 308,
            clientY: 36 + 32 * 5 + 16,
        });

        expect(spy).toBeCalledTimes(2);
    });

    test("Use fill handle into trailing row", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                rows={3}
                onCellEdited={spy}
                fillHandle={true}
                onRowAppended={() => undefined}
                trailingRowOptions={{
                    sticky: true,
                }}
            />,
            {
                wrapper: Context,
            }
        );
        prep();
        const canvas = screen.getByTestId("data-grid-canvas");

        sendClick(canvas, {
            clientX: 290,
            clientY: 36 + 30,
        });

        fireEvent.mouseDown(canvas, {
            clientX: 308,
            clientY: 36 + 30,
        });

        fireEvent.mouseMove(canvas, {
            clientX: 308,
            clientY: 800,
            buttons: 1,
        });

        fireEvent.mouseMove(canvas, {
            clientX: 308,
            clientY: 995,
            buttons: 1,
        });

        fireEvent.mouseUp(canvas, {
            clientX: 308,
            clientY: 995,
        });

        fireEvent.click(canvas, {
            clientX: 308,
            clientY: 995,
        });

        expect(spy).toBeCalledTimes(2);
    });

    test("Close overlay with enter key", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                experimental={{
                    strict: true,
                }}
                {...basicProps}
                onGridSelectionChange={spy}
            />,
            {
                wrapper: Context,
            }
        );
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        fireEvent.keyDown(canvas, {
            key: "Enter",
        });

        vi.runAllTimers();

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "Enter",
        });

        expect(spy).toHaveBeenCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: {
                cell: [1, 2],
                range: {
                    x: 1,
                    y: 2,
                    width: 1,
                    height: 1,
                },
                rangeStack: [],
            },
        });
    });

    test("Clear selection when suddenly out of range", async () => {
        const spy = vi.fn();
        vi.useFakeTimers();
        const { rerender } = render(<EventedDataEditor {...basicProps} rows={10} onGridSelectionChange={spy} />, {
            wrapper: Context,
        });
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300,
            clientY: 36 + 32 * 5 + 16,
        });

        vi.runAllTimers();
        spy.mockClear();

        rerender(<EventedDataEditor {...basicProps} rows={1} onGridSelectionChange={spy} />);

        vi.runAllTimers();
        expect(spy).toBeCalledWith({
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: undefined,
        });
    });

    test("Enter key does not trigger disallowed row fetch", async () => {
        const spy = vi.fn(basicProps.getCellContent);
        vi.useFakeTimers();
        render(
            <EventedDataEditor
                {...basicProps}
                rows={2}
                getCellContent={spy}
                onRowAppended={vi.fn()}
                trailingRowOptions={{
                    sticky: true,
                    tint: true,
                }}
            />,
            {
                wrapper: Context,
            }
        );
        prep(false);

        const canvas = screen.getByTestId("data-grid-canvas");
        sendClick(canvas, {
            clientX: 300, // Col B
            clientY: 36 + 32 + 16, // Row 1 (0 indexed)
        });

        fireEvent.keyDown(canvas, {
            key: "Enter",
        });

        spy.mockClear();
        fireEvent.keyDown(canvas, {
            key: "Enter",
        });

        vi.runAllTimers();
        expect(spy.mock.calls.findIndex(x => x[0][1] > 1)).toBe(-1);
    });
});
