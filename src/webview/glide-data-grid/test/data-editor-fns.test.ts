/* eslint-disable sonarjs/no-duplicate-string */
import { CompactSelection, type GridSelection } from "../index.js";
import { expandSelection, joinSelectionRanges, unquote } from "../data-editor/data-editor-fns.js"; // Adjust the import path to your setup
import { vi, expect, describe, it, afterEach } from "vitest";

describe("unquote", () => {
    it("slices by UTF-16 offset after a character outside the BMP", () => {
        expect(unquote("\u{1F642}\tOK").map(r => r.map(c => c.rawValue))).toEqual([["\u{1F642}", "OK"]]);
        expect(unquote("\"\u{1F642}\"\tOK").map(r => r.map(c => c.rawValue))).toEqual([["\u{1F642}", "OK"]]);
    });

    it("keeps a quote inside an unquoted field literal", () => {
        const values = (text: string) => unquote(text).map(r => r.map(c => c.rawValue));
        expect(values(`24" monitor\tship\nCable\tcollect`)).toEqual([
            [`24" monitor`, "ship"],
            ["Cable", "collect"],
        ]);
        expect(values(`5'11"\ttall\n"a ""b"" c"\td`)).toEqual([
            [`5'11"`, "tall"],
            [`a "b" c`, "d"],
        ]);
    });

    it("keeps a trailing empty field after a final tab", () => {
        expect(unquote("Name\t").map(r => r.map(c => c.rawValue))).toEqual([["Name", ""]]);
    });

    it("should correctly unquote single line string without quotes", () => {
        const input = "hello\tworld";
        const output = unquote(input);
        expect(output).toEqual([
            [
                { rawValue: "hello", formatted: "hello", format: "string" },
                { rawValue: "world", formatted: "world", format: "string" },
            ],
        ]);
    });

    it("should correctly unquote single line string with quotes", () => {
        const input = `"hello"\t"world"`;
        const output = unquote(input);
        expect(output).toEqual([
            [
                { rawValue: "hello", formatted: "hello", format: "string" },
                { rawValue: "world", formatted: "world", format: "string" },
            ],
        ]);
    });

    it("should handle double quotes correctly", () => {
        const input = `"he""llo"\t"wo""rld"`;
        const output = unquote(input);
        expect(output).toEqual([
            [
                { rawValue: `he"llo`, formatted: `he"llo`, format: "string" },
                { rawValue: `wo"rld`, formatted: `wo"rld`, format: "string" },
            ],
        ]);
    });

    it("should correctly unquote multi line strings", () => {
        const input = `"hello"\t"world"\n"foo"\t"bar"`;
        const output = unquote(input);
        expect(output).toEqual([
            [
                { rawValue: "hello", formatted: "hello", format: "string" },
                { rawValue: "world", formatted: "world", format: "string" },
            ],
            [
                { rawValue: "foo", formatted: "foo", format: "string" },
                { rawValue: "bar", formatted: "bar", format: "string" },
            ],
        ]);
    });

    it("should handle empty strings correctly", () => {
        const input = "";
        const output = unquote(input);
        expect(output).toEqual([[
            { rawValue: "", formatted: "", format: "string" },
        ]]);
    });

    it("should correctly unquote strings containing tabs within quotes", () => {
        const input = `"hello\tworld"\tfoo`;
        const output = unquote(input);
        expect(output).toEqual([
            [
                { rawValue: "hello\tworld", formatted: "hello\tworld", format: "string" },
                { rawValue: "foo", formatted: "foo", format: "string" },
            ],
        ]);
    });

    it("should correctly unquote strings containing newlines within quotes", () => {
        const input = `"hello\nworld"\tfoo`;
        const output = unquote(input);
        expect(output).toEqual([
            [
                { rawValue: "hello\nworld", formatted: "hello\nworld", format: "string" },
                { rawValue: "foo", formatted: "foo", format: "string" },
            ],
        ]);
    });

    it("should correctly unquote multi-line strings where newlines are within quotes", () => {
        const input = `"start"\t"middle\npart"\t"end"`;
        const output = unquote(input);
        expect(output).toEqual([
            [
                { rawValue: "start", formatted: "start", format: "string" },
                { rawValue: "middle\npart", formatted: "middle\npart", format: "string" },
                { rawValue: "end", formatted: "end", format: "string" },
            ],
        ]);
    });
});

describe("expandSelection", () => {
    const getCellsForSelection = vi.fn();
    const abortController = new AbortController();

    afterEach(() => {
        vi.clearAllMocks();
    });

    it("should return the original selection if spanRangeBehavior is allowPartial", () => {
        const selection: GridSelection = {
            current: {
                cell: [0, 0],
                range: {
                    x: 0,
                    y: 0,
                    width: 1,
                    height: 1,
                },
                rangeStack: [],
            },
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
        };
        const result = expandSelection(selection, getCellsForSelection, 0, "allowPartial", abortController);
        expect(result).toEqual(selection);
    });

    it("should return the original selection if current selection is undefined", () => {
        const selection = {
            current: undefined,
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
        };
        const result = expandSelection(selection, getCellsForSelection, 0, "default", abortController);
        expect(result).toEqual(selection);
    });

    it("should return the original selection if getCellsForSelection returns a function", () => {
        const selection: GridSelection = {
            current: {
                cell: [0, 0],
                range: {
                    x: 0,
                    y: 0,
                    width: 1,
                    height: 1,
                },
                rangeStack: [],
            },
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
        };
        getCellsForSelection.mockReturnValue(() => ({}));
        const result = expandSelection(selection, getCellsForSelection, 0, "default", abortController);
        expect(result).toEqual(selection);
        expect(getCellsForSelection).toHaveBeenCalledTimes(1);
    });
});

describe("joinSelectionRanges", () => {
    const r = (x: number, y: number, width = 1, height = 1) => ({ x, y, width, height });
    it("reads one range as itself", () => {
        expect(joinSelectionRanges([r(1, 2, 3, 4)])).toEqual({
            rowSpans: [{ y: 2, height: 4 }], columnSpans: [{ x: 1, width: 3 }],
        });
    });
    it("joins ranges that share rows, in column order", () => {
        expect(joinSelectionRanges([r(3, 0, 1, 2), r(0, 0, 2, 2)])).toEqual({
            rowSpans: [{ y: 0, height: 2 }], columnSpans: [{ x: 0, width: 2 }, { x: 3, width: 1 }],
        });
    });
    it("joins a grid of blocks on both axes", () => {
        expect(joinSelectionRanges([r(2, 2), r(0, 0), r(2, 0), r(0, 2)])).toEqual({
            rowSpans: [{ y: 0, height: 1 }, { y: 2, height: 1 }],
            columnSpans: [{ x: 0, width: 1 }, { x: 2, width: 1 }],
        });
    });
    it("drops a range inside another", () => {
        expect(joinSelectionRanges([r(0, 0, 2, 2), r(1, 1)])).toEqual({
            rowSpans: [{ y: 0, height: 2 }], columnSpans: [{ x: 0, width: 2 }],
        });
    });
    it("refuses a grid with a hole, unaligned ranges, and partial overlaps", () => {
        expect(joinSelectionRanges([r(0, 0), r(2, 0), r(0, 2)])).toBeUndefined();
        expect(joinSelectionRanges([r(0, 0, 1, 2), r(1, 0)])).toBeUndefined();
        expect(joinSelectionRanges([r(0, 0, 1, 2), r(0, 1, 1, 2)])).toBeUndefined();
        expect(joinSelectionRanges([r(0, 0, 2, 1), r(1, 0, 2, 1)])).toBeUndefined();
    });
});
