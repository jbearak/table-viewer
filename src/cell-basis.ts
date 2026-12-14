import { is_plain_record } from './plain-record';
import type { CsvDirtyEntry, CsvSaveOperation, HostMessage, SheetPendingEditCells } from './types';

export function is_file_digest(value: unknown): value is string {
    return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

// A verified number with a known formatting base needs one flag on the
// wire. Keeping both costs another 2 MiB on a 100,000-number paste.
export function packable_number(entry: { readonly copiedNumber?: unknown; readonly formattingKnown?: unknown }): boolean {
    return entry.copiedNumber === true && entry.formattingKnown === true;
}

export const PACKED_NUMBER_SAVING = ',"copiedNumber":true,"formattingKnown":true'.length
    - ',"knownNumber":true'.length;

/**
 * One paste can fill 100,000 cells from one revision. Put that revision
 * once on the batch if all ordinary cells share it. Stored versions keep
 * their own bases, just as they do on separate pages in durable storage.
 */
export function pack_cell_bases<T extends SheetPendingEditCells>(
    cells: T,
): { cells: T; baseDigest?: string } {
    let digest: string | undefined;
    let count = 0;
    for (const key in cells) {
        const entry = cells[key];
        if (typeof entry === 'string') return { cells };
        if (entry?.storedValue !== undefined) continue;
        if (!entry?.baseDigest) return { cells };
        digest ??= entry.baseDigest;
        if (entry.baseDigest !== digest) return { cells };
        count++;
    }
    if (count < 2) return { cells };
    const packed: Record<string, CsvDirtyEntry & { knownNumber?: true }> = {};
    for (const key in cells) {
        const cell = cells[key] as CsvDirtyEntry;
        if (cell.storedValue !== undefined) packed[key] = cell;
        else if (packable_number(cell)) {
            const { baseDigest: _basis, copiedNumber: _number, formattingKnown: _known, ...entry } = cell;
            packed[key] = { ...entry, knownNumber: true };
        } else {
            const { baseDigest: _basis, ...entry } = cell;
            packed[key] = entry;
        }
    }
    return { cells: packed as T, baseDigest: digest };
}

/** Reject ambiguous bases before the ordinary entry decoder owns the map. */
export function expand_cell_bases<T>(cells: T, digest: unknown): T | undefined {
    if (digest === undefined) return cells;
    if (!is_file_digest(digest) || !is_plain_record(cells)) return undefined;
    const result: Record<string, unknown> = Object.create(null);
    for (const key in cells) {
        const entry = cells[key];
        if (!is_plain_record(entry)) return undefined;
        if (entry.knownNumber !== undefined) {
            if (entry.knownNumber !== true || entry.storedValue !== undefined || entry.baseDigest !== undefined
                || entry.copiedNumber !== undefined || entry.formattingKnown !== undefined) return undefined;
            const { knownNumber: _known, ...plain } = entry;
            result[key] = { ...plain, baseDigest: digest, copiedNumber: true, formattingKnown: true };
        } else if (entry.storedValue !== undefined) result[key] = entry;
        else {
            if (entry.baseDigest !== undefined) return undefined;
            result[key] = { ...entry, baseDigest: digest };
        }
    }
    return result as T;
}

export function pack_save_bases(operation: CsvSaveOperation): CsvSaveOperation {
    return { ...operation, worksheets: operation.worksheets.map(sheet => {
        const { cells, baseDigest } = pack_cell_bases(sheet.dirtyEdits);
        return baseDigest ? { ...sheet, baseDigest, dirtyEdits: cells } : sheet;
    }) };
}

function unpack_save_bases(operation: CsvSaveOperation): CsvSaveOperation {
    if (!operation.worksheets.some(sheet => sheet?.baseDigest !== undefined)) return operation;
    return { ...operation, worksheets: operation.worksheets.map(sheet => {
        if (sheet?.baseDigest === undefined) return sheet;
        const { baseDigest, ...rest } = sheet;
        // Leave malformed payloads to the lifecycle validator.
        const dirtyEdits = expand_cell_bases(rest.dirtyEdits, baseDigest);
        return dirtyEdits ? { ...rest, dirtyEdits } : sheet;
    }) };
}

// The immutable operation is reused by start, result and replacement
// snapshots. The renderer likewise has several listeners on each event.
// A weak key keeps the projection alive exactly as long as its source.
const projected_operations = {
    pack: new WeakMap<CsvSaveOperation, CsvSaveOperation>(),
    expand: new WeakMap<CsvSaveOperation, CsvSaveOperation>(),
};

/** A late receiver can see the same accepted operation via any of these channels. */
export function save_message_bases(message: HostMessage, direction: 'pack' | 'expand'): HostMessage {
    if (!message || typeof message !== 'object') return message;
    const snapshot = message.type === 'workbookSnapshot' ? message.snapshot : undefined;
    const lifecycle = snapshot?.capabilities?.csvSaveLifecycle
        ?? ('lifecycle' in message ? message.lifecycle : undefined);
    if (!lifecycle || typeof lifecycle !== 'object' || !('operation' in lifecycle) || !Array.isArray(lifecycle.operation?.worksheets)) return message;
    const original = lifecycle.operation;
    let operation = projected_operations[direction].get(original);
    if (!operation) {
        operation = direction === 'pack' ? pack_save_bases(original) : unpack_save_bases(original);
        if (operation === original) return message;
        projected_operations[direction].set(original, operation);
    }
    const projected = { ...lifecycle, operation };
    if (snapshot) return {
        type: 'workbookSnapshot',
        snapshot: { ...snapshot, capabilities: { ...snapshot.capabilities, csvSaveLifecycle: projected } },
    };
    return { ...message, lifecycle: projected } as HostMessage;
}
