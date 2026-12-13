// Saved appended rows (ADR-0003): the snapshot a recorded Append Row leaves
// on disk, its fingerprints, and whether the worksheet tail still holds it.
// Saving a Pending Tail Removal, validating one for the webview, and replaying
// one from history all ask the same question through `saved_row_unchanged`, so
// the rule for what counts as "unchanged" lives here once.
import { createHash } from 'crypto';
import { get_raw_cell_text } from './cell-display';
import { projected_row_for_source, type DataSource } from './data-source/interface';
import type {
    PendingAppendedRow,
    PendingRowCell,
    PendingRowFormat,
    SavedAppendedRowSnapshot,
} from './pending-changes';
import { display_date_to_serial, number_format_is_date, type DateMode } from './spreadsheet-format';
import {
    classify_xlsx_cell_value,
    is_text_number_format,
    iso_to_serial,
    xlsx_number_read_back,
} from './xlsx-cell-value';
import { xlsx_saved_append_row_reader } from './xlsx-package';
import { ROW_DIGEST_PREFIX } from './xlsx-row-digest';

function content_digest(bytes: Uint8Array): string {
    return createHash('sha256').update(bytes).digest('hex');
}

function canonical_saved_row_physical_cells(
    cells: Readonly<Record<string, PendingRowCell>>,
) {
    return Object.entries(cells)
        .map(([column, cell]) => [Number(column), cell] as const)
        .filter(([, cell]) => cell.value !== '' || cell.valueRuns !== undefined || cell.link != null)
        .sort(([left], [right]) => left - right)
        .map(([column, cell]) => [column, {
            value: cell.value,
            ...(cell.valueRuns === undefined ? {} : { valueRuns: cell.valueRuns }),
            ...(cell.link == null ? {} : { link: cell.link }),
        }] as const);
}

function canonical_saved_row_format(
    format: PendingRowFormat,
    include_viewer_height = true,
): unknown {
    if (format.kind === 'none') return format;
    return {
        kind: format.kind,
        templateSourceRow: format.templateSourceRow,
        styleFingerprint: format.styleFingerprint,
        cellStyleIndexes: format.cellStyleIndexes,
        ...(format.cellStyleFingerprints === undefined ? {} : {
            cellStyleFingerprints: format.cellStyleFingerprints,
        }),
        ...(format.cellNumberFormats === undefined ? {} : {
            cellNumberFormats: format.cellNumberFormats,
        }),
        ...(format.cellFontStyles === undefined ? {} : {
            cellFontStyles: format.cellFontStyles,
        }),
        ...(format.rowStyleIndex === undefined ? {} : {
            rowStyleIndex: format.rowStyleIndex,
        }),
        ...(format.rowNumberFormat === undefined ? {} : {
            rowNumberFormat: format.rowNumberFormat,
        }),
        ...(format.rowFontStyle === undefined ? {} : {
            rowFontStyle: format.rowFontStyle,
        }),
        ...(format.thickTop === undefined ? {} : { thickTop: true }),
        ...(format.thickBottom === undefined ? {} : { thickBottom: true }),
        ...(format.phonetic === undefined ? {} : { phonetic: true }),
        ...(format.nativeRowHeight === undefined ? {} : {
            nativeRowHeight: format.nativeRowHeight,
        }),
        ...(!include_viewer_height || format.viewerRowHeight === undefined ? {} : {
            viewerRowHeight: format.viewerRowHeight,
        }),
    };
}

function row_dependencies({ cells, format, valueKinds }: SavedRowEntry['savedRow']): string {
    // On a link-only cell the text comes from the first applicable link.
    // Its label can change even when the destination and stored labels agree.
    const links = canonical_saved_row_physical_cells(cells).flatMap(([column, cell], index) =>
        cell.link == null ? [] : [[column, cell.link, valueKinds?.[index] === 'x' ? cell.value : null]]);
    const effective = format.kind === 'xlsx' && !format.rowStyleIndex
        ? { ...format, cellStyleIndexes: format.cellStyleIndexes.map((style) => style === 0 ? null : style) }
        : format;
    return JSON.stringify([links, canonical_saved_row_format(effective, false)]);
}

function saved_row_physical_fingerprint(
    row: Pick<SavedAppendedRowSnapshot, 'cells' | 'format'>,
): string {
    return content_digest(new TextEncoder().encode(JSON.stringify({
        cells: canonical_saved_row_physical_cells(row.cells),
        format: canonical_saved_row_format(row.format, false),
    })));
}

export function saved_row_snapshot_fingerprint(
    row: SavedAppendedRowSnapshot,
): string {
    const cells = Object.entries(row.cells)
        .map(([column, cell]) => [Number(column), cell] as const)
        .sort(([left], [right]) => left - right);
    const highlights = Object.entries(row.highlights ?? {})
        .map(([column, color]) => [Number(column), color] as const)
        .sort(([left], [right]) => left - right);
    return content_digest(new TextEncoder().encode(JSON.stringify({
        cells,
        format: canonical_saved_row_format(row.format),
        ...(row.valueKinds === undefined ? {} : { valueKinds: row.valueKinds }),
        ...(row.rowXmlDigest === undefined ? {} : { rowXmlDigest: row.rowXmlDigest }),
        ...(row.viewerRowHeight === undefined ? {} : {
            viewerRowHeight: row.viewerRowHeight,
        }),
        ...(highlights.length === 0 ? {} : { highlights }),
    })));
}

export function saved_pending_row_fingerprint(
    row: PendingAppendedRow,
    format: PendingRowFormat,
): string {
    return saved_row_snapshot_fingerprint({
        cells: row.cells,
        format,
        ...(row.viewerRowHeight === undefined ? {} : {
            viewerRowHeight: row.viewerRowHeight,
        }),
        ...(row.highlights === undefined ? {} : { highlights: row.highlights }),
    });
}

export function persisted_saved_row_snapshot(
    row: Pick<
        PendingAppendedRow,
        'cells' | 'viewerRowHeight' | 'highlights'
    >,
    format: PendingRowFormat,
    physical_cells: Readonly<Record<string, PendingRowCell>>,
    value_kinds?: string,
    row_xml_digest?: string | null,
): SavedAppendedRowSnapshot {
    const cells: Record<string, PendingRowCell> = {};
    const columns = new Set([
        ...Object.keys(row.cells),
        ...Object.keys(physical_cells),
    ]);
    for (const column of columns) {
        const physical = physical_cells[column] ?? { value: '' };
        const metadata = row.cells[column];
        cells[column] = Object.freeze({
            value: physical.value,
            ...(physical.valueRuns === undefined ? {} : { valueRuns: physical.valueRuns }),
            ...(physical.link === undefined ? {} : { link: physical.link }),
            ...(metadata?.valueEditOrder === undefined ? {} : {
                valueEditOrder: metadata.valueEditOrder,
            }),
            ...(metadata?.formulaReferenceBases === undefined ? {} : {
                formulaReferenceBases: metadata.formulaReferenceBases,
            }),
            ...(metadata?.movedFrom === undefined ? {} : { movedFrom: metadata.movedFrom }),
        });
    }
    const viewer_row_height = row.viewerRowHeight
        ?? (format.kind === 'xlsx' ? format.viewerRowHeight : undefined);
    return Object.freeze({
        cells: Object.freeze(cells),
        format,
        ...(value_kinds === undefined ? {} : { valueKinds: value_kinds }),
        ...(row_xml_digest === undefined ? {} : { rowXmlDigest: row_xml_digest }),
        ...(viewer_row_height === undefined ? {} : {
            viewerRowHeight: viewer_row_height,
        }),
        ...(row.highlights === undefined ? {} : { highlights: row.highlights }),
    });
}

export function source_row_cells_for_fingerprint(
    src: DataSource,
    sheet_index: number,
    source_row: number,
): Readonly<Record<string, PendingRowCell>> {
    const projected_row = projected_row_for_source(src, sheet_index, source_row);
    const row = projected_row === undefined
        ? (() => {
            const column_count = src.meta().sheets[sheet_index]?.columnCount ?? 0;
            if (!src.read_canonical_columns || column_count === 0) return undefined;
            return src.read_canonical_columns(
                sheet_index,
                source_row,
                1,
                Array.from({ length: column_count }, (_, column) => column),
            ).rows[0];
        })()
        : (() => {
            const window = src.read_rows(sheet_index, projected_row, 1);
            return window.startRow === projected_row && window.rows.length === 1
                ? window.rows[0]
                : undefined;
        })();
    if (row === undefined) {
        throw new Error('A saved appended row is no longer available.');
    }
    const cells: Record<string, PendingRowCell> = {};
    for (const [column, cell] of row.entries()) {
        if (cell === null) continue;
        const value = cell.formula ?? get_raw_cell_text(cell.raw);
        if (value === '' && cell.richText === undefined && cell.hyperlink == null) continue;
        cells[column] = {
            value,
            ...(cell.richText === undefined ? {} : { valueRuns: cell.richText }),
            ...(cell.hyperlink == null ? {} : { link: cell.hyperlink }),
        };
    }
    return cells;
}

/**
 * {@link SavedAppendedRowSnapshot.valueKinds} for `cells` (as
 * {@link source_row_cells_for_fingerprint} reads them) from the kinds stored
 * in the package's row: a formula is a formula whatever the reader renders of
 * it, and an ISO date cell is not a number under a date format. `x` marks a
 * cell with no stored `<c>` (a link on an empty cell).
 */
function stored_value_kinds(
    cells: Readonly<Record<string, PendingRowCell>>,
    stored: ReadonlyMap<number, string>,
): string {
    return Object.keys(cells).map((column) => stored.get(Number(column)) ?? 'x').join('');
}

/**
 * {@link physical_row_format_reader}, plus each row's
 * {@link SavedAppendedRowSnapshot.valueKinds} from the same read of the
 * package, for a save receipt. XLSX only.
 */
export function physical_row_receipt_reader(
    source: DataSource,
    sheet_index: number,
    source_rows: readonly number[],
    xlsx_bytes: Uint8Array,
): {
    readonly format_at: (index: number) => PendingRowFormat;
    readonly digest_at: (index: number) => string | null;
    readonly value_kinds_at: (index: number, cells: Readonly<Record<string, PendingRowCell>>) => string;
} {
    const reader = physical_row_reader(source, sheet_index, source_rows, xlsx_bytes);
    return {
        format_at: reader.format_at,
        digest_at: reader.digest_at,
        value_kinds_at: (index, cells) => stored_value_kinds(cells, reader.kinds_at(index)),
    };
}

/**
 * The format a worksheet row has on disk now: captured from the workbook
 * package for XLSX (`xlsx_bytes`), and `{ kind: 'none' }` for formats without
 * row presentation (CSV/TSV), which pass no bytes.
 */
export function physical_row_format(
    source: DataSource,
    sheet_index: number,
    source_row: number,
    xlsx_bytes: Uint8Array | undefined,
): PendingRowFormat {
    return physical_row_format_reader(source, sheet_index, [source_row], xlsx_bytes)(0);
}

/**
 * {@link physical_row_format} for several rows of one worksheet, reading the
 * package once. A save or Undo can cover every row of a large paste. Each
 * row's own checks run when that row is read, in the caller's order.
 */
export function physical_row_format_reader(
    source: DataSource,
    sheet_index: number,
    source_rows: readonly number[],
    xlsx_bytes: Uint8Array | undefined,
): (index: number) => PendingRowFormat {
    return physical_row_reader(source, sheet_index, source_rows, xlsx_bytes).format_at;
}

const NO_NOTE_ROWS: ReadonlySet<number> = new Set();
const NO_KINDS: ReadonlyMap<number, string> = new Map();

/**
 * {@link physical_row_format_reader}, plus the worksheet rows that carry a
 * note (none for CSV/TSV), from the same read of the package.
 */
function physical_row_reader(
    source: DataSource,
    sheet_index: number,
    source_rows: readonly number[],
    xlsx_bytes: Uint8Array | undefined,
): {
    readonly format_at: (index: number) => PendingRowFormat;
    readonly note_rows: () => ReadonlySet<number>;
    readonly digest_at: (index: number) => string | null;
    readonly first_form_digest_at: (index: number) => string | null | 'unverifiable';
    readonly range_linked_at: (index: number) => boolean;
    readonly kinds_at: (index: number) => ReadonlyMap<number, string>;
} {
    if (xlsx_bytes === undefined) {
        return {
            format_at: () => ({ kind: 'none' }),
            note_rows: () => NO_NOTE_ROWS,
            kinds_at: () => NO_KINDS,
            digest_at: () => null,
            first_form_digest_at: () => null,
            range_linked_at: () => false,
        };
    }
    const sheet = source.meta().sheets[sheet_index];
    if (!sheet) throw new Error('A saved appended row lost its worksheet.');
    const header_source_row = sheet.excelFirstRowHeader?.active === true
        ? sheet.excelFirstRowHeader.sourceRow
        : undefined;
    return xlsx_saved_append_row_reader(
        xlsx_bytes,
        sheet_index,
        source_rows.map((source_row) => ({
            source_row_count: source_row + 1,
            column_count: sheet.columnCount,
            ...(header_source_row === undefined ? {} : { header_source_row }),
        })),
    );
}

/**
 * Whether the worksheet row at `sourceRow` still holds exactly the cells and
 * physical format that were saved there, and no note. In a workbook a cell's
 * kind counts too: a number stored again as text is a change. Viewer-only
 * state (row height, highlights) is not compared. `source` and `xlsx_bytes`
 * must describe the same verified file; CSV/TSV pass no bytes. Throws when the
 * row cannot be read at all.
 */
export function saved_row_unchanged(
    source: DataSource,
    sheet_index: number,
    saved: SavedRowEntry,
    xlsx_bytes: Uint8Array | undefined,
): boolean {
    return first_changed_saved_row(source, sheet_index, [saved], xlsx_bytes) === -1;
}

type SavedRowEntry = {
    readonly sourceRow: number;
    readonly savedRow: Pick<SavedAppendedRowSnapshot, 'cells' | 'format' | 'valueKinds' | 'rowXmlDigest'>;
};

/**
 * {@link saved_row_unchanged} for every row of `saved`, reading the package
 * once: the index of the first row that changed, or -1 when none did.
 */
export function first_changed_saved_row(
    source: DataSource,
    sheet_index: number,
    saved: readonly SavedRowEntry[],
    xlsx_bytes: Uint8Array | undefined,
): number {
    return first_unremovable_saved_row(source, sheet_index, saved, xlsx_bytes)?.index ?? -1;
}

/**
 * The first row of `saved` that may not be removed, and why: it `changed`, or
 * it was saved by an older version whose receipt can't show what its cells
 * are (`olderReceipt`). Undefined when every row is unchanged.
 */
export function first_unremovable_saved_row(
    source: DataSource,
    sheet_index: number,
    saved: readonly SavedRowEntry[],
    xlsx_bytes: Uint8Array | undefined,
): { readonly index: number; readonly reason: 'changed' | 'olderReceipt' } | undefined {
    if (saved.length === 0) return undefined;
    // Format first, as every caller did before this was shared: when both
    // reads fail, the package error is the one reported.
    const { format_at, note_rows, kinds_at, digest_at, first_form_digest_at, range_linked_at } = physical_row_reader(
        source,
        sheet_index,
        saved.map((entry) => entry.sourceRow),
        xlsx_bytes,
    );
    for (const [index, entry] of saved.entries()) {
        const format = format_at(index);
        // A note another program attached to the row is not part of what was
        // saved there. Removing the row would leave the note behind, and the
        // next row written at that position would wear it.
        if (note_rows().has(entry.sourceRow)) return { index, reason: 'changed' };
        const cells = source_row_cells_for_fingerprint(source, sheet_index, entry.sourceRow);
        const digest = entry.savedRow.rowXmlDigest;
        // The writer never spells a one-cell link as a range (`B4:B4`), so
        // one on a row that is otherwise as saved was there before the row
        // was appended: versions that didn't count it as holding its row
        // appended onto it. Removing the row would delete the link with it.
        const carries_range_spelled_link = () => range_linked_at(index);
        if (xlsx_bytes !== undefined && digest !== undefined) {
            // The XML owns values, types and runs. Projecting these again can
            // lose e.g. text under a different SpreadsheetML prefix. Links
            // and the definitions behind style indexes live outside the row.
            if (digest === null) return { index, reason: 'changed' };
            if (digest.startsWith(ROW_DIGEST_PREFIX)) {
                if (digest !== digest_at(index)) return { index, reason: 'changed' };
                if (carries_range_spelled_link()) return { index, reason: 'olderReceipt' };
            } else {
                // Recorded by the first form, which compares the row as it did.
                const first_form = first_form_digest_at(index);
                if (first_form === 'unverifiable') return { index, reason: 'olderReceipt' };
                if (digest !== first_form) return { index, reason: 'changed' };
            }
            const valueKinds = stored_value_kinds(cells, kinds_at(index));
            if (row_dependencies({ cells, format, valueKinds }) !== row_dependencies(entry.savedRow)) {
                return { index, reason: 'changed' };
            }
            continue;
        }
        // Versions that recorded no digest read such a link as nothing, so
        // compare the row as they read it.
        const as_recorded = xlsx_bytes !== undefined && carries_range_spelled_link()
            ? without_range_spelled_links(cells, source, sheet_index, entry.sourceRow, kinds_at(index))
            : cells;
        if (saved_row_physical_fingerprint({
            cells: as_recorded,
            format,
        }) !== saved_row_physical_fingerprint(entry.savedRow)) return { index, reason: 'changed' };
        if (xlsx_bytes === undefined) continue;
        if (carries_range_spelled_link()) return { index, reason: 'olderReceipt' };
        const stored = kinds_at(index);
        // A stored cell the row doesn't show, such as a What-If data table
        // with no cached result, holds something the receipt never saw.
        for (const column of stored.keys()) {
            if (cells[column] === undefined) return { index, reason: 'changed' };
        }
        const kinds = entry.savedRow.valueKinds ?? older_receipt_value_kinds(entry.savedRow, cells);
        if (kinds === undefined) return { index, reason: 'olderReceipt' };
        if (kinds !== stored_value_kinds(cells, stored)) return { index, reason: 'changed' };
    }
    return undefined;
}

/**
 * A row's cells without what its one-cell links spelled as ranges (`B4:B4`)
 * supply: the link, and on a cell with no stored value, the link's display
 * text. Versions before the reader showed those read the row this way.
 */
function without_range_spelled_links(
    cells: Readonly<Record<string, PendingRowCell>>,
    source: DataSource,
    sheet_index: number,
    source_row: number,
    stored: ReadonlyMap<number, string>,
): Readonly<Record<string, PendingRowCell>> {
    const out: Record<string, PendingRowCell> = { ...cells };
    for (const range of source.meta().sheets[sheet_index]?.hyperlinkRanges ?? []) {
        if (range.firstRow !== source_row || range.lastRow !== source_row) continue;
        if (range.firstColumn !== range.lastColumn) continue;
        const column = range.firstColumn;
        const cell = out[column];
        if (cell === undefined) continue;
        const { link: _link, ...rest } = cell;
        if (!stored.has(column) || (rest.value === '' && rest.valueRuns === undefined)) delete out[column];
        else out[column] = rest;
    }
    return out;
}

/**
 * For a receipt recorded before value kinds were, the kinds its values were
 * saved as, where every version of the writer agrees: text that reads as
 * nothing else, and a number in a General cell. Undefined for any other
 * value, which only the version or the gesture that wrote it could tell: a
 * number-, date-, boolean- or formula-like text (a pasted literal `=1+1` is
 * text), anything under a date or Text format, a moved cell (it keeps the
 * kind it had where it came from), or a link.
 */
function older_receipt_value_kinds(
    saved: Pick<SavedAppendedRowSnapshot, 'cells' | 'format'>,
    cells: Readonly<Record<string, PendingRowCell>>,
): string | undefined {
    const number_formats = saved.format.kind === 'xlsx' ? saved.format.cellNumberFormats : undefined;
    let kinds = '';
    for (const column of Object.keys(cells)) {
        const cell = saved.cells[column];
        if (cell === undefined || cell.movedFrom !== undefined || cell.link != null) return undefined;
        // Read back, runs come only from a string cell.
        if (cell.valueRuns !== undefined) {
            kinds += 't';
            continue;
        }
        const number_format = number_formats?.[Number(column)];
        if (number_format === undefined) return undefined;
        const text = cell.value.trim();
        const general = number_format === null || number_format.code.toLowerCase() === 'general';
        if (general && xlsx_number_read_back(text) !== undefined && fits_every_writer(text)) {
            kinds += 'n';
            continue;
        }
        const datemode: DateMode = number_format?.date1904 ? 1 : 0;
        // The writer's own classification of the whole value, as each version
        // ran it: Text format was ignored before 2026-12-10, and dates typed as
        // the column shows them were text before 2026-11-14.
        const context = {
            datemode,
            is_text_format: number_format !== null && is_text_number_format(number_format.code),
            is_date_style: (serial: number) => number_format !== null && number_format_is_date(number_format, serial),
        };
        const today = number_format === null ? context : {
            ...context,
            display_date_serial: (value: string) => display_date_to_serial(value, number_format.code, datemode),
        };
        const classified_as_other = [
            today,
            { ...today, is_text_format: false },
            { ...context, is_text_format: false },
        ].some((variant) => classify_xlsx_cell_value(cell.value, variant).kind !== 'string');
        const reads_as_other = text === ''
            || text.startsWith('=')
            || /^(true|false)$/iu.test(text)
            || classified_as_other
            || !Number.isNaN(Number(text))
            || iso_to_serial(text, datemode) !== null
            || (number_format !== null
                && display_date_to_serial(text, number_format.code, datemode) !== null);
        if (reads_as_other) return undefined;
        kinds += 't';
    }
    return kinds;
}

/**
 * Whether every version wrote this number text as a number: before
 * 2026-11-14 the writer counted trailing zeros among its 15 digits.
 */
function fits_every_writer(text: string): boolean {
    return text.replace(/[eE][+-]?\d+$/u, '').replace(/[^0-9]/gu, '').replace(/^0+/u, '').length <= 15;
}
