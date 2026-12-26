import {
    MAX_VERSION_STORAGE_BYTES, pack_versions, pending_version_ids, read_versions,
    cell_version_fields, matches_cell_version, version_id, version_record, type VersionRecord,
} from './cell-version-pages';
import { parse_cell_key } from './cell-key';
import { content_digest } from './content-digest';
import {
    is_cell_version, stored_cell_bytes, stored_cells_match,
    type CellVersion, type StoredCell,
} from './stored-cell';
import {
    MAX_STORED_CELL_RECEIPT_CELLS, stored_cell_receipt_fits, stored_cell_write_bytes, type WorksheetStoredCellKeys,
    type WorksheetStoredCellWrites,
} from './stored-cell-receipt';
import type { StoredCellWrite } from './stored-cell';
import type { CsvDirtyEntry, CsvSaveWorksheetOperation, PerFileState, StoredPerFileState, WorksheetPendingEdits, WorksheetTarget } from './types';
import { xlsx_stored_cell_reader, xlsx_version_styles, type XlsxWrittenCells } from './xlsx-package';

/** Only the worker and its owning host exchange these records. */
export interface CopyCaptureJob {
    readonly raw: Uint8Array;
    readonly digest: string;
    readonly sheet: number;
    readonly keys: ReadonlySet<string>;
}

export interface CopyCaptureResult {
    readonly cells: Map<string, CellVersion>;
    readonly records: ReadonlyMap<string, VersionRecord>;
}

// A host-only sentinel, converted to the writer's explicit delete operation
// before crossing to the worker. A styled blank is always a real StoredCell.
export const ABSENT_CELL: StoredCell = Object.freeze({});

/** A cut invalidates its own coordinates. Other ordinary cells still have a before and after. */
export function version_keys(
    worksheet: CsvSaveWorksheetOperation, requested: ReadonlySet<string> | undefined, remaining: number,
): WorksheetStoredCellKeys & { total: number } {
    let total = 0;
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
        if (entry.link !== undefined || Object.hasOwn(worksheet.edits, key)) {
            total++;
            if (keys.length < remaining) keys.push(key);
        }
    }
    return { sheetIndex: worksheet.sheetIndex, keys, total };
}

/**
 * Read the two actual revisions where the writer ran. A move may already
 * have changed the XML seen by onCellWritten and a hyperlink can create a
 * new cell after that callback, so only a worksheet the writer vouches for
 * (`written`, its `onWrittenCells`) is read from what it saw, and only when
 * it wrote every cell asked for. Any other is scanned in both revisions.
 * Both sides are bounded together before the worker posts its reply. The
 * controller counts omitted cells by key.
 */
export function capture_written_cells(
    before: Uint8Array, after: Uint8Array, sheets: readonly WorksheetStoredCellKeys[],
    report: (index: number, cells: readonly StoredCellWrite[]) => void,
    written?: ReadonlyMap<number, XlsxWrittenCells>,
): void {
    let count = 0;
    let bytes = 0;
    for (const { sheetIndex, keys } of sheets) {
        if (!keys.length) continue;
        if (count >= MAX_STORED_CELL_RECEIPT_CELLS) return;
        const coordinates = keys.slice(0, MAX_STORED_CELL_RECEIPT_CELLS - count).map((key) => {
            const { sourceRow, sourceColumn } = parse_cell_key(key)!;
            return [sourceRow, sourceColumn] as const;
        });
        const cells: StoredCellWrite[] = [];
        try {
            const seen = written?.get(sheetIndex);
            const complete = seen !== undefined && coordinates.every((_, i) => seen.has(keys[i]!));
            const input = complete ? { get: seen.before } : xlsx_stored_cell_reader(before, sheetIndex, coordinates);
            const output = complete ? { get: seen.after } : xlsx_stored_cell_reader(after, sheetIndex, coordinates);
            for (let i = 0; i < coordinates.length; i++) {
                const [sourceRow, sourceColumn] = coordinates[i]!;
                const key = keys[i]!;
                const write = { sourceRow, sourceColumn, before: input.get(key), after: output.get(key) };
                const cost = stored_cell_write_bytes(write);
                if (!stored_cell_receipt_fits(count + 1, bytes + cost)) {
                    report(sheetIndex, cells);
                    return;
                }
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
    // Another window's already committed generation can arrive beside a
    // full local history. Only the current validated draft can back these
    // records. It cannot grant more capacity for new captures.
    private readonly recovered = new Map<string, VersionRecord>();
    private readonly sources = new Map<string, Uint8Array>();

    /** Two small, already verified revisions let Save distinguish a change
     * elsewhere from a replacement of the edited cell, without a scan at
     * each gesture. Older or larger inputs still require explicit review. */
    remember(digest: string, raw: Uint8Array): void {
        if (raw.byteLength > 8 * 1024 * 1024 || this.sources.has(digest)) return;
        if (this.sources.size === 2) this.sources.delete(this.sources.keys().next().value!);
        this.sources.set(digest, Uint8Array.from(raw));
    }

    unchanged_cells(
        raw: Uint8Array, sheet: number, entries: Readonly<Record<string, CsvDirtyEntry>>,
        coordinates: readonly (readonly [number, number])[],
    ): ReadonlySet<string> {
        const unchanged = new Set<string>();
        if (coordinates.length > MAX_STORED_CELL_RECEIPT_CELLS) return unchanged;
        let bytes = 0;
        try {
            let current: ReturnType<typeof xlsx_stored_cell_reader> | undefined;
            const readers = new Map<Uint8Array, ReturnType<typeof xlsx_stored_cell_reader>>();
            for (const [row, col] of coordinates) {
                const key = `${row}:${col}`;
                const digest = entries[key]?.baseDigest;
                const original = digest && this.sources.get(digest);
                if (!original) continue;
                let reader = readers.get(original);
                if (!reader) readers.set(original, reader = xlsx_stored_cell_reader(original, sheet, coordinates));
                current ??= xlsx_stored_cell_reader(raw, sheet, coordinates);
                if (reader.sheetName !== current.sheetName) continue;
                const a = reader.get(key);
                const b = current.get(key);
                bytes += stored_cell_bytes(a) + stored_cell_bytes(b);
                if (!stored_cell_receipt_fits(unchanged.size + 1, bytes)) break;
                if (a === null && b === null || a && b && stored_cells_match(a, b)
                    && this.style(original, a).dependency === this.style(raw, b).dependency) unchanged.add(key);
            }
        } catch {
            // Missing evidence still asks for review, including on recovery.
        }
        return unchanged;
    }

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

    private prepare(raw: Uint8Array, cell: StoredCell | null): { ref: CellVersion; record: VersionRecord } {
        const style = cell === null ? undefined : this.style(raw, cell);
        const record = version_record(cell, style?.dependency ?? '');
        const version = version_id(record);
        const ref = Object.freeze({
            version,
            ...cell_version_fields(cell, record.dependency),
            ...(style === undefined || Object.keys(style.format).length === 0 ? {} : { format: style.format }),
        });
        return { ref, record };
    }

    pin(raw: Uint8Array, cell: StoredCell | null): CellVersion {
        const { ref, record } = this.prepare(raw, cell);
        this.add(ref.version, record);
        return ref;
    }

    static capture_job({ raw, digest, sheet, keys }: CopyCaptureJob): CopyCaptureResult {
        const directory = new XlsxCellVersions();
        const cells = content_digest(raw) === digest ? directory.capture(raw, sheet, keys) : new Map();
        return { cells, records: directory.records };
    }

    /** A worker's budget can exceed the space left beside live history.
     * Keep existing versions and admit just the new origins that fit. */
    accept_copy({ cells, records }: CopyCaptureResult): Map<string, CellVersion> {
        for (const [key, cell] of cells) {
            const record = records.get(cell.version);
            if (!record || (!this.records.has(cell.version) && this.bytes + record.cost > this.capacity)) cells.delete(key);
            else this.add(cell.version, record);
        }
        return cells;
    }

    /** Pin the copyable cells in a clipboard gesture, including confirmed absence. */
    capture(raw: Uint8Array, sheet: number, keys: Iterable<string>): Map<string, CellVersion> {
        const coordinates: [number, number][] = [];
        for (const key of keys) {
            if (coordinates.length >= MAX_STORED_CELL_RECEIPT_CELLS) break;
            const position = parse_cell_key(key);
            if (position !== undefined) coordinates.push([position.sourceRow, position.sourceColumn]);
        }
        const versions = new Map<string, CellVersion>();
        if (coordinates.length === 0) return versions;
        let bytes = 0;
        const reader = xlsx_stored_cell_reader(raw, sheet, coordinates);
        for (const [row, col] of coordinates) {
            const key = `${row}:${col}`;
            const cell = reader.get(key);
            bytes += stored_cell_bytes(cell);
            if (!stored_cell_receipt_fits(versions.size + 1, bytes)) break;
            if (cell === undefined) continue;
            // Formula translation and cell metadata are coordinate-dependent.
            if (cell?.f !== undefined || cell?.cm !== undefined || cell?.vm !== undefined || cell?.ph !== undefined) continue;
            try {
                const { ref, record } = this.prepare(raw, cell);
                const cost = stored_cell_bytes(ref);
                if (!stored_cell_receipt_fits(versions.size + 1, bytes + cost)) break;
                this.add(ref.version, record);
                versions.set(key, ref);
                bytes += cost;
            } catch (error) {
                if (!(error instanceof RangeError)) throw error;
                // Paste reports each value whose stored version didn't fit.
            }
        }
        return versions;
    }

    private record(id: string): VersionRecord | undefined {
        return this.records.get(id) ?? this.recovered.get(id);
    }

    get(ref: CellVersion): StoredCell | null | undefined {
        const record = this.record(ref.version);
        if (!record) return undefined;
        const cell = JSON.parse(record.encoded) as StoredCell | null;
        return matches_cell_version(ref, record, cell) ? cell : undefined;
    }

    matches_dependencies(ref: CellVersion, raw: Uint8Array): boolean {
        const cell = this.get(ref);
        return cell === null || (cell !== undefined && this.style(raw, cell).dependency === this.record(ref.version)?.dependency);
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
                const { ref: a, record: previous } = this.prepare(before, write.before);
                const { ref: b, record: next } = this.prepare(after, write.after);
                if (a.version === b.version && !Object.hasOwn(worksheet.edits, `${sourceRow}:${sourceColumn}`)) continue;
                const pair = { sourceRow, sourceColumn, before: a, after: b };
                const bytes = stored_cell_write_bytes(pair);
                const extra = (this.records.has(a.version) ? 0 : previous.cost)
                    + (a.version === b.version || this.records.has(b.version) ? 0 : next.cost);
                if (this.bytes + extra > this.capacity
                    || !stored_cell_receipt_fits(budget.count + 1, budget.bytes + bytes)) {
                    unavailable++;
                    continue;
                }
                this.add(a.version, previous);
                this.add(b.version, next);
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
        for (const [id, record] of this.recovered) {
            if (live.has(id) && this.bytes + record.cost <= this.capacity) {
                this.add(id, record);
                this.recovered.delete(id);
            }
        }
    }

    /** Only a draft's own reachable versions go to disk in its transaction. */
    pages_for(slots: readonly (Pick<WorksheetPendingEdits, 'cells'> | undefined)[] | undefined): string[] {
        return pack_versions(pending_version_ids(slots), { get: id => this.record(id) });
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
        this.recovered.clear();
        read_versions(pages, (id, record) => {
            if (this.records.has(id)) return;
            if (this.bytes + record.cost <= this.capacity) this.add(id, record);
            else this.recovered.set(id, record);
        });
        this.installed = pages;
    }
}
