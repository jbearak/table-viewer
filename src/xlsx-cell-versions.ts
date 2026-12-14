import {
    MAX_VERSION_STORAGE_BYTES, pack_versions, pending_version_ids, read_versions,
    cell_version_fields, matches_cell_version, version_id, version_record, type VersionRecord,
} from './cell-version-pages';
import { parse_cell_key } from './cell-key';
import {
    is_cell_version, stored_cell_bytes,
    type CellVersion, type StoredCell,
} from './stored-cell';
import {
    stored_cell_receipt_fits, stored_cell_write_bytes, type WorksheetStoredCellKeys,
    type WorksheetStoredCellWrites,
} from './stored-cell-receipt';
import type { StoredCellWrite } from './stored-cell';
import type { CsvDirtyEntry, CsvSaveWorksheetOperation, PerFileState, StoredPerFileState, WorksheetPendingEdits, WorksheetTarget } from './types';
import { xlsx_stored_cells, xlsx_version_styles } from './xlsx-package';

// A host-only sentinel, converted to the writer's explicit delete operation
// before crossing to the worker. A styled blank is always a real StoredCell.
export const ABSENT_CELL: StoredCell = Object.freeze({});

/** A cut invalidates its own coordinates. Other ordinary cells still have a before and after. */
export function version_keys(
    worksheet: CsvSaveWorksheetOperation, requested: ReadonlySet<string> | undefined,
): WorksheetStoredCellKeys {
    const moved = new Set<string>();
    const keys: string[] = [];
    for (const key in worksheet.dirtyEdits) {
        const move = worksheet.dirtyEdits[key]!.movedFrom;
        if (move === undefined) continue;
        moved.add(key);
        moved.add(`${move.row}:${move.col}`);
        for (const prior of move.previous ?? []) {
            moved.add(`${prior.sourceRow}:${prior.sourceCol}`);
            moved.add(`${prior.destinationRow}:${prior.destinationCol}`);
        }
    }
    for (const key in worksheet.dirtyEdits) {
        const entry = worksheet.dirtyEdits[key]!;
        if (moved.has(key) || (requested !== undefined && !requested.has(key) && !entry.storedValue)) continue;
        if (entry.link !== undefined || Object.hasOwn(worksheet.edits, key)) keys.push(key);
    }
    return { sheetIndex: worksheet.sheetIndex, keys };
}

/**
 * Read the two actual revisions where the writer ran. A move may already
 * have changed the XML seen by onCellWritten and a hyperlink can create a
 * new cell after that callback. Both sides are bounded together before the
 * worker posts its reply. The controller counts omitted cells by key.
 */
export function capture_written_cells(
    before: Uint8Array, after: Uint8Array, sheets: readonly WorksheetStoredCellKeys[],
    report: (index: number, cells: readonly StoredCellWrite[]) => void,
): void {
    let count = 0;
    let bytes = 0;
    for (const { sheetIndex, keys } of sheets) {
        if (!keys.length) continue;
        const coordinates = keys.map((key) => {
            const { sourceRow, sourceColumn } = parse_cell_key(key)!;
            return [sourceRow, sourceColumn] as const;
        });
        const cells: StoredCellWrite[] = [];
        try {
            const input = xlsx_stored_cells(before, sheetIndex, coordinates);
            const output = xlsx_stored_cells(after, sheetIndex, coordinates);
            for (let i = 0; i < keys.length; i++) {
                const [sourceRow, sourceColumn] = coordinates[i]!;
                const key = keys[i]!;
                const write = { sourceRow, sourceColumn, before: input.get(key), after: output.get(key) };
                const cost = stored_cell_write_bytes(write);
                if (!stored_cell_receipt_fits(count + 1, bytes + cost)) continue;
                count++;
                bytes += cost;
                cells.push(write);
            }
        } catch {
            // Optional history must never prevent saving the workbook.
        }
        report(sheetIndex, cells);
    }
}

/**
 * One controller's immutable cell versions. The content is stored once, as
 * encoded data, and only materialized for the write. An address or the text
 * in a grid cannot resolve a handle. A document holds the versions that its
 * history, clipboard and pending changes can still name.
 */
export class XlsxCellVersions {
    private readonly records = new Map<string, VersionRecord>();
    private readonly styles = new WeakMap<Uint8Array, ReturnType<typeof xlsx_version_styles>>();
    private bytes = 0;
    private installed: readonly string[] = [];

    get size(): number { return this.records.size; }

    private style(raw: Uint8Array, cell: StoredCell) {
        let read = this.styles.get(raw);
        if (read === undefined) this.styles.set(raw, read = xlsx_version_styles(raw));
        return read(cell);
    }

    constructor(private readonly capacity = MAX_VERSION_STORAGE_BYTES) {}

    private add(id: string, record: VersionRecord): void {
        if (this.records.has(id)) return;
        if (this.bytes + record.cost > this.capacity) throw new RangeError('Cell versions exceed the history budget.');
        this.records.set(id, record);
        this.bytes += record.cost;
    }

    pin(raw: Uint8Array, cell: StoredCell | null): CellVersion {
        const style = cell === null ? undefined : this.style(raw, cell);
        const record = version_record(cell, style?.dependency ?? '');
        const version = version_id(record);
        this.add(version, record);
        return Object.freeze({
            version,
            ...cell_version_fields(cell, record.dependency),
            ...(style === undefined || Object.keys(style.format).length === 0 ? {} : { format: style.format }),
        });
    }

    /** Read exactly the requested addresses, including confirmed absent cells. */
    capture(raw: Uint8Array, sheet: number, keys: Iterable<string>, purpose: 'history' | 'copy' = 'history'): Map<string, CellVersion> {
        const coordinates: [number, number][] = [];
        for (const key of keys) {
            const position = parse_cell_key(key);
            if (position !== undefined) coordinates.push([position.sourceRow, position.sourceColumn]);
        }
        const versions = new Map<string, CellVersion>();
        if (coordinates.length === 0) return versions;
        let bytes = 0;
        for (const [key, cell] of xlsx_stored_cells(raw, sheet, coordinates)) {
            if (cell === undefined) continue;
            // Formula translation and cell metadata are coordinate-dependent.
            if (purpose === 'copy' && (cell?.f !== undefined || cell?.cm !== undefined
                || cell?.vm !== undefined || cell?.ph !== undefined)) continue;
            try {
                const ref = this.pin(raw, cell);
                const cost = stored_cell_bytes(ref);
                if (purpose === 'copy' && !stored_cell_receipt_fits(versions.size + 1, bytes + cost)) continue;
                versions.set(key, ref);
                bytes += cost;
            } catch (error) {
                if (purpose !== 'copy' || !(error instanceof RangeError)) throw error;
                // Paste reports each value whose stored version didn't fit.
            }
        }
        return versions;
    }

    get(ref: CellVersion): StoredCell | null | undefined {
        const record = this.records.get(ref.version);
        if (!record) return undefined;
        const cell = JSON.parse(record.encoded) as StoredCell | null;
        return matches_cell_version(ref, record, cell) ? cell : undefined;
    }

    matches_dependencies(ref: CellVersion, raw: Uint8Array): boolean {
        const cell = this.get(ref);
        return cell === null || (cell !== undefined && this.style(raw, cell).dependency === this.records.get(ref.version)?.dependency);
    }

    /**
     * Only the write plan sees materialized cells. The operation identity, its
     * echo, the replay CAS and the draft all keep the same references.
     */
    resolve(worksheet: CsvSaveWorksheetOperation): CsvSaveWorksheetOperation {
        let dirty: Record<string, CsvDirtyEntry> | undefined;
        for (const key in worksheet.dirtyEdits) {
            const entry = worksheet.dirtyEdits[key]!;
            const restore = entry.storedValue;
            if (restore === undefined || (!is_cell_version(restore.cell) && !is_cell_version(restore.over))) continue;
            const cell = is_cell_version(restore.cell) ? this.get(restore.cell) : restore.cell;
            const over = is_cell_version(restore.over) ? this.get(restore.over) : restore.over;
            if (cell === undefined || (restore.over !== undefined && over === undefined)) {
                throw new Error('The original version of an edited cell is missing.');
            }
            dirty ??= { ...worksheet.dirtyEdits };
            dirty[key] = { ...entry, storedValue: {
                value: restore.value, cell: cell ?? ABSENT_CELL,
                ...(over === undefined ? {} : { over: over ?? ABSENT_CELL }),
            } };
        }
        return dirty === undefined ? worksheet : { ...worksheet, dirtyEdits: dirty };
    }

    /** Retain only complete pairs. A full budget never abandons earlier versions. */
    changes(
        before: Uint8Array, after: Uint8Array, worksheet: CsvSaveWorksheetOperation,
        target: WorksheetTarget, requested: number, writes: readonly StoredCellWrite[],
        budget: { count: number; bytes: number },
    ): { writes?: WorksheetStoredCellWrites; unavailable: number } {
        const cells: WorksheetStoredCellWrites['cells'][number][] = [];
        let unavailable = requested - writes.length;
        for (const write of writes) {
            const { sourceRow, sourceColumn } = write;
            if (write.before === undefined || write.after === undefined) {
                unavailable++;
                continue;
            }
            try {
                const a = this.pin(before, write.before);
                const b = this.pin(after, write.after);
                if (a.version === b.version && !Object.hasOwn(worksheet.edits, `${sourceRow}:${sourceColumn}`)) continue;
                const pair = { sourceRow, sourceColumn, before: a, after: b };
                const bytes = stored_cell_write_bytes(pair);
                if (!stored_cell_receipt_fits(budget.count + 1, budget.bytes + bytes)) {
                    unavailable++;
                    continue;
                }
                budget.count++;
                budget.bytes += bytes;
                cells.push(pair);
            } catch {
                unavailable++;
            }
        }
        return { ...(cells.length === 0 ? {} : { writes: { ...target, cells } }), unavailable };
    }

    retain(live: ReadonlySet<string>): void {
        for (const [id, record] of this.records) {
            if (live.has(id)) continue;
            this.records.delete(id);
            this.bytes -= record.cost;
        }
    }

    /** Only a draft's own reachable versions go to disk in its transaction. */
    pages_for(slots: readonly (Pick<WorksheetPendingEdits, 'cells'> | undefined)[] | undefined): string[] {
        return pack_versions(pending_version_ids(slots), this.records);
    }

    /** Add the durable payload at the CAS, keeping versions out of snapshots. */
    durable(state: PerFileState): PerFileState {
        const pages = this.pages_for(state.pendingEdits);
        if (!pages.length && !state.cellVersionPages) return state;
        const { cellVersionPages: _old, ...rest } = state;
        return pages.length === 0 ? rest : { ...rest, cellVersionPages: pages };
    }

    observe(state: StoredPerFileState): void {
        const pages = (state as PerFileState).cellVersionPages ?? [];
        if (pages.length === this.installed.length && pages.every((page, i) => page === this.installed[i])) return;
        this.install(pages);
        this.installed = pages;
    }

    install(pages: readonly string[]): void {
        read_versions(pages, (id, record) => this.add(id, record));
    }
}
