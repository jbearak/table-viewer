import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    create_keyed_authority_store,
    drain_keyed_state_runtime,
    type AuthorityFileStateStore,
    type KeyedFileStatePersistence,
    type KeyedStateReadTransaction,
} from './state';
import {
    initialize_sqlite_database_no_clobber,
    type SqliteInitializeOptions,
} from './sqlite-open-recovery';
import {
    categorize_sqlite_file_state_error,
    sqlite_file_state_error,
} from './sqlite-file-state-errors';
import type {
    SqliteFileStateIdentity,
    SqliteFileStateMigrationOptions,
} from './sqlite-file-state-schema';
import {
    open_sqlite_runtime,
    type SqliteRuntimeHandle,
    type SqliteRuntimeHooks,
} from './sqlite-runtime';
import {
    capture_sqlite_state,
    damaged_saved_view_path,
    create_sqlite_file_state_read_repository,
    create_sqlite_file_state_write_repository,
} from './sqlite-file-state-repository';
import {
    create_sqlite_file_state_maintenance,
    type StoredFileStateMaintenance,
    type StoredFileStateMaintenancePorts,
} from './sqlite-file-state-maintenance';

export interface SqliteFileStatePersistenceOptions {
    readonly identity: SqliteFileStateIdentity;
    readonly migration: SqliteFileStateMigrationOptions;
    readonly clientKind: string;
    readonly clientVersion: string;
    readonly supportedProtocol?: number;
    readonly requiresPendingEditRecovery?: boolean;
    readonly timeoutMs?: number;
    readonly now?: () => number;
    readonly randomId?: () => string;
    readonly hooks?: SqliteRuntimeHooks;
    readonly initialization?: SqliteInitializeOptions;
}

export interface OpenedSqliteFileStateStore {
    readonly store: AuthorityFileStateStore;
    readonly persistence: KeyedFileStatePersistence;
    /** Inspect and trim what the store has accumulated. Shares the store's connection. */
    readonly maintenance: StoredFileStateMaintenance;
    close(): Promise<void>;
}

function supported_protocol(options: SqliteFileStatePersistenceOptions): number | undefined {
    const configured = options.supportedProtocol;
    const initialization = options.initialization?.supportedProtocol;
    if (configured !== undefined && initialization !== undefined
        && configured !== initialization) {
        throw sqlite_file_state_error('protocol', {
            operation: 'supported-protocol-configuration',
            protocol: configured,
        });
    }
    return configured ?? initialization;
}

/** Adapt one runtime handle to the keyed semantic persistence port. */
export function create_sqlite_file_state_persistence_from_runtime(
    runtime: SqliteRuntimeHandle,
    options: {
        readonly now?: () => number;
        readonly supportsRecoveryRecords?: boolean;
    } = {},
): KeyedFileStatePersistence {
    let closePromise: Promise<void> | undefined;
    const now = options.now ?? Date.now;
    const verified = new Set<string>();
    const persistence: KeyedFileStatePersistence = {
        capture_state: capture_sqlite_state,
        runtime_key: runtime.runtime_key,
        canonicalization_revision_policy: 'allocate-revision-when-target-absent',
        supports_recovery_records: options.supportsRecoveryRecords ?? false,
        read_transaction: (body) => runtime.read_transaction((tx) => body(
            create_sqlite_file_state_read_repository(tx, {
                writerSessionId: runtime.writer_session_id,
                now, verified, requiresPendingEditRecovery: options.supportsRecoveryRecords,
            }),
        )),
        write_transaction: (kind, body) => runtime.write_transaction(kind, (tx) => {
            const repository = create_sqlite_file_state_write_repository(tx, {
                writerSessionId: runtime.writer_session_id,
                now, verified, requiresPendingEditRecovery: options.supportsRecoveryRecords,
            });
            const result = body(repository);
            repository.finish();
            return result;
        }),
        close(): Promise<void> {
            closePromise ??= drain_keyed_state_runtime(runtime.runtime_key)
                .then(() => runtime.close());
            return closePromise;
        },
    };
    return persistence;
}

/**
 * Initialize without clobbering an existing database, then transfer the same
 * gated connection into the process-local runtime interned by canonical path.
 */
/**
 * Open the runtime and the persistence port over it.
 *
 * Kept separate from `open_sqlite_file_state_persistence` so the store opener can
 * also reach the runtime handle. Maintenance has to share the very same handle:
 * that shared serialized queue is what lets a trim run while viewer windows are
 * open without any locking of its own.
 */
async function open_sqlite_file_state_runtime(
    databasePath: string,
    options: SqliteFileStatePersistenceOptions,
): Promise<{
    readonly runtime: SqliteRuntimeHandle;
    readonly persistence: KeyedFileStatePersistence;
}> {
    try {
        await fs.promises.mkdir(path.dirname(path.resolve(databasePath)), {
            recursive: true,
            mode: 0o700,
        });
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === 'EROFS') {
            throw sqlite_file_state_error('readonly', { operation: 'persistence-directory-create' });
        }
        throw categorize_sqlite_file_state_error(error, { operation: 'persistence-directory-create' });
    }
    const supportedProtocol = supported_protocol(options);
    const initialized = await initialize_sqlite_database_no_clobber(
        databasePath,
        options.identity,
        options.migration,
        {
            ...options.initialization,
            timeoutMs: options.timeoutMs,
            supportedProtocol,
        },
    );
    const runtime = await open_sqlite_runtime(initialized.database.canonicalPath, {
        identity: options.identity,
        adoptedConnection: initialized.database,
        clientKind: options.clientKind,
        clientVersion: options.clientVersion,
        supportedProtocol,
        requiresPendingEditRecovery: options.requiresPendingEditRecovery,
        timeoutMs: options.timeoutMs,
        now: options.now,
        randomId: options.randomId,
        hooks: options.hooks,
    });
    return {
        runtime,
        persistence: create_sqlite_file_state_persistence_from_runtime(runtime, {
            now: options.now,
            supportsRecoveryRecords: options.requiresPendingEditRecovery,
        }),
    };
}

export async function open_sqlite_file_state_persistence(
    databasePath: string,
    options: SqliteFileStatePersistenceOptions,
): Promise<KeyedFileStatePersistence> {
    return (await open_sqlite_file_state_runtime(databasePath, options)).persistence;
}

export async function recover_stale_sqlite_coordination(
    databasePath: string,
    options: SqliteFileStatePersistenceOptions,
    confirmation: { readonly allProcessesClosed: true },
): Promise<number> {
    if (confirmation.allProcessesClosed !== true) {
        throw sqlite_file_state_error('recovery', { operation: 'coordination-reclaim-confirmation' });
    }
    const supportedProtocol = supported_protocol(options);
    const initialized = await initialize_sqlite_database_no_clobber(
        databasePath,
        options.identity,
        options.migration,
        {
            ...options.initialization,
            timeoutMs: options.timeoutMs,
            supportedProtocol,
        },
    );
    const database = initialized.database.database;
    try {
        database.exec('BEGIN IMMEDIATE');
        try {
            const statement = database.prepare(`SELECT coordination_generation
                FROM state_meta WHERE singleton = 1`);
            statement.setReadBigInts(true);
            const value = statement.get()?.coordination_generation;
            const generation = typeof value === 'bigint' ? Number(value) : value;
            if (!Number.isSafeInteger(generation) || (generation as number) < 1
                || (generation as number) >= Number.MAX_SAFE_INTEGER - 1) {
                throw sqlite_file_state_error('counter', { operation: 'coordination-generation' });
            }
            const next = (generation as number) + 1;
            database.prepare(`UPDATE state_meta SET coordination_generation = ?
                WHERE singleton = 1 AND coordination_generation = ?`).run(next, generation as number);
            database.exec(`DELETE FROM entry_leases;
                DELETE FROM writer_sessions`);
            database.exec('COMMIT');
            return next;
        } catch (error) {
            try { database.exec('ROLLBACK'); } catch { /* Preserve recovery failure. */ }
            throw error;
        }
    } finally {
        await initialized.database.close();
    }
}

/** Owner of one canonical database; both products open through here. */
export async function open_sqlite_file_state_store(
    databasePath: string,
    options: SqliteFileStatePersistenceOptions,
    getMaxStoredFiles?: () => number,
    maintenancePorts?: StoredFileStateMaintenancePorts,
): Promise<OpenedSqliteFileStateStore> {
    const { runtime, persistence } = await open_sqlite_file_state_runtime(databasePath, options);
    const store = create_keyed_authority_store(persistence, getMaxStoredFiles);
    store.prepare_saved_view_reset = async (error) => {
        const path = damaged_saved_view_path(error);
        if (path === undefined) return undefined;
        const still_damaged = (tx: KeyedStateReadTransaction): boolean => {
            try {
                tx.read_entry(path);
                return false;
            } catch (failure) {
                if (damaged_saved_view_path(failure) === path) return true;
                throw failure;
            }
        };
        // Another view of this file in this process holds the entry's authority,
        // and may be editing it. The entry must stay until that view closes.
        const in_use = (tx: KeyedStateReadTransaction): boolean => tx.paths_leased_here().includes(path);
        const found = await persistence.read_transaction((tx) => (
            still_damaged(tx) ? in_use(tx) ? 'in-use' : 'damaged' : 'repaired'
        ));
        if (found === 'repaired') return 'retry';
        if (found === 'in-use') return undefined;
        return (is_current) => persistence.write_transaction('resetSavedView', (tx) => {
            if (!is_current() || !still_damaged(tx) || in_use(tx)) return;
            tx.delete_entry(path);
            tx.set_absence_revision(tx.allocate_revision());
            tx.set_updated_at((options.now ?? Date.now)());
        });
    };
    return {
        store,
        persistence,
        maintenance: create_sqlite_file_state_maintenance(runtime, {
            now: options.now,
            ...maintenancePorts,
        }),
        close: () => persistence.close(),
    };
}
