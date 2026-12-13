/* eslint-disable sonarjs/no-duplicate-string */
import { CompactSelection, type GridSelection, type Rectangle } from "../index.js";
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

    // The join as it compared every pair of ranges (#489), kept as the reference.
    function joinByPairs(ranges: readonly Rectangle[]) {
        const contains = (outer: Rectangle, inner: Rectangle) =>
            inner.x >= outer.x
            && inner.y >= outer.y
            && inner.x + inner.width <= outer.x + outer.width
            && inner.y + inner.height <= outer.y + outer.height;
        const kept = ranges.filter((range, index) => !ranges.some((other, otherIndex) =>
            otherIndex !== index && contains(other, range) && (!contains(range, other) || otherIndex < index)));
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
        if (rows === undefined || columns === undefined || kept.length !== rows.length * columns.length) {
            return undefined;
        }
        return {
            rowSpans: rows.map(({ y, height }) => ({ y, height })),
            columnSpans: columns.map(({ x, width }) => ({ x, width })),
        };
    }

    it("joins exactly as comparing every pair of ranges did", () => {
        let seed = 489;
        const random = (below: number) => {
            seed = (seed * 1664525 + 1013904223) >>> 0;
            return Math.floor(seed / 2 ** 32 * below);
        };
        const shuffle = <T,>(items: T[]) => {
            for (let index = items.length - 1; index > 0; index--) {
                const other = random(index + 1);
                [items[index], items[other]] = [items[other], items[index]];
            }
            return items;
        };
        // Spans on one axis: disjoint, touching, or (rarely) overlapping.
        const axis = () => {
            const spans: [number, number][] = [];
            let at = random(3);
            for (let count = 1 + random(3); count > 0; count--) {
                const size = 1 + random(3);
                spans.push([at, size]);
                at += size + random(3) - (random(8) === 0 ? 2 : 0);
            }
            return spans;
        };
        let defined = 0;
        for (let trial = 0; trial < 4000; trial++) {
            const ranges: Rectangle[] = [];
            const rows = axis();
            const columns = axis();
            for (const [y, height] of rows) {
                for (const [x, width] of columns) {
                    if (random(12) !== 0) ranges.push(r(x, y, width, height));
                    if (random(4) === 0) ranges.push(r(x, y, width, height));
                    if (random(3) === 0) {
                        const dy = random(height);
                        const dx = random(width);
                        ranges.push(r(x + dx, y + dy, 1 + random(width - dx), 1 + random(height - dy)));
                    }
                }
            }
            for (let extra = random(5) === 0 ? 1 + random(2) : 0; extra > 0; extra--) {
                ranges.push(r(random(10), random(10), random(6) === 0 ? random(2) - 1 : 1 + random(4), 1 + random(4)));
            }
            shuffle(ranges);
            const expected = joinByPairs(ranges);
            if (expected !== undefined) defined++;
            expect(joinSelectionRanges(ranges)).toEqual(expected);
        }
        // Both outcomes are well represented.
        expect(defined).toBeGreaterThan(400);
        expect(defined).toBeLessThan(3600);
    });

    it("joins sizes that round away beside large coordinates as comparing pairs did", () => {
        // 2 ** 52 + 0.25 and 2 ** 52 + 0.5 both round to an integer.
        const ranges = [r(2 ** 52, 0, 0.25, 1), r(2 ** 52, 0, 0.5, 1)];
        expect(joinSelectionRanges(ranges)).toEqual(joinByPairs(ranges));
        expect(joinSelectionRanges(ranges)?.columnSpans).toEqual([{ x: 2 ** 52, width: 0.25 }]);
    });

    it("reads each range a bounded number of times, not once per other range", () => {
        let reads = 0;
        const counted = (x: number, y: number) => {
            const range = { x, y, width: 1, height: 1 };
            return new Proxy(range, { get: (target, key: keyof Rectangle) => (reads++, target[key]) });
        };
        // A 40 by 50 grid of single cells, as Cmd+clicked one by one.
        const ranges: Rectangle[] = [];
        for (let y = 0; y < 80; y += 2) for (let x = 0; x < 100; x += 2) ranges.push(counted(x, y));
        const joined = joinSelectionRanges(ranges.reverse());
        expect(joined?.rowSpans).toHaveLength(40);
        expect(joined?.columnSpans).toHaveLength(50);
        // Comparing every pair read each range thousands of times (8 million reads).
        expect(reads).toBeLessThan(50 * ranges.length);
    });
});
