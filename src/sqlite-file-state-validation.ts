import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
    is_direct_vscode_file_state_identity,
    SQLITE_FILE_STATE_APPLICATION_ID,
    SQLITE_FILE_STATE_EXHAUSTION_SENTINEL,
    SQLITE_FILE_STATE_PROTOCOL_VERSION,
    compatible_state_protocol,
    sqlite_file_state_schema_identity,
    type SqliteFileStateIdentity,
    type SqliteLegacySourceIdentity,
} from './sqlite-file-state-schema';
import {
    sqlite_file_state_counter_error,
    sqlite_file_state_foreign_key_error,
    sqlite_file_state_malformed_error,
    sqlite_file_state_protocol_error,
    sqlite_file_state_schema_error,
} from './sqlite-file-state-errors';
import { parse_stored_per_file_state, stored_pending_edits_version, type StoredPerFileState } from './types';
import { DRAFT_PAGES_SQL, read_draft_pages } from './sqlite-draft-pages';
import { validate_version_directory } from './cell-version-pages';
import { state_has_pending_edits } from './state';

type SqliteRow = Record<string, unknown>;

export interface SqliteFileStateValidationOptions {
    readonly identity: SqliteFileStateIdentity;
    readonly supportedProtocol?: number;
    /** Only for a live database. Installation candidates and integrity probes check every row. */
    readonly deferSavedViews?: boolean;
    /** True for remote canonical databases whose pending edits require companion evidence. */
    readonly requiresPendingEditRecovery?: boolean;
}

export interface ValidatedSqliteFileStateMetadata {
    readonly databaseId: string;
    readonly productKind: 'desktop' | 'vscode';
    readonly authorityMode: 'sqlite_importing_memento' | 'sqlite';
    readonly coordinationGeneration: number;
    readonly nextRevision: number;
    readonly absenceRevision: number;
    readonly nextRecencyOrder: bigint;
    readonly entryCount: number;
}

const EXPECTED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
    state_meta: [
        'singleton', 'format', 'database_id', 'client_profile_id', 'storage_environment_id',
        'product_kind', 'journal_policy', 'authority_mode', 'legacy_capsule_id',
        'legacy_source_format', 'legacy_source_digest', 'legacy_import_claim_id',
        'min_reader_protocol', 'max_reader_protocol', 'min_writer_protocol',
        'max_writer_protocol', 'coordination_generation', 'next_revision',
        'absence_revision', 'next_recency_order',
        'store_updated_at_ms',
    ],
    entries: [
        'path', 'state_revision', 'state_json', 'has_pending_edits',
        'authority_commit_sequence', 'authority_revision', 'physical_revision',
        'projection_revision', 'physical_digest', 'recency_order', 'updated_at_ms',
        'touched_at_ms', 'recovery_entry_id', 'recovery_record_id', 'copy_id',
        'copy_source_path', 'copy_source_revision',
    ],
    authority_stages: [
        'entry_path', 'stage_id', 'kind', 'ordinal', 'expected_state_revision',
        'expected_commit_sequence', 'next_state_json', 'physical_digest', 'created_at_ms',
    ],
    writer_sessions: [
        'writer_session_id', 'client_kind', 'client_version', 'negotiated_protocol',
        'process_id', 'opened_at_ms', 'last_activity_at_ms', 'opened_generation',
        'last_committed_sequence', 'last_operation_id', 'last_operation_kind',
    ],
    entry_leases: [
        'lease_id', 'writer_session_id', 'current_entry_path', 'acquired_at_ms',
        'acquired_generation',
    ],
    legacy_imports: [
        'capsule_id', 'source_format', 'source_digest', 'source_entry_count',
        'source_next_revision', 'source_absence_revision', 'source_updated_at_ms',
        'imported_at_ms', 'importer_app_version',
    ],
    legacy_sources: [
        'capsule_id', 'source_path', 'source_ordinal', 'source_state_revision',
        'source_kind', 'source_had_pending_edits', 'pending_survival_kind',
        'pending_survival_reference', 'status', 'terminal_disposition',
        'terminal_destination_path', 'retired_at_ms', 'retirement_operation_id',
    ],
    legacy_entry_claims: [
        'capsule_id', 'source_path', 'source_ordinal', 'source_state_revision',
        'disposition', 'destination_path', 'claimed_at_ms',
    ],
    schema_migrations: ['version', 'name', 'applied_at_ms', 'app_version'],
};

const INTEGER_COLUMNS: Readonly<Record<string, readonly string[]>> = {
    state_meta: [
        'singleton', 'min_reader_protocol', 'max_reader_protocol', 'min_writer_protocol',
        'max_writer_protocol', 'coordination_generation', 'next_revision',
        'absence_revision', 'next_recency_order',
        'store_updated_at_ms',
    ],
    entries: [
        'state_revision', 'has_pending_edits', 'authority_commit_sequence',
        'authority_revision', 'physical_revision', 'projection_revision',
        'recency_order', 'updated_at_ms', 'touched_at_ms', 'copy_source_revision',
    ],
    authority_stages: [
        'ordinal', 'expected_state_revision', 'expected_commit_sequence', 'created_at_ms',
    ],
    writer_sessions: [
        'negotiated_protocol', 'process_id', 'opened_at_ms', 'last_activity_at_ms',
        'opened_generation', 'last_committed_sequence',
    ],
    entry_leases: ['acquired_at_ms', 'acquired_generation'],
    legacy_imports: [
        'source_entry_count', 'source_next_revision', 'source_absence_revision',
        'source_updated_at_ms', 'imported_at_ms',
    ],
    legacy_sources: [
        'source_ordinal', 'source_state_revision', 'source_had_pending_edits', 'retired_at_ms',
    ],
    legacy_entry_claims: ['source_ordinal', 'source_state_revision', 'claimed_at_ms'],
    schema_migrations: ['version', 'applied_at_ms'],
};

function prepared(database: DatabaseSync, sql: string): StatementSync {
    const statement = database.prepare(sql);
    statement.setReadBigInts(true);
    return statement;
}

function rows(database: DatabaseSync, sql: string): SqliteRow[] {
    return prepared(database, sql).all() as SqliteRow[];
}

function row(database: DatabaseSync, sql: string): SqliteRow | undefined {
    return prepared(database, sql).get() as SqliteRow | undefined;
}

function text(value: unknown): string {
    if (typeof value !== 'string') throw sqlite_file_state_schema_error();
    return value;
}

function nullable_text(value: unknown): string | undefined {
    if (value === null) return undefined;
    return text(value);
}

function bigint_value(value: unknown, allowNull = false): bigint | undefined {
    if (allowNull && value === null) return undefined;
    if (typeof value !== 'bigint' || value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw sqlite_file_state_counter_error();
    }
    return value;
}

function safe_number(value: unknown, allowNull = false): number | undefined {
    const result = bigint_value(value, allowNull);
    return result === undefined ? undefined : Number(result);
}

function count(database: DatabaseSync, sql: string): number {
    return safe_number(row(database, sql)?.count) as number;
}

function normalize_sql(sql: string): string {
    return sql
        .replace(/--[^\n]*/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/\s*([(),])\s*/g, '$1')
        .replace(/;$/, '')
        .trim();
}

function validate_schema_objects(
    database: DatabaseSync,
    identity: SqliteFileStateIdentity,
): boolean {
    const schema = sqlite_file_state_schema_identity(identity);
    const expected = new Map<string, { type: string; sql: string }>();
    for (const [name, sql] of Object.entries(schema.tableSql)) {
        expected.set(name, { type: 'table', sql });
    }
    for (const [name, sql] of Object.entries(schema.indexSql)) {
        expected.set(name, { type: 'index', sql });
    }
    const actual = rows(database, `SELECT type, name, sql FROM sqlite_schema
        WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY name`);
    const paged = actual.some(row => row.name === 'draft_pages');
    if (paged) expected.set('draft_pages', { type: 'table', sql: DRAFT_PAGES_SQL });
    if (actual.length !== expected.size) {
        throw sqlite_file_state_schema_error({ rowCount: actual.length });
    }
    for (const object of actual) {
        const name = text(object.name);
        const definition = expected.get(name);
        if (!definition
            || text(object.type) !== definition.type
            || normalize_sql(text(object.sql)) !== normalize_sql(definition.sql)) {
            throw sqlite_file_state_schema_error();
        }
    }
    for (const [tableName, columns] of Object.entries(EXPECTED_COLUMNS)) {
        const actualColumns = rows(database, `PRAGMA table_xinfo(${tableName})`)
            .map((value) => text(value.name));
        if (actualColumns.length !== columns.length
            || actualColumns.some((value, index) => value !== columns[index])) {
            throw sqlite_file_state_schema_error();
        }
    }
    return paged;
}

function validate_pragmas(database: DatabaseSync, identity: SqliteFileStateIdentity): void {
    const expectedUserVersion = sqlite_file_state_schema_identity(identity).userVersion;
    if (safe_number(row(database, 'PRAGMA application_id')?.application_id)
        !== SQLITE_FILE_STATE_APPLICATION_ID
        || safe_number(row(database, 'PRAGMA user_version')?.user_version)
        !== expectedUserVersion) {
        throw sqlite_file_state_schema_error({ schemaVersion: expectedUserVersion });
    }
    if (text(row(database, 'PRAGMA journal_mode')?.journal_mode) !== 'delete') {
        throw sqlite_file_state_schema_error();
    }
    if (safe_number(row(database, 'PRAGMA foreign_keys')?.foreign_keys) !== 1
        || safe_number(row(database, 'PRAGMA trusted_schema')?.trusted_schema) !== 0
        || safe_number(row(database, 'PRAGMA synchronous')?.synchronous) !== 2
        || safe_number(row(database, 'PRAGMA secure_delete')?.secure_delete) !== 1) {
        throw sqlite_file_state_schema_error();
    }
}

function validate_integer_storage(database: DatabaseSync, deferred: boolean): void {
    for (const [tableName, columns] of Object.entries(INTEGER_COLUMNS)) {
        if (deferred && (tableName === 'entries' || tableName === 'authority_stages')) continue;
        for (const value of rows(database, `SELECT ${columns.join(', ')} FROM ${tableName}`)) {
            for (const column of columns) {
                if (value[column] !== null) bigint_value(value[column]);
            }
        }
    }
}

function decode_state_json(value: unknown): { readonly state: StoredPerFileState } {
    if (typeof value !== 'string') throw sqlite_file_state_malformed_error();
    try {
        const state = parse_stored_per_file_state(value);
        validate_version_directory(state);
        return { state };
    } catch {
        throw sqlite_file_state_malformed_error();
    }
}

function state_from_json(value: unknown): StoredPerFileState {
    return decode_state_json(value).state;
}

function validate_entries(
    database: DatabaseSync,
    requiresRecovery: boolean,
    nextRevision: number,
    paged: boolean,
): Map<string, boolean> {
    const pendingByPath = new Map<string, boolean>();
    const entryRows = rows(database, `SELECT * FROM entries ORDER BY path`);
    for (const entry of entryRows) {
        const path = text(entry.path);
        const payload = paged ? read_draft_pages(database, path, text(entry.state_json)) : undefined;
        const state = state_from_json(payload?.json ?? entry.state_json);
        if (payload && stored_pending_edits_version(state) !== 3) throw sqlite_file_state_malformed_error();
        const pending = state_has_pending_edits(state);
        pendingByPath.set(path, pending);
        if ((safe_number(entry.has_pending_edits) === 1) !== pending) {
            throw sqlite_file_state_malformed_error({ rowCount: entryRows.length });
        }
        if (requiresRecovery && pending && nullable_text(entry.recovery_record_id) === undefined) {
            throw sqlite_file_state_malformed_error({ rowCount: entryRows.length });
        }
        const commit = safe_number(entry.authority_commit_sequence) as number;
        const authority = safe_number(entry.authority_revision) as number;
        const physical = safe_number(entry.physical_revision) as number;
        const projection = safe_number(entry.projection_revision) as number;
        if (commit < authority || authority < physical || authority < projection) {
            throw sqlite_file_state_malformed_error({ rowCount: entryRows.length });
        }
        const copyId = nullable_text(entry.copy_id);
        const copyPath = nullable_text(entry.copy_source_path);
        const copyRevision = safe_number(entry.copy_source_revision, true);
        if ((copyId === undefined) !== (copyPath === undefined)
            || (copyId === undefined) !== (copyRevision === undefined)
            || (copyRevision !== undefined && copyRevision >= nextRevision)) {
            throw sqlite_file_state_malformed_error({ rowCount: entryRows.length });
        }
    }
    return pendingByPath;
}

function validate_stages(database: DatabaseSync, nextRevision: number): void {
    const stageRows = rows(database, `SELECT s.*, e.authority_commit_sequence
        FROM authority_stages s JOIN entries e ON e.path = s.entry_path`);
    for (const stage of stageRows) {
        if (stage.next_state_json !== null) state_from_json(stage.next_state_json);
        if ((safe_number(stage.expected_state_revision) as number) >= nextRevision
            || (safe_number(stage.expected_commit_sequence) as number)
                > (safe_number(stage.authority_commit_sequence) as number)) {
            throw sqlite_file_state_malformed_error({ rowCount: stageRows.length });
        }
    }
}

function validate_foreign_keys(database: DatabaseSync): void {
    const failures = rows(database, 'PRAGMA foreign_key_check');
    if (failures.length > 0) {
        throw sqlite_file_state_foreign_key_error({ rowCount: failures.length });
    }
}

function validate_identity_and_counters(
    database: DatabaseSync,
    options: SqliteFileStateValidationOptions,
): { meta: SqliteRow; entryCount: number } {
    const metaRows = rows(database, 'SELECT * FROM state_meta');
    if (metaRows.length !== 1) throw sqlite_file_state_schema_error({ rowCount: metaRows.length });
    const meta = metaRows[0];
    const identity = options.identity;
    if (safe_number(meta.singleton) !== 1
        || text(meta.format) !== sqlite_file_state_schema_identity(identity).format
        || text(meta.database_id) !== identity.databaseId
        || text(meta.storage_environment_id) !== identity.storageEnvironmentId
        || text(meta.product_kind) !== identity.productKind
        || text(meta.journal_policy) !== 'delete') {
        throw sqlite_file_state_schema_error();
    }
    if (identity.coordinationGeneration !== undefined
        && safe_number(meta.coordination_generation) !== identity.coordinationGeneration) {
        throw sqlite_file_state_protocol_error({
            coordinationGeneration: safe_number(meta.coordination_generation),
        });
    }
    for (const [column, expected] of [
        ['min_reader_protocol', identity.minReaderProtocol],
        ['max_reader_protocol', identity.maxReaderProtocol],
        ['min_writer_protocol', identity.minWriterProtocol],
        ['max_writer_protocol', identity.maxWriterProtocol],
    ] as const) {
        if (expected !== undefined && safe_number(meta[column]) !== expected) {
            throw sqlite_file_state_protocol_error({ protocol: expected });
        }
    }
    const supported = options.supportedProtocol ?? SQLITE_FILE_STATE_PROTOCOL_VERSION;
    const minReader = safe_number(meta.min_reader_protocol) as number;
    const maxReader = safe_number(meta.max_reader_protocol) as number;
    const minWriter = safe_number(meta.min_writer_protocol) as number;
    const maxWriter = safe_number(meta.max_writer_protocol) as number;
    if (!compatible_state_protocol(supported, minReader, maxReader, minWriter, maxWriter)) {
        throw sqlite_file_state_protocol_error({ protocol: supported });
    }
    const generation = safe_number(meta.coordination_generation) as number;
    if (generation < 1) throw sqlite_file_state_protocol_error({ coordinationGeneration: generation });

    const entryCount = count(database, 'SELECT count(*) AS count FROM entries');
    const maxEntryRevision = safe_number(
        row(database, 'SELECT max(state_revision) AS value FROM entries')?.value,
        true,
    ) ?? -1;
    const nextRevision = safe_number(meta.next_revision) as number;
    const absenceRevision = safe_number(meta.absence_revision) as number;
    if (nextRevision > SQLITE_FILE_STATE_EXHAUSTION_SENTINEL
        || nextRevision <= Math.max(absenceRevision, maxEntryRevision)) {
        throw sqlite_file_state_counter_error();
    }
    const maxRecency = bigint_value(
        row(database, 'SELECT max(recency_order) AS value FROM entries')?.value,
        true,
    ) ?? 0n;
    const nextRecency = bigint_value(meta.next_recency_order) as bigint;
    if (nextRecency <= maxRecency) throw sqlite_file_state_counter_error();
    return { meta, entryCount };
}

function validate_coordination(
    database: DatabaseSync,
    meta: SqliteRow,
): void {
    const generation = safe_number(meta.coordination_generation) as number;
    const minReader = safe_number(meta.min_reader_protocol) as number;
    const maxReader = safe_number(meta.max_reader_protocol) as number;
    const minWriter = safe_number(meta.min_writer_protocol) as number;
    const maxWriter = safe_number(meta.max_writer_protocol) as number;
    for (const session of rows(database, 'SELECT * FROM writer_sessions')) {
        const protocol = safe_number(session.negotiated_protocol) as number;
        const openedGeneration = safe_number(session.opened_generation) as number;
        if (!compatible_state_protocol(protocol, minReader, maxReader, minWriter, maxWriter)
            || openedGeneration > generation) {
            throw sqlite_file_state_protocol_error({ protocol, coordinationGeneration: openedGeneration });
        }
    }
    for (const lease of rows(database, 'SELECT * FROM entry_leases')) {
        if ((safe_number(lease.acquired_generation) as number) > generation) {
            throw sqlite_file_state_protocol_error({ coordinationGeneration: generation });
        }
    }
}

function validate_legacy_source(
    actual: SqliteRow,
    expected: SqliteLegacySourceIdentity,
): void {
    if (text(actual.source_path) !== expected.sourcePath
        || safe_number(actual.source_ordinal) !== expected.sourceOrdinal
        || safe_number(actual.source_state_revision) !== expected.sourceStateRevision
        || text(actual.source_kind) !== expected.sourceKind
        || (safe_number(actual.source_had_pending_edits) === 1) !== expected.sourceHadPendingEdits) {
        throw sqlite_file_state_malformed_error();
    }
}

function validate_legacy(
    database: DatabaseSync,
    identity: SqliteFileStateIdentity,
    meta: SqliteRow,
    pending: Map<string, boolean> | undefined,
): void {
    const importRows = rows(database, 'SELECT * FROM legacy_imports');
    const sourceRows = rows(database, 'SELECT * FROM legacy_sources ORDER BY source_ordinal');
    const claimRows = rows(database, 'SELECT * FROM legacy_entry_claims');
    if (identity.productKind === 'desktop') {
        if (meta.client_profile_id !== null || text(meta.authority_mode) !== 'sqlite'
            || importRows.length !== 0 || sourceRows.length !== 0 || claimRows.length !== 0) {
            throw sqlite_file_state_schema_error();
        }
        return;
    }
    if (is_direct_vscode_file_state_identity(identity)) {
        // A direct VS Code database never imports a memento, so it must carry a
        // client profile but no legacy import metadata at all.
        if (text(meta.client_profile_id) !== identity.clientProfileId
            || text(meta.authority_mode) !== 'sqlite'
            || meta.legacy_capsule_id !== null
            || meta.legacy_source_format !== null
            || meta.legacy_source_digest !== null
            || meta.legacy_import_claim_id !== null
            || importRows.length !== 0 || sourceRows.length !== 0 || claimRows.length !== 0) {
            throw sqlite_file_state_schema_error();
        }
        return;
    }
    const legacy = identity.legacy;
    if (text(meta.client_profile_id) !== identity.clientProfileId
        || text(meta.legacy_capsule_id) !== legacy.capsuleId
        || text(meta.legacy_source_format) !== legacy.sourceFormat
        || text(meta.legacy_source_digest) !== legacy.sourceDigest
        || text(meta.legacy_import_claim_id) !== legacy.importClaimId
        || importRows.length !== 1 || sourceRows.length !== legacy.sourceEntryCount) {
        throw sqlite_file_state_schema_error();
    }
    const imported = importRows[0];
    if (text(imported.capsule_id) !== legacy.capsuleId
        || text(imported.source_format) !== legacy.sourceFormat
        || text(imported.source_digest) !== legacy.sourceDigest
        || safe_number(imported.source_entry_count) !== legacy.sourceEntryCount
        || safe_number(imported.source_next_revision) !== legacy.sourceNextRevision
        || safe_number(imported.source_absence_revision) !== legacy.sourceAbsenceRevision
        || safe_number(imported.source_updated_at_ms, true) !== legacy.sourceUpdatedAtMs
        || safe_number(imported.imported_at_ms) !== legacy.importedAtMs
        || text(imported.importer_app_version) !== legacy.importerAppVersion) {
        throw sqlite_file_state_schema_error();
    }
    const expectedByOrdinal = [...legacy.sources].sort((a, b) => a.sourceOrdinal - b.sourceOrdinal);
    sourceRows.forEach((source, index) => validate_legacy_source(source, expectedByOrdinal[index]));

    const claimsBySource = new Map<string, SqliteRow[]>();
    for (const claim of claimRows) {
        const sourcePath = text(claim.source_path);
        const values = claimsBySource.get(sourcePath) ?? [];
        values.push(claim);
        claimsBySource.set(sourcePath, values);
    }
    let activeCount = 0;
    for (const source of sourceRows) {
        const status = text(source.status);
        if (status === 'active') activeCount += 1;
        const sourceClaims = claimsBySource.get(text(source.source_path)) ?? [];
        if (status === 'terminal') {
            const destination = text(source.terminal_destination_path);
            const disposition = text(source.terminal_disposition);
            if (!sourceClaims.some((claim) => (
                text(claim.destination_path) === destination
                && text(claim.disposition) === disposition
            ))) throw sqlite_file_state_malformed_error({ rowCount: sourceRows.length });
            if (safe_number(source.source_had_pending_edits) === 1) {
                text(source.pending_survival_kind);
                const survived = pending ? pending.get(destination) : prepared(database,
                    'SELECT 1 FROM entries WHERE path = ? AND has_pending_edits = 1').get(destination);
                if (!survived) {
                    throw sqlite_file_state_malformed_error({ rowCount: sourceRows.length });
                }
            }
        }
        if (status === 'active' && text(source.source_kind) === 'exact_identity'
            && sourceClaims.some((claim) => text(claim.disposition) !== 'ambiguous')) {
            throw sqlite_file_state_malformed_error({ rowCount: sourceRows.length });
        }
    }
    const remoteProofFailures = count(database, `SELECT count(*) AS count
        FROM legacy_sources s
        LEFT JOIN entries e ON e.path = s.terminal_destination_path
        WHERE s.status = 'terminal'
          AND s.source_had_pending_edits = 1
          AND s.pending_survival_kind = 'canonical_remote_recovery'
          AND (e.recovery_record_id IS NULL
               OR e.recovery_record_id <> s.pending_survival_reference)`);
    if (remoteProofFailures !== 0) {
        throw sqlite_file_state_malformed_error({ rowCount: remoteProofFailures });
    }
    if (text(meta.authority_mode) === 'sqlite' && activeCount !== 0) {
        throw sqlite_file_state_malformed_error({ rowCount: activeCount });
    }
}

function validate_migration_history(
    database: DatabaseSync,
    identity: SqliteFileStateIdentity,
): void {
    const schema = sqlite_file_state_schema_identity(identity);
    const migrations = rows(database, 'SELECT * FROM schema_migrations ORDER BY version');
    if (migrations.length !== 1
        || safe_number(migrations[0].version) !== schema.userVersion
        || text(migrations[0].name) !== schema.migrationName) {
        throw sqlite_file_state_schema_error({ rowCount: migrations.length });
    }
}

/**
 * Have SQLite read every row that belongs to one file, whatever it holds. On a
 * database it calls corrupt, every file's next write can fail, and a file can
 * look as if it had no unsaved edits, so launch must still refuse. The same goes
 * for a path that isn't text.
 */
function read_every_row(database: DatabaseSync, paged: boolean): void {
    // Asking for the length of text reads all of it, and asking for the last
    // column checks the row's whole layout.
    const entries = row(database, `SELECT max(typeof(path) <> 'text') AS keyless,
        sum(length(state_json)), max(copy_source_revision) FROM entries`);
    if (entries?.keyless === 1n) throw sqlite_file_state_schema_error();
    row(database, `SELECT max(copy_source_revision) FROM entries
        INDEXED BY entries_with_pending_edits WHERE has_pending_edits = 1`);
    row(database, 'SELECT sum(length(next_state_json)), max(created_at_ms) FROM authority_stages');
    row(database, `SELECT max(ordinal) FROM authority_stages
        INDEXED BY authority_stages_by_age WHERE created_at_ms > -1`);
    if (paged) row(database, 'SELECT sum(length(payload)) FROM draft_pages');
}

/** Validate a canonical v1 database without repairing, deleting, or defaulting any state. */
export function validate_sqlite_file_state_database(
    database: DatabaseSync,
    options: SqliteFileStateValidationOptions,
): ValidatedSqliteFileStateMetadata {
    // One read transaction, so every check sees the same snapshot. Separate
    // statements let another window's write land between reading the counters
    // and reading the rows, and a healthy database was refused as corrupt.
    // A savepoint also nests inside a caller's transaction.
    database.exec('SAVEPOINT tv_validate_file_state');
    let validated = false;
    try {
        const result = validate_snapshot(database, options);
        validated = true;
        return result;
    } finally {
        try {
            database.exec('RELEASE tv_validate_file_state');
        } catch (error) {
            // Don't mask the validation error with a failed release.
            if (validated) throw error;
        }
    }
}

function validate_snapshot(
    database: DatabaseSync,
    options: SqliteFileStateValidationOptions,
): ValidatedSqliteFileStateMetadata {
    validate_pragmas(database, options.identity);
    const paged = validate_schema_objects(database, options.identity);
    validate_integer_storage(database, !!options.deferSavedViews);
    validate_foreign_keys(database);
    validate_migration_history(database, options.identity);
    const { meta, entryCount } = validate_identity_and_counters(database, options);
    const nextRevision = safe_number(meta.next_revision) as number;
    const requiresPages = meta.min_reader_protocol === 3n && meta.max_reader_protocol === 3n
        && meta.min_writer_protocol === 1n && meta.max_writer_protocol === 1n;
    if (paged !== requiresPages) throw sqlite_file_state_schema_error();
    let pending: Map<string, boolean> | undefined;
    if (options.deferSavedViews) {
        read_every_row(database, paged);
    } else {
        if (paged && !row(database, 'SELECT 1 FROM draft_pages LIMIT 1')) throw sqlite_file_state_schema_error();
        if (paged && row(database, `SELECT 1 FROM draft_pages p JOIN entries e ON e.path = p.entry_path
            WHERE e.has_pending_edits = 0 LIMIT 1`)) throw sqlite_file_state_malformed_error();
        pending = validate_entries(database, options.requiresPendingEditRecovery ?? false, nextRevision, paged);
        validate_stages(database, nextRevision);
    }
    validate_coordination(database, meta);
    validate_legacy(database, options.identity, meta, pending);

    return {
        databaseId: text(meta.database_id),
        productKind: text(meta.product_kind) as 'desktop' | 'vscode',
        authorityMode: text(meta.authority_mode) as 'sqlite_importing_memento' | 'sqlite',
        coordinationGeneration: safe_number(meta.coordination_generation) as number,
        nextRevision: safe_number(meta.next_revision) as number,
        absenceRevision: safe_number(meta.absence_revision) as number,
        nextRecencyOrder: bigint_value(meta.next_recency_order) as bigint,
        entryCount,
    };
}
