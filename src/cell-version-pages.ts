import { createHash } from 'node:crypto';
import { MAX_HISTORY_ACTION_ENCODED_BYTES } from './history-limits';
import { MAX_PENDING_CHANGES_ENCODED_BYTES } from './pending-changes';
import { is_cell_version, own_stored_cell, type CellVersion, type StoredCell } from './stored-cell';
import type { PerFileState, StoredCellKind, StoredPerFileState, WorksheetPendingEdits } from './types';

/** The kind the file stores, independent of the formatted value. */
export function stored_cell_kind_of(cell: StoredCell | null): StoredCellKind {
    if (cell === null) return 'x';
    if (cell.f !== undefined) return 'f';
    switch (cell.t) {
        case 's':
        case 'inlineStr':
        case 'str': return cell.v !== undefined || cell.is !== undefined ? 't' : 'x';
        case 'b': return 'b';
        case 'e': return 'e';
        case 'd': return 'i';
        default: return cell.v === undefined || cell.v.trim() === '' ? 'x' : 'n';
    }
}

type PendingSlots = readonly (Pick<WorksheetPendingEdits, 'cells'> | undefined)[] | undefined;

function visit_versions(slots: PendingSlots, visit: (ref: CellVersion) => void): void {
    for (const slot of slots ?? []) {
        if (slot === undefined) continue;
        for (const key in slot.cells) {
            const entry = slot.cells[key]!;
            if (typeof entry === 'string') continue;
            const restore = entry.storedValue;
            if (is_cell_version(restore?.cell)) visit(restore.cell);
            if (is_cell_version(restore?.over)) visit(restore.over);
        }
    }
}

export function pending_version_ids(slots: PendingSlots): Set<string> {
    const ids = new Set<string>();
    visit_versions(slots, ref => ids.add(ref.version));
    return ids;
}

/** Reserve the other half for the referencing entries. */
export const MAX_VERSION_STORAGE_BYTES = MAX_HISTORY_ACTION_ENCODED_BYTES / 2;

/** Two individually valid sets of versions cannot share a new draft.
 * A malformed or oversized directory read from disk never raises this. */
export class VersionDirectoryFullError extends RangeError {}

export interface VersionRecord {
    readonly encoded: string;
    readonly dependency: string;
    readonly cost: number;
}

export function version_record(cell: StoredCell | null, dependency: string): VersionRecord {
    const encoded = JSON.stringify(cell);
    // Includes the map key and the index. A record can always fit its
    // own page, even if it is the only version of this style.
    if (Buffer.byteLength(encoded) + dependency.length + 16 > MAX_PENDING_CHANGES_ENCODED_BYTES) {
        throw new RangeError('Cell version exceeds one page.');
    }
    return { encoded, dependency, cost: 160 + 2 * (encoded.length + dependency.length) };
}

export function version_id(record: VersionRecord): string {
    return createHash('sha256').update(record.dependency).update('\0').update(record.encoded).digest('base64url');
}

/**
 * An immutable page contains groups [style dependency, cell, cell, ...].
 * Coordinates belong to the referencing entries. Sharing a dependency
 * across a column avoids storing its fingerprint hundreds of thousands
 * of times. Each cell can be decoded without another page.
 */
export function pack_versions(ids: Iterable<string>, records: Pick<ReadonlyMap<string, VersionRecord>, 'get'>): string[] {
    const pages: string[] = [];
    let groups = new Map<string, string[]>();
    let bytes = 2;
    let cost = 0;
    const flush = () => {
        if (groups.size === 0) return;
        const parts: string[] = [];
        for (const [key, values] of groups) parts.push('[' + JSON.stringify(key) + ',' + values.join(',') + ']');
        pages.push('[' + parts.join(',') + ']');
        groups = new Map();
        bytes = 2;
    };
    for (const id of ids) {
        const record = records.get(id);
        if (record === undefined) throw new Error('Missing draft cell version.');
        cost += record.cost;
        if (cost > MAX_VERSION_STORAGE_BYTES) throw new VersionDirectoryFullError('Version directory exceeds the history budget.');
        const { dependency, encoded } = record;
        const size = Buffer.byteLength(encoded) + 1;
        const header = dependency.length + 5;
        if (bytes + size + (groups.has(dependency) ? 0 : header) > MAX_PENDING_CHANGES_ENCODED_BYTES) flush();
        let group = groups.get(dependency);
        if (group === undefined) {
            groups.set(dependency, group = []);
            bytes += header;
        }
        group.push(encoded);
        bytes += size;
    }
    flush();
    return pages;
}

export function read_versions(
    pages: readonly string[],
    receive: (id: string, record: VersionRecord, cell: StoredCell | null) => void,
): void {
    let bytes = 0;
    for (const page of pages) {
        if (Buffer.byteLength(page) > MAX_PENDING_CHANGES_ENCODED_BYTES) throw new RangeError('Oversized version page.');
        const groups: unknown = JSON.parse(page);
        if (!Array.isArray(groups) || groups.length === 0) throw new Error('Invalid cell version page.');
        for (const group of groups) {
            if (!Array.isArray(group) || group.length < 2 || typeof group[0] !== 'string'
                || !/^[a-z0-9:]{0,160}$/.test(group[0])) throw new Error('Invalid version dependency.');
            for (let index = 1; index < group.length; index++) {
                const cell = group[index] === null ? null : own_stored_cell(group[index]);
                if (cell === undefined || (cell === null) !== (group[0] === '')) throw new Error('Invalid draft cell.');
                const record = version_record(cell, group[0]);
                bytes += record.cost;
                if (bytes > MAX_VERSION_STORAGE_BYTES) throw new RangeError('Version directory exceeds the history budget.');
                receive(version_id(record), record, cell);
            }
        }
    }
}

export function cell_version_fields(cell: StoredCell | null, dependency: string) {
    return {
        kind: stored_cell_kind_of(cell),
        ...(cell?.cm !== undefined || cell?.vm !== undefined || cell?.ph !== undefined
            ? { fixed: true as const } : {}),
        ...(cell?.f === undefined ? {} : {
            formulaVersion: version_id(version_record({ ...cell, t: undefined, v: undefined }, dependency)),
        }),
    };
}

export function matches_cell_version(ref: CellVersion, record: VersionRecord, cell: StoredCell | null): boolean {
    const fields = cell_version_fields(cell, record.dependency);
    return ref.kind === fields.kind && ref.fixed === fields.fixed && ref.formulaVersion === fields.formulaVersion;
}

/** A database may only acknowledge a generation that can be recovered in isolation. */
export function validate_version_directory(state: StoredPerFileState): void {
    const { pendingEdits, cellVersionPages } = state as PerFileState;
    const required = new Map<string, CellVersion>();
    visit_versions(pendingEdits, (ref) => {
        const prior = required.get(ref.version);
        if (prior && (prior.kind !== ref.kind || prior.fixed !== ref.fixed || prior.formulaVersion !== ref.formulaVersion)) {
            throw new Error('Inconsistent draft cell version.');
        }
        required.set(ref.version, ref);
    });
    read_versions(cellVersionPages ?? [], (id, record, cell) => {
        const expected = required.get(id);
        if (!expected || !matches_cell_version(expected, record, cell)) throw new Error('Unexpected draft cell version.');
        required.delete(id);
    });
    if (required.size > 0) throw new Error('Missing draft cell version.');
}
