import { createHash } from 'node:crypto';
import {
    SQLITE_FILE_STATE_EXHAUSTION_SENTINEL,
    SQLITE_FILE_STATE_MAX_COUNTER,
} from './sqlite-file-state-schema';
import {
    SqliteFileStateError,
    sqlite_file_state_counter_error,
    sqlite_file_state_protocol_error,
    sqlite_file_state_malformed_error,
} from './sqlite-file-state-errors';
import { validate_version_directory } from './cell-version-pages';
import {
    DRAFT_PAGES_SQL, KEEP_PAGED_AT_BYTES, PAGE_DRAFT_AT_BYTES,
    read_draft_pages, replace_draft_pages, split_draft,
} from './sqlite-draft-pages';
import { CapturedFileState, state_has_pending_edits } from './state';
import type {
    KeyedStateReadTransaction,
    KeyedStateStoreMetadata,
    KeyedStateWriteTransaction,
    PersistedAuthorityStageRecord,
    PersistedCompleteKeyedStateEntry,
    PersistedKeyedStateEntry,
    PersistedKeyedStateEntryMetadata,
} from './state';
import type {
    SqliteReadTransactionContext,
    SqliteWriteTransactionContext,
} from './sqlite-runtime';
import {
    decode_stored_per_file_state,
    stringify_stored_per_file_state,
    parse_stored_per_file_state,
    stored_pending_edits_version,
    type PerFileState,
    type StoredPerFileState,
} from './types';

/** Distinguish the current lease holder from binaries which can only read v1/v2 drafts. */
const VERSIONED_ENTRY_LEASE_PREFIX = 'cell-versions:';
const PAGED_ENTRY_LEASE_PREFIX = VERSIONED_ENTRY_LEASE_PREFIX + 'pages:';
const SQLITE_MAX_INTEGER = 9_223_372_036_854_775_807n;
const MAX_VALIDATED_RECENCY = BigInt(Number.MAX_SAFE_INTEGER);

type SqliteRow = Record<string, unknown>;

export interface SqliteFileStateRepositoryOptions {
    readonly writerSessionId: string;
    readonly now?: () => number;
    readonly requiresPendingEditRecovery?: boolean;
    /** Only hashes of recently validated drafts. No state is shared. */
    readonly verified?: Set<string>;
}

// Escaped keys and structural saves can hide edits even with the flag cleared.
const POSSIBLE_UNSAVED_WORK = `(has_pending_edits IS NOT 0
    OR instr(state_json, 'pendingEdits') OR instr(state_json, 'structuralRekeyIntent')
    OR instr(state_json, '\\u'))`;

function possible_unsaved_work(paged: boolean): string {
    return paged ? `(${POSSIBLE_UNSAVED_WORK} OR EXISTS (
        SELECT 1 FROM draft_pages p WHERE p.entry_path = e.path))` : POSSIBLE_UNSAVED_WORK;
}

function row_damage(error: unknown): error is SqliteFileStateError {
    return error instanceof SqliteFileStateError
        && (error.category === 'malformed-state' || error.category === 'counter');
}

class DamagedDraftError extends SqliteFileStateError {
    constructor(error: SqliteFileStateError, tx: SqliteReadTransactionContext) {
        super(error.category, error.metadata);
        const product = tx.prepare('SELECT product_kind FROM state_meta').get()?.product_kind;
        const command = product === 'desktop' ? 'Stored File State…' : 'Table Viewer: Manage Stored File State';
        this.message = "Table Viewer can't read the unsaved edits it saved for this file. "
            + "They haven't been deleted. The file itself hasn't been changed. "
            + `To open the file without them, use ${command} to clear this file's entry. `
            + "This deletes the edits for good.";
    }
}

// Keep the key (including a possible pre-canonicalization alias) out of diagnostics.
const damaged_views = new WeakMap<SqliteFileStateError, string>();

export function damaged_saved_view_path(error: unknown): string | undefined {
    return error instanceof SqliteFileStateError ? damaged_views.get(error) : undefined;
}

function malformed(): never {
    throw sqlite_file_state_malformed_error();
}

function text(value: unknown): string {
    if (typeof value !== 'string') return malformed();
    return value;
}

function optional_text(value: unknown): string | undefined {
    if (value === null || value === undefined) return undefined;
    return text(value);
}

function integer(
    tx: SqliteReadTransactionContext,
    value: unknown,
    name: string,
    minimum = 0,
    maximum = SQLITE_FILE_STATE_MAX_COUNTER,
): number {
    return tx.safe_integer(value, name, minimum, maximum);
}

function optional_integer(
    tx: SqliteReadTransactionContext,
    value: unknown,
    name: string,
): number | undefined {
    if (value === null || value === undefined) return undefined;
    return integer(tx, value, name, 0, Number.MAX_SAFE_INTEGER);
}

function sqlite_bigint(value: unknown, minimum = 1n): bigint {
    const result = typeof value === 'bigint'
        ? value
        : typeof value === 'number' && Number.isSafeInteger(value)
            ? BigInt(value)
            : undefined;
    if (result === undefined || result < minimum || result > SQLITE_MAX_INTEGER) {
        throw sqlite_file_state_counter_error();
    }
    return result;
}

function safe_input_integer(
    value: number,
    minimum = 0,
    maximum = SQLITE_FILE_STATE_MAX_COUNTER,
): number {
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
        throw sqlite_file_state_counter_error();
    }
    return value;
}

function safe_input_timestamp(value: number | undefined): number | null {
    if (value === undefined) return null;
    return safe_input_integer(value, 0, Number.MAX_SAFE_INTEGER);
}

interface DecodedStateJson {
    readonly json: string;
    readonly state: StoredPerFileState;
}

function decode_state_json(value: unknown, check_versions = false): DecodedStateJson {
    const json = text(value);
    try {
        const state = parse_stored_per_file_state(json);
        if (check_versions) validate_version_directory(state);
        return { json, state };
    } catch {
        return malformed();
    }
}

function validate_metadata(value: PersistedKeyedStateEntryMetadata): void {
    if (typeof value.path !== 'string' || value.path.length === 0
        || typeof value.recoveryEntryId !== 'string' || value.recoveryEntryId.length === 0) {
        malformed();
    }
    safe_input_integer(value.stateRevision);
    const authority = value.authority;
    safe_input_integer(authority.commitSequence);
    safe_input_integer(authority.authorityRevision);
    safe_input_integer(authority.physicalRevision);
    safe_input_integer(authority.projectionRevision);
    if (authority.authorityRevision > authority.commitSequence
        || authority.physicalRevision > authority.authorityRevision
        || authority.projectionRevision > authority.authorityRevision
        || (authority.physicalDigest !== undefined && typeof authority.physicalDigest !== 'string')) {
        malformed();
    }
    sqlite_bigint(value.recencyOrder);
    safe_input_timestamp(value.updatedAtMs);
    safe_input_timestamp(value.touchedAtMs);
    if (value.recoveryRecordId !== undefined && typeof value.recoveryRecordId !== 'string') malformed();
    const copy = value.copyProvenance;
    if (copy !== undefined) {
        if (typeof copy.id !== 'string' || copy.id.length === 0
            || typeof copy.sourcePath !== 'string' || copy.sourcePath.length === 0) malformed();
        safe_input_integer(copy.sourceRevision);
    }
}

function validate_entry(value: PersistedKeyedStateEntry): StoredPerFileState {
    validate_metadata(value);
    const { state } = decode_state_json(value.stateJson, true);
    if (state_has_pending_edits(state) !== value.hasPendingEdits) malformed();
    return state;
}

// Only the repository can see the validated page map. A public proposal
// exposes the isolated state and its immutable serialization, never the map.
const prepared_pages = new WeakMap<CapturedFileState, ReturnType<typeof split_draft>>();

/** Split and check the large proposal before waiting for the SQLite writer. */
export function capture_sqlite_state(input: PerFileState): CapturedFileState {
    const proposal = new CapturedFileState(input);
    if (stored_pending_edits_version(proposal.state) !== 3
        || Buffer.byteLength(proposal.json) < KEEP_PAGED_AT_BYTES) return proposal;
    try {
        validate_version_directory(proposal.state);
    } catch {
        // Defer the error to the normal validation path. An outdated
        // proposal must return the winning state before validating a write.
        return proposal;
    }
    prepared_pages.set(proposal, split_draft(proposal.json));
    return Object.freeze(proposal);
}

function validate_stage(stage: PersistedAuthorityStageRecord): void {
    if (typeof stage.id !== 'string' || stage.id.length === 0
        || (stage.kind !== 'physical' && stage.kind !== 'projection')) malformed();
    safe_input_integer(stage.ordinal, 0, Number.MAX_SAFE_INTEGER);
    safe_input_integer(stage.expectedStateRevision);
    safe_input_integer(stage.expectedCommitSequence);
    safe_input_integer(stage.createdAt, 0, Number.MAX_SAFE_INTEGER);
    if (stage.physicalDigest !== undefined && typeof stage.physicalDigest !== 'string') malformed();
    if (stage.nextState !== undefined) {
        try {
            validate_version_directory(decode_stored_per_file_state(stage.nextState));
        } catch {
            malformed();
        }
    }
}

function metadata_from_row(
    tx: SqliteReadTransactionContext,
    row: SqliteRow,
): PersistedKeyedStateEntryMetadata {
    const copyId = optional_text(row.copy_id);
    const copyPath = optional_text(row.copy_source_path);
    const copyRevision = row.copy_source_revision === null || row.copy_source_revision === undefined
        ? undefined
        : integer(tx, row.copy_source_revision, 'copy source revision');
    if ((copyId === undefined) !== (copyPath === undefined)
        || (copyId === undefined) !== (copyRevision === undefined)) malformed();
    if (row.copy_revision_out_of_range === 1n) malformed();
    const stageCount = row.authority_stage_count === undefined
        ? undefined
        : integer(tx, row.authority_stage_count, 'authority stage count', 0, Number.MAX_SAFE_INTEGER);
    const metadata: PersistedKeyedStateEntryMetadata = {
        path: text(row.path),
        stateRevision: integer(tx, row.state_revision, 'state revision'),
        hasPendingEdits: integer(tx, row.has_pending_edits, 'pending flag', 0, 1) === 1,
        authority: {
            commitSequence: integer(tx, row.authority_commit_sequence, 'authority commit sequence'),
            authorityRevision: integer(tx, row.authority_revision, 'authority revision'),
            physicalRevision: integer(tx, row.physical_revision, 'physical revision'),
            projectionRevision: integer(tx, row.projection_revision, 'projection revision'),
            ...(optional_text(row.physical_digest) === undefined
                ? {}
                : { physicalDigest: optional_text(row.physical_digest) }),
        },
        recencyOrder: sqlite_bigint(row.recency_order),
        ...(optional_integer(tx, row.updated_at_ms, 'entry updated timestamp') === undefined
            ? {}
            : { updatedAtMs: optional_integer(tx, row.updated_at_ms, 'entry updated timestamp') }),
        ...(optional_integer(tx, row.touched_at_ms, 'entry touched timestamp') === undefined
            ? {}
            : { touchedAtMs: optional_integer(tx, row.touched_at_ms, 'entry touched timestamp') }),
        recoveryEntryId: text(row.recovery_entry_id),
        ...(optional_text(row.recovery_record_id) === undefined
            ? {}
            : { recoveryRecordId: optional_text(row.recovery_record_id) }),
        ...(copyId === undefined ? {} : {
            copyProvenance: {
                id: copyId,
                sourcePath: copyPath as string,
                sourceRevision: copyRevision as number,
            },
        }),
        ...(stageCount === undefined ? {} : { authorityStageCount: stageCount }),
        ...(optional_integer(tx, row.oldest_authority_stage_created_at_ms, 'oldest stage timestamp') === undefined
            ? {}
            : {
                oldestAuthorityStageCreatedAtMs: optional_integer(
                    tx,
                    row.oldest_authority_stage_created_at_ms,
                    'oldest stage timestamp',
                ),
            }),
    };
    validate_metadata(metadata);
    return metadata;
}

const ENTRY_METADATA_COLUMNS = `e.path, e.state_revision, e.has_pending_edits,
    e.authority_commit_sequence, e.authority_revision, e.physical_revision,
    e.projection_revision, e.physical_digest, e.recency_order, e.updated_at_ms,
    e.touched_at_ms, e.recovery_entry_id, e.recovery_record_id,
    e.copy_id, e.copy_source_path, e.copy_source_revision,
    e.copy_source_revision >= (SELECT next_revision FROM state_meta WHERE singleton = 1)
        AS copy_revision_out_of_range,
    (SELECT count(*) FROM authority_stages s WHERE s.entry_path = e.path)
        AS authority_stage_count,
    (SELECT min(s.created_at_ms) FROM authority_stages s WHERE s.entry_path = e.path)
        AS oldest_authority_stage_created_at_ms`;

const COMPLETE_ENTRY_COLUMNS = `${ENTRY_METADATA_COLUMNS}, e.state_json`;

function stage_from_row(
    tx: SqliteReadTransactionContext,
    row: SqliteRow,
): PersistedAuthorityStageRecord {
    if (row.out_of_range === 1n) malformed();
    const kind = text(row.kind);
    if (kind !== 'physical' && kind !== 'projection') return malformed();
    const nextJson = optional_text(row.next_state_json);
    let nextState: PerFileState | undefined;
    if (nextJson !== undefined) nextState = decode_state_json(nextJson).state as PerFileState;
    const stage: PersistedAuthorityStageRecord = {
        id: text(row.stage_id),
        kind,
        ordinal: integer(tx, row.ordinal, 'stage ordinal', 0, Number.MAX_SAFE_INTEGER),
        expectedStateRevision: integer(tx, row.expected_state_revision, 'expected state revision'),
        expectedCommitSequence: integer(tx, row.expected_commit_sequence, 'expected commit sequence'),
        createdAt: integer(tx, row.created_at_ms, 'stage created timestamp', 0, Number.MAX_SAFE_INTEGER),
        ...(nextState === undefined ? {} : { nextState }),
        ...(optional_text(row.physical_digest) === undefined
            ? {}
            : { physicalDigest: optional_text(row.physical_digest) }),
    };
    validate_stage(stage);
    return stage;
}

function recency_input(value: bigint): bigint {
    return sqlite_bigint(value);
}

function writer_may_be_running(pid: number): boolean {
    try {
        process.kill(pid, 0); // Test existence only. No signal is sent.
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
}

function pages_active(tx: SqliteReadTransactionContext): boolean {
    return !!tx.prepare(`SELECT 1 FROM state_meta WHERE singleton = 1
        AND min_reader_protocol = 3 AND max_reader_protocol = 3
        AND min_writer_protocol = 1 AND max_writer_protocol = 1`).get();
}

/** Prepared-statement mapping for one already-open SQLite transaction. */
export class SqliteFileStateRepository implements KeyedStateWriteTransaction {
    readonly #tx: SqliteReadTransactionContext | SqliteWriteTransactionContext;
    readonly #writerSessionId: string;
    readonly #now: () => number;
    readonly #verified: Set<string>;
    readonly #requiresRecovery: boolean;
    #check_retirement = false;

    constructor(
        tx: SqliteReadTransactionContext | SqliteWriteTransactionContext,
        options: SqliteFileStateRepositoryOptions,
    ) {
        if (typeof options.writerSessionId !== 'string' || options.writerSessionId.length === 0) {
            throw new TypeError('writerSessionId must not be empty.');
        }
        this.#tx = tx;
        this.#writerSessionId = options.writerSessionId;
        this.#requiresRecovery = options.requiresPendingEditRecovery ?? false;
        this.#verified = options.verified ?? new Set();
        this.#now = options.now ?? Date.now;
    }

    #write_tx(): SqliteWriteTransactionContext {
        if (!('mark_changed' in this.#tx)) throw new Error('SQLite repository transaction is read-only.');
        return this.#tx;
    }

    metadata(): KeyedStateStoreMetadata {
        const row = this.#tx.prepare(`SELECT next_revision, absence_revision,
            next_recency_order, store_updated_at_ms FROM state_meta WHERE singleton = 1`).get();
        if (!row) return malformed();
        const updatedAtMs = optional_integer(this.#tx, row.store_updated_at_ms, 'store updated timestamp');
        return {
            nextRevision: integer(
                this.#tx,
                row.next_revision,
                'next revision',
                1,
                SQLITE_FILE_STATE_EXHAUSTION_SENTINEL,
            ),
            absenceRevision: integer(this.#tx, row.absence_revision, 'absence revision'),
            nextRecencyOrder: sqlite_bigint(row.next_recency_order),
            ...(updatedAtMs === undefined ? {} : { updatedAtMs }),
        };
    }

    entry_exists(path: string): boolean {
        return !!this.#tx.prepare('SELECT 1 FROM entries WHERE path = ?').get(path);
    }

    #possible_draft(path: string, active = pages_active(this.#tx)): boolean {
        const possible = possible_unsaved_work(active);
        return !!this.#tx.prepare(`SELECT 1 FROM entries e WHERE path = ? AND ${possible}`).get(path);
    }

    // A sheet name or filter can also contain "pendingEdits". Only the app's
    // decoder can prove that a candidate is actually an ordinary view.
    draft_in(path: string): 'none' | 'readable' | 'damaged' {
        try {
            return this.read_entry(path)?.entry.hasPendingEdits === false ? 'none' : 'readable';
        } catch (error) {
            if (error instanceof DamagedDraftError) return 'damaged';
            throw error;
        }
    }

    can_evict(path: string): boolean {
        return !this.#possible_draft(path) || this.draft_in(path) === 'none';
    }

    read_entry_metadata(path: string): PersistedKeyedStateEntryMetadata | undefined {
        const row = this.#tx.prepare(`SELECT ${ENTRY_METADATA_COLUMNS}
            FROM entries e WHERE e.path = ?`).get(path);
        return row === undefined ? undefined : metadata_from_row(this.#tx, row);
    }

    // Keep alternate windows from evicting one another's validation on
    // every keystroke. A match still requires hashing the stored bytes.
    #remember_verified(digest: string): void {
        this.#verified.delete(digest);
        this.#verified.add(digest);
        if (this.#verified.size > 8) this.#verified.delete(this.#verified.values().next().value!);
    }

    #decode_draft(json: string, pagedDigest?: string): DecodedStateJson {
        const digest = pagedDigest ?? (Buffer.byteLength(json) >= KEEP_PAGED_AT_BYTES
            ? 'inline:' + createHash('sha256').update(json).digest('base64url') : undefined);
        const decoded = decode_state_json(json, !digest || !this.#verified.has(digest));
        if (pagedDigest && stored_pending_edits_version(decoded.state) !== 3) malformed();
        if (digest) this.#remember_verified(digest);
        return decoded;
    }

    read_entry(path: string): PersistedCompleteKeyedStateEntry | undefined {
        const row = this.#tx.prepare(`SELECT ${COMPLETE_ENTRY_COLUMNS}
            FROM entries e WHERE e.path = ?`).get(path);
        if (!row) return undefined;
        const active = pages_active(this.#tx);
        try {
            const metadata = metadata_from_row(this.#tx, row);
            const json = text(row.state_json);
            const paged = active ? read_draft_pages(this.#tx, path, json) : undefined;
            const decoded = this.#decode_draft(paged?.json ?? json, paged?.digest);
            if (state_has_pending_edits(decoded.state) !== metadata.hasPendingEdits) malformed();
            if (metadata.hasPendingEdits && this.#requiresRecovery && metadata.recoveryRecordId === undefined) malformed();
            return {
                decodedState: decoded.state,
                entry: { ...metadata, stateJson: decoded.json },
                stages: this.read_authority_stages(path),
            };
        } catch (error) {
            if (!row_damage(error) || error instanceof DamagedDraftError) throw error;
            // A staged change can hold unsaved edits too, readable or not.
            if (row.authority_stage_count !== 0n || this.#possible_draft(path, active)) {
                throw new DamagedDraftError(error, this.#tx);
            }
            damaged_views.set(error, path);
            throw error;
        }
    }

    read_authority_stages(path: string): readonly PersistedAuthorityStageRecord[] {
        // A stage expects what its entry held at the time, and both only count up.
        // The store's next revision would be no limit: other files' writes raise it.
        const rows = this.#tx.prepare(`SELECT stage_id, kind, ordinal, expected_state_revision,
            expected_commit_sequence, next_state_json, physical_digest, created_at_ms,
            EXISTS (SELECT 1 FROM entries WHERE path = entry_path
                AND (expected_state_revision > state_revision
                    OR expected_commit_sequence > authority_commit_sequence)) AS out_of_range
            FROM authority_stages WHERE entry_path = ?
            ORDER BY created_at_ms, ordinal, stage_id`).all(path);
        try {
            return rows.map((row) => stage_from_row(this.#tx, row));
        } catch (error) {
            if (!row_damage(error)) throw error;
            throw new DamagedDraftError(error, this.#tx);
        }
    }

    // Retention asks the following in every write. Each is answered from an
    // index, without reading the entries it is about.

    count_entries(): number {
        return integer(
            this.#tx,
            this.#tx.prepare('SELECT count(*) AS count FROM entries').get()?.count,
            'entry count',
        );
    }

    entry_paths(limit?: number): readonly string[] {
        // SQLite reads a negative limit as none.
        return this.#tx.prepare('SELECT path FROM entries ORDER BY recency_order LIMIT ?')
            .all(limit ?? -1)
            .map((row) => text(row.path));
    }

    paths_with_pending_edits(): readonly string[] {
        return this.#tx.prepare('SELECT path FROM entries WHERE has_pending_edits = 1').all()
            .map((row) => text(row.path));
    }

    paths_with_authority_stages(): readonly string[] {
        return this.#tx.prepare('SELECT DISTINCT entry_path FROM authority_stages').all()
            .map((row) => text(row.entry_path));
    }

    /**
     * The paths this session holds a lease on.
     *
     * Deliberately not "whether any session does". `entry_leases` has no foreign
     * key to `writer_sessions` so a lease can protect an entry across a session's
     * removal, and it is deleted only on a clean final close — so a process that
     * is killed leaves its leases behind with nothing to reclaim them. Counting
     * those made an entry immortal: never evicted, never clearable. Real
     * databases accumulate them by the dozen.
     */
    paths_leased_here(): readonly string[] {
        return this.#tx.prepare('SELECT current_entry_path FROM entry_leases WHERE writer_session_id = ?')
            .all(this.#writerSessionId)
            .map((row) => text(row.current_entry_path));
    }

    allocate_revision(): number {
        const tx = this.#write_tx();
        const row = tx.prepare('SELECT next_revision FROM state_meta WHERE singleton = 1').get();
        if (!row) return malformed();
        const revision = integer(
            tx,
            row.next_revision,
            'next revision',
            1,
            SQLITE_FILE_STATE_EXHAUSTION_SENTINEL,
        );
        if (revision >= SQLITE_FILE_STATE_EXHAUSTION_SENTINEL) {
            throw sqlite_file_state_counter_error();
        }
        const result = tx.prepare(`UPDATE state_meta SET next_revision = ?
            WHERE singleton = 1 AND next_revision = ?`).run(revision + 1, revision);
        if (tx.safe_integer(result.changes, 'revision allocation changes') !== 1) malformed();
        return revision;
    }

    #renormalize_recency(): void {
        const tx = this.#write_tx();
        const rows = tx.prepare('SELECT path, recency_order FROM entries ORDER BY recency_order, path').all();
        if (BigInt(rows.length) >= SQLITE_MAX_INTEGER) throw sqlite_file_state_counter_error();
        const temporaryStart = SQLITE_MAX_INTEGER - BigInt(rows.length) + 1n;
        const update = tx.prepare('UPDATE entries SET recency_order = ? WHERE path = ?');
        for (let index = rows.length - 1; index >= 0; index -= 1) {
            const result = update.run(temporaryStart + BigInt(index), text(rows[index].path));
            if (tx.safe_integer(result.changes, 'temporary recency update changes') !== 1) malformed();
        }
        for (let index = 0; index < rows.length; index += 1) {
            const result = update.run(BigInt(index + 1), text(rows[index].path));
            if (tx.safe_integer(result.changes, 'recency update changes') !== 1) malformed();
        }
        const next = BigInt(rows.length + 1);
        const result = tx.prepare(`UPDATE state_meta SET next_recency_order = ?
            WHERE singleton = 1`).run(next);
        if (tx.safe_integer(result.changes, 'recency metadata changes') !== 1) malformed();
    }

    allocate_recency_order(): bigint {
        const tx = this.#write_tx();
        let row = tx.prepare('SELECT next_recency_order FROM state_meta WHERE singleton = 1').get();
        if (!row) return malformed();
        let recency = sqlite_bigint(row.next_recency_order);
        if (recency >= MAX_VALIDATED_RECENCY) {
            this.#renormalize_recency();
            row = tx.prepare('SELECT next_recency_order FROM state_meta WHERE singleton = 1').get();
            if (!row) return malformed();
            recency = sqlite_bigint(row.next_recency_order);
        }
        const result = tx.prepare(`UPDATE state_meta SET next_recency_order = ?
            WHERE singleton = 1 AND next_recency_order = ?`).run(recency + 1n, recency);
        if (tx.safe_integer(result.changes, 'recency allocation changes') !== 1) malformed();
        return recency;
    }

    set_absence_revision(revision: number): void {
        const tx = this.#write_tx();
        const safeRevision = safe_input_integer(revision);
        const next = this.metadata().nextRevision;
        if (safeRevision >= next) malformed();
        const result = tx.prepare(`UPDATE state_meta SET absence_revision = ?
            WHERE singleton = 1`).run(safeRevision);
        if (tx.safe_integer(result.changes, 'absence revision changes') !== 1) malformed();
    }

    set_updated_at(timestamp: number): void {
        const tx = this.#write_tx();
        const safeTimestamp = safe_input_integer(timestamp, 0, Number.MAX_SAFE_INTEGER);
        const result = tx.prepare(`UPDATE state_meta
            SET store_updated_at_ms = CASE
                WHEN store_updated_at_ms IS NULL OR store_updated_at_ms < ? THEN ?
                ELSE store_updated_at_ms END
            WHERE singleton = 1`).run(safeTimestamp, safeTimestamp);
        if (tx.safe_integer(result.changes, 'store timestamp changes') !== 1) malformed();
    }

    /** A successful compare-and-set replaces no authority stages. Recheck
     * every old page in this transaction, including pages about to retire. */
    replace_state(value: PersistedKeyedStateEntry, proposal: CapturedFileState): void {
        const tx = this.#write_tx();
        const prior = tx.prepare('SELECT state_json, has_pending_edits FROM entries WHERE path = ?').get(value.path);
        if (prior) {
            const json = text(prior.state_json);
            const paged = pages_active(tx) ? read_draft_pages(tx, value.path, json, this.#verified) : undefined;
            const pending = integer(tx, prior.has_pending_edits, 'pending edits', 0, 1) === 1;
            if (paged && !pending) malformed();
            if (!paged || paged.json !== undefined) {
                const current = this.#decode_draft(paged?.json ?? json, paged?.digest);
                if (state_has_pending_edits(current.state) !== pending) malformed();
            }
        }
        if (!this.#write_entry_row(value, proposal)) this.#check_retirement = true;
    }

    #write_entry_row(value: PersistedKeyedStateEntry, proposal?: CapturedFileState): boolean {
        const prepared = proposal && value.hasPendingEdits && value.stateJson === proposal.json
            ? prepared_pages.get(proposal) : undefined;
        if (prepared) validate_metadata(value);
        const state = prepared ? undefined : validate_entry(value);
        const promote = state === undefined || stored_pending_edits_version(state) === 3;
        if (promote || (state as PerFileState).structuralRekeyIntent !== undefined) {
            this.#check_legacy_writers(value.path, promote);
        }
        const tx = this.#write_tx();
        const active = pages_active(tx);
        const bytes = promote ? Buffer.byteLength(value.stateJson) : 0;
        const keep = active && bytes >= KEEP_PAGED_AT_BYTES
            && (bytes >= PAGE_DRAFT_AT_BYTES || !!tx.prepare('SELECT 1 FROM draft_pages WHERE entry_path = ? LIMIT 1').get(value.path));
        const paged = keep || (bytes >= PAGE_DRAFT_AT_BYTES && this.#enable_pages())
            ? prepared ?? split_draft(value.stateJson) : undefined;
        const copy = value.copyProvenance;
        const result = tx.prepare(`INSERT INTO entries (
            path, state_revision, state_json, has_pending_edits,
            authority_commit_sequence, authority_revision, physical_revision,
            projection_revision, physical_digest, recency_order, updated_at_ms,
            touched_at_ms, recovery_entry_id, recovery_record_id, copy_id,
            copy_source_path, copy_source_revision
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET
            state_revision = excluded.state_revision,
            state_json = excluded.state_json,
            has_pending_edits = excluded.has_pending_edits,
            authority_commit_sequence = excluded.authority_commit_sequence,
            authority_revision = excluded.authority_revision,
            physical_revision = excluded.physical_revision,
            projection_revision = excluded.projection_revision,
            physical_digest = excluded.physical_digest,
            recency_order = excluded.recency_order,
            updated_at_ms = excluded.updated_at_ms,
            touched_at_ms = excluded.touched_at_ms,
            recovery_entry_id = excluded.recovery_entry_id,
            recovery_record_id = excluded.recovery_record_id,
            copy_id = excluded.copy_id,
            copy_source_path = excluded.copy_source_path,
            copy_source_revision = excluded.copy_source_revision`).run(
            value.path,
            value.stateRevision,
            paged?.manifest ?? value.stateJson,
            value.hasPendingEdits ? 1 : 0,
            value.authority.commitSequence,
            value.authority.authorityRevision,
            value.authority.physicalRevision,
            value.authority.projectionRevision,
            value.authority.physicalDigest ?? null,
            recency_input(value.recencyOrder),
            safe_input_timestamp(value.updatedAtMs),
            safe_input_timestamp(value.touchedAtMs),
            value.recoveryEntryId,
            value.recoveryRecordId ?? null,
            copy?.id ?? null,
            copy?.sourcePath ?? null,
            copy?.sourceRevision ?? null,
        );
        if (this.#tx.safe_integer(result.changes, 'entry write changes') !== 1) malformed();
        // The entry must exist before its pages. Foreign keys cascade on delete.
        if (paged) {
            replace_draft_pages(tx, value.path, paged.contents);
            this.#remember_verified(paged.digest);
        } else if (active) {
            const removed = tx.prepare('DELETE FROM draft_pages WHERE entry_path = ?').run(value.path);
            if (Number(removed.changes)) this.#check_retirement = true;
        }
        if (prepared && !paged) this.#remember_verified('inline:' + prepared.digest);
        return promote;
    }

    /** A v3 writer may still need to retire an accepted Save on any workbook.
     * Leave this generation inline until the old holder has finished. */
    #enable_pages(): boolean {
        const tx = this.#write_tx();
        const previous = tx.prepare(`SELECT DISTINCT s.process_id FROM entry_leases l
            JOIN writer_sessions s ON l.writer_session_id = s.writer_session_id
            WHERE l.lease_id GLOB ? AND l.lease_id NOT GLOB ?`)
            .all(VERSIONED_ENTRY_LEASE_PREFIX + '*', PAGED_ENTRY_LEASE_PREFIX + '*');
        if (previous.some(row => writer_may_be_running(integer(tx, row.process_id, 'lease owner', 1)))) return false;
        const result = tx.prepare(`UPDATE state_meta SET min_reader_protocol = 3, max_reader_protocol = 3
            WHERE singleton = 1 AND min_reader_protocol = 2 AND max_reader_protocol = 2
            AND min_writer_protocol = 1 AND max_writer_protocol = 1`).run();
        if (Number(result.changes) !== 1) return false;
        tx.prepare(DRAFT_PAGES_SQL).run();
        return true;
    }

    /**
     * Switch the reader fence in the very transaction that installs the
     * first v3 draft or retires the last. Only our ordinary store negotiates
     * these profiles. Never rewrite a custom protocol range or a session.
     */
    #check_legacy_writers(path: string, promote: boolean): void {
        const tx = this.#write_tx();
        // Once the fence is up no previous build can accept a Save.
        // A new draft on an idle lease's path belongs to a current writer.
        if (this.#version_reader_active()) return;
        // An earlier binary that already accepted a Save has no remaining
        // database transaction before replacing the workbook. Its coordinator
        // keeps a lease until it has also cleared the accepted draft. The
        // fence affects the entire database, so let every such Save finish,
        // including on other paths. Crashed processes can leave leases behind.
        const leases = tx.prepare(`SELECT DISTINCT s.process_id, l.current_entry_path
            FROM entry_leases l JOIN writer_sessions s ON s.writer_session_id = l.writer_session_id
            WHERE l.writer_session_id <> ? AND l.lease_id NOT GLOB ?
            AND (s.last_activity_at_ms >= ? OR EXISTS (
                SELECT 1 FROM entries WHERE path = l.current_entry_path AND has_pending_edits = 1
            ))`).all(this.#writerSessionId, VERSIONED_ENTRY_LEASE_PREFIX + '*', this.#now() - 10 * 60_000);
        let other = false;
        for (const lease of leases) {
            const pid = integer(tx, lease.process_id, 'lease owner', 1);
            // A wall-clock correction can make a live lease predate boot.
            // With an accepted draft, age alone never rules out a paused Save.
            if (!writer_may_be_running(pid)) continue;
            if (lease.current_entry_path === path) {
                throw sqlite_file_state_protocol_error({ operation: 'legacy-cell-writer' });
            }
            other = true;
        }
        if (!promote) return;
        if (other) throw sqlite_file_state_protocol_error({ operation: 'legacy-database-writer' });
        const changed = tx.prepare(`UPDATE state_meta SET min_reader_protocol = 2, max_reader_protocol = 2
            WHERE singleton = 1 AND min_reader_protocol = max_reader_protocol AND min_reader_protocol IN (1, 2)
            AND min_writer_protocol = 1 AND max_writer_protocol = 1`).run();
        if (tx.safe_integer(changed.changes, 'reader fence changes') !== 1) malformed();
    }

    #version_reader_active(): boolean {
        return !!this.#write_tx().prepare(`SELECT 1 FROM state_meta WHERE singleton = 1
            AND min_reader_protocol IN (2, 3) AND min_reader_protocol = max_reader_protocol
            AND min_writer_protocol = 1 AND max_writer_protocol = 1`).get();
    }

    /** Only the final entry and stage set determines the reader requirement.
     * A rekey can remove the last paged entry and then write it at a new path. */
    finish(): void {
        if (!this.#check_retirement || !this.#version_reader_active()) return;
        const tx = this.#write_tx();
        if (pages_active(tx)) {
            if (tx.prepare('SELECT 1 FROM draft_pages LIMIT 1').get()) return;
            // The last manifest may have lost all its pages.
            if (tx.prepare(`SELECT 1 FROM entries WHERE has_pending_edits = 1 AND CASE
                WHEN json_valid(state_json) THEN json_extract(state_json, '$.pendingEdits.version') = 4
                ELSE 1 END LIMIT 1`).get()) return;
            tx.prepare('DROP TABLE draft_pages').run();
            tx.prepare('UPDATE state_meta SET min_reader_protocol = 2, max_reader_protocol = 2 WHERE singleton = 1').run();
        }
        tx.prepare(`UPDATE state_meta SET min_reader_protocol = 1, max_reader_protocol = 1
            WHERE singleton = 1 AND NOT EXISTS (
                SELECT 1 FROM entries WHERE has_pending_edits = 1
                    AND CASE WHEN json_valid(state_json)
                        THEN json_extract(state_json, '$.pendingEdits.version') = 3 ELSE 1 END
            ) AND NOT EXISTS (
                SELECT 1 FROM authority_stages WHERE next_state_json IS NOT NULL
                    AND CASE WHEN json_valid(next_state_json)
                        THEN json_extract(next_state_json, '$.pendingEdits.version') = 3 ELSE 1 END
            )`).run();
    }

    write_entry(value: PersistedCompleteKeyedStateEntry): void {
        const ids = new Set<string>();
        for (const stage of value.stages) {
            validate_stage(stage);
            if (ids.has(stage.id)) malformed();
            ids.add(stage.id);
        }
        const promoted = this.#write_entry_row(value.entry);
        this.write_authority_stages(value.entry.path, value.stages, promoted);
    }

    insert_empty_entry(value: PersistedKeyedStateEntryMetadata): void {
        validate_metadata(value);
        if (value.hasPendingEdits) malformed();
        const result = this.#write_tx().prepare(`INSERT INTO entries (
            path, state_revision, state_json, has_pending_edits,
            authority_commit_sequence, authority_revision, physical_revision,
            projection_revision, physical_digest, recency_order, updated_at_ms,
            touched_at_ms, recovery_entry_id, recovery_record_id, copy_id,
            copy_source_path, copy_source_revision
        ) VALUES (?, ?, '{}', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            value.path,
            value.stateRevision,
            value.authority.commitSequence,
            value.authority.authorityRevision,
            value.authority.physicalRevision,
            value.authority.projectionRevision,
            value.authority.physicalDigest ?? null,
            recency_input(value.recencyOrder),
            safe_input_timestamp(value.updatedAtMs),
            safe_input_timestamp(value.touchedAtMs),
            value.recoveryEntryId,
            value.recoveryRecordId ?? null,
            value.copyProvenance?.id ?? null,
            value.copyProvenance?.sourcePath ?? null,
            value.copyProvenance?.sourceRevision ?? null,
        );
        if (this.#tx.safe_integer(result.changes, 'empty entry insert changes') !== 1) malformed();
    }

    write_entry_metadata(value: PersistedKeyedStateEntryMetadata): void {
        validate_metadata(value);
        const copy = value.copyProvenance;
        const result = this.#write_tx().prepare(`UPDATE entries SET
            state_revision = ?, has_pending_edits = ?,
            authority_commit_sequence = ?, authority_revision = ?,
            physical_revision = ?, projection_revision = ?, physical_digest = ?,
            recency_order = ?, updated_at_ms = ?, touched_at_ms = ?,
            recovery_entry_id = ?, recovery_record_id = ?, copy_id = ?,
            copy_source_path = ?, copy_source_revision = ?
            WHERE path = ?`).run(
            value.stateRevision,
            value.hasPendingEdits ? 1 : 0,
            value.authority.commitSequence,
            value.authority.authorityRevision,
            value.authority.physicalRevision,
            value.authority.projectionRevision,
            value.authority.physicalDigest ?? null,
            recency_input(value.recencyOrder),
            safe_input_timestamp(value.updatedAtMs),
            safe_input_timestamp(value.touchedAtMs),
            value.recoveryEntryId,
            value.recoveryRecordId ?? null,
            copy?.id ?? null,
            copy?.sourcePath ?? null,
            copy?.sourceRevision ?? null,
            value.path,
        );
        if (this.#tx.safe_integer(result.changes, 'entry metadata changes') !== 1) malformed();
    }

    write_authority_stages(
        path: string,
        stages: readonly PersistedAuthorityStageRecord[],
        keeps_v3 = false,
    ): void {
        const tx = this.#write_tx();
        const ids = new Set<string>();
        for (const stage of stages) {
            validate_stage(stage);
            if (ids.has(stage.id)) malformed();
            ids.add(stage.id);
        }
        tx.prepare('DELETE FROM authority_stages WHERE entry_path = ?').run(path);
        const insert = tx.prepare(`INSERT INTO authority_stages (
            entry_path, stage_id, kind, ordinal, expected_state_revision,
            expected_commit_sequence, next_state_json, physical_digest, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        for (const stage of stages) {
            const json = stage.nextState === undefined ? null : stringify_stored_per_file_state(stage.nextState);
            if (stage.nextState !== undefined && stored_pending_edits_version(stage.nextState) === 3) {
                this.#check_legacy_writers(path, true);
                keeps_v3 = true;
            }
            const result = insert.run(
                path,
                stage.id,
                stage.kind,
                stage.ordinal,
                stage.expectedStateRevision,
                stage.expectedCommitSequence,
                json,
                stage.physicalDigest ?? null,
                stage.createdAt,
            );
            if (tx.safe_integer(result.changes, 'authority stage insert changes') !== 1) malformed();
        }
        // An entry or stage we just installed still needs the fence.
        // Avoid a database-wide JSON scan on each versioned keystroke.
        if (!keeps_v3) this.#check_retirement = true;
    }

    delete_authority_stages_before(boundary: number): boolean {
        const tx = this.#write_tx();
        const safeBoundary = safe_input_integer(
            boundary,
            Number.MIN_SAFE_INTEGER,
            Number.MAX_SAFE_INTEGER,
        );
        // Unrelated writes must leave unreadable drafts and their stages intact.
        const stale = tx.prepare(`SELECT DISTINCT entry_path FROM authority_stages INDEXED BY authority_stages_by_age
            WHERE created_at_ms < ?`).all(safeBoundary);
        let changed = false;
        for (const row of stale) {
            const path = row.entry_path;
            // The index can be damaged on its own.
            if (typeof path !== 'string') continue;
            try {
                if (this.#possible_draft(path)) this.read_entry(path);
                else this.read_authority_stages(path);
            } catch (error) {
                if (row_damage(error)) continue;
                throw error;
            }
            tx.prepare(`UPDATE entries SET copy_id = NULL, copy_source_path = NULL, copy_source_revision = NULL
                WHERE path = ? AND copy_id IS NOT NULL`).run(path);
            tx.prepare('DELETE FROM authority_stages WHERE entry_path = ? AND created_at_ms < ?').run(path, safeBoundary);
            changed = true;
        }
        if (changed) this.#check_retirement = true;
        return changed;
    }

    delete_entry(path: string): void {
        this.#write_tx().prepare('DELETE FROM entries WHERE path = ?').run(path);
        this.#check_retirement = true;
    }

    insert_lease(lease_id: string, path: string): void {
        if (typeof lease_id !== 'string' || lease_id.length === 0) malformed();
        const tx = this.#write_tx();
        const meta = tx.prepare(`SELECT coordination_generation FROM state_meta
            WHERE singleton = 1`).get();
        if (!meta) return malformed();
        const generation = integer(tx, meta.coordination_generation, 'coordination generation', 1);
        const acquiredAt = safe_input_integer(this.#now(), 0, Number.MAX_SAFE_INTEGER);
        const result = tx.prepare(`INSERT INTO entry_leases (
            lease_id, writer_session_id, current_entry_path, acquired_at_ms,
            acquired_generation
        ) VALUES (?, ?, ?, ?, ?)`).run(
            PAGED_ENTRY_LEASE_PREFIX + lease_id,
            this.#writerSessionId,
            path,
            acquiredAt,
            generation,
        );
        if (tx.safe_integer(result.changes, 'lease insert changes') !== 1) malformed();
    }

    move_leases(source_paths: readonly string[], destination_path: string): void {
        const tx = this.#write_tx();
        const update = tx.prepare(`UPDATE entry_leases SET current_entry_path = ?
            WHERE current_entry_path = ?`);
        for (const source of new Set(source_paths)) {
            if (source !== destination_path) update.run(destination_path, source);
        }
    }

    delete_lease(lease_id: string): boolean {
        const tx = this.#write_tx();
        const result = tx.prepare(`DELETE FROM entry_leases
            WHERE writer_session_id = ? AND lease_id = ?`).run(
            this.#writerSessionId,
            PAGED_ENTRY_LEASE_PREFIX + lease_id,
        );
        return tx.safe_integer(result.changes, 'lease delete changes') === 1;
    }
}

export function create_sqlite_file_state_read_repository(
    tx: SqliteReadTransactionContext,
    options: SqliteFileStateRepositoryOptions,
): KeyedStateReadTransaction {
    const repository = new SqliteFileStateRepository(tx, options);
    return {
        metadata: () => repository.metadata(),
        entry_exists: (path) => repository.entry_exists(path),
        read_entry_metadata: (path) => repository.read_entry_metadata(path),
        read_entry: (path) => repository.read_entry(path),
        read_authority_stages: (path) => repository.read_authority_stages(path),
        count_entries: () => repository.count_entries(),
        entry_paths: (limit) => repository.entry_paths(limit),
        paths_with_pending_edits: () => repository.paths_with_pending_edits(),
        paths_with_authority_stages: () => repository.paths_with_authority_stages(),
        paths_leased_here: () => repository.paths_leased_here(),
    };
}

export function create_sqlite_file_state_write_repository(
    tx: SqliteWriteTransactionContext,
    options: SqliteFileStateRepositoryOptions,
): KeyedStateWriteTransaction & { finish(): void } {
    const repository = new SqliteFileStateRepository(tx, options);
    return {
        finish: () => repository.finish(),
        can_evict: (path) => repository.can_evict(path),
        replace_state: (entry, proposal) => repository.replace_state(entry, proposal),
        metadata: () => repository.metadata(),
        entry_exists: (path) => repository.entry_exists(path),
        read_entry_metadata: (path) => repository.read_entry_metadata(path),
        read_entry: (path) => repository.read_entry(path),
        read_authority_stages: (path) => repository.read_authority_stages(path),
        count_entries: () => repository.count_entries(),
        entry_paths: (limit) => repository.entry_paths(limit),
        paths_with_pending_edits: () => repository.paths_with_pending_edits(),
        paths_with_authority_stages: () => repository.paths_with_authority_stages(),
        paths_leased_here: () => repository.paths_leased_here(),
        allocate_revision: () => repository.allocate_revision(),
        allocate_recency_order: () => repository.allocate_recency_order(),
        set_absence_revision: (revision) => repository.set_absence_revision(revision),
        set_updated_at: (timestamp) => repository.set_updated_at(timestamp),
        write_entry: (value) => repository.write_entry(value),
        insert_empty_entry: (value) => repository.insert_empty_entry(value),
        write_entry_metadata: (value) => repository.write_entry_metadata(value),
        write_authority_stages: (path, stages) => repository.write_authority_stages(path, stages),
        delete_authority_stages_before: (boundary) => repository.delete_authority_stages_before(boundary),
        delete_entry: (path) => repository.delete_entry(path),
        insert_lease: (leaseId, path) => repository.insert_lease(leaseId, path),
        move_leases: (sourcePaths, destinationPath) => repository.move_leases(sourcePaths, destinationPath),
        delete_lease: (leaseId) => repository.delete_lease(leaseId),
    };
}

/** One `entries` row as the maintenance inspector sees it. */
export interface SqliteFileStateInspectionRow {
    readonly path: string;
    /** Bytes of stored state, as SQLite measures the payload itself. */
    readonly sizeBytes: number;
    readonly hasPendingEdits: boolean;
    /** A lease belonging to the caller's own session, so it is certainly live. */
    readonly isLeasedHere: boolean;
    readonly hasAuthorityStages: boolean;
    readonly updatedAtMs?: number;
    readonly touchedAtMs?: number;
}

/**
 * Scan every entry for the maintenance inspector.
 *
 * Read payloads only to disambiguate possible hidden drafts and unreadable stages.
 * Size is `length(CAST(... AS BLOB))` rather than `length(...)`: on a TEXT
 * column the latter counts characters, so any non-ASCII payload would be
 * reported smaller than the bytes it actually occupies.
 */
export function scan_sqlite_file_state_inspection(
    tx: SqliteReadTransactionContext,
    writerSessionId: string,
): readonly SqliteFileStateInspectionRow[] {
    const repository = new SqliteFileStateRepository(tx, { writerSessionId });
    const active = pages_active(tx);
    const extra = active ? ` + (SELECT COALESCE(SUM(length(CAST(p.payload AS BLOB))), 0)
        FROM draft_pages p WHERE p.entry_path = e.path)` : '';
    return tx.prepare(`SELECT e.path, e.has_pending_edits, ${possible_unsaved_work(active)} AS possible,
        CASE WHEN typeof(e.updated_at_ms) = 'integer'
            AND e.updated_at_ms BETWEEN 0 AND 9007199254740991 THEN e.updated_at_ms END AS updated_at_ms,
        CASE WHEN typeof(e.touched_at_ms) = 'integer'
            AND e.touched_at_ms BETWEEN 0 AND 9007199254740991 THEN e.touched_at_ms END AS touched_at_ms,
        COALESCE(length(CAST(e.state_json AS BLOB)), 0)${extra} AS size_bytes,
        EXISTS(SELECT 1 FROM entry_leases l WHERE l.current_entry_path = e.path
            AND l.writer_session_id = ?) AS is_leased_here,
        EXISTS(SELECT 1 FROM authority_stages s WHERE s.entry_path = e.path) AS has_stages
        FROM entries e ORDER BY e.path`).all(writerSessionId)
        .map((row) => {
            const updatedAtMs = optional_integer(tx, row.updated_at_ms, 'updated at');
            const touchedAtMs = optional_integer(tx, row.touched_at_ms, 'touched at');
            const path = text(row.path);
            let hasPendingEdits = row.has_pending_edits !== 0n;
            let hasAuthorityStages = row.has_stages === 1n;
            if (hasAuthorityStages || (!hasPendingEdits && row.possible === 1n)) {
                const draft = repository.draft_in(path);
                hasPendingEdits ||= draft !== 'none';
                // A commit reads the whole entry first, so none can be in flight here.
                if (draft === 'damaged') hasAuthorityStages = false;
            }
            return {
                path,
                sizeBytes: integer(tx, row.size_bytes, 'entry size', 0, Number.MAX_SAFE_INTEGER),
                hasPendingEdits,
                isLeasedHere: integer(tx, row.is_leased_here, 'own lease flag', 0, 1) === 1,
                hasAuthorityStages,
                ...(updatedAtMs === undefined ? {} : { updatedAtMs }),
                ...(touchedAtMs === undefined ? {} : { touchedAtMs }),
            };
        });
}
