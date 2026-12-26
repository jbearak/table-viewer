/**
 * Inspecting and trimming the stored file-state database.
 *
 * This sits beside the persistence layer rather than on the store in state.ts:
 * byte sizes and file compaction are facts about SQLite, not about the file-state
 * model, and the semantic store stays free of them. It takes the *same*
 * `SqliteRuntimeHandle` the live store uses, which is what makes trimming safe
 * to do while windows are open — every operation here lands in the same
 * serialized queue as ordinary reads and writes, so no new locking is involved.
 *
 * Three rules govern deletion, and all of them are enforced here rather than in
 * the UI, because a UI is the wrong place to keep a promise about data loss:
 *
 *  1. Leased and staged entries are never deleted. A lease means a window is
 *     working with the entry; a stage means a commit is in flight. No
 *     confirmation unlocks either. This matches what automatic eviction in
 *     state.ts has always done. The exception is a stage on an entry that can't
 *     be read: nothing can commit it, so it counts as unsaved edits instead.
 *  2. Entries with unsaved edits are deletable, but only when the caller passes
 *     the exact paths back as confirmed. Since that set is what the second
 *     confirmation dialog was built from, an unconfirmed path cannot be
 *     destroyed by any code path, bulk ones included.
 *  3. Whether an entry is leased, staged, or holds unsaved edits is re-read
 *     inside the deleting transaction. A preview is a snapshot, and acting on a
 *     snapshot is how a file that became busy in the meantime gets destroyed.
 */
import * as fs from 'node:fs';
import { on_drive } from './drive-queue';
import { find_drive, type LinksRead } from './drives';
import { is_provider_state_key } from './resource-identity';
import {
    create_sqlite_file_state_write_repository,
    scan_sqlite_file_state_inspection,
} from './sqlite-file-state-repository';
import type { SqliteRuntimeHandle, SqliteVacuumOutcome } from './sqlite-runtime';
import {
    entry_activity_timestamp,
    type StoredFileStateEntry,
} from './stored-file-state-entry';

export type { StoredFileStateEntry };

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * How many files the listing looks for at once.
 *
 * Node does all file work on a few shared threads, in order. Asking about ten
 * thousand files together would hold every open, read, and save in the app
 * behind all of them, for as long as a slow network drive takes to answer.
 * Fewer than this makes the listing itself slower on a fast disk.
 */
const MAX_DISK_CHECKS = 16;

/**
 * How long the listing waits for a drive's answer about a file. A drive that
 * takes longer is asked nothing more, and none of its files is called missing.
 */
const DRIVE_PATIENCE_MS = 3_000;

export interface StoredFileStateInventory {
    readonly entries: readonly StoredFileStateEntry[];
    readonly totalEntryCount: number;
    /** The database file itself, which only shrinks when a trim vacuums it. */
    readonly databaseSizeBytes: number;
}

/**
 * No "everything" case: the listing's select-all checkbox plus a paths trim
 * already expresses it, and it does so better — it respects the active filter,
 * and the user can see every row they are about to clear.
 */
export type StoredFileStateTrimSelection =
    | { readonly kind: 'paths'; readonly paths: readonly string[] }
    | { readonly kind: 'olderThanDays'; readonly days: number }
    | { readonly kind: 'missingOnDisk' };

/** What a selection resolves to, before anything is deleted. */
export interface StoredFileStateTrimPreview {
    readonly targets: readonly StoredFileStateEntry[];
    /** Targets holding unsaved edits; deleting these needs explicit confirmation. */
    readonly pendingEditPaths: readonly string[];
    /** Matched the selection but is protected, so it will be left alone. */
    readonly protectedPaths: readonly string[];
}

export interface StoredFileStateTrimRequest {
    readonly paths: readonly string[];
    /** Paths the user was shown by name and explicitly agreed to lose edits for. */
    readonly confirmedPendingEditPaths: readonly string[];
}

export type StoredFileStateVacuum = SqliteVacuumOutcome | 'not-needed';

export interface StoredFileStateTrimResult {
    readonly deletedPaths: readonly string[];
    readonly skippedProtectedPaths: readonly string[];
    readonly skippedUnconfirmedPaths: readonly string[];
    readonly vacuum: StoredFileStateVacuum;
    readonly reclaimedBytes: number;
}

export interface StoredFileStateMaintenancePorts {
    readonly fileExists?: (path: string) => Promise<boolean>;
    readonly databaseSizeBytes?: () => Promise<number>;
    readonly now?: () => number;
}

export interface StoredFileStateMaintenance {
    inspect(): Promise<StoredFileStateInventory>;
    preview(selection: StoredFileStateTrimSelection): Promise<StoredFileStateTrimPreview>;
    trim(request: StoredFileStateTrimRequest): Promise<StoredFileStateTrimResult>;
}

async function default_file_exists(target: string): Promise<boolean> {
    try {
        await fs.promises.access(target);
        return true;
    } catch {
        return false;
    }
}

/**
 * Age-based trimming skips entries with no timestamps at all rather than
 * treating them as infinitely old. An age that cannot be computed is not
 * evidence of staleness, and "delete what we know nothing about" is the wrong
 * default when the payload may be someone's unsaved work.
 */
function is_older_than(entry: StoredFileStateEntry, cutoff: number): boolean {
    const stamp = entry_activity_timestamp(entry);
    return stamp !== undefined && stamp < cutoff;
}

export function create_sqlite_file_state_maintenance(
    handle: SqliteRuntimeHandle,
    ports: StoredFileStateMaintenancePorts = {},
): StoredFileStateMaintenance {
    const file_exists = ports.fileExists ?? default_file_exists;
    const now = ports.now ?? Date.now;
    const database_size = ports.databaseSizeBytes
        ?? (async () => {
            try {
                return (await fs.promises.stat(handle.canonical_path)).size;
            } catch {
                return 0;
            }
        });

    /**
     * Every entry, optionally annotated with whether its file still exists.
     *
     * The disk check costs one stat per entry, so it is asked for only where the
     * answer is used: the listing, which shows it, and the missing-files
     * selector, which acts on it. Clearing everything has no use for it.
     */
    async function read_entries(
        checkDisk = false,
    ): Promise<readonly StoredFileStateEntry[]> {
        const rows = await handle.read_transaction((tx) => (
            scan_sqlite_file_state_inspection(tx, handle.writer_session_id)
        ));
        // Protection covers only what can be known: a lease this process holds,
        // or a commit in flight. A lease from another session is deliberately
        // not protective — it is left behind by any process that did not close
        // cleanly, nothing can prove its holder is alive, and honouring it made
        // entries permanently unclearable, which defeats the point of this
        // window. The unsaved-edits confirmation still guards the case where
        // clearing would cost real work.
        const entries = rows.map((row) => ({
            path: row.path,
            sizeBytes: row.sizeBytes,
            hasPendingEdits: row.hasPendingEdits,
            isProtected: row.isLeasedHere || row.hasAuthorityStages,
            openHere: row.isLeasedHere,
            ...(row.updatedAtMs === undefined ? {} : { updatedAtMs: row.updatedAtMs }),
            ...(row.touchedAtMs === undefined ? {} : { touchedAtMs: row.touchedAtMs }),
        }));
        if (!checkDisk) return entries;
        const checked: StoredFileStateEntry[] = [...entries];
        const links_read: LinksRead = new Map();
        const silent = new Set<string>();
        const is_missing = async (file_path: string): Promise<boolean> => {
            const drive = find_drive(file_path, links_read);
            if (drive === undefined) return !await file_exists(file_path);
            if (silent.has(drive)) return false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const silence = new Promise<boolean>((resolve) => {
                timer = setTimeout(() => {
                    silent.add(drive);
                    resolve(true);
                }, DRIVE_PATIENCE_MS);
            });
            const exists = await Promise.race([
                // Its turn can come once nobody waits for the answer any more.
                on_drive(file_path, async () => silent.has(drive) || await file_exists(file_path)),
                silence,
            ]);
            clearTimeout(timer);
            return !exists;
        };
        let next = 0;
        const check_in_turn = async (): Promise<void> => {
            while (next < entries.length) {
                const index = next++;
                const entry = entries[index];
                // Not every key is a filesystem path. Virtual providers and untitled
                // buffers are stored under synthetic keys that no stat could ever find,
                // so asking about them would report every one of them as missing.
                const isMissing = is_provider_state_key(entry.path)
                    ? false
                    : await is_missing(entry.path);
                checked[index] = { ...entry, isMissing };
            }
        };
        await Promise.all(Array.from({ length: MAX_DISK_CHECKS }, check_in_turn));
        return checked;
    }

    function select(
        entries: readonly StoredFileStateEntry[],
        selection: StoredFileStateTrimSelection,
    ): readonly StoredFileStateEntry[] {
        switch (selection.kind) {
            case 'paths': {
                const wanted = new Set(selection.paths);
                return entries.filter((entry) => wanted.has(entry.path));
            }
            case 'olderThanDays': {
                const cutoff = now() - Math.max(0, selection.days) * MS_PER_DAY;
                return entries.filter((entry) => is_older_than(entry, cutoff));
            }
            case 'missingOnDisk':
                // The same flag the listing shows, so what the user was told is
                // missing is exactly what this selects.
                return entries.filter((entry) => entry.isMissing === true);
        }
    }

    return {
        async inspect() {
            const [entries, databaseSizeBytes] = await Promise.all([
                read_entries(true),
                database_size(),
            ]);
            return { entries, totalEntryCount: entries.length, databaseSizeBytes };
        },

        async preview(selection) {
            const matched = select(
                await read_entries(selection.kind === 'missingOnDisk'),
                selection,
            );
            const targets = matched.filter((entry) => !entry.isProtected);
            return {
                targets,
                pendingEditPaths: targets
                    .filter((entry) => entry.hasPendingEdits)
                    .map((entry) => entry.path),
                protectedPaths: matched
                    .filter((entry) => entry.isProtected)
                    .map((entry) => entry.path),
            };
        },

        async trim(request) {
            const confirmed = new Set(request.confirmedPendingEditPaths);
            const sizeBefore = await database_size();
            const outcome = await handle.write_transaction('maintenance-trim', (tx) => {
                const deletedPaths: string[] = [];
                const skippedProtectedPaths: string[] = [];
                const skippedUnconfirmedPaths: string[] = [];
                // Re-read current state inside the transaction. The request was
                // built from a preview, and between then and now an entry may
                // have been opened, staged, or gained unsaved edits.
                const live = new Map(
                    scan_sqlite_file_state_inspection(tx, handle.writer_session_id)
                        .map((row) => [row.path, row]),
                );
                const repository = create_sqlite_file_state_write_repository(tx, {
                    writerSessionId: handle.writer_session_id,
                    now,
                });
                for (const path of new Set(request.paths)) {
                    const row = live.get(path);
                    if (!row) continue;
                    if (row.isLeasedHere || row.hasAuthorityStages) {
                        skippedProtectedPaths.push(path);
                        continue;
                    }
                    if (row.hasPendingEdits && !confirmed.has(path)) {
                        skippedUnconfirmedPaths.push(path);
                        continue;
                    }
                    repository.delete_entry(path);
                    deletedPaths.push(path);
                }
                repository.finish();
                if (deletedPaths.length > 0) {
                    // Readers cache by revision, so a deletion has to advance the
                    // absence revision or a window holding a stale snapshot would
                    // keep serving state for an entry that no longer exists. This
                    // is the same sequencing automatic eviction uses.
                    const absenceRevision = repository.allocate_revision();
                    repository.set_absence_revision(absenceRevision);
                    repository.set_updated_at(now());
                }
                return { deletedPaths, skippedProtectedPaths, skippedUnconfirmedPaths };
            });

            // Only rewrite the file if something actually left it. A vacuum takes
            // an exclusive lock and rewrites every page, which is not a cost worth
            // paying to reclaim nothing.
            const vacuum: StoredFileStateVacuum = outcome.deletedPaths.length === 0
                ? 'not-needed'
                : await handle.vacuum();
            const sizeAfter = await database_size();
            return {
                ...outcome,
                vacuum,
                reclaimedBytes: Math.max(0, sizeBefore - sizeAfter),
            };
        },
    };
}
