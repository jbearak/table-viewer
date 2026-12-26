import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    create_keyed_authority_store,
    type AuthorityFileStateStore,
    type KeyedFileStatePersistence,
    type KeyedStateReadTransaction,
    type KeyedStateWriteTransaction,
} from '../state';
import {
    open_sqlite_file_state_persistence,
    open_sqlite_file_state_store,
    recover_stale_sqlite_coordination,
} from '../sqlite-file-state-persistence';
import { SqliteFileStateError } from '../sqlite-file-state-errors';
import { inspect_sqlite_recovery_gate, recognize_sqlite_initialization_candidate } from '../sqlite-open-recovery';
import { file_state_store_contract } from './file-state-store-contract';
import { stringify_stored_per_file_state, type PerFileState } from '../types';
import { split_draft } from '../sqlite-draft-pages';
import { XlsxCellVersions } from '../xlsx-cell-versions';
import { build_fixture_xlsx } from './helpers/xlsx-structure-fixture';
import { SqliteTestDatabase } from './helpers/sqlite-test-database';

let tempDirectory: string;
let databaseCounter = 0;
let databases: SqliteTestDatabase[];

function freshDatabase(options: ConstructorParameters<typeof SqliteTestDatabase>[1] = {}) {
    const database = new SqliteTestDatabase(
        path.join(tempDirectory, `store-${databaseCounter++}`, 'file-state.sqlite3'),
        options,
    );
    databases.push(database);
    return database;
}

function deferredStore(
    database: SqliteTestDatabase,
    maxStoredFiles = 10_000,
): AuthorityFileStateStore {
    let opened: ReturnType<SqliteTestDatabase['openPersistence']> | undefined;
    const getOpened = (): ReturnType<SqliteTestDatabase['openPersistence']> => (
        opened ??= database.openPersistence()
    );
    const deferred: KeyedFileStatePersistence = {
        runtime_key: database.runtimeKey,
        canonicalization_revision_policy: 'allocate-revision-when-target-absent',
        read_transaction: (body) => getOpened().then((persistence) => persistence.read_transaction(body)),
        write_transaction: (kind, body) => getOpened().then((persistence) => (
            persistence.write_transaction(kind, body)
        )),
        close: async () => (await getOpened()).close(),
    };
    return create_keyed_authority_store(deferred, () => maxStoredFiles);
}

function instrumentPayloadIo(persistence: KeyedFileStatePersistence) {
    const counts = { reads: 0, writes: 0, replacements: 0 };
    const readTx = (tx: KeyedStateReadTransaction): KeyedStateReadTransaction => ({
        ...tx,
        read_entry(entryPath) {
            counts.reads += 1;
            return tx.read_entry(entryPath);
        },
    });
    const writeTx = (tx: KeyedStateWriteTransaction): KeyedStateWriteTransaction => ({
        ...tx,
        read_entry(entryPath) {
            counts.reads += 1;
            return tx.read_entry(entryPath);
        },
        replace_state: tx.replace_state && ((value, proposal) => {
            counts.replacements += 1;
            tx.replace_state!(value, proposal);
        }),
        write_entry(value) {
            counts.writes += 1;
            tx.write_entry(value);
        },
    });
    return {
        counts,
        persistence: {
            ...persistence,
            read_transaction: (body) => persistence.read_transaction((tx) => body(readTx(tx))),
            write_transaction: (kind, body) => persistence.write_transaction(
                kind,
                (tx) => body(writeTx(tx)),
            ),
        } satisfies KeyedFileStatePersistence,
        reset() {
            counts.reads = 0;
            counts.writes = 0;
            counts.replacements = 0;
        },
    };
}

beforeEach(async () => {
    tempDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tv-sqlite-store-'));
    databases = [];
});

afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.allSettled(databases.map((database) => database.close()));
    await fs.promises.rm(tempDirectory, { recursive: true, force: true });
});

file_state_store_contract('SQLite backend', () => {
    const database = freshDatabase();
    return {
        create: (max = 10_000) => deferredStore(database, max),
        createIndependent: (max = 10_000) => deferredStore(database, max),
        seedEnvelope: (envelope) => database.seedEnvelope(envelope),
        inspect: () => database.inspect(),
        failNextWrite: () => database.failNextWrite(),
    };
}, {
    allocateRevisionWhenCanonicalTargetAbsent: true,
});

function reader_protocol(database: DatabaseSync) {
    return database.prepare('SELECT min_reader_protocol FROM state_meta').get()!.min_reader_protocol;
}

function large_draft(count = 6000) {
    const versions = new XlsxCellVersions();
    const raw = build_fixture_xlsx({ sheets: [{ name: 'Data', body: '<sheetData/>' }] });
    const cell = versions.pin(raw, { t: 'e', v: '#DIV/0!' });
    const over = versions.pin(raw, { v: '1' });
    const entry = { value: '#DIV/0!', base: '1', storedValue: { value: '#DIV/0!', cell, over } };
    const cells = Object.fromEntries(Array.from({ length: count }, (_, row) => [row + ':0', entry]));
    return versions.durable({ pendingEdits: [{ sheetName: 'Data', cells }] });
}

describe('SQLite file-state persistence', () => {
    it('offers to reset a view stored as the wrong type while another draft has pages', async () => {
        const database = freshDatabase();
        const first = await open_sqlite_file_state_store(database.databasePath, database.options);
        await first.store.compare_and_set('/paged.xlsx', 0, large_draft());
        await first.store.compare_and_set('/view.csv', 0, { activeSheetIndex: 7 });
        await first.close();
        // One flipped bit in the row's header turns the 22 characters into a BLOB.
        const bytes = fs.readFileSync(database.databasePath);
        const json = bytes.indexOf('{"activeSheetIndex":7}');
        const type = bytes.lastIndexOf(13 + 2 * 22, bytes.lastIndexOf('/view.csv', json));
        expect(json - type).toBeLessThan(40);
        bytes[type]! ^= 1;
        fs.writeFileSync(database.databasePath, bytes);
        const opened = await open_sqlite_file_state_store(database.databasePath, database.options);
        try {
            const failure = await opened.store.read('/view.csv').catch(error => error);
            const reset = await opened.store.prepare_saved_view_reset!(failure);
            expect(reset).toBeTypeOf('function');
            await (reset as (is_current: () => boolean) => Promise<void>)(() => true);
            expect((await opened.store.read('/view.csv')).state).toEqual({});
            expect((await opened.store.read('/paged.xlsx')).state).toEqual(large_draft());
        } finally {
            await opened.close();
        }
    });

    it('keeps a large draft in reusable pages and reconstructs a conflicting or reopened snapshot', async () => {
        const database = freshDatabase();
        const opened = await open_sqlite_file_state_store(database.databasePath, database.options);
        const direct = new DatabaseSync(database.databasePath);
        const file = '/paged.xlsx';
        const draft = large_draft();
        try {
            const first = await opened.store.compare_and_set(file, 0, draft);
            expect(first.type).toBe('committed');
            expect(reader_protocol(direct)).toBe(3);
            const pages = () => direct.prepare('SELECT digest FROM draft_pages').all().map(page => page.digest);
            const prior = new Set(pages());
            expect(prior.size).toBeGreaterThan(5);
            const proposed = await opened.store.read(file);
            // A new edit in the ordinary map moves the start of all the old restores.
            const more = { value: '1.25', base: '0', baseDigest: '4'.repeat(64) };
            const current = proposed.state as PerFileState;
            current.pendingEdits![0]!.cells['0:1'] = more;
            current.pendingEdits![0]!.cells['1:1'] = more;
            const result = await opened.store.compare_and_set(file, proposed.revision, current);
            expect(result.type).toBe('committed');
            const shared = pages().filter(id => prior.has(id));
            expect(shared.length).toBeGreaterThan(prior.size / 2);
            const stale = await opened.store.compare_and_set(file, proposed.revision, {});
            expect(stale.type).toBe('conflict');
            expect((stale.snapshot.state as PerFileState).pendingEdits![0]!.cells['0:1']).toEqual(more);
            expect((stale.snapshot.state as PerFileState).pendingEdits![0]!.cells['0:0']).toEqual(draft.pendingEdits![0]!.cells['0:0']);
            // A second base stops the ordinary entries sharing one encoded digest.
            current.pendingEdits![0]!.cells['1:1'] = { ...more, baseDigest: '5'.repeat(64) };
            const mixed = await opened.store.compare_and_set(file, result.snapshot.revision, current);
            expect(mixed.type).toBe('committed');
            const inventory = await opened.maintenance.inspect();
            expect(inventory.entries[0]!.sizeBytes).toBeGreaterThan(512 * 1024);
        } finally { direct.close(); await opened.close(); }

        const fresh = await open_sqlite_file_state_store(database.databasePath, database.options);
        const reader = new DatabaseSync(database.databasePath);
        try {
            const recovered = await fresh.store.read(file);
            const cells = (recovered.state as PerFileState).pendingEdits![0]!.cells;
            expect(cells['0:1']).toMatchObject({ value: '1.25', baseDigest: '4'.repeat(64) });
            expect(cells['1:1']).toMatchObject({ value: '1.25', baseDigest: '5'.repeat(64) });
            expect(cells['5999:0']).toEqual(draft.pendingEdits![0]!.cells['5999:0']);
            const versions = new XlsxCellVersions();
            versions.observe(recovered.state);
            expect(versions.size).toBe(2);
            const inline = { pendingEdits: [{ sheetName: 'Data', cells: { '0:1': cells['0:1']! } }] };
            const next = await fresh.store.compare_and_set(file, recovered.revision, inline);
            expect(next.type).toBe('committed');
            expect(reader_protocol(reader)).toBe(2);
            expect(reader.prepare("SELECT 1 FROM sqlite_schema WHERE name='draft_pages'").get()).toBeUndefined();
            expect((await fresh.store.compare_and_set(file, next.snapshot.revision, {})).type).toBe('committed');
            expect(reader_protocol(reader)).toBe(1);
        } finally { reader.close(); await fresh.close(); }
    });

    it('looks for a few files at a time when listing, and matches each answer to its entry', async () => {
        const database = freshDatabase();
        const asked: string[] = [];
        const waiting: (() => void)[] = [];
        let most = 0;
        const opened = await open_sqlite_file_state_store(database.databasePath, database.options, undefined, {
            fileExists: (file) => new Promise((resolve) => {
                asked.push(file);
                waiting.push(() => resolve(!file.includes('gone')));
                most = Math.max(most, waiting.length);
            }),
        });
        try {
            const untitled = 'tableViewer.resource.v1:untitled';
            const files = Array.from({ length: 100 }, (_, index) => `/${index % 3 ? 'here' : 'gone'}-${index}.csv`);
            for (const file of [...files, untitled]) {
                await opened.store.compare_and_set(file, 0, { activeSheetIndex: 0 });
            }

            let listed = false;
            const listing = opened.maintenance.inspect().finally(() => { listed = true; });
            // Newest first, so answers come back out of order.
            await vi.waitUntil(() => { waiting.pop()?.(); return listed; }, { interval: 0 });
            const { entries } = await listing;

            expect(most).toBeGreaterThan(1);
            expect(most).toBeLessThan(files.length / 2);
            expect(asked.sort()).toEqual([...files].sort());
            expect(entries.map((entry) => entry.path)).toEqual([...files, untitled].sort());
            for (const entry of entries) expect(entry.isMissing).toBe(entry.path.includes('gone'));
        } finally { await opened.close(); }
    });

    it('keeps the schema stable near the paging threshold and never merges a stale change', async () => {
        const database = freshDatabase();
        const first = await open_sqlite_file_state_store(database.databasePath, database.options);
        const second = await open_sqlite_file_state_store(database.databasePath, database.options);
        const direct = new DatabaseSync(database.databasePath);
        const file = '/paste.xlsx';
        const draft = (length: number) => ({
            pendingEdits: [{ sheetName: 'Data', cells: Object.fromEntries(Array.from({ length }, (_, index) => [
                index + ':0', { value: '🚲'.repeat(26), base: '0', baseDigest: 'b'.repeat(64) },
            ])) }],
        });
        const cookie = () => direct.prepare('PRAGMA schema_version').get()!.schema_version;
        try {
            const initial = cookie();
            const inline = await first.store.compare_and_set(file, 0, draft(3000));
            expect(cookie()).toBe(initial);
            const pager = await second.store.compare_and_set(file, inline.snapshot.revision, draft(5000));
            expect(reader_protocol(direct)).toBe(3);
            const active = cookie();
            const conflict = await first.store.compare_and_set(file, inline.snapshot.revision, draft(10));
            expect(conflict).toMatchObject({ type: 'conflict', snapshot: { revision: pager.snapshot.revision } });
            expect(Object.keys((conflict.snapshot.state as PerFileState).pendingEdits![0]!.cells)).toHaveLength(5000);
            const kept = await second.store.compare_and_set(file, pager.snapshot.revision, draft(3000));
            expect(cookie()).toBe(active);
            expect(reader_protocol(direct)).toBe(3);
            const saved = await first.store.read(file);
            expect((saved.state as PerFileState).pendingEdits![0]!.cells['2999:0']).toMatchObject({ value: '🚲'.repeat(26) });
            await first.store.compare_and_set(file, kept.snapshot.revision, draft(100));
            expect(reader_protocol(direct)).toBe(2);
        } finally { direct.close(); await first.close(); await second.close(); }
    });

    it('rolls back the whole draft, including the optional schema, on a failed commit', async () => {
        const database = freshDatabase();
        let fail = false;
        const opened = await open_sqlite_file_state_store(database.databasePath, {
            ...database.options,
            hooks: { onEvent(event) { if (fail && event === 'after-callback') throw new Error('interrupted'); } },
        });
        const direct = new DatabaseSync(database.databasePath);
        const file = '/draft.xlsx';
        const draft = large_draft();
        try {
            fail = true;
            await expect(opened.store.compare_and_set(file, 0, draft)).rejects.toThrow();
            expect(reader_protocol(direct)).toBe(1);
            expect(direct.prepare("SELECT 1 FROM sqlite_schema WHERE name='draft_pages'").get()).toBeUndefined();
            fail = false;
            const first = await opened.store.compare_and_set(file, 0, draft);
            expect(first.type).toBe('committed');
            const revision = first.snapshot.revision;
            fail = true;
            await expect(opened.store.compare_and_set(file, revision, { ...draft, activeSheetIndex: 2 })).rejects.toThrow();
            await expect(opened.store.compare_and_set(file, revision, {})).rejects.toThrow();
            expect(reader_protocol(direct)).toBe(3);
            fail = false;
            const recovered = await opened.store.read(file);
            expect(recovered.revision).toBe(revision);
            expect(recovered.state).not.toHaveProperty('activeSheetIndex');
            expect((recovered.state as PerFileState).pendingEdits![0]!.cells['0:0']).toEqual(draft.pendingEdits![0]!.cells['0:0']);
        } finally { direct.close(); await opened.close(); }
    });

    it.each(['lost', 'changed', 'extra', 'reordered', 'detached', 'incomplete', 'no'])('refuses to read or overwrite a draft with %s pages', async (damage) => {
        const database = freshDatabase();
        const opened = await open_sqlite_file_state_store(database.databasePath, database.options);
        const direct = new DatabaseSync(database.databasePath);
        const file = '/draft.xlsx';
        const other = '/healthy.xlsx';
        const healthy = large_draft(1);
        try {
            const first = await opened.store.compare_and_set(file, 0, large_draft());
            expect(reader_protocol(direct)).toBe(3);
            const revision = first.snapshot.revision;
            await opened.store.read(file);
            const json = direct.prepare('SELECT state_json FROM entries').get()!.state_json as string;
            const manifest = JSON.parse(json);
            const pages = manifest.pendingEdits.pages;
            expect(pages.length).toBeGreaterThan(2);
            if (damage === 'no') direct.exec('DELETE FROM draft_pages');
            if (damage === 'lost') direct.prepare('DELETE FROM draft_pages WHERE digest=?').run(pages[0]);
            if (damage === 'changed') {
                // Leave the revision, metadata and page length intact.
                direct.prepare("UPDATE draft_pages SET payload='!' || substr(payload, 2) WHERE digest=?").run(pages[1]);
            }
            if (damage === 'extra') direct.prepare("INSERT INTO draft_pages VALUES (?, ?, 'wrong')").run(file, 'z'.repeat(43));
            if (damage === 'detached') direct.exec("UPDATE entries SET state_json = '{}', has_pending_edits = 0");
            if (damage === 'incomplete') {
                // All page hashes match, but the cell references can no longer be resolved.
                const { cellVersionPages: _versions, ...incomplete } = large_draft();
                const broken = split_draft(stringify_stored_per_file_state(incomplete));
                direct.prepare('UPDATE entries SET state_json=?').run(broken.manifest);
                direct.exec('DELETE FROM draft_pages');
                const insert = direct.prepare('INSERT INTO draft_pages VALUES (?, ?, ?)');
                for (const [id, text] of broken.contents) insert.run(file, id, text);
            }
            if (damage === 'reordered') {
                [pages[0], pages[1]] = [pages[1], pages[0]];
                direct.prepare('UPDATE entries SET state_json=?').run(JSON.stringify(manifest));
            }
            await expect(opened.store.read(file)).rejects.toMatchObject({ category: 'malformed-state' });
            await expect(opened.store.compare_and_set(file, revision, {})).rejects.toMatchObject({ category: 'malformed-state' });
            expect(direct.prepare('SELECT state_revision FROM entries').get()!.state_revision).toBe(revision);
            await opened.store.compare_and_set(other, 0, healthy);
        } finally { direct.close(); await opened.close(); }
        expect(recognize_sqlite_initialization_candidate(database.databasePath, database.options.identity).recognized).toBe(false);
        const reader = new DatabaseSync(database.databasePath);
        const stored = () => [reader.prepare('SELECT * FROM entries WHERE path = ?').get(file),
            reader.prepare('SELECT * FROM draft_pages').all()];
        const before = stored();
        const fresh = await open_sqlite_file_state_store(database.databasePath, database.options, () => 1);
        try {
            const { store } = fresh;
            const lease = await store.lease_entry!(other, key => key);
            const restored = await store.read(other);
            expect(restored.state).toEqual(healthy);
            const edit = await store.compare_and_set(other, restored.revision, large_draft(2));
            expect(edit.type).toBe('committed');
            await store.stage_authority_transaction(other, {
                id: 'save', kind: 'physical', ordinal: 0, expectedStateRevision: edit.snapshot.revision,
                expectedCommitSequence: 0, nextState: {},
            });
            const save = await store.finalize_authority_transaction(other, 'save');
            expect(save.type).toBe('finalized');
            const again = await store.compare_and_set(other, save.snapshot.revision, healthy);
            expect(again.type).toBe('committed');
            expect((await store.compare_and_set(other, again.snapshot.revision, {})).type).toBe('committed');
            await lease.release();
            expect((await store.compare_and_set('/new', (await store.read('/new')).revision, {})).type).toBe('committed');
            await expect(fresh.store.lease_entry!(file, key => key)).rejects.toThrow("can't read the unsaved edits");
            const paths = [file];
            expect((await fresh.maintenance.preview({ kind: 'paths', paths })).pendingEditPaths).toEqual(paths);
            expect((await fresh.maintenance.trim({ paths, confirmedPendingEditPaths: [] })).skippedUnconfirmedPaths).toEqual(paths);
            expect(stored()).toEqual(before);
            expect((await fresh.maintenance.trim({ paths, confirmedPendingEditPaths: paths })).deletedPaths).toEqual(paths);
        } finally { reader.close(); await fresh.close(); }
    });

    it('rechecks inline version references after a different payload replaces verified bytes at the same revision', async () => {
        const database = freshDatabase();
        const opened = await open_sqlite_file_state_store(database.databasePath, database.options);
        const direct = new DatabaseSync(database.databasePath);
        const file = '/inline.xlsx';
        try {
            const draft = large_draft(2200);
            const { snapshot } = await opened.store.compare_and_set(file, 0, draft);
            expect(reader_protocol(direct)).toBe(2);
            await opened.store.read(file);
            const { cellVersionPages: _versions, ...broken } = draft;
            direct.prepare('UPDATE entries SET state_json = ?').run(stringify_stored_per_file_state(broken));
            await expect(opened.store.read(file)).rejects.toThrow("can't read the unsaved edits");
            await expect(opened.store.compare_and_set(file, snapshot.revision, {})).rejects.toMatchObject({ category: 'malformed-state' });
        } finally { direct.close(); await opened.close(); }
    });

    it.each(['entry', 'stage'])('retains the reader requirement on malformed %s JSON when discarding another draft', async kind => {
        const database = freshDatabase();
        const opened = await open_sqlite_file_state_store(database.databasePath, database.options);
        const direct = new DatabaseSync(database.databasePath);
        try {
            const draft = large_draft(1);
            const { store } = opened;
            await store.compare_and_set('/a', 0, draft);
            const { snapshot } = await store.compare_and_set('/b', 0, draft);
            direct.exec('PRAGMA ignore_check_constraints = ON');
            if (kind === 'entry') direct.exec("UPDATE entries SET state_json = '{' WHERE path = '/a'");
            else {
                await store.compare_and_set('/a', (await store.read('/a')).revision, {});
                direct.prepare("INSERT INTO authority_stages VALUES ('/a', 's', 'physical', 0, 1, 0, '{', NULL, ?)").run(Date.now());
            }
            expect(reader_protocol(direct)).toBe(2);
            expect((await store.compare_and_set('/b', snapshot.revision, {})).type).toBe('committed');
            expect(reader_protocol(direct)).toBe(2);
        } finally { direct.close(); await opened.close(); }
    });

    it('keeps the prior reader live on another workbook and retries paging after it closes', async () => {
        const database = freshDatabase();
        const opened = await open_sqlite_file_state_store(database.databasePath, database.options);
        const direct = new DatabaseSync(database.databasePath);
        try {
            // A v3 holder from before paging. Even a clock change must not
            // let a newer writer interrupt its post-write cleanup.
            direct.prepare(`INSERT INTO writer_sessions (
                writer_session_id, client_kind, client_version, negotiated_protocol, process_id,
                opened_at_ms, last_activity_at_ms, opened_generation
            ) VALUES ('inline', 'test', 'previous', 1, ?, 1, 1, 1)`).run(process.pid);
            direct.exec("INSERT INTO entry_leases VALUES ('cell-versions:prior', 'inline', '/other.xlsx', 0, 1)");
            const file = '/large.xlsx';
            const draft = large_draft();
            const inline = await opened.store.compare_and_set(file, 0, draft);
            expect(inline.type).toBe('committed');
            expect(reader_protocol(direct)).toBe(2);
            expect(direct.prepare("SELECT 1 FROM sqlite_schema WHERE name='draft_pages'").get()).toBeUndefined();
            direct.exec("DELETE FROM entry_leases WHERE writer_session_id='inline'");
            const paged = await opened.store.compare_and_set(file, inline.snapshot.revision, draft);
            expect(paged.type).toBe('committed');
            expect(reader_protocol(direct)).toBe(3);
            expect((await opened.store.read(file)).revision).toBe(paged.snapshot.revision);
        } finally { direct.close(); await opened.close(); }
    });

    it('keeps pending authority stages intact across a state replacement and retires readers in order', async () => {
        const database = freshDatabase();
        const opened = await open_sqlite_file_state_store(database.databasePath, database.options);
        const direct = new DatabaseSync(database.databasePath);
        const file = '/stage.xlsx';
        const draft = large_draft();
        try {
            const first = await opened.store.compare_and_set(file, 0, draft);
            const revision = first.snapshot.revision;
            expect(await opened.store.stage_authority_transaction(file, {
                id: 'undo', kind: 'projection', ordinal: 1, expectedStateRevision: revision,
                expectedCommitSequence: 0, nextState: draft,
            })).toEqual({ type: 'staged' });
            const staged = () => direct.prepare('SELECT stage_id, next_state_json FROM authority_stages').get();
            const held = staged();
            expect(held?.stage_id).toBe('undo');
            expect((await opened.store.compare_and_set(file, revision, {})).type).toBe('committed');
            expect(reader_protocol(direct)).toBe(2);
            expect(staged()).toEqual(held);
            await opened.store.discard_authority_transaction(file, 'undo');
            expect(reader_protocol(direct)).toBe(1);
        } finally { direct.close(); await opened.close(); }
    });

    it('carries pages through a VS Code rekey, then trims only confirmed drafts', async () => {
        const database = freshDatabase();
        const options = {
            ...database.options,
            identity: {
                ...database.options.identity,
                productKind: 'vscode' as const, schemaKind: 'direct-vscode' as const, clientProfileId: 'profile',
            },
        };
        const opened = await open_sqlite_file_state_store(database.databasePath, options);
        const file = '/lower.xlsx';
        try {
            const state = large_draft();
            await opened.store.compare_and_set('/LOWER.xlsx', 0, state);
            await opened.store.compare_and_set('/other.xlsx', 0, state);
            await opened.store.canonicalize_path!(file, path => path.toLowerCase());
            const unconfirmed = await opened.maintenance.trim({ paths: [file], confirmedPendingEditPaths: [] });
            expect(unconfirmed.skippedUnconfirmedPaths).toEqual([file]);
            const first = await opened.maintenance.trim({ paths: ['/other.xlsx'], confirmedPendingEditPaths: ['/other.xlsx'] });
            expect(first.deletedPaths).toEqual(['/other.xlsx']);
        } finally { await opened.close(); }
        const fresh = await open_sqlite_file_state_store(database.databasePath, options);
        try {
            const snapshot = await fresh.store.read(file);
            expect(Object.keys((snapshot.state as PerFileState).pendingEdits![0]!.cells)).toHaveLength(6000);
            expect((await fresh.maintenance.trim({ paths: [file], confirmedPendingEditPaths: [file] })).deletedPaths).toEqual([file]);
            const direct = new DatabaseSync(database.databasePath);
            try {
                expect(reader_protocol(direct)).toBe(1);
                expect(direct.prepare("SELECT 1 FROM sqlite_schema WHERE name='draft_pages'").get()).toBeUndefined();
            } finally { direct.close(); }
        } finally { await fresh.close(); }
    });

    it.each([false, true])('protects an accepted draft from a previous build (idle %s)', async (idle) => {
        const database = freshDatabase();
        const opened = await open_sqlite_file_state_store(database.databasePath, database.options);
        const direct = new DatabaseSync(database.databasePath);
        const file = '/busy.xlsx';
        // A wall-clock jump can make a live writer's accepted draft look older than boot.
        const activity = idle ? 1 : Date.now();
        const accepted = { pendingEdits: [{ sheetName: 'Data', cells: { '0:0': { value: '7', base: '0' } } }] };
        const newer = { pendingEdits: [{ sheetName: 'Data', cells: {
            '0:0': { value: '8', base: '0', baseDigest: 'a'.repeat(64) },
        } }] };
        try {
            await opened.store.compare_and_set(file, 0, accepted);
            const { revision } = await opened.store.read(file);
            direct.prepare(`INSERT INTO writer_sessions (
                writer_session_id, client_kind, client_version, negotiated_protocol, process_id,
                opened_at_ms, last_activity_at_ms, opened_generation
            ) VALUES ('prior', 'test', 'old', 1, ?, ?, ?, 1)`).run(process.pid, activity, activity);
            direct.prepare(`INSERT INTO entry_leases VALUES ('bare-legacy-id', 'prior', ?, 0, 1)`).run(file);
            await expect(opened.store.compare_and_set(file, revision, newer)).rejects.toMatchObject({
                category: 'protocol', metadata: { operation: 'legacy-cell-writer' },
            });
            // A database-wide fence must also let the accepted Save on
            // this file clean up before an unrelated workbook promotes.
            const other = '/another.xlsx';
            const initial = await opened.store.read(other);
            await expect(opened.store.compare_and_set(other, initial.revision, newer)).rejects.toMatchObject({
                category: 'protocol', metadata: { operation: 'legacy-database-writer' },
            });
            expect(await opened.store.read(other)).toEqual(initial);
            expect(await opened.store.read(file)).toEqual({ state: accepted, revision });
            if (idle) {
                // The peer finishes its Save, leaving only an idle lease.
                await opened.store.compare_and_set(file, revision, {});
                expect((await opened.store.compare_and_set(other, initial.revision, newer)).type).toBe('committed');
                return;
            }
            // A closed writer can't complete a pending write. Its lease may outlive it.
            direct.exec("DELETE FROM writer_sessions WHERE writer_session_id = 'prior'");
            expect((await opened.store.compare_and_set(file, revision, newer)).type).toBe('committed');
            expect((await opened.store.read(file)).state).toEqual(newer);
        } finally {
            direct.close();
            await opened.close();
        }
    });

    it('persists one atomic cell version directory and fences older readers only while needed', async () => {
        const database = freshDatabase();
        const versions = new XlsxCellVersions();
        const raw = build_fixture_xlsx({ sheets: [{ name: 'Data', body: '<sheetData/>' }] });
        const cell = versions.pin(raw, { t: 'e', v: '#N/A' });
        const over = versions.pin(raw, { v: '1' });
        const entry = { value: '#N/A', base: '1', storedValue: { value: '#N/A', cell, over } };
        const draft = versions.durable({ pendingEdits: [{ sheetName: 'Data', cells: { '0:0': entry } }] });
        const reader = () => {
            const db = new DatabaseSync(database.databasePath, { readOnly: true });
            try {
                return db.prepare('SELECT min_reader_protocol FROM state_meta').get()!.min_reader_protocol;
            } finally { db.close(); }
        };
        const opened = await open_sqlite_file_state_store(database.databasePath, database.options);
        try {
            expect(reader()).toBe(1);
            for (const path of ['/a.xlsx', '/b.xlsx']) {
                expect((await opened.store.compare_and_set(path, 0, draft)).type).toBe('committed');
                expect(reader()).toBe(2);
            }
        } finally { await opened.close(); }
        const fresh = await open_sqlite_file_state_store(database.databasePath, database.options);
        try {
            for (const path of ['/a.xlsx', '/b.xlsx']) {
                expect(reader()).toBe(2);
                const { revision, state } = await fresh.store.read(path);
                expect(state).toEqual(draft);
                const changed = draft.cellVersionPages![0]!.replace('#N/A', '#VALUE!');
                await expect(fresh.store.compare_and_set(path, revision, { ...draft, cellVersionPages: [changed] }))
                    .rejects.toMatchObject({ category: 'malformed-state' });
                expect(await fresh.store.read(path)).toEqual({ state: draft, revision });
                const recovered = new XlsxCellVersions();
                recovered.observe(state);
                expect(recovered.get(cell)).toEqual({ t: 'e', v: '#N/A' });
                expect((await fresh.store.compare_and_set(path, revision, {})).type).toBe('committed');
            }
            expect(reader()).toBe(1);
        } finally { await fresh.close(); }
    });
    it('opens through no-clobber initialization and exposes keyed authority', async () => {
        const database = freshDatabase();
        const opened = await open_sqlite_file_state_store(database.databasePath, database.options);
        expect(opened.persistence.canonicalization_revision_policy)
            .toBe('allocate-revision-when-target-absent');
        expect(Object.keys(opened.store).sort()).toEqual([
            'canonicalize_path',
            'cleanup_authority_transactions',
            'compare_and_set',
            'copy_entry_if_absent',
            'discard_authority_transaction',
            'finalize_authority_transaction',
            'inspect_authority_transaction',
            'lease_entry',
            'prepare_saved_view_reset',
            'read',
            'read_authority',
            'stage_authority_transaction',
            'touch',
        ]);
        await opened.close();
    });

    it('uses one nondefault supported protocol for initialization, runtime, and stale recovery', async () => {
        const database = freshDatabase();
        await database.initialize();
        const direct = new DatabaseSync(database.databasePath);
        direct.prepare(`UPDATE state_meta SET min_reader_protocol = ?, max_reader_protocol = ?,
            min_writer_protocol = ?, max_writer_protocol = ? WHERE singleton = 1`).run(7, 7, 7, 7);
        direct.close();

        const options = { ...database.options, supportedProtocol: 7 };
        const opened = await open_sqlite_file_state_store(database.databasePath, options);
        try {
            // A custom protocol has no negotiated reader for versioned drafts.
            await expect(opened.store.compare_and_set('/large.xlsx', 0, large_draft()))
                .rejects.toMatchObject({ category: 'malformed-state' });
            const reader = new DatabaseSync(database.databasePath);
            try {
                expect(reader_protocol(reader)).toBe(7);
                expect(reader.prepare("SELECT 1 FROM sqlite_schema WHERE name='draft_pages'").get()).toBeUndefined();
            } finally { reader.close(); }
        } finally { await opened.close(); }
        await expect(recover_stale_sqlite_coordination(
            database.databasePath,
            options,
            { allProcessesClosed: true },
        )).resolves.toBe(2);

        await expect(open_sqlite_file_state_persistence(database.databasePath, {
            ...options,
            initialization: { supportedProtocol: 6 },
        })).rejects.toMatchObject({
            category: 'protocol',
            metadata: { operation: 'supported-protocol-configuration', protocol: 7 },
        });
    });

    it('transfers one continuous shared gate token into the interned runtime', async () => {
        const database = freshDatabase();
        let initializationToken: string | undefined;
        let runtimeToken: string | undefined;
        const persistence = await open_sqlite_file_state_persistence(database.databasePath, {
            ...database.options,
            initialization: {
                onEvent(event) {
                    if (event === 'winner-validated') {
                        [initializationToken] = inspect_sqlite_recovery_gate(
                            database.databasePath,
                        ).readerTokenIds;
                    }
                },
            },
            hooks: {
                onEvent(event) {
                    if (event === 'before-session-register') {
                        [runtimeToken] = inspect_sqlite_recovery_gate(
                            database.databasePath,
                        ).readerTokenIds;
                    }
                },
            },
        });
        expect(initializationToken).toBeDefined();
        expect(runtimeToken).toBe(initializationToken);
        expect(inspect_sqlite_recovery_gate(database.databasePath).readerTokenIds)
            .toEqual([initializationToken]);
        await persistence.close();
        expect(inspect_sqlite_recovery_gate(database.databasePath).readerTokenIds).toEqual([]);
    });

    it('closes the adopted database when runtime option validation fails', async () => {
        const database = freshDatabase();
        await expect(open_sqlite_file_state_persistence(database.databasePath, {
            ...database.options,
            clientKind: '',
        })).rejects.toThrow(TypeError);
        expect(inspect_sqlite_recovery_gate(database.databasePath).readerTokenIds).toEqual([]);
        new DatabaseSync(database.databasePath).close();
    });

    it('sanitizes public directory-creation failures', async () => {
        const database = freshDatabase();
        const nativeMessage = `permission denied: ${database.databasePath}`;
        vi.spyOn(fs.promises, 'mkdir').mockRejectedValueOnce(Object.assign(new Error(nativeMessage), {
            code: 'EROFS',
        }));
        try {
            await open_sqlite_file_state_persistence(database.databasePath, database.options);
            throw new Error('expected sanitized failure');
        } catch (error) {
            expect(error).toBeInstanceOf(SqliteFileStateError);
            expect((error as SqliteFileStateError).category).toBe('readonly');
            expect((error as Error).message).not.toContain(database.databasePath);
            expect((error as Error).message).not.toContain(nativeMessage);
            expect((error as Error & { cause?: unknown }).cause).toBeUndefined();
        }
    });

    it('keeps metadata-only operations free of entry payload I/O', async () => {
        const database = freshDatabase();
        const underlying = await database.openPersistence();
        const instrumented = instrumentPayloadIo(underlying);
        const store = create_keyed_authority_store(instrumented.persistence);
        await store.compare_and_set('/entry', 0, { activeSheetIndex: 1 });

        instrumented.reset();
        await store.read_authority('/entry');
        await store.touch!('/entry');
        await store.stage_authority_transaction('/entry', {
            id: 'stage',
            kind: 'projection',
            ordinal: 1,
            expectedStateRevision: 1,
            expectedCommitSequence: 0,
        });
        await store.discard_authority_transaction('/entry', 'stage');
        expect(instrumented.counts).toEqual({ reads: 0, writes: 0, replacements: 0 });
    });

    it('reads metadata without decoding the logical state payload', async () => {
        const database = freshDatabase();
        const persistence = await database.openPersistence();
        const store = create_keyed_authority_store(persistence);
        await store.compare_and_set('/metadata.csv', 0, { activeSheetIndex: 1 });

        const direct = new DatabaseSync(database.databasePath);
        direct.prepare('UPDATE entries SET state_json = ? WHERE path = ?').run(
            JSON.stringify({ activeSheetIndex: 'invalid-logical-payload' }),
            '/metadata.csv',
        );
        direct.close();

        await expect(persistence.read_transaction((tx) => tx.read_entry_metadata('/metadata.csv')))
            .resolves.toMatchObject({ path: '/metadata.csv', stateRevision: 1 });
        await expect(persistence.read_transaction((tx) => tx.read_entry('/metadata.csv')))
            .rejects.toMatchObject({ category: 'malformed-state' });
        await persistence.close();
    });

    it('bounds ordinary payload reads and copy reads to requested entries', async () => {
        const database = freshDatabase();
        const underlying = await database.openPersistence();
        const instrumented = instrumentPayloadIo(underlying);
        const store = create_keyed_authority_store(instrumented.persistence);
        for (let index = 0; index < 25; index += 1) {
            await store.compare_and_set(`/entry-${index}`, 0, { activeSheetIndex: index });
        }

        instrumented.reset();
        await store.read('/entry-12');
        expect(instrumented.counts).toEqual({ reads: 1, writes: 0, replacements: 0 });

        instrumented.reset();
        await store.compare_and_set('/entry-12', 13, { activeSheetIndex: 99 });
        expect(instrumented.counts).toEqual({ reads: 0, writes: 0, replacements: 1 });

        instrumented.reset();
        await store.copy_entry_if_absent!('/entry-12', '/copy', 'bounded-copy');
        expect(instrumented.counts.reads).toBeLessThanOrEqual(3);
        expect(instrumented.counts.writes).toBe(1);
    });

    it('renormalizes recency transactionally before SQLite integer exhaustion', async () => {
        const database = freshDatabase();
        const store = deferredStore(database);
        await store.compare_and_set('/old', 0, { activeSheetIndex: 1 });
        await store.compare_and_set('/new', 0, { activeSheetIndex: 2 });
        const direct = new DatabaseSync(database.databasePath);
        direct.prepare('UPDATE state_meta SET next_recency_order = ? WHERE singleton = 1')
            .run(BigInt(Number.MAX_SAFE_INTEGER));
        direct.close();

        await store.touch!('/old');
        expect(Object.keys(database.inspect().entries)).toEqual(['/new', '/old']);
        expect((await store.read('/old')).revision).toBe(1);
    });

    it('drains semantic operations admitted before close', async () => {
        const database = freshDatabase();
        const opened = await open_sqlite_file_state_store(database.databasePath, database.options);
        const first = opened.store.compare_and_set('/first', 0, { activeSheetIndex: 1 });
        const second = opened.store.compare_and_set('/second', 0, { activeSheetIndex: 2 });
        const closing = opened.close();

        await expect(first).resolves.toMatchObject({ type: 'committed' });
        await expect(second).resolves.toMatchObject({ type: 'committed' });
        await expect(closing).resolves.toBeUndefined();
        expect(database.inspect().entries).toMatchObject({
            '/first': { revision: 1 },
            '/second': { revision: 2 },
        });
    });

    it('uses metadata, stage-age, and lease indexes without selecting state JSON', async () => {
        const database = freshDatabase();
        await database.initialize();
        const direct = new DatabaseSync(database.databasePath, { readOnly: true });
        const plans = [
            direct.prepare('EXPLAIN QUERY PLAN SELECT path FROM entries ORDER BY recency_order, path').all(),
            direct.prepare(`EXPLAIN QUERY PLAN SELECT DISTINCT entry_path
                FROM authority_stages INDEXED BY authority_stages_by_age
                WHERE created_at_ms < ?`).all(1000),
            direct.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM entry_leases
                WHERE current_entry_path = ? LIMIT 1`).all('/entry'),
        ].flat().map((row) => String(row.detail)).join('\n');
        direct.close();

        expect(plans).toContain('entries_by_recency');
        expect(plans).toContain('authority_stages_by_age');
        expect(plans).toContain('entry_leases_by_path');
        expect(plans).not.toMatch(/SCAN entries(?! USING COVERING INDEX)/);
        expect(plans).not.toContain('state_json');
    });

    it('answers what a write asks about the other entries from indexes', async () => {
        const database = freshDatabase();
        const opened = await open_sqlite_file_state_store(database.databasePath, database.options, () => 2);
        await opened.store.compare_and_set('/first', 0, { activeSheetIndex: 1 });
        await opened.store.compare_and_set('/second', 0, { activeSheetIndex: 2 });

        // The statements the store itself prepares, for a write that evicts.
        const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
        await opened.store.compare_and_set('/third', 0, { activeSheetIndex: 3 });
        const queries = [...new Set(prepare.mock.calls.map(([sql]) => sql))]
            .filter((sql) => /^\s*SELECT/i.test(sql));
        prepare.mockRestore();
        await opened.close();
        expect(Object.keys(database.inspect().entries)).toEqual(['/second', '/third']);

        const direct = new DatabaseSync(database.databasePath, { readOnly: true });
        const plans = queries
            .flatMap((sql) => direct.prepare(`EXPLAIN QUERY PLAN ${sql}`).all())
            .map((row) => String(row.detail));
        direct.close();

        const used = plans.join('\n');
        expect(used).toContain('entries_by_recency');
        expect(used).toContain('entry_leases_by_session');
        expect(used).toContain('entries_with_pending_edits');
        expect(plans.filter((plan) => /^SCAN (entries|e|entry_leases)\b(?!.* COVERING INDEX)/.test(plan))).toEqual([]);
    });
});
