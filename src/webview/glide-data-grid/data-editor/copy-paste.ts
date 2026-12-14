/* eslint-disable sonarjs/no-duplicate-string */
import { assertNever } from "../common/support.js";
import {
    GridCellKind,
    type GridCell,
    BooleanEmpty,
    BooleanIndeterminate,
    type LiteralKind,
    type PasteOrigin,
} from "../internal/data-grid/data-grid-types.js";
import { translate_a1_formula } from "../../../xlsx-formula.js";
import { needs_copied_number } from "../../../xlsx-cell-value.js";
import { MAX_HISTORY_ACTION_CELLS } from "../../../history-limits.js";

import type { CopiedVersions } from "../../copied-cell-versions";

export type ClipboardAction = "copy" | "cut";

export interface ClipboardCellData {
    readonly source: string;
    readonly location: readonly [number, number];
    readonly gridLocation: readonly [number, number];
    readonly projectionGeneration?: number;
    readonly rowIdentity?:
        | { readonly kind: "source"; readonly sourceRow: number }
        | { readonly kind: "pending"; readonly pendingRowId: string };
    readonly formula?: string;
    readonly action: ClipboardAction;
    readonly operationId?: string;
}

type StringArrayCellBuffer = {
    formatted: string[];
    rawValue: string[];
    format: "string-array";
};

type BasicCellBuffer = {
    formatted: string;
    rawValue: string | number | boolean | BooleanEmpty | BooleanIndeterminate | undefined;
    format: "string" | "number" | "boolean" | "url";
    clipboardData?: ClipboardCellData;
};
/**
 * This app's mark on a copied cell: the copy operation that wrote it, and
 * whether its text is a literal value (a plain string, not markup).
 */
export interface CopyMark {
    readonly operationId: string;
    /** In-memory only. External clipboard text must use normal input precision. */
    readonly copiedNumber?: true;
    readonly literal?: LiteralKind;
}

export type CellBuffer = (StringArrayCellBuffer | BasicCellBuffer) & {
    clipboardData?: ClipboardCellData;
    copyMark?: CopyMark;
};

const OPERATION_ID = /^[A-Za-z0-9-]{16,128}$/;

// The last copy or cut any grid in this window wrote. A sheet switch remounts
// the grid, so this lives at module scope: a paste carrying this token is this
// window's latest copy; any other payload, or plain text alone, is external.
let currentClipboardOperation: string | undefined;
let currentVersions: Promise<CopiedVersions> | undefined;

/** Start a copy or cut: the token its clipboard payload carries. */
export function beginClipboardOperation(versions?: Promise<CopiedVersions>): string {
    currentVersions = versions;
    currentClipboardOperation = globalThis.crypto.randomUUID();
    currentTextCopy = undefined;
    return currentClipboardOperation;
}

/** The token of the latest copy or cut, as a paste reads it when it takes the clipboard. */
export function currentClipboardOperationId(): string | undefined {
    return currentClipboardOperation;
}

/** A copied row's worksheet identity, when it has one. */
export interface TextCopyRow {
    readonly displayRow: number;
    readonly rowIdentity?:
        | { readonly kind: "source"; readonly sourceRow: number }
        | { readonly kind: "pending"; readonly pendingRowId: string };
    /** The workbook row the identity stands at (`location[1]`). */
    readonly locationRow?: number;
}

/** A copied column's worksheet identity, when it is a source column. */
export interface TextCopyColumn {
    readonly displayColumn: number;
    readonly sourceColumn?: number;
}

/**
 * This window's latest own copy, held in memory: its exact cells, which of
 * them are literal text or formulas, and where each came from. The clipboard
 * carries the text and this copy's token; a paste uses the record when both
 * match, and reads the clipboard's HTML only when it is someone else's.
 */
interface CopyRecord {
    readonly operationId: string;
    readonly text: string;
    readonly cells: () => CopyBuffer;
}

let currentTextCopy: CopyRecord | undefined;

/** Never follow worksheet identities from a previously open workbook. */
export function forgetClipboardOperation(): void {
    currentClipboardOperation = undefined;
    currentVersions = undefined;
    currentTextCopy = undefined;
}

// Platform clipboards may rewrite line endings or add one at the end.
const normalizeLineEndings = (text: string) => text.replace(/\r\n/g, "\n");

/** Extra kind in the row-major copy record, never read from clipboard HTML. */
export const COPIED_NUMBER = 3;

/**
 * Record a text copy as this window's latest copy, and give the HTML flavor
 * to write beside `text`: a plain table of the cell texts, as other apps
 * expect, whose only Table Viewer content is the copy's token.
 */
export function recordTextCopy(
    text: string,
    source: string,
    values: readonly (readonly string[])[],
    rows: readonly TextCopyRow[],
    columns: readonly TextCopyColumn[],
    /** Row-major: 0 editor input, 1 literal, 2 literal string, 3 high-precision number. */
    literal: Uint8Array,
    versions?: Promise<CopiedVersions>,
): string {
    const operationId = beginClipboardOperation(versions);
    currentTextCopy = {
        operationId,
        text: normalizeLineEndings(text),
        cells: () => textCopyCells(operationId, source, values, rows, columns, literal),
    };
    const lines = [HTML_TABLE_STYLE, `<table data-tv-copy="${operationId}"><tbody>`];
    for (const row of values) {
        lines.push("<tr>", ...row.map(cell => `<td>${formatHtmlTextContent(cell)}</td>`), "</tr>");
    }
    lines.push("</tbody></table>");
    return lines.join("");
}

function textCopyCells(
    operationId: string,
    source: string,
    values: readonly (readonly string[])[],
    rows: readonly TextCopyRow[],
    columns: readonly TextCopyColumn[],
    literal: Uint8Array,
): CopyBuffer {
    const width = columns.length;
    return values.map((row, r) => row.map((value, c) => {
        const { displayRow, rowIdentity, locationRow } = rows[r] ?? { displayRow: 0 };
        const { displayColumn, sourceColumn } = columns[c] ?? { displayColumn: c };
        const kind = literal[r * width + c];
        return {
            rawValue: value,
            formatted: value,
            format: "string" as const,
            copyMark: {
                operationId,
                ...(kind === 1 ? { literal: true as const } : kind === 2 ? { literal: "string" as const } : {}),
                ...(kind === COPIED_NUMBER ? { copiedNumber: true as const } : {}),
            },
            ...(rowIdentity === undefined || locationRow === undefined || sourceColumn === undefined
                ? {}
                : {
                    clipboardData: {
                        source,
                        location: [sourceColumn, locationRow] as const,
                        gridLocation: [displayColumn, displayRow] as const,
                        rowIdentity,
                        action: "copy" as const,
                        operationId,
                    },
                }),
        };
    }));
}

/**
 * Record a copy Glide's own handler made, as the cells it wrote: the HTML
 * flavor is for other apps, and a parse of it would not give these back
 * exactly (a bare CR comes back as LF).
 */
function recordBufferCopy(operationId: string, text: string, buffer: CopyBuffer): void {
    if (operationId !== currentClipboardOperation) return;
    currentTextCopy = {
        operationId,
        text: normalizeLineEndings(text),
        // As a paste of the HTML gave them: scalar values as their text.
        cells: () => buffer.map(row => row.map(cell => cell.format === "string-array"
            ? cell
            : { ...cell, rawValue: cell.rawValue?.toString() ?? "" } as CellBuffer)),
    };
}

/**
 * Clipboard HTML that is not this window's verified copy, as plain cells: an
 * old or forged token, cut or copy mark, or formula must not vouch for a
 * paste, clear a cut's source, or carry a formula.
 */
export function withoutCopyProvenance(buffer: CopyBuffer): CopyBuffer {
    return buffer.map(row => row.map(({ clipboardData: _data, copyMark: _mark, ...cell }) => cell as CellBuffer));
}

/** The cells of the latest own copy, when `operationId` is still its token. */
export function ownCopyCells(operationId: string): CopyBuffer | undefined {
    const record = currentTextCopy;
    return record?.operationId === operationId ? record.cells() : undefined;
}

/**
 * The cells of the host's latest text copy, when this clipboard is that copy:
 * its HTML names the copy's token and its plain text is the copied text.
 * Anything else is undefined, and pastes as other text does.
 */
export function resolveTextCopy(html: string | undefined, text: string | undefined): CopyBuffer | undefined {
    const record = currentTextCopy;
    if (record === undefined || html === undefined || text === undefined) return undefined;
    const token = /<table\b[^>]*\bdata-tv-copy="([A-Za-z0-9-]{16,128})"/.exec(html)?.[1];
    const pasted = normalizeLineEndings(text);
    // A clipboard may add a final line ending, or drop the one a copy ends
    // with (a last row of one empty cell).
    const matches = pasted === record.text
        || pasted === `${record.text}\n`
        || (record.text.endsWith("\n") && pasted === record.text.slice(0, -1));
    if (token !== record.operationId || !matches) return undefined;
    const buffer = record.cells();
    if (currentVersions !== undefined) buffer.versions = currentVersions;
    return buffer;
}
export type CopyBuffer = CellBuffer[][] & { versions?: Promise<CopiedVersions> };
export type CutSourceIdentity = CopyBuffer;

const MAX_CLIPBOARD_SOURCE_LENGTH = 512;
// Excel's 8,192-character limit excludes the normalized leading equals sign.
const MAX_XLSX_FORMULA_LENGTH = 8_193;
const MAX_XLSX_COLUMN = 16_383;
const MAX_XLSX_ROW = 1_048_575;

function validLocation(value: readonly [number, number]): boolean {
    return Number.isInteger(value[0])
        && Number.isInteger(value[1])
        && value[0] >= 0
        && value[0] <= MAX_XLSX_COLUMN
        && value[1] >= 0
        && value[1] <= MAX_XLSX_ROW;
}

function validClipboardData(value: ClipboardCellData): boolean {
    return value.source.length > 0
        && value.source.length <= MAX_CLIPBOARD_SOURCE_LENGTH
        && validLocation(value.location)
        && validLocation(value.gridLocation)
        && (value.projectionGeneration === undefined
            || (Number.isSafeInteger(value.projectionGeneration)
                && value.projectionGeneration >= 0))
        && (value.rowIdentity === undefined
            || (value.rowIdentity.kind === "source"
                ? Number.isSafeInteger(value.rowIdentity.sourceRow)
                    && value.rowIdentity.sourceRow >= 0
                    && value.rowIdentity.sourceRow <= MAX_XLSX_ROW
                : typeof value.rowIdentity.pendingRowId === "string"
                    && value.rowIdentity.pendingRowId.length > 0
                    && value.rowIdentity.pendingRowId.length <= 128))
        && (value.action === "copy" || value.action === "cut")
        && typeof value.operationId === "string"
        && OPERATION_ID.test(value.operationId)
        && (value.formula === undefined || (
            value.formula.startsWith("=")
            && value.formula.length > 1
            && value.formula.length <= MAX_XLSX_FORMULA_LENGTH
        ));
}

function convertCellToBuffer(
    cell: GridCell,
    action: ClipboardAction,
    operationId?: string,
): CellBuffer {
    const number = action === "copy" ? cell.copyNumber : undefined;
    const withClipboardData = <T extends CellBuffer>(buffer: T): T => {
        const { literal, ...identity } = cell.clipboardData ?? {};
        const clipboardData = cell.clipboardData === undefined
            ? undefined
            : {
                ...identity,
                action,
                ...(operationId === undefined ? {} : { operationId }),
            } as ClipboardCellData;
        const copyMark: CopyMark | undefined = operationId === undefined
            ? undefined
            : {
                operationId,
                ...(number !== undefined && needs_copied_number(number) ? { copiedNumber: true as const } : {}),
                ...(literal !== undefined
                    ? { literal }
                    : cell.copyLiteral !== undefined ? { literal: cell.copyLiteral } : {}),
            };
        return {
            ...buffer,
            ...(clipboardData !== undefined && validClipboardData(clipboardData) ? { clipboardData } : {}),
            ...(copyMark === undefined ? {} : { copyMark }),
        };
    };
    const copied = number ?? cell.copyData;
    if (copied !== undefined) {
        return withClipboardData({
            formatted: copied,
            rawValue: copied,
            format: "string",
        });
    }
    switch (cell.kind) {
        case GridCellKind.Boolean:
            return withClipboardData({
                formatted:
                    cell.data === true
                        ? "TRUE"
                        : cell.data === false
                        ? "FALSE"
                        : cell.data === BooleanIndeterminate
                        ? "INDETERMINATE"
                        : "",
                rawValue: cell.data,
                format: "boolean",
            });
        case GridCellKind.Custom:
            return withClipboardData({
                formatted: cell.copyData,
                rawValue: cell.copyData,
                format: "string",
            });
        case GridCellKind.Image:
        case GridCellKind.Bubble:
            return withClipboardData({
                formatted: cell.data,
                rawValue: cell.data,
                format: "string-array",
            });
        case GridCellKind.Drilldown:
            return withClipboardData({
                formatted: cell.data.map(x => x.text),
                rawValue: cell.data.map(x => x.text),
                format: "string-array",
            });
        case GridCellKind.Text:
            return withClipboardData({
                formatted: cell.displayData ?? cell.data,
                rawValue: cell.data,
                format: "string",
            });
        case GridCellKind.Uri:
            return withClipboardData({
                formatted: cell.displayData ?? cell.data,
                rawValue: cell.data,
                format: "url",
            });
        case GridCellKind.Markdown:
        case GridCellKind.RowID:
            return withClipboardData({
                formatted: cell.data,
                rawValue: cell.data,
                format: "string",
            });
        case GridCellKind.Number:
            return withClipboardData({
                formatted: cell.displayData,
                rawValue: cell.data,
                format: "number",
            });
        case GridCellKind.Loading:
            return withClipboardData({
                formatted: "#LOADING",
                rawValue: "",
                format: "string",
            });
        case GridCellKind.Protected:
            return withClipboardData({
                formatted: "************",
                rawValue: "",
                format: "string",
            });
        default:
            assertNever(cell);
    }
}

function createBufferFromGridCells(
    cells: readonly (readonly GridCell[])[],
    columnIndexes: readonly number[],
    action: ClipboardAction,
    operationId?: string,
): CopyBuffer {
    // Fork fix (upstream bug): columnIndexes maps each CELL in a row to its
    // grid column, but upstream indexed it with the ROW index, so the
    // span-blanking comparison targeted the wrong column on all but the
    // coincidentally-aligned rows.
    const copyBuffer: CopyBuffer = cells.map(row => {
        return row.map((cell, cellIndex) => {
            if (cell.span !== undefined && cell.span[0] !== columnIndexes[cellIndex]) {
                const { literal: _literal, ...identity } = cell.clipboardData ?? {};
                const clipboardData = cell.clipboardData === undefined
                    ? undefined
                    : {
                        ...identity,
                        action,
                        ...(operationId === undefined ? {} : { operationId }),
                    } as ClipboardCellData;
                return {
                    formatted: "",
                    rawValue: "",
                    format: "string",
                    ...(clipboardData !== undefined && validClipboardData(clipboardData)
                        ? { clipboardData }
                        : {}),
                };
            }
            return convertCellToBuffer(cell, action, operationId);
        });
    });
    return copyBuffer;
}

function escapeIfNeeded(str: string, withComma: boolean): string {
    if ((withComma ? /[\t\n",]/ : /[\t\n"]/).test(str)) {
        str = `"${str.replace(/"/g, '""')}"`;
    }
    return str;
}

function createTextBuffer(copyBuffer: CopyBuffer): string {
    const lines: string[] = [];
    for (const row of copyBuffer) {
        const line: string[] = [];
        for (const cell of row) {
            if (cell.format === "url") {
                line.push(cell.rawValue?.toString() ?? "");
            } else if (cell.format === "string-array") {
                line.push(cell.formatted.map(x => escapeIfNeeded(x, true)).join(","));
            } else {
                line.push(escapeIfNeeded(cell.formatted, false));
            }
        }
        lines.push(line.join("\t"));
    }
    return lines.join("\n");
}

// Cell text keeps its spaces through `white-space`, set once, rather than
// markup per space: a padded field would otherwise grow many times over.
const HTML_TABLE_STYLE =
    `<style type="text/css"><!--br {mso-data-placement:same-cell;} td {white-space:pre-wrap;}--></style>`;

function alternateSpaces(count: number): string {
    return "&nbsp; ".repeat(count >> 1) + (count % 2 === 1 ? "&nbsp;" : "");
}

function formatHtmlTextContent(text: string): string {
    // The following formatting for the `html` variable ensures that when pasting,
    // spaces are preserved in both Google Sheets and Excel. This is done by:
    // 1. Replacing tabs with four spaces for consistency. Also google sheets disallows any tabs.
    // 2. Wrapping each space with a span element to prevent them from being collapsed or ignored during the
    //    paste operation
    // 3. Escaping markup first (fork change), so cell text such as `</td><td>` stays text instead of
    //    becoming extra cells when the HTML flavor is pasted.
    // Importers that ignore CSS (Excel, Word) collapse runs of spaces, so a
    // run alternates `&nbsp;` with a space and a leading space is `&nbsp;`.
    // Entities, not elements: the markup stays a few bytes a space.
    return escapeHtmlText(text)
        .replace(/\t/g, "    ")
        .replace(/ {2,}/g, run => alternateSpaces(run.length))
        // A space starting or ending the cell or a line in it, which
        // importers would otherwise drop. A CR is already `&#13;` here.
        .replace(/(^|\n|&#13;) /g, "$1&nbsp;")
        .replace(/ (?=\n|&#13;|$)/g, "&nbsp;");
}

// The HTML parser rewrites a literal CR (alone or before LF) to LF in both
// text and attribute values, so a CR must travel as a character reference.
function escapeHtmlText(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r/g, "&#13;");
}

function formatHtmlAttributeContent(attrText: string): string {
    // Escape all quotes, lt, gt, and other special characters
    return (
        '"' + attrText
            .replace(/&/g, "&amp;")
            .replace(/"/g, "&quot;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/\r/g, "&#13;") + '"'
    );
}

function clipboardHtmlAttributes(cell: CellBuffer): string {
    const data = cell.clipboardData;
    const mark = cell.copyMark;
    const markFields = [
        ...(mark !== undefined && data?.operationId === undefined
            ? [`data-tv-operation=${formatHtmlAttributeContent(mark.operationId)}`]
            : []),
        ...(mark?.literal === undefined ? [] : [`data-tv-literal="${mark.literal === "string" ? "string" : "1"}"`]),
    ];
    if (data === undefined) return markFields.length === 0 ? "" : ` ${markFields.join(" ")}`;
    const fields = [
        `data-tv-clipboard="1"`,
        `data-tv-source=${formatHtmlAttributeContent(data.source)}`,
        `data-tv-column="${data.location[0]}"`,
        `data-tv-row="${data.location[1]}"`,
        `data-tv-grid-column="${data.gridLocation[0]}"`,
        `data-tv-grid-row="${data.gridLocation[1]}"`,
        `data-tv-action="${data.action}"`,
    ];
    if (data.projectionGeneration !== undefined) {
        fields.push(`data-tv-projection="${data.projectionGeneration}"`);
    }
    if (data.formula !== undefined) {
        fields.push(`data-tv-formula=${formatHtmlAttributeContent(data.formula)}`);
    }
    if (data.operationId !== undefined) {
        fields.push(`data-tv-operation=${formatHtmlAttributeContent(data.operationId)}`);
    }
    if (data.rowIdentity?.kind === "source") {
        fields.push(`data-tv-row-kind="source"`);
        fields.push(`data-tv-source-row="${data.rowIdentity.sourceRow}"`);
    } else if (data.rowIdentity?.kind === "pending") {
        fields.push(`data-tv-row-kind="pending"`);
        fields.push(`data-tv-pending-row=${formatHtmlAttributeContent(data.rowIdentity.pendingRowId)}`);
    }
    return ` ${[...fields, ...markFields].join(" ")}`;
}

function createHtmlBuffer(copyBuffer: CopyBuffer, operationId?: string): string {
    const lines: string[] = [];
    lines.push(
        HTML_TABLE_STYLE,
        operationId === undefined ? "<table><tbody>" : `<table data-tv-copy="${operationId}"><tbody>`,
    );
    for (const row of copyBuffer) {
        lines.push("<tr>");
        for (const cell of row) {
            const formatStr = `gdg-format="${cell.format}"`;
            const clipboardAttributes = clipboardHtmlAttributes(cell);
            if (cell.format === "url") {
                lines.push(
                    `<td ${formatStr}${clipboardAttributes}><a href=${formatHtmlAttributeContent(String(cell.rawValue ?? ""))}>${formatHtmlTextContent(cell.formatted)}</a></td>`
                );
            } else {
                if (cell.format === "string-array") {
                    lines.push(
                        `<td ${formatStr}${clipboardAttributes}><ol>${cell.formatted
                            .map(
                                (x, ind) =>
                                    `<li gdg-raw-value=${formatHtmlAttributeContent(cell.rawValue[ind])}>` +
                                    formatHtmlTextContent(x) +
                                    "</li>"
                            )
                            .join("")}</ol></td>`
                    );
                } else {
                    lines.push(
                        `<td gdg-raw-value=${formatHtmlAttributeContent(
                            cell.rawValue?.toString() ?? ""
                        )} ${formatStr}${clipboardAttributes}>${formatHtmlTextContent(cell.formatted)}</td>`
                    );
                }
            }
        }
        lines.push("</tr>");
    }
    lines.push("</tbody></table>");
    return lines.join("");
}

// This function encodes grid cells to a table object.
// Each td in the table contains one of 3 things
// - A string directly and the td has a `gdg-raw-value` attribute with the raw value
// - An anchor tag with a href and the text is the formatted value
// - An ordered list with each item containing a `gdg-raw-value` attribute with the raw value
/** The HTML clipboard flavor of a copy buffer, as Glide's own copy writes it. */
export function copyBufferHtml(copyBuffer: CopyBuffer): string {
    return createHtmlBuffer(copyBuffer);
}

export function getCopyBufferContents(
    cells: readonly (readonly GridCell[])[],
    columnIndexes: readonly number[],
    action: ClipboardAction = "copy",
    operationId?: string,
): {
    readonly textPlain: string;
    readonly textHtml: string;
} {
    const copyBuffer = createBufferFromGridCells(cells, columnIndexes, action, operationId);
    const textPlain = createTextBuffer(copyBuffer);
    const textHtml = createHtmlBuffer(copyBuffer, operationId);
    if (operationId !== undefined) recordBufferCopy(operationId, textPlain, copyBuffer);
    return {
        textPlain,
        textHtml,
    };
}

// Decoded copy marks (`data-tv-operation`, `data-tv-literal`) are not
// trusted by a paste: an own copy pastes from its record, and other HTML has
// its provenance stripped (withoutCopyProvenance). They are still written so
// the cut's fallback buffer and older readers see the same cells.
function decodedCopyMark(cell: HTMLTableCellElement): CopyMark | undefined {
    const operationId = cell.getAttribute("data-tv-operation");
    if (operationId === null || !OPERATION_ID.test(operationId)) return undefined;
    const literal = cell.getAttribute("data-tv-literal");
    return {
        operationId,
        ...(literal === "1" ? { literal: true as const } : literal === "string" ? { literal: "string" as const } : {}),
    };
}

function decodedClipboardData(cell: HTMLTableCellElement): ClipboardCellData | undefined {
    if (cell.getAttribute("data-tv-clipboard") !== "1") return undefined;
    const source = cell.getAttribute("data-tv-source") ?? "";
    const coordinate = (name: string): number | undefined => {
        const encoded = cell.getAttribute(name);
        if (encoded === null || !/^\d{1,7}$/.test(encoded)) return undefined;
        return Number(encoded);
    };
    const column = coordinate("data-tv-column");
    const row = coordinate("data-tv-row");
    const gridColumn = coordinate("data-tv-grid-column");
    const gridRow = coordinate("data-tv-grid-row");
    const projectionGeneration = coordinate("data-tv-projection");
    if (column === undefined || row === undefined || gridColumn === undefined || gridRow === undefined) {
        return undefined;
    }
    const action = cell.getAttribute("data-tv-action");
    const formula = cell.getAttribute("data-tv-formula") ?? undefined;
    const operationId = cell.getAttribute("data-tv-operation") ?? undefined;
    const rowKind = cell.getAttribute("data-tv-row-kind");
    const sourceRow = coordinate("data-tv-source-row");
    const pendingRow = cell.getAttribute("data-tv-pending-row");
    const rowIdentity = rowKind === "source" && sourceRow !== undefined
        ? { kind: "source" as const, sourceRow }
        : rowKind === "pending" && pendingRow !== null
            ? { kind: "pending" as const, pendingRowId: pendingRow }
            : undefined;
    const result: ClipboardCellData = {
        source,
        location: [column, row],
        gridLocation: [gridColumn, gridRow],
        ...(projectionGeneration === undefined ? {} : { projectionGeneration }),
        ...(rowIdentity === undefined ? {} : { rowIdentity }),
        ...(formula === undefined ? {} : { formula }),
        action: action as ClipboardAction,
        ...(operationId === undefined ? {} : { operationId }),
    };
    return validClipboardData(result) ? result : undefined;
}

export function resolveCopyBufferValue(
    cell: CellBuffer,
    destination?: Pick<ClipboardCellData, "source" | "location">,
    expectedOperationId?: string,
): CellBuffer["rawValue"] {
    const metadata = cell.clipboardData;
    if (
        metadata?.formula === undefined
        || destination === undefined
        || metadata.source !== destination.source
        || metadata.operationId !== expectedOperationId
    ) return cell.rawValue;
    if (metadata.action === "cut") return metadata.formula;
    return translate_a1_formula(
        metadata.formula,
        destination.location[1] - metadata.location[1],
        destination.location[0] - metadata.location[0],
    );
}

/**
 * What a pasted value carries from this window's latest copy: whether its
 * text is literal or a high-precision number and, within a worksheet, which
 * cell supplied it. Anything else, including plain text alone or an older copy's
 * payload, is an external paste and carries nothing.
 */
export function verifiedCopyOrigin(
    cell: CellBuffer,
    destinationSource: string | undefined,
    /** The latest copy's token when the paste took the clipboard. */
    expectedOperationId: string | undefined,
    versions?: CopiedVersions,
): PasteOrigin | undefined {
    const mark = cell.copyMark;
    if (mark === undefined || expectedOperationId === undefined || mark.operationId !== expectedOperationId) {
        return undefined;
    }
    const metadata = cell.clipboardData;
    const sameSheetCell = metadata !== undefined
        && metadata.action === "copy"
        && metadata.operationId === mark.operationId
        && destinationSource !== undefined
        && metadata.source === destinationSource;
    const copiedNumber = mark.copiedNumber && !(sameSheetCell && metadata.formula !== undefined);
    if (!sameSheetCell && mark.literal === undefined && !copiedNumber) return undefined;
    const version = sameSheetCell && metadata.rowIdentity?.kind !== "pending"
        ? versions?.get(`${metadata.rowIdentity?.sourceRow ?? metadata.location[1]}:${metadata.location[0]}`)
        : undefined;
    return {
        ...(version === undefined ? {} : { version }),
        ...(copiedNumber ? { copiedNumber: true as const } : {}),
        ...(version === undefined && versions?.truncated && sameSheetCell &&
            metadata.rowIdentity?.kind !== "pending" && metadata.formula === undefined
            ? { valueOnly: true as const } : {}),
        ...(mark.literal === undefined ? {} : { literal: mark.literal }),
        ...(sameSheetCell
            ? {
                cell: {
                    sourceColumn: metadata.location[0],
                    rowIdentity: metadata.rowIdentity ?? { kind: "source" as const, sourceRow: metadata.location[1] },
                },
            }
            : {}),
    };
}

/**
 * Return projected source cells only when the entire payload is one valid cut
 * from the destination's current projection. A copied or cross-sheet payload
 * must never clear cells in this grid.
 */
export interface CutSourceCell {
    readonly gridLocation: readonly [number, number];
    readonly sourceColumn: number;
    readonly rowIdentity:
        | { readonly kind: "source"; readonly sourceRow: number }
        | { readonly kind: "pending"; readonly pendingRowId: string };
}

// The copy encodes CR as &#13;, but a clipboard that sanitizes HTML (the
// async Clipboard API parses and re-serializes it) writes the CR literally and
// the next parse turns it into LF. Compare line endings loosely so such a cut
// still matches its own source cells; the move then writes the cut's own
// cells, not the clipboard's copy of them.
function cutComparableValue(value: CellBuffer["rawValue"] | CellBuffer["formatted"] | undefined): string | undefined {
    // The HTML flavor also writes a tab as four spaces.
    return JSON.stringify(value, (_key, item: unknown) =>
        typeof item === "string" ? item.replace(/\r\n?/g, "\n").replace(/\t/g, "    ") : item);
}

export function cutSourceCells(
    buffer: CopyBuffer,
    destinationSource: string | undefined,
    expectedOperationId?: string,
    expectedCells?: CutSourceIdentity,
    destinationProjectionGeneration?: number,
): readonly CutSourceCell[] | undefined {
    if (destinationSource === undefined || expectedOperationId === undefined
        || expectedCells === undefined || buffer.length === 0) return undefined;
    if (buffer.length !== expectedCells.length
        || buffer.some((row, index) => row.length !== expectedCells[index]?.length)) return undefined;
    const locations: CutSourceCell[] = [];
    const seen = new Set<string>();
    for (const [row_index, row] of buffer.entries()) {
        for (const [column_index, cell] of row.entries()) {
            const metadata = cell.clipboardData;
            if (
                metadata === undefined
                || metadata.action !== "cut"
                || metadata.source !== destinationSource
                || metadata.operationId !== expectedOperationId
                || (metadata.rowIdentity === undefined
                    && metadata.projectionGeneration !== destinationProjectionGeneration)
            ) return undefined;
            const key = `${metadata.gridLocation[0]}:${metadata.gridLocation[1]}`;
            if (seen.has(key)) return undefined;
            const expected = expectedCells[row_index]?.[column_index];
            const expected_metadata = expected?.clipboardData;
            if (expected === undefined || expected_metadata === undefined
                || expected.format !== cell.format
                || cutComparableValue(expected.rawValue) !== cutComparableValue(cell.rawValue)
                || cutComparableValue(expected.formatted) !== cutComparableValue(cell.formatted)
                || expected_metadata.source !== metadata.source
                || cutComparableValue(expected_metadata.formula) !== cutComparableValue(metadata.formula)
                || expected_metadata.location[0] !== metadata.location[0]
                || expected_metadata.location[1] !== metadata.location[1]
                || expected_metadata.gridLocation[0] !== metadata.gridLocation[0]
                || expected_metadata.gridLocation[1] !== metadata.gridLocation[1]
                || expected_metadata.projectionGeneration !== metadata.projectionGeneration
                || JSON.stringify(expected_metadata.rowIdentity)
                    !== JSON.stringify(metadata.rowIdentity)) return undefined;
            seen.add(key);
            locations.push({
                gridLocation: metadata.gridLocation,
                sourceColumn: metadata.location[0],
                rowIdentity: metadata.rowIdentity ?? {
                    kind: "source",
                    sourceRow: metadata.location[1],
                },
            });
        }
    }
    return locations.length === 0 ? undefined : locations;
}

export function cutSourceGridLocations(
    buffer: CopyBuffer,
    destinationSource: string | undefined,
    expectedOperationId?: string,
    expectedCells?: CutSourceIdentity,
    destinationProjectionGeneration?: number,
): readonly (readonly [number, number])[] | undefined {
    return cutSourceCells(
        buffer,
        destinationSource,
        expectedOperationId,
        expectedCells,
        destinationProjectionGeneration,
    )
        ?.map((cell) => cell.gridLocation);
}

export function copyBufferContainsCut(buffer: CopyBuffer): boolean {
    return buffer.some(row => row.some(cell => cell.clipboardData?.action === "cut"));
}

// HTML's own ceilings for spans (WHATWG table model).
const MAX_HTML_COLSPAN = 1_000;
const MAX_HTML_ROWSPAN = 65_534;
// Spans let a few bytes of HTML ask for millions of blank cells. Past this
// many synthesized blanks the HTML flavor is refused and the paste falls back
// to text/plain, which every caller also reads.
const MAX_SPAN_FILL_CELLS = MAX_HISTORY_ACTION_CELLS;

function spanAttribute(cell: Element, name: string, max: number): number {
    const parsed = Number.parseInt(cell.getAttribute(name) ?? "", 10);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.min(parsed, max) : 1;
}

function elementChildren(parent: Element): Element[] {
    // A sibling walk instead of spreading `children` into a call: a section
    // with hundreds of thousands of rows exceeds the engine's argument limit.
    const children: Element[] = [];
    for (let child = parent.firstElementChild; child !== null; child = child.nextElementSibling) {
        children.push(child);
    }
    return children;
}

function childRows(group: Element): Element[] {
    return elementChildren(group).filter(row => row.nodeName === "TR");
}

/**
 * Row groups in the order a browser renders them: the first `thead` on top,
 * the first `tfoot` at the bottom, and every other group (extra `thead` and
 * `tfoot` elements render as bodies) in source order between.
 */
function renderedRowGroups(table: Element): Element[][] {
    let head: Element[] | undefined;
    let foot: Element[] | undefined;
    const middle: Element[][] = [];
    let looseRows: Element[] | undefined;
    for (const child of elementChildren(table)) {
        if (child.nodeName === "TR") {
            // The HTML parser wraps loose rows in a tbody, but keep adjacent
            // loose rows together as one group in case it did not.
            if (looseRows === undefined) {
                looseRows = [];
                middle.push(looseRows);
            }
            looseRows.push(child);
            continue;
        }
        looseRows = undefined;
        if (child.nodeName === "THEAD" && head === undefined) head = childRows(child);
        else if (child.nodeName === "TFOOT" && foot === undefined) foot = childRows(child);
        else if (child.nodeName === "THEAD" || child.nodeName === "TBODY" || child.nodeName === "TFOOT") {
            middle.push(childRows(child));
        }
    }
    const groups: Element[][] = [];
    if (head !== undefined) groups.push(head);
    for (const group of middle) groups.push(group);
    if (foot !== undefined) groups.push(foot);
    return groups;
}

/**
 * A cell's text as it reads: `textContent`, except that each list item starts
 * a new line, as a browser renders it. Whitespace between a list's items is
 * markup indentation and is not rendered.
 */
function visibleCellText(cell: Element, explicitBreaks: ReadonlySet<Node>): string {
    if (cell.querySelector("li") === null) return cell.textContent ?? "";
    let text = "";
    // A list ends its line: text after it starts a new one.
    let breakBeforeText = false;
    const newLine = () => {
        if (text !== "" && !text.endsWith("\n")) text += "\n";
    };
    const walk = (node: Node): void => {
        // A `<br>` is a line break of its own, never source whitespace.
        if (explicitBreaks.has(node)) {
            if (breakBeforeText) newLine();
            breakBeforeText = false;
            text += "\n";
            return;
        }
        if (node.nodeType === Node.TEXT_NODE) {
            const parent = node.parentNode?.nodeName;
            const data = (node as Text).data;
            if (data.trim() === "" && (parent === "OL" || parent === "UL" || breakBeforeText)) return;
            if (breakBeforeText) newLine();
            breakBeforeText = false;
            text += data;
            return;
        }
        if (node.nodeName === "LI") {
            breakBeforeText = false;
            newLine();
        }
        for (let child = node.firstChild; child !== null; child = child.nextSibling) walk(child);
        if (node.nodeName === "OL" || node.nodeName === "UL") breakBeforeText = true;
    };
    walk(cell);
    return text;
}

function decodeCell(el: HTMLTableCellElement): CellBuffer {
    // be careful not to use innerText here as its behavior is not well defined for non DOM attached nodes
    const clone: HTMLTableCellElement = el.cloneNode(true) as HTMLTableCellElement;

    // Apple numbers seems to always wrap the cell in a p tag and a font tag. It also puts both <br> and \n
    // linebreak markers in the code. This is both unneeded and causes issues with the paste code.
    const firstTagIsPara = clone.children.length === 1 && clone.children[0].nodeName === "P";
    const para = firstTagIsPara ? clone.children[0] : null;
    const isAppleNumbers = para?.children.length === 1 && para.children[0].nodeName === "FONT";

    const brs = clone.querySelectorAll("br");
    const explicitBreaks = new Set<Node>();
    for (const br of brs) {
        const lineBreak = clone.ownerDocument.createTextNode("\n");
        explicitBreaks.add(lineBreak);
        br.replaceWith(lineBreak);
    }

    const attributeValue = clone.getAttribute("gdg-raw-value");
    const formatValue = (clone.getAttribute("gdg-format") ?? "string") as any; // fix me at some point
    const clipboardData = decodedClipboardData(clone);
    const copyMark = decodedCopyMark(clone);
    const withClipboardData = {
        ...(clipboardData === undefined ? {} : { clipboardData }),
        ...(copyMark === undefined ? {} : { copyMark }),
    };
    // Glide's own copy marks a link cell `gdg-format="url"` and a list cell's
    // items with `gdg-raw-value`. Ordinary HTML uses links and lists as text,
    // so only those markers make them a URL or a value array.
    if (formatValue === "url" && clone.querySelector("a") !== null) {
        return {
            // raw value is the href
            rawValue: clone.querySelector("a")?.getAttribute("href") ?? "",
            formatted: clone.textContent ?? "",
            format: formatValue,
            ...withClipboardData,
        };
    }
    if (
        clone.querySelector("ol") !== null
        && (formatValue === "string-array" || clone.querySelector("li[gdg-raw-value]") !== null)
    ) {
        const rawValues = [...clone.querySelectorAll("li")];
        return {
            rawValue: rawValues.map(x => x.getAttribute("gdg-raw-value") ?? ""),
            formatted: rawValues.map(x => x.textContent ?? ""),
            format: "string-array",
            ...withClipboardData,
        };
    }
    if (attributeValue !== null) {
        return {
            // getAttribute has already decoded the entities once; decoding
            // again would turn a literal "&amp;" into "&".
            rawValue: attributeValue,
            formatted: clone.textContent ?? "",
            format: formatValue,
            ...withClipboardData,
        };
    }
    let textContent = visibleCellText(clone, explicitBreaks);
    if (isAppleNumbers) {
        // replace any newline not preceded by a newline
        textContent = textContent.replace(/\n(?!\n)/g, "");
    }
    return {
        rawValue: textContent,
        formatted: textContent,
        format: formatValue,
        ...withClipboardData,
    };
}

function coveredCell(): CellBuffer {
    return { rawValue: "", formatted: "", format: "string" };
}

export function decodeHTML(html: string): CopyBuffer | undefined {
    // Fork change: parse into an inert document via DOMParser instead of
    // assigning clipboard HTML to a live element's innerHTML. The parsed
    // document never executes scripts or loads subresources, so hostile
    // clipboard content cannot run in the webview (CodeQL js/xss).
    // We don't want to retain the pasted non-breaking spaces.
    const doc = new DOMParser().parseFromString(html.replace(/&nbsp;/g, " "), "text/html");
    const tableEl = doc.querySelector("table");
    if (tableEl === null) return undefined;
    const result: CellBuffer[][] = [];
    let fillBudget = MAX_SPAN_FILL_CELLS;

    // Cells are placed on the table's slot grid, as a browser lays them out:
    // a spanned cell's value sits at its top-left slot and every slot it
    // covers becomes a blank, so Excel's merged cells (colspan + rowspan)
    // keep later values in their own columns.
    for (const rows of renderedRowGroups(tableEl)) {
        // Spans never cross a row group: rowspan is clamped to the group's
        // remaining rows (rowspan=0 runs to its end), so the row count stays
        // bounded by real <tr> elements.
        const groupEnd = result.length + rows.length;
        // coveredUntil[x] is the first row index no longer covered at column x.
        const coveredUntil: number[] = [];
        for (const tr of rows) {
            const y = result.length;
            const row: CellBuffer[] = [];
            const fill = (): boolean => {
                if (fillBudget <= 0) return false;
                fillBudget--;
                row.push(coveredCell());
                return true;
            };
            for (const el of elementChildren(tr)) {
                if (!(el instanceof HTMLTableCellElement)) continue;
                while ((coveredUntil[row.length] ?? 0) > y) {
                    if (!fill()) return undefined;
                }
                const x = row.length;
                row.push(decodeCell(el));
                const colspan = Math.max(1, spanAttribute(el, "colspan", MAX_HTML_COLSPAN));
                const rowspanAttr = spanAttribute(el, "rowspan", MAX_HTML_ROWSPAN);
                const rowspan = rowspanAttr === 0 ? groupEnd - y : Math.min(rowspanAttr, groupEnd - y);
                for (let dx = 0; dx < colspan; dx++) {
                    if (dx > 0 && !fill()) return undefined;
                    if (rowspan > 1) {
                        coveredUntil[x + dx] = Math.max(coveredUntil[x + dx] ?? 0, y + rowspan);
                    }
                }
            }
            // A rowspan from an earlier row can cover slots past this row's
            // own cells, such as a merged cell in the last column.
            // Expired spans are dropped from the end first, so this scan
            // stays proportional to the cells actually placed.
            while (coveredUntil.length > row.length && (coveredUntil[coveredUntil.length - 1] ?? 0) <= y) {
                coveredUntil.pop();
            }
            while (row.length < coveredUntil.length) {
                if (!fill()) return undefined;
            }
            result.push(row);
        }
    }

    return result;
}
