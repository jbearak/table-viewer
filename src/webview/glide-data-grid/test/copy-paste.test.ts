/* eslint-disable sonarjs/no-duplicate-string */
import { GridCellKind, type GridCell, BooleanIndeterminate } from "../index.js";
import {
    beginClipboardOperation,
    copyBufferHtml,
    currentClipboardOperationId,
    recordTextCopy,
    resolveTextCopy,
    verifiedCopyOrigin,
    cutSourceGridLocations,
    copyBufferContainsCut,
    decodeHTML,
    getCopyBufferContents,
    resolveCopyBufferValue,
    type CellBuffer,
} from "../data-editor/copy-paste.js";
import { expect, describe, test } from "vitest";

function makeCellBuffer(
    rawValue: string | string[],
    formatted = rawValue,
    format: CellBuffer["format"] = "string"
): CellBuffer {
    return {
        rawValue,
        formatted,
        format,
    } as CellBuffer;
}

describe("copy-paste", () => {
    const operationId = "01234567-89ab-cdef";
    test("keeps displayed values generic while round-tripping formula copy metadata", () => {
        const cells = [[{
            kind: GridCellKind.Text,
            data: "2",
            displayData: "2",
            copyData: "2",
            allowOverlay: true,
            clipboardData: {
                source: "workbook-1/sheet-1",
                location: [1, 0],
                gridLocation: [1, 0],
                formula: "=A1+B1",
            },
        }]] as unknown as GridCell[][];

        const encoded = getCopyBufferContents(cells, [1], "copy", operationId);
        const decoded = decodeHTML(encoded.textHtml);

        expect(encoded.textPlain).toBe("2");
        expect(encoded.textHtml).toContain(">2</td>");
        expect(decoded?.[0][0].clipboardData).toEqual({
            source: "workbook-1/sheet-1",
            location: [1, 0],
            gridLocation: [1, 0],
            formula: "=A1+B1",
            action: "copy",
            operationId,
        });
        expect(resolveCopyBufferValue(decoded![0][0], {
            source: "workbook-1/sheet-1",
            location: [1, 1],
        }, operationId)).toBe("=A2+B2");
    });

    test("translates each copied formula from its own origin and preserves absolute axes", () => {
        const formula = (text: string, location: readonly [number, number]): CellBuffer => ({
            rawValue: "cached",
            formatted: "cached",
            format: "string",
            clipboardData: {
                source: "workbook-1/sheet-1",
                location,
                gridLocation: location,
                formula: text,
                action: "copy",
                operationId,
            },
        } as CellBuffer);

        expect(resolveCopyBufferValue(formula("=$A$1+A$1+$A1+A1", [0, 0]), {
            source: "workbook-1/sheet-1",
            location: [1, 1],
        }, operationId)).toBe("=$A$1+B$1+$A2+B2");
        expect(resolveCopyBufferValue(formula("=A1+B1", [2, 3]), {
            source: "workbook-1/sheet-1",
            location: [5, 7],
        }, operationId)).toBe("=D5+E5");
    });

    test("cut formulas stay verbatim and hostile metadata falls back to the value", () => {
        const cut = {
            rawValue: "cached",
            formatted: "cached",
            format: "string",
            clipboardData: {
                source: "workbook-1/sheet-1",
                location: [0, 0],
                gridLocation: [0, 0],
                formula: "=A1+B1",
                action: "cut",
                operationId,
            },
        } as CellBuffer;
        expect(resolveCopyBufferValue(cut, {
            source: "workbook-1/sheet-1",
            location: [0, 10],
        }, operationId)).toBe("=A1+B1");

        const oversized = `<table><tr><td gdg-raw-value="cached" data-tv-clipboard="1" `
            + `data-tv-source="sheet" data-tv-column="0" data-tv-row="0" `
            + `data-tv-grid-column="0" data-tv-grid-row="0" data-tv-action="copy" `
            + `data-tv-formula="=${"x".repeat(8_193)}">cached</td></tr></table>`;
        expect(decodeHTML(oversized)?.[0][0]).toEqual(makeCellBuffer("cached"));

        const missingCoordinates = `<table><tr><td gdg-raw-value="cached" data-tv-clipboard="1" `
            + `data-tv-source="sheet" data-tv-action="copy" data-tv-formula="=A1">cached</td></tr></table>`;
        expect(decodeHTML(missingCoordinates)?.[0][0]).toEqual(makeCellBuffer("cached"));
    });

    test("only returns cut sources for one matching sheet and projection", () => {
        const cutCell = (gridLocation: readonly [number, number]): CellBuffer => ({
            rawValue: "value",
            formatted: "value",
            format: "string",
            clipboardData: {
                source: "workbook-1/sheet-1/projection-4",
                location: gridLocation,
                gridLocation,
                action: "cut",
                operationId,
            },
        });
        const buffer = [[cutCell([2, 3]), cutCell([3, 3])]];
        const expected = buffer;

        expect(cutSourceGridLocations(buffer, "workbook-1/sheet-1/projection-4", operationId, expected))
            .toEqual([[2, 3], [3, 3]]);
        expect(cutSourceGridLocations(buffer, "workbook-1/sheet-2/projection-4", operationId, expected))
            .toBeUndefined();
        expect(copyBufferContainsCut(buffer)).toBe(true);
        expect(cutSourceGridLocations(
            [[buffer[0][0]], [buffer[0][1]]],
            "workbook-1/sheet-1/projection-4",
            operationId,
            expected,
        )).toBeUndefined();
        expect(cutSourceGridLocations([[
            {
                ...cutCell([2, 3]),
                clipboardData: { ...cutCell([2, 3]).clipboardData!, action: "copy" },
            },
            cutCell([3, 3]),
        ]], "workbook-1/sheet-1/projection-4", operationId, expected)).toBeUndefined();
    });

    test("stable row identities survive remapping while numeric fallbacks do not", () => {
        const cell = (withIdentity: boolean): CellBuffer => ({
            rawValue: "value",
            formatted: "value",
            format: "string",
            clipboardData: {
                source: "workbook-1/sheet-1",
                location: [2, 3],
                gridLocation: [2, 1],
                projectionGeneration: 4,
                ...(withIdentity ? {
                    rowIdentity: { kind: "pending" as const, pendingRowId: "pending-1" },
                } : {}),
                action: "cut",
                operationId,
            },
        });
        const stable = [[cell(true)]];
        expect(cutSourceGridLocations(
            stable, "workbook-1/sheet-1", operationId, stable, 5,
        )).toEqual([[2, 1]]);
        const numeric = [[cell(false)]];
        expect(cutSourceGridLocations(
            numeric, "workbook-1/sheet-1", operationId, numeric, 5,
        )).toBeUndefined();
        expect(cutSourceGridLocations(
            numeric, "workbook-1/sheet-1", operationId, numeric, 4,
        )).toEqual([[2, 1]]);
    });

    test("decode html", () => {
        const html = `
            <table>
            <tbody>
                <tr>
                    <td>1</td>
                    <td>2</td>
                </tr>
                <tr>
                    <td>3</td>
                    <td>4</td>
                </tr>
            </tbody>
            </table>
        `;

        const decoded = decodeHTML(html);

        expect(decoded).toEqual([
            [makeCellBuffer("1"), makeCellBuffer("2")],
            [makeCellBuffer("3"), makeCellBuffer("4")],
        ]);
    });

    test("a copied raw value that already contains entity text pastes back unchanged", () => {
        for (const text of ["A &amp; B", "&lt;b&gt;", "&quot;x&quot;"]) {
            const cells = [[{
                kind: GridCellKind.Text,
                data: text,
                displayData: text,
                allowOverlay: true,
            }]] as unknown as GridCell[][];
            const encoded = getCopyBufferContents(cells, [0]);
            expect(decodeHTML(encoded.textHtml)?.[0][0].rawValue).toBe(text);
        }
    });

    test("Excel for Mac public HTML exposes a cached value, not its formula", () => {
        // Captured from Excel 15 after copying a cell whose formula bar showed
        // =A2+B2. Formula identity remained in Microsoft-only pasteboard types.
        const html = `<html xmlns:x="urn:schemas-microsoft-com:office:excel">
            <meta name="Generator" content="Microsoft Excel 15">
            <table><tr><td align="right">0</td></tr></table>
        </html>`;

        expect(decodeHTML(html)).toEqual([[makeCellBuffer("0")]]);
    });

    test("decode html line breaks", () => {
        const html = `
            <table>
            <tbody>
                <tr>
                    <td>1<br>1.1</td>
                    <td>2<br/>2.1</td>
                </tr>
                <tr>
                    <td>3</td>
                    <td>4</td>
                </tr>
            </tbody>
            </table>
        `;

        const decoded = decodeHTML(html);

        expect(decoded).toEqual([
            [makeCellBuffer("1\n1.1"), makeCellBuffer("2\n2.1")],
            [makeCellBuffer("3"), makeCellBuffer("4")],
        ]);
    });

    test("Simple text cell", () => {
        const cells: GridCell[][] = [
            [
                {
                    kind: GridCellKind.Text,
                    data: "Hello",
                    allowOverlay: true,
                    displayData: "Display Hello",
                },
            ],
        ];
        const columnIndexes = [0];

        const result = getCopyBufferContents(cells, columnIndexes);

        expect(result.textPlain).toBe("Display Hello");
        expect(result.textHtml).toContain('<td gdg-raw-value="Hello" gdg-format="string">Display Hello</td>');
    });

    test("Simple text cell with multiple spaces", () => {
        const cells: GridCell[][] = [
            [
                {
                    kind: GridCellKind.Text,
                    data: "Hello",
                    allowOverlay: true,
                    displayData: "Display  Hello",
                },
            ],
        ];
        const columnIndexes = [0];

        const result = getCopyBufferContents(cells, columnIndexes);

        expect(result.textPlain).toBe("Display  Hello");
        // A run of spaces alternates `&nbsp;` and a space; no element per space.
        expect(result.textHtml).toContain(
            '<td gdg-raw-value="Hello" gdg-format="string">Display&nbsp; Hello</td>'
        );
        expect(result.textHtml).toContain("white-space:pre-wrap");
    });

    test("Simple text cell with special chars", () => {
        const cells: GridCell[][] = [
            [
                {
                    kind: GridCellKind.Text,
                    data: '"Hello"',
                    allowOverlay: true,
                    displayData: 'Display "Hello"',
                },
            ],
        ];
        const columnIndexes = [0];

        const result = getCopyBufferContents(cells, columnIndexes);

        expect(result.textPlain).toBe('"Display ""Hello"""');
        expect(result.textHtml).toContain(
            '<td gdg-raw-value="&quot;Hello&quot;" gdg-format="string">Display "Hello"</td>'
        );
    });

    test("markup in cell text stays text in the HTML flavor", () => {
        const cells: GridCell[][] = [
            [
                {
                    kind: GridCellKind.Text,
                    data: "a</td><td>b & <i>c</i>",
                    allowOverlay: true,
                    displayData: "a</td><td>b & <i>c</i>",
                },
                {
                    kind: GridCellKind.Uri,
                    data: 'https://example.com/"><b>x</b>',
                    allowOverlay: true,
                    displayData: "<b>link</b>",
                },
            ],
        ];

        const result = getCopyBufferContents(cells, [0, 1]);
        const decoded = decodeHTML(result.textHtml);

        expect(decoded).toHaveLength(1);
        expect(decoded?.[0]).toHaveLength(2);
        expect(decoded?.[0][0]).toMatchObject({
            rawValue: "a</td><td>b & <i>c</i>",
            formatted: "a</td><td>b & <i>c</i>",
        });
        expect(decoded?.[0][1]).toMatchObject({
            rawValue: 'https://example.com/"><b>x</b>',
            formatted: "<b>link</b>",
            format: "url",
        });
    });

    test("Bubble cell encoding", () => {
        const cells: GridCell[][] = [
            [
                {
                    kind: GridCellKind.Bubble,
                    data: ["Bubble1", "Bubble2"],
                    allowOverlay: true,
                },
            ],
        ];
        const columnIndexes = [0];

        const result = getCopyBufferContents(cells, columnIndexes);

        expect(result.textPlain).toBe("Bubble1,Bubble2");
        expect(result.textHtml).toContain(
            '<td gdg-format="string-array"><ol><li gdg-raw-value="Bubble1">Bubble1</li><li gdg-raw-value="Bubble2">Bubble2</li></ol></td>'
        );
    });

    test("format empty bubble cell", () => {
        expect(
            getCopyBufferContents(
                [
                    [
                        {
                            kind: GridCellKind.Bubble,
                            allowOverlay: true,
                            data: [],
                        },
                    ],
                ],
                [0]
            ).textPlain
        ).toEqual("");
    });

    test("format url cell", () => {
        expect(
            getCopyBufferContents(
                [
                    [
                        {
                            kind: GridCellKind.Uri,
                            allowOverlay: true,
                            data: "https://www.google.com",
                        },
                    ],
                ],
                [0]
            ).textPlain
        ).toEqual("https://www.google.com");
    });

    test("format url cell with display value", () => {
        expect(
            getCopyBufferContents(
                [
                    [
                        {
                            kind: GridCellKind.Uri,
                            allowOverlay: true,
                            data: "https://www.google.com",
                            displayData: "Google",
                        },
                    ],
                ],
                [0]
            ).textPlain
        ).toEqual("https://www.google.com");
    });

    test("format empty bubble cell with comma", () => {
        expect(
            getCopyBufferContents(
                [
                    [
                        {
                            kind: GridCellKind.Bubble,
                            allowOverlay: true,
                            data: ["foo, bar", "baz"],
                        },
                    ],
                ],
                [0]
            ).textPlain
        ).toEqual('"foo, bar",baz');
    });

    test("format respects copyData", () => {
        expect(
            getCopyBufferContents(
                [
                    [
                        {
                            kind: GridCellKind.Bubble,
                            allowOverlay: true,
                            data: ["foo, bar", "baz"],
                            copyData: "override",
                        },
                    ],
                ],
                [0]
            ).textPlain
        ).toEqual("override");
    });

    test("Custom cell type", () => {
        const cells: GridCell[][] = [
            [
                {
                    kind: GridCellKind.Custom,
                    copyData: "CustomData",
                    allowOverlay: true,
                    data: "data",
                },
            ],
        ];
        const columnIndexes = [0];

        const result = getCopyBufferContents(cells, columnIndexes);

        expect(result.textPlain).toBe("CustomData");
        expect(result.textHtml).toContain('<td gdg-raw-value="CustomData" gdg-format="string">CustomData</td>');
    });

    test.each([
        [true, "TRUE"],
        [false, "FALSE"],
        [BooleanIndeterminate, "INDETERMINATE"],
        [null, ""],
    ])("Boolean cell type %p", (data, expectedFormatted) => {
        const cells: GridCell[][] = [
            [
                {
                    kind: GridCellKind.Boolean,
                    data,
                    allowOverlay: false,
                },
            ],
        ];
        const columnIndexes = [0];

        const result = getCopyBufferContents(cells, columnIndexes);

        expect(result.textPlain).toBe(expectedFormatted);
        expect(result.textHtml).toContain(
            `<td gdg-raw-value="${data ?? ""}" gdg-format="boolean">${expectedFormatted}</td>`
        );
    });

    test("Image cell type", () => {
        const cells: GridCell[][] = [
            [
                {
                    kind: GridCellKind.Image,
                    data: ["image1.jpg", "image2.jpg"],
                    allowOverlay: true,
                    readonly: false,
                },
            ],
        ];
        const columnIndexes = [0];

        const result = getCopyBufferContents(cells, columnIndexes);

        expect(result.textPlain).toBe("image1.jpg,image2.jpg");
        expect(result.textHtml).toContain(
            '<td gdg-format="string-array"><ol><li gdg-raw-value="image1.jpg">image1.jpg</li><li gdg-raw-value="image2.jpg">image2.jpg</li></ol></td>'
        );
    });

    test.each([
        [GridCellKind.Markdown, "markdownContent", "markdownContent", "string"],
        [GridCellKind.RowID, "row123", "row123", "string"],
        [GridCellKind.Number, 1234, "1234", "number"],
        [GridCellKind.Loading, undefined, "#LOADING", "string"],
        [GridCellKind.Protected, undefined, "************", "string"],
    ])("Special cell type %p", (kind, data, expectedFormatted, format) => {
        const cells: GridCell[][] = [
            [
                {
                    kind,
                    data,
                    displayData: data?.toString(),
                    allowOverlay: true,
                } as GridCell,
            ],
        ];
        const columnIndexes = [0];

        const result = getCopyBufferContents(cells, columnIndexes);

        expect(result.textPlain).toBe(expectedFormatted);
        expect(result.textHtml).toContain(
            `<td gdg-raw-value="${data ?? ""}" gdg-format="${format}">${expectedFormatted}</td>`
        );
    });

    test("decode html with URLs", () => {
        const html = `
            <table>
            <tbody>
                <tr>
                    <td gdg-format="url"><a href="https://example.com">Example Link</a></td>
                    <td><ol><li gdg-raw-value="item1">Item1</li><li gdg-raw-value="item2">Item2</li></ol></td>
                </tr>
            </tbody>
            </table>
        `;

        const decoded = decodeHTML(html);

        expect(decoded).toEqual([
            [
                makeCellBuffer("https://example.com", "Example Link", "url"),
                makeCellBuffer(["item1", "item2"], ["Item1", "Item2"], "string-array"),
            ],
        ]);
    });
});

test("Drilldown cell conversion", () => {
    const cells: GridCell[][] = [
        [
            {
                kind: GridCellKind.Drilldown,
                data: [{ text: "Drill1" }, { text: "Drill2" }],
                allowOverlay: true,
            },
        ],
    ];
    const columnIndexes = [0];
    const result = getCopyBufferContents(cells, columnIndexes);
    expect(result.textPlain).toBe("Drill1,Drill2");
    expect(result.textHtml).toContain(
        '<td gdg-format="string-array"><ol><li gdg-raw-value="Drill1">Drill1</li><li gdg-raw-value="Drill2">Drill2</li></ol></td>'
    );
});

test("decode non-table HTML", () => {
    const html = `<div>Non-table content</div>`;
    const decoded = decodeHTML(html);
    expect(decoded).toBeUndefined();
});

test("handle cell span", () => {
    const cells: GridCell[][] = [
        [
            {
                kind: GridCellKind.Text,
                data: "Hello",
                displayData: "Display Hello",
                span: [0, 1],
                allowOverlay: true,
            },
        ],
    ];
    const columnIndexes = [1];
    const result = getCopyBufferContents(cells, columnIndexes);
    expect(result.textPlain).toBe(""); // It should be empty since span doesn't match
});

test("escape string with tab character", () => {
    const cells: GridCell[][] = [
        [
            {
                kind: GridCellKind.Text,
                data: "Hello\tWorld",
                displayData: "Hello\tWorld",
                allowOverlay: true,
            },
        ],
    ];
    const columnIndexes = [0];
    const result = getCopyBufferContents(cells, columnIndexes);
    expect(result.textPlain).toBe('"Hello\tWorld"');
});

test("decode ordered list", () => {
    const html = `
        <table>
        <tbody>
            <tr>
                <td gdg-format="string-array">
                    <ol>
                        <li gdg-raw-value="test1">Test1</li>
                        <li gdg-raw-value="test2">Test2</li>
                    </ol
                </td>
            </tr>
        </tbody>
        </table>
    `;
    const decoded = decodeHTML(html);
    expect(decoded).toEqual([
        [
            {
                rawValue: ["test1", "test2"],
                formatted: ["Test1", "Test2"],
                format: "string-array",
            },
        ],
    ]);
});

test("decode apple numbers", () => {
    const html = `
<table cellspacing="0" cellpadding="0" style="border-collapse: collapse">
<tbody>
<tr>
<td valign="top" style="width: 89.0px; height: 11.0px; border-style: solid; border-width: 1.0px 1.0px 1.0px 1.0px; border-color: #000000 #000000 #000000 #000000; padding: 4.0px 4.0px 4.0px 4.0px">
<p style="margin: 0.0px 0.0px 0.0px 0.0px"><font face="Helvetica Neue" size="2" color="#000000" style="font: 10.0px 'Helvetica Neue'; font-variant-ligatures: common-ligatures; color: #000000">Test</font></p>
</td>
<td valign="top" style="width: 89.0px; height: 11.0px; border-style: solid; border-width: 1.0px 1.0px 1.0px 1.0px; border-color: #000000 #000000 #000000 #000000; padding: 4.0px 4.0px 4.0px 4.0px">
<p style="margin: 0.0px 0.0px 0.0px 0.0px"><font face="Helvetica Neue" size="2" color="#000000" style="font: 10.0px 'Helvetica Neue'; font-variant-ligatures: common-ligatures; color: #000000">This</font></p>
</td>
</tr>
<tr>
<td valign="top" style="width: 89.0px; height: 23.0px; border-style: solid; border-width: 1.0px 1.0px 1.0px 1.0px; border-color: #000000 #000000 #000000 #000000; padding: 4.0px 4.0px 4.0px 4.0px">
<p style="margin: 0.0px 0.0px 0.0px 0.0px"><font face="Helvetica Neue" size="2" color="#000000" style="font: 10.0px 'Helvetica Neue'; font-variant-ligatures: common-ligatures; color: #000000">Out</font></p>
</td>
<td valign="top" style="width: 89.0px; height: 23.0px; border-style: solid; border-width: 1.0px 1.0px 1.0px 1.0px; border-color: #000000 #000000 #000000 #000000; padding: 4.0px 4.0px 4.0px 4.0px">
<p style="margin: 0.0px 0.0px 0.0px 0.0px"><font face="Helvetica Neue" size="2" color="#000000" style="font: 10.0px 'Helvetica Neue'; font-variant-ligatures: common-ligatures; color: #000000">With a<br>
newline and such</font></p>
</td>
</tr>
</tbody>
</table>    
    `;
    const decoded = decodeHTML(html);
    expect(decoded).toEqual([
        [makeCellBuffer("Test"), makeCellBuffer("This")],
        [makeCellBuffer("Out"), makeCellBuffer("With a\nnewline and such")],
    ]);
});

test("decode html attributes", () => {
    const html = `
        <table>
        <tbody>
            <tr>
                <td gdg-raw-value="&quot;Hello&quot;">Hello</td>
            </tr>
        </tbody>
        </table>
    `;
    const decoded = decodeHTML(html);
    expect(decoded).toEqual([
        [
            {
                rawValue: '"Hello"',
                formatted: "Hello",
                format: "string",
            },
        ],
    ]);
});

describe("decodeHTML table structure", () => {
    const blank = makeCellBuffer("");
    const texts = (decoded: ReturnType<typeof decodeHTML>) =>
        decoded?.map(row => row.map(cell => cell.rawValue));

    test("ordinary HTML keeps a cell's visible list and link text", () => {
        const html = `<table>
            <tr>
                <td><ol>
                    <li>Wash</li>
                    <li>Dry</li>
                </ol></td>
                <td>Ready</td>
            </tr>
            <tr>
                <td>Hold until <a href="https://example.com/approval">approval</a> arrives.</td>
                <td>Pending</td>
            </tr>
            <tr>
                <td>Steps:<ul><li>Cut<ul><li>Fold</li></ul></li><li>Pack</li></ul></td>
                <td></td>
            </tr>
            <tr>
                <td><ol><li>Wash</li><li>Dry</li></ol>Then store.</td>
                <td><ul><li>Only</li></ul>
                </td>
            </tr>
        </table>`;
        expect(decodeHTML(html)).toEqual([
            [makeCellBuffer("Wash\nDry"), makeCellBuffer("Ready")],
            [makeCellBuffer("Hold until approval arrives."), makeCellBuffer("Pending")],
            [makeCellBuffer("Steps:\nCut\nFold\nPack"), blank],
            [makeCellBuffer("Wash\nDry\nThen store."), makeCellBuffer("Only")],
        ]);
    });

    test("keeps header and footer rows in rendered order", () => {
        const html = `<table>
            <tfoot><tr><td>Total</td><td>3</td></tr></tfoot>
            <thead><tr><th>Item</th><th>Qty</th></tr></thead>
            <tbody><tr><td>Pens</td><td>3</td></tr></tbody>
        </table>`;
        expect(texts(decodeHTML(html))).toEqual([
            ["Item", "Qty"],
            ["Pens", "3"],
            ["Total", "3"],
        ]);
    });

    test("extra header and footer groups stay where they appear", () => {
        const html = `<table>
            <thead><tr><td>h1</td></tr></thead>
            <tfoot><tr><td>f1</td></tr></tfoot>
            <tbody><tr><td>b1</td></tr></tbody>
            <thead><tr><td>h2</td></tr></thead>
            <tfoot><tr><td>f2</td></tr></tfoot>
            <tr><td>b2</td></tr>
        </table>`;
        expect(texts(decodeHTML(html))).toEqual([["h1"], ["b1"], ["h2"], ["f2"], ["b2"], ["f1"]]);
    });

    test("a rowspan cell keeps later cells in their columns", () => {
        const html = `<table>
            <tr><td rowspan="2">Sales</td><td>Mon</td><td>10</td></tr>
            <tr><td>Tue</td><td>20</td></tr>
        </table>`;
        expect(decodeHTML(html)).toEqual([
            [makeCellBuffer("Sales"), makeCellBuffer("Mon"), makeCellBuffer("10")],
            [blank, makeCellBuffer("Tue"), makeCellBuffer("20")],
        ]);
    });

    test("a colspan cell leaves blanks under its covered columns", () => {
        const html = `<table>
            <tr><td colspan="2">Q1</td><td>Q2</td></tr>
            <tr><td>Jan</td><td>Feb</td><td>Apr</td></tr>
        </table>`;
        expect(decodeHTML(html)).toEqual([
            [makeCellBuffer("Q1"), blank, makeCellBuffer("Q2")],
            [makeCellBuffer("Jan"), makeCellBuffer("Feb"), makeCellBuffer("Apr")],
        ]);
    });

    test("an Excel-style merged block covers both directions", () => {
        const html = `<table>
            <tr><td>a</td><td colspan="2" rowspan="2">M</td><td>b</td></tr>
            <tr><td>c</td><td>d</td></tr>
            <tr><td>e</td><td>f</td><td>g</td><td>h</td></tr>
        </table>`;
        expect(texts(decodeHTML(html))).toEqual([
            ["a", "M", "", "b"],
            ["c", "", "", "d"],
            ["e", "f", "g", "h"],
        ]);
    });

    test("a rowspan in the last column fills the covered slot after the row's own cells", () => {
        const html = `<table>
            <tr><td>a</td><td rowspan="3">R</td></tr>
            <tr><td>b</td></tr>
            <tr><td>c</td></tr>
        </table>`;
        expect(texts(decodeHTML(html))).toEqual([
            ["a", "R"],
            ["b", ""],
            ["c", ""],
        ]);
    });

    test("spans stop at their row group and rowspan=0 runs to its end", () => {
        const html = `<table>
            <thead><tr><td rowspan="5">H</td><td>x</td></tr></thead>
            <tbody>
                <tr><td rowspan="0">Z</td><td>1</td></tr>
                <tr><td>2</td></tr>
                <tr><td>3</td></tr>
            </tbody>
            <tfoot><tr><td>F</td><td>y</td></tr></tfoot>
        </table>`;
        expect(texts(decodeHTML(html))).toEqual([
            ["H", "x"],
            ["Z", "1"],
            ["", "2"],
            ["", "3"],
            ["F", "y"],
        ]);
    });

    test("colspan=0 counts as one column", () => {
        const html = `<table><tr><td colspan="0">a</td><td>b</td></tr></table>`;
        expect(texts(decodeHTML(html))).toEqual([["a", "b"]]);
    });

    test("spans that would synthesize too many blank cells fall back to plain text", () => {
        const rows = "<tr><td colspan=\"1000\" rowspan=\"65534\">x</td></tr>".repeat(1_100);
        expect(decodeHTML(`<table>${rows}</table>`)).toBeUndefined();
    });

    test("a huge colspan is clamped to the HTML maximum", () => {
        const html = `<table><tr><td colspan="99999">a</td><td>b</td></tr></table>`;
        const decoded = decodeHTML(html);
        expect(decoded?.[0].length).toBe(1_001);
        expect(decoded?.[0][1_000].rawValue).toBe("b");
    });

    test("decodes a tbody with 200,000 rows", () => {
        const html = `<table><tbody>${"<tr><td>v</td></tr>".repeat(200_000)}</tbody></table>`;
        const decoded = decodeHTML(html);
        expect(decoded?.length).toBe(200_000);
        expect(decoded?.[199_999][0].rawValue).toBe("v");
    }, 120_000);

    test("decodes a row with 200,000 cells", () => {
        const html = `<table><tr>${"<td>v</td>".repeat(200_000)}</tr></table>`;
        const decoded = decodeHTML(html);
        expect(decoded?.[0].length).toBe(200_000);
    }, 120_000);
});

describe("HTML copy keeps carriage returns", () => {
    test.each(["first\r\nsecond", "first\rsecond", "\r", "a\r\rb"])("text %j", (text) => {
        const cells = [[{
            kind: GridCellKind.Text,
            data: text,
            displayData: text,
            allowOverlay: true,
        }]] as unknown as GridCell[][];
        const cell = decodeHTML(getCopyBufferContents(cells, [0]).textHtml)?.[0][0];
        expect(cell?.rawValue).toBe(text);
        expect(cell?.formatted).toBe(text);
    });

    test("string-array and url cells", () => {
        const cells = [[
            {
                kind: GridCellKind.Bubble,
                data: ["x\r\ny", "z\r"],
                allowOverlay: true,
            },
            {
                kind: GridCellKind.Uri,
                data: "https://example.com/a\rb",
                displayData: "link\r\ntext",
                allowOverlay: true,
            },
        ]] as unknown as GridCell[][];
        const decoded = decodeHTML(getCopyBufferContents(cells, [0, 1]).textHtml);
        expect(decoded?.[0][0].rawValue).toEqual(["x\r\ny", "z\r"]);
        expect(decoded?.[0][0].formatted).toEqual(["x\r\ny", "z\r"]);
        expect(decoded?.[0][1].formatted).toBe("link\r\ntext");
        expect(decoded?.[0][1].rawValue).toBe("https://example.com/a\rb");
    });
});

test("a cut still matches when the clipboard re-serialized its HTML and lost the CR", () => {
    const operationId = "01234567-89ab-cdef";
    const cells = [[{
        kind: GridCellKind.Text,
        data: "first\r\nsecond",
        displayData: "first\r\nsecond",
        allowOverlay: true,
        clipboardData: {
            source: "workbook-1/sheet-1",
            location: [0, 0],
            gridLocation: [0, 0],
        },
    }]] as unknown as GridCell[][];
    const { textHtml } = getCopyBufferContents(cells, [0], "cut", operationId);
    const expected = decodeHTML(textHtml);
    // The async Clipboard API sanitizes HTML by parsing and serializing it,
    // which writes the CR literally; parsing that again yields LF.
    const reserialized = new DOMParser().parseFromString(textHtml, "text/html").body.innerHTML;
    const pasted = decodeHTML(reserialized);
    expect(pasted?.[0][0].rawValue).toBe("first\nsecond");
    expect(cutSourceGridLocations(pasted!, "workbook-1/sheet-1", operationId, expected))
        .toEqual([[0, 0]]);
});

describe("verifiedCopyOrigin", () => {
    const copied = (operationId: string, literal: boolean): CellBuffer => decodeHTML(copyBufferHtml([[{
        formatted: "Budget *draft* v2",
        rawValue: "Budget *draft* v2",
        format: "string",
        clipboardData: {
            source: "sheet-a",
            location: [3, 1],
            gridLocation: [3, 1],
            rowIdentity: { kind: "source", sourceRow: 1 },
            action: "copy",
            operationId,
        },
        copyMark: { operationId, ...(literal ? { literal: true as const } : {}) },
    }]]))![0][0];

    test("names the source cell on its own sheet and only literalness on another", () => {
        const operationId = beginClipboardOperation();
        const cell = copied(operationId, true);
        expect(verifiedCopyOrigin(cell, "sheet-a", operationId)).toEqual({
            literal: true,
            cell: { sourceColumn: 3, rowIdentity: { kind: "source", sourceRow: 1 } },
        });
        expect(verifiedCopyOrigin(cell, "sheet-b", operationId)).toEqual({ literal: true });
        expect(verifiedCopyOrigin(copied(operationId, false), "sheet-b", operationId)).toBeUndefined();
    });

    test("an older copy's payload, or text without a mark, is external", () => {
        const older = copied(beginClipboardOperation(), true);
        const current = beginClipboardOperation();
        expect(verifiedCopyOrigin(older, "sheet-a", current)).toBeUndefined();
        expect(verifiedCopyOrigin(makeCellBuffer("Budget *draft* v2"), "sheet-a", current)).toBeUndefined();
    });
});

test("a cell with no clipboard identity can still mark its copied text literal", () => {
    const operationId = beginClipboardOperation();
    const html = getCopyBufferContents([[{
        kind: GridCellKind.Text,
        data: "a*b*c",
        displayData: "a*b*c",
        allowOverlay: true,
        copyLiteral: true,
    }]], [0], "copy", operationId).textHtml;
    const [[cell]] = decodeHTML(html)!;
    expect(cell.copyMark).toEqual({ operationId, literal: true });
    expect(verifiedCopyOrigin(cell, "sheet-a", operationId)).toEqual({ literal: true });
});

describe("text copy record", () => {
    const record = (values: string[][]) => {
        const text = values.map(row => row.join("\t")).join("\n");
        const html = recordTextCopy(
            text,
            "sheet-a",
            values,
            values.map((_, row) => ({
                displayRow: row,
                rowIdentity: { kind: "source" as const, sourceRow: row + 10 },
                locationRow: row + 10,
            })),
            values[0].map((_, column) => ({ displayColumn: column, sourceColumn: column })),
            Uint8Array.from(values.flat().map((_, index) => index % 2)),
        );
        return { text, html };
    };

    test("carries what a paste clones to the app's own paste on the same sheet only, never into the HTML", () => {
        const clone = {
            row: 0, col: 0, content: { row: 0, col: 0 }, revision: "digest-of-the-file",
            format: { numberFormat: { code: "0.00%" } }, shown: "33.33%", parsed: { text: "0.3333333333333333" },
        };
        const html = recordTextCopy(
            "33.33%",
            "sheet-a",
            [["33.33%"]],
            [{ displayRow: 0, rowIdentity: { kind: "source" as const, sourceRow: 0 }, locationRow: 0 }],
            [{ displayColumn: 0, sourceColumn: 0 }],
            Uint8Array.from([1]),
            [clone],
        );
        expect(html).not.toContain("0.3333333333333333");
        expect(html).not.toContain("digest-of-the-file");
        const cells = resolveTextCopy(html, "33.33%")!;
        const token = currentClipboardOperationId();
        // With the text the clipboard holds for the cell.
        expect(verifiedCopyOrigin(cells[0][0], "sheet-a", token)).toEqual({
            literal: true,
            clone: { ...clone, clipboard: "33.33%" },
            cell: { sourceColumn: 0, rowIdentity: { kind: "source", sourceRow: 0 } },
        });
        // Another sheet's paste is a paste of the text.
        expect(verifiedCopyOrigin(cells[0][0], "sheet-b", token)).toEqual({ literal: true });
        // Someone else's clipboard HTML carries nothing.
        expect(decodeHTML(html)?.[0][0].copyMark?.clone).toBeUndefined();
    });

    test("gives back the exact copied cells when the token and the text both match", () => {
        // A bare CR and a leading quote survive: nothing is parsed from text.
        const { text, html } = record([["=1+1", "a\rb"], ['"review', "Ready"]]);
        expect(html).not.toContain("data-tv-raw");
        // A clipboard may rewrite line endings and add one at the end.
        const cells = resolveTextCopy(html, `${text.replace(/\n/g, "\r\n")}\r\n`)!;
        expect(cells.map(row => row.map(cell => cell.rawValue))).toEqual([["=1+1", "a\rb"], ['"review', "Ready"]]);
        const token = currentClipboardOperationId();
        expect(cells[0][1].copyMark).toEqual({ operationId: token, literal: true });
        expect(verifiedCopyOrigin(cells[1][0], "sheet-a", token)).toEqual({
            cell: { sourceColumn: 0, rowIdentity: { kind: "source", sourceRow: 11 } },
        });
    });

    test("matches a copy that ends in a line break when the clipboard adds another", () => {
        const { text, html } = record([["a"], [""]]);
        expect(text).toBe("a\n");
        expect(resolveTextCopy(html, "a\n")).toBeDefined();
        expect(resolveTextCopy(html, "a\r\n\r\n")).toBeDefined();
        // Or drops the line ending the copy ends with.
        expect(resolveTextCopy(html, "a")).toBeDefined();
        expect(resolveTextCopy(html, "b")).toBeUndefined();
    });

    test("is not used for other text, another token, or after another copy", () => {
        const { text, html } = record([["6", "x"]]);
        expect(resolveTextCopy(html, "6\ty")).toBeUndefined();
        expect(resolveTextCopy(html.replace(/data-tv-copy="[^"]*"/, 'data-tv-copy="0000000000000000"'), text))
            .toBeUndefined();
        expect(resolveTextCopy(undefined, text)).toBeUndefined();
        beginClipboardOperation();
        expect(resolveTextCopy(html, text)).toBeUndefined();
    });

    test("writes an ordinary table for other apps", () => {
        const { html } = record([["a <b>", "c"]]);
        expect(decodeHTML(html)?.map(row => row.map(cell => cell.rawValue))).toEqual([["a <b>", "c"]]);
    });
});

test("explicit line breaks after a list each count", () => {
    const html = `<table><tr><td><ol><li>Wash</li><li>Dry</li></ol><br><br>Then store.</td></tr></table>`;
    expect(decodeHTML(html)?.[0][0].rawValue).toBe("Wash\nDry\n\n\nThen store.");
});

test("a text copy's HTML stays close to its text size", () => {
    // 100 x 100 cells of short, typical values: per-cell metadata in the
    // HTML (tens of bytes a cell) would dwarf text like this.
    const values = Array.from({ length: 100 }, (_, row) =>
        Array.from({ length: 100 }, (_, column) => (column % 3 === 0 ? `${row * 100 + column}` : `item ${column}`)));
    const text = values.map(row => row.join("\t")).join("\n");
    const html = recordTextCopy(
        text,
        "sheet-a",
        values,
        values.map((_, row) => ({
            displayRow: row,
            rowIdentity: { kind: "source" as const, sourceRow: row },
            locationRow: row,
        })),
        values[0].map((_, column) => ({ displayColumn: column, sourceColumn: column })),
        new Uint8Array(10_000).fill(1),
    );
    expect(html.length).toBeLessThanOrEqual(3 * text.length);
    // At most a fixed tag overhead per cell, whatever the values.
    expect(html.length - text.length).toBeLessThanOrEqual(10 * 10_000 + 200);
});

test("a padded field's HTML grows with its text, not per space", () => {
    const values = [[`x${" ".repeat(100_000)}y`, "z"]];
    const text = values[0].join("\t");
    const html = recordTextCopy(
        text,
        "sheet-a",
        values,
        [{ displayRow: 0 }],
        [{ displayColumn: 0 }, { displayColumn: 1 }],
        new Uint8Array(2),
    );
    // `&nbsp;` in a run costs a few bytes a space, never an element.
    expect(html.length).toBeLessThanOrEqual(6 * text.length);
    expect(html).not.toMatch(/<span/);
    // Pasted back as someone else's HTML, the spaces are spaces again.
    expect(decodeHTML(html)?.[0][0].rawValue).toBe(values[0][0]);
});

test("a leading space and a run of spaces survive an external paste of the HTML", () => {
    const html = getCopyBufferContents([[{
        kind: GridCellKind.Text,
        data: " a   b",
        displayData: " a   b",
        allowOverlay: true,
    }]], [0]).textHtml;
    expect(html).toContain(">&nbsp;a&nbsp; &nbsp;b<");
    expect(decodeHTML(html)?.[0][0].formatted).toBe(" a   b");
});

test.each([
    ["a space starting a line", "one\n two", "one\n&nbsp;two"],
    ["a space ending a line", "one \ntwo", "one&nbsp;\ntwo"],
    ["trailing padding of even length", "x  ", "x&nbsp;&nbsp;"],
    ["trailing padding of odd length", "x   ", "x&nbsp; &nbsp;"],
    ["a space ending a line before CRLF", "a \r\nb", "a&nbsp;&#13;\nb"],
    ["a space starting a line after CRLF", "a\r\n b", "a&#13;\n&nbsp;b"],
    ["a space starting a line after a bare CR", "a\r b", "a&#13;&nbsp;b"],
])("%s is kept for importers that ignore CSS", (_case, text, markup) => {
    const html = getCopyBufferContents([[{
        kind: GridCellKind.Text,
        data: text,
        displayData: text,
        allowOverlay: true,
    }]], [0]).textHtml;
    expect(html).toContain(`>${markup}<`);
    expect(decodeHTML(html)?.[0][0].formatted).toBe(text);
});
