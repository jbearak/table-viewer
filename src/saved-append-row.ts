// Saved appended rows (ADR-0003): the snapshot a recorded Append Row leaves
// on disk, its fingerprints, and whether the worksheet tail still holds it.
// Saving a Pending Tail Removal, validating one for the webview, and replaying
// one from history all ask the same question through `saved_row_unchanged`, so
// the rule for what counts as "unchanged" lives here once.
import { createHash } from 'crypto';
import { get_raw_cell_text } from './cell-display';
import {
    projected_row_for_source,
    type DataSource,
    type RenderedCell,
} from './data-source/interface';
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
    xlsx_edit_writes_formula,
    xlsx_number_read_back,
} from './xlsx-cell-value';
import { xlsx_saved_append_row_reader } from './xlsx-package';

function content_digest(bytes: Uint8Array): string {
    return createHash('sha256').update(bytes).digest('hex');
}

function canonical_saved_row_physical_cells(
    cells: Readonly<Record<string, PendingRowCell>>,
): readonly unknown[] {
    return Object.entries(cells)
        .map(([column, cell]) => [Number(column), cell] as const)
        .filter(([, cell]) => cell.value !== '' || cell.valueRuns !== undefined || cell.link != null)
        .sort(([left], [right]) => left - right)
        .map(([column, cell]) => [column, {
            value: cell.value,
            ...(cell.valueRuns === undefined ? {} : { valueRuns: cell.valueRuns }),
            ...(cell.link == null ? {} : { link: cell.link }),
        }]);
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
        ...(viewer_row_height === undefined ? {} : {
            viewerRowHeight: viewer_row_height,
        }),
        ...(row.highlights === undefined ? {} : { highlights: row.highlights }),
    });
}

/**
 * What a stored cell is, as one letter of
 * {@link SavedAppendedRowSnapshot.valueKinds}: text (shared, inline or rich),
 * number, boolean, date, error, or formula. A formula is a formula whatever
 * its cached result: the viewer's own later saves and Excel's recalculation
 * rewrite or drop caches, and neither changes what the cell is.
 */
function value_kind(cell: RenderedCell): string {
    if (cell.formula !== undefined) return 'f';
    switch (cell.rawType) {
        case 'number': return 'n';
        case 'boolean': return 'b';
        case 'date': return 'd';
        case 'error': return 'e';
        case 'string':
        case 'empty': return 't';
    }
    return typeof cell.raw === 'number' ? 'n' : typeof cell.raw === 'boolean' ? 'b' : 't';
}

/** A worksheet row as a saved-row receipt records and compares it. */
export interface SavedRowCells {
    readonly cells: Readonly<Record<string, PendingRowCell>>;
    /** One {@link value_kind} letter per entry of `cells`, in column order. */
    readonly valueKinds: string;
}

export function source_row_cells_for_fingerprint(
    src: DataSource,
    sheet_index: number,
    source_row: number,
): SavedRowCells {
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
    let value_kinds = '';
    for (const [column, cell] of row.entries()) {
        if (cell === null) continue;
        const value = cell.formula ?? get_raw_cell_text(cell.raw);
        if (value === '' && cell.richText === undefined && cell.hyperlink == null) continue;
        cells[column] = {
            value,
            ...(cell.richText === undefined ? {} : { valueRuns: cell.richText }),
            ...(cell.hyperlink == null ? {} : { link: cell.hyperlink }),
        };
        value_kinds += value_kind(cell);
    }
    return { cells, valueKinds: value_kinds };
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
} {
    if (xlsx_bytes === undefined) {
        return { format_at: () => ({ kind: 'none' }), note_rows: () => NO_NOTE_ROWS };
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
    saved: {
        readonly sourceRow: number;
        readonly savedRow: Pick<SavedAppendedRowSnapshot, 'cells' | 'format' | 'valueKinds'>;
    },
    xlsx_bytes: Uint8Array | undefined,
): boolean {
    return first_changed_saved_row(source, sheet_index, [saved], xlsx_bytes) === -1;
}

type SavedRowEntry = {
    readonly sourceRow: number;
    readonly savedRow: Pick<SavedAppendedRowSnapshot, 'cells' | 'format' | 'valueKinds'>;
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
    const { format_at, note_rows } = physical_row_reader(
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
        const physical = source_row_cells_for_fingerprint(source, sheet_index, entry.sourceRow);
        if (saved_row_physical_fingerprint({
            cells: physical.cells,
            format,
        }) !== saved_row_physical_fingerprint(entry.savedRow)) return { index, reason: 'changed' };
        if (xlsx_bytes === undefined) continue;
        const kinds = entry.savedRow.valueKinds ?? implied_value_kinds(entry.savedRow, physical);
        if (kinds === undefined) return { index, reason: 'olderReceipt' };
        if (typeof kinds === 'string' ? kinds !== physical.valueKinds : !kinds.every(
            (accepted, cell) => accepted.includes(physical.valueKinds[cell]!),
        )) return { index, reason: 'changed' };
    }
    return undefined;
}

/**
 * For a receipt recorded before value kinds were: the kinds Save wrote each
 * saved value as, by the writer's own classification under the cell's
 * recorded number format. Each entry lists the letters the cell may read back
 * as (a number under a date format reads back as a date). Undefined when that
 * can't be known:
 * - the receipt lacks the cell's number format (never so for a receipt whose
 *   format still matched the row's);
 * - the cell was moved from another one, and kept the kind it had there;
 * - the versions that could have saved it wrote the value differently. Text
 *   in a Text-formatted column was written as a number before 2026-12-10, a
 *   date typed as the column shows dates as text before 2026-11-14, and a
 *   number with more than 15 digits counting trailing zeros as text before
 *   2026-11-14.
 * The values themselves already matched.
 */
function implied_value_kinds(
    saved: Pick<SavedAppendedRowSnapshot, 'cells' | 'format'>,
    physical: SavedRowCells,
): readonly string[] | undefined {
    const number_formats = saved.format.kind === 'xlsx' ? saved.format.cellNumberFormats : undefined;
    const kinds: string[] = [];
    for (const column of Object.keys(physical.cells)) {
        const cell = saved.cells[column];
        if (cell === undefined || cell.movedFrom !== undefined) return undefined;
        if (cell.valueRuns !== undefined) {
            kinds.push('t');
            continue;
        }
        if (xlsx_edit_writes_formula(cell.value, undefined)) {
            kinds.push('f');
            continue;
        }
        const number_format = number_formats?.[Number(column)];
        if (number_format === undefined) return undefined;
        const datemode: DateMode = number_format?.date1904 ? 1 : 0;
        const current = {
            datemode,
            is_text_format: is_text_number_format(number_format?.code),
            is_date_style: (serial: number) => number_format !== null
                && number_format_is_date(number_format, serial),
            ...(number_format === null ? {} : {
                display_date_serial: (text: string) => display_date_to_serial(text, number_format.code, datemode),
            }),
        };
        const { display_date_serial: _, ...before_display_dates } = current;
        const written = new Set([
            current,
            { ...current, is_text_format: false },
            { ...before_display_dates, is_text_format: false },
        ].map((context) => {
            const classified = classify_xlsx_cell_value(cell.value, context);
            switch (classified.kind) {
                case 'number': return 'nd';
                case 'boolean': return 'b';
                case 'iso-date': return 'd';
                default: return 't';
            }
        }));
        const long_number = xlsx_number_read_back(cell.value) !== undefined
            && cell.value.replace(/[eE][+-]?\d+$/u, '').replace(/[^0-9]/gu, '').replace(/^0+/u, '').length > 15;
        if (written.size !== 1 || long_number) return undefined;
        kinds.push([...written][0]!);
    }
    return kinds;
}
