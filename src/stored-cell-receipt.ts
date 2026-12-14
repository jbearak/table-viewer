/**
 * The overwritten-cell part of a Save's receipt: for each worksheet the Save
 * wrote cells in, each written cell's stored form before and after the write
 * (`stored-cell.ts`). Posted beside `saveResult`'s `receipt`, and checked
 * here on arrival, since a webview takes nothing from the host on trust
 * either.
 */
import { cell_key } from './cell-key';
import { MAX_HISTORY_ACTION_CELLS, MAX_HISTORY_ACTION_ENCODED_BYTES } from './history-limits';
import { is_plain_record } from './plain-record';
import { own_stored_cell, stored_cell_bytes, type StoredCell, type StoredCellWrite } from './stored-cell';
import { sanitized_wire_worksheet_target, worksheet_target_matches, type WorksheetTarget } from './types';

export interface WorksheetStoredCellWrites extends WorksheetTarget {
    readonly cells: readonly StoredCellWrite[];
}

/**
 * Most cells one receipt describes: as many as one history action may hold,
 * so any Save whose edits history could undo is covered.
 */
export const MAX_STORED_CELL_RECEIPT_CELLS = MAX_HISTORY_ACTION_CELLS;
/** Most bytes one receipt may cost, by `stored_cell_bytes`: one action's bound. */
export const MAX_STORED_CELL_RECEIPT_BYTES = MAX_HISTORY_ACTION_ENCODED_BYTES;

/** What Undo says once it reaches a Save whose receipt of the cells it wrote is missing. */
export const STORED_CELLS_OMITTED_BARRIER_MESSAGE =
    "Can't undo past this save: Table Viewer couldn't record how the file stored the cells it wrote.";

/** Whether a receipt of `cells` written cells, costing `bytes`, is within the bounds. */
export function stored_cell_receipt_fits(cells: number, bytes: number): boolean {
    return cells <= MAX_STORED_CELL_RECEIPT_CELLS && bytes <= MAX_STORED_CELL_RECEIPT_BYTES;
}

/** One write's cost against {@link MAX_STORED_CELL_RECEIPT_BYTES}. */
export function stored_cell_write_bytes(write: StoredCellWrite): number {
    return 32 + stored_cell_bytes(write.before) + stored_cell_bytes(write.after);
}

const WRITE_KEYS: ReadonlySet<string> = new Set(['sourceRow', 'sourceColumn', 'before', 'after']);
const WORKSHEET_KEYS: ReadonlySet<string> = new Set(['sheetIndex', 'sheetName', 'worksheetId', 'cells']);
const MAX_RECEIPT_WORKSHEETS = 4096;

function is_coordinate(value: unknown, limit: number): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value < limit;
}

function own_side(value: unknown): StoredCell | null | undefined | false {
    if (value === undefined || value === null) return value;
    return own_stored_cell(value) ?? false;
}

/**
 * An owned, frozen receipt, or undefined when `value` is not one or is past
 * the bounds: the caller then treats the Save as one whose receipt it lacks.
 */
export function own_saved_stored_cells(value: unknown): readonly WorksheetStoredCellWrites[] | undefined {
    if (!Array.isArray(value) || value.length > MAX_RECEIPT_WORKSHEETS) return undefined;
    let cells = 0;
    let bytes = 0;
    const worksheets: WorksheetStoredCellWrites[] = [];
    for (const worksheet of value as unknown[]) {
        if (!is_plain_record(worksheet) || Object.keys(worksheet).some((key) => !WORKSHEET_KEYS.has(key))) {
            return undefined;
        }
        const target = sanitized_wire_worksheet_target(worksheet);
        if (target === undefined || worksheet.sheetIndex === undefined || !Array.isArray(worksheet.cells)) {
            return undefined;
        }
        const writes: StoredCellWrite[] = [];
        for (const write of worksheet.cells as unknown[]) {
            if (++cells > MAX_STORED_CELL_RECEIPT_CELLS) return undefined;
            if (!is_plain_record(write) || Object.keys(write).some((key) => !WRITE_KEYS.has(key))) return undefined;
            if (!is_coordinate(write.sourceRow, 1_048_576) || !is_coordinate(write.sourceColumn, 16_384)) {
                return undefined;
            }
            const before = own_side(write.before);
            const after = own_side(write.after);
            if (before === false || after === false) return undefined;
            const owned: StoredCellWrite = Object.freeze({
                sourceRow: write.sourceRow,
                sourceColumn: write.sourceColumn,
                ...(before === undefined ? {} : { before }),
                ...(after === undefined ? {} : { after }),
            });
            bytes += stored_cell_write_bytes(owned);
            if (bytes > MAX_STORED_CELL_RECEIPT_BYTES) return undefined;
            writes.push(owned);
        }
        worksheets.push(Object.freeze({ ...target, cells: Object.freeze(writes) }));
    }
    return Object.freeze(worksheets);
}

/** The writes a receipt reports for one worksheet, by cell key; undefined when it names none. */
export function stored_cell_writes_for(
    receipt: readonly WorksheetStoredCellWrites[] | undefined,
    target: WorksheetTarget,
): ReadonlyMap<string, StoredCellWrite> | undefined {
    const worksheet = receipt?.find((candidate) => worksheet_target_matches(target, candidate));
    if (worksheet === undefined) return undefined;
    const writes = new Map<string, StoredCellWrite>();
    for (const write of worksheet.cells) writes.set(cell_key(write.sourceRow, write.sourceColumn), write);
    return writes;
}
