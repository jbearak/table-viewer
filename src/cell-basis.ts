import { is_plain_record } from './plain-record';
import type { CsvDirtyEntry, CsvSaveOperation, HostMessage, SheetPendingEditCells } from './types';

export function is_file_digest(value: unknown): value is string {
    return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

// Keep both decimal strings intact. For 100,000 populated cells, spelling
// out their common formatting flag alone costs over 2 MiB. The wire key k
// records that flag together with the rule for interpreting the digits.
// Codes 0, 1 and 2 mean input, copied number and explicit text. Codes 3,
// 4 and 5 also request a write even when the old and new digits match.
const NUMBER_FLAGS = [
    { formattingKnown: true },
    { formattingKnown: true, copiedNumber: true },
    { formattingKnown: true, valueKind: 't' },
    { formattingKnown: true, writeValue: true },
    { formattingKnown: true, copiedNumber: true, writeValue: true },
    { formattingKnown: true, valueKind: 't', writeValue: true },
] as const;

export function packed_number_kind(entry: {
    readonly value?: unknown; readonly formattingKnown?: unknown; readonly writeValue?: unknown;
    readonly copiedNumber?: unknown; readonly valueKind?: unknown;
}): number | undefined {
    if (entry.formattingKnown !== true || typeof entry.value !== 'string') return undefined;
    const n = Number(entry.value);
    if (!Number.isFinite(n) || String(n) !== entry.value) return undefined;
    const kind = entry.copiedNumber === true ? 1 : entry.valueKind === 't' ? 2 : 0;
    return entry.writeValue === true ? kind + 3 : kind;
}

export const PACKED_NUMBER_SAVING = NUMBER_FLAGS.map((flags, k) =>
    JSON.stringify(flags).length - JSON.stringify({ k }).length);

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
    const packed: Record<string, CsvDirtyEntry & { k?: number }> = {};
    for (const key in cells) {
        const cell = cells[key] as CsvDirtyEntry;
        if (cell.storedValue !== undefined) {
            packed[key] = cell;
            continue;
        }
        const k = packed_number_kind(cell);
        if (k !== undefined) {
            const {
                baseDigest: _basis, copiedNumber: _number, valueKind: _kind,
                formattingKnown: _known, writeValue: _write, ...entry
            } = cell;
            packed[key] = { ...entry, k };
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
        if (entry.k !== undefined) {
            const { k, ...plain } = entry;
            if (typeof k !== 'number' || !Number.isInteger(k) || !NUMBER_FLAGS[k]
                || entry.storedValue !== undefined || entry.baseDigest !== undefined || entry.writeValue !== undefined
                || entry.copiedNumber !== undefined || entry.valueKind !== undefined || entry.formattingKnown !== undefined) return undefined;
            result[key] = { ...plain, baseDigest: digest, ...NUMBER_FLAGS[k] };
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
