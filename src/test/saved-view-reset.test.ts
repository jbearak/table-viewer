import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { open_sqlite_file_state_store, type OpenedSqliteFileStateStore } from '../sqlite-file-state-persistence';
import { recognize_sqlite_initialization_candidate } from '../sqlite-open-recovery';
import { SqliteFileStateError } from '../sqlite-file-state-errors';
import { stringify_stored_per_file_state } from '../types';
import { attach_viewer, profile_for } from '../viewer-controller';
import { SqliteTestDatabase } from './helpers/sqlite-test-database';
import { fake_viewer_host } from './mocks/host-ports';
import * as vscode from './mocks/vscode';
import { sheet_edits } from './pending-edits-helper';

let directory: string;
let file: string;
let database: SqliteTestDatabase;
let opened: OpenedSqliteFileStateStore;
let peer: DatabaseSync;
const damage = '{"activeSheetIndex":"oops"}';
const draft = { pendingEdits: sheet_edits({ '0:0': { value: 'changed', base: 'original' } }) };

beforeEach(async () => {
    vscode.__reset();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-saved-view-'));
    file = path.join(directory, 'table.csv');
    database = new SqliteTestDatabase(path.join(directory, 'file-state.sqlite3'));
    opened = await open_sqlite_file_state_store(database.databasePath, database.options);
    await opened.store.compare_and_set(file, 0, { activeSheetIndex: 1 });
    await opened.store.compare_and_set('/other.csv', 0, { activeSheetIndex: 2 });
    await opened.store.compare_and_set('/draft.csv', 0, draft);
    peer = new DatabaseSync(database.databasePath);
    peer.prepare(`UPDATE entries SET state_json = ?, authority_commit_sequence = 5,
        authority_revision = 5, physical_revision = 5, recovery_entry_id = 'old' WHERE path = ?`).run(damage, file);
});

afterEach(async () => {
    for (const panel of vscode.__getPanels()) panel.dispose();
    peer.close();
    await opened.close();
    fs.rmSync(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
});

function row() {
    const statement = peer.prepare('SELECT * FROM entries WHERE path = ?');
    statement.setReadBigInts(true);
    return statement.get(file);
}

function viewer(dialog: () => Promise<'reset' | 'cancel'> = vi.fn(async () => 'reset' as const)) {
    const bytes = Buffer.from('A,B\noriginal,2\n');
    vscode.__setStatImplementation(async () => ({ size: bytes.length, mtime: 1 }));
    vscode.__setReadFileImplementation(async () => bytes);
    const panel = vscode.window.createWebviewPanel('tableViewer.editor', 'table');
    const close = vi.fn(() => panel.dispose());
    const error = vi.fn();
    const controller = attach_viewer(
        panel as unknown as Parameters<typeof attach_viewer>[0],
        vscode.Uri.file(file) as unknown as Parameters<typeof attach_viewer>[1],
        opened.store, profile_for(file, fake_viewer_host.config),
        { ...fake_viewer_host, ui: { ...fake_viewer_host.ui, show_saved_view_reset_dialog: dialog, show_error: error } },
        { requestClose: close },
    );
    panel.onDidDispose(() => controller.dispose());
    const ready = panel.__receive({ type: 'ready' });
    const loaded = () => expect(panel.__messages).toContainEqual(expect.objectContaining({ type: 'workbookSnapshot' }));
    return { panel, ready, loaded, close, error, dialog };
}

it('opens other views and drafts after launch and clears an unreadable view through Stored File State', async () => {
    await opened.close();
    peer.prepare('UPDATE entries SET touched_at_ms = 9223372036854775807 WHERE path = ?').run(file);
    opened = await open_sqlite_file_state_store(database.databasePath, database.options);
    expect((await opened.store.read('/other.csv')).state).toEqual({ activeSheetIndex: 2 });
    expect((await opened.store.read('/draft.csv')).state).toEqual(draft);
    await expect(opened.store.read(file)).rejects.toMatchObject({ category: 'counter' });
    const { entries } = await opened.maintenance.inspect();
    expect(entries).toHaveLength(3);
    expect(entries.find(entry => entry.path === file)?.touchedAtMs).toBeUndefined();
    const paths = entries.map(entry => entry.path);
    const preview = await opened.maintenance.preview({ kind: 'paths', paths });
    expect(preview.pendingEditPaths).toEqual(['/draft.csv']);
    const result = await opened.maintenance.trim({ paths, confirmedPendingEditPaths: [] });
    expect([...result.deletedPaths].sort()).toEqual(['/other.csv', file].sort());
    expect((await opened.store.read('/draft.csv')).state).toEqual(draft);
});

it.each(['shape', 'timestamp', 'truncated'] as const)('resets only the damaged view (%s) and opens with fresh authority', async kind => {
    if (kind === 'timestamp') {
        peer.prepare("UPDATE entries SET state_json = '{}', updated_at_ms = 9223372036854775807 WHERE path = ?").run(file);
    }
    if (kind === 'truncated') {
        peer.exec('PRAGMA ignore_check_constraints = ON');
        peer.prepare("UPDATE entries SET state_json = '{' WHERE path = ?").run(file);
        peer.exec('PRAGMA ignore_check_constraints = OFF');
    }
    await opened.close();
    opened = await open_sqlite_file_state_store(database.databasePath, database.options);
    const others = () => peer.prepare('SELECT * FROM entries WHERE path <> ? ORDER BY path').all(file);
    const untouched = others();
    const view = viewer();
    await view.ready;
    await vi.waitFor(view.loaded);
    expect(view.dialog).toHaveBeenCalledOnce();
    expect(view.error).not.toHaveBeenCalled();
    expect(row()?.recovery_entry_id).toBe(file);
    expect(row()?.authority_revision).toBe(1n);
    expect(peer.prepare('SELECT absence_revision FROM state_meta').get()?.absence_revision).toBeGreaterThan(3);
    expect(others()).toEqual(untouched);
});

it('closes on cancel without changing the row', async () => {
    const before = row();
    const view = viewer(vi.fn(async () => 'cancel' as const));
    await view.ready;
    await vi.waitFor(() => expect(view.close).toHaveBeenCalledOnce());
    expect(view.dialog).toHaveBeenCalledOnce();
    expect(view.error).not.toHaveBeenCalled();
    expect(row()).toEqual(before);
});

it.each(['repaired', 'edited', 'staged', 'closed', 'a damaged draft'] as const)('ignores reset after the file is %s', async change => {
    let answer!: (choice: 'reset') => void;
    const view = viewer(vi.fn(() => new Promise<'reset'>(resolve => { answer = resolve; })));
    await vi.waitFor(() => expect(view.dialog).toHaveBeenCalledOnce());
    if (change === 'closed') view.panel.dispose();
    if (change === 'repaired') peer.prepare("UPDATE entries SET state_json = '{}' WHERE path = ?").run(file);
    if (change === 'edited') peer.prepare(`UPDATE entries SET has_pending_edits = 1,
        state_json = (SELECT state_json FROM entries WHERE path = '/draft.csv') WHERE path = ?`).run(file);
    if (change === 'a damaged draft') peer.prepare(`UPDATE entries SET has_pending_edits = 1,
        state_json = json_set(state_json, '$.pendingEdits', json('{}')) WHERE path = ?`).run(file);
    if (change === 'staged') peer.prepare(`INSERT INTO authority_stages VALUES
        (?, 'working', 'physical', 0, 1, 5, NULL, NULL, ?)`).run(file, Date.now());
    const before = row();
    answer('reset');
    await view.ready;
    if (change === 'repaired' || change === 'edited') await vi.waitFor(view.loaded);
    if (change === 'staged' || change === 'a damaged draft') {
        await vi.waitFor(() => expect(view.error).toHaveBeenCalledOnce(), { timeout: 5000 });
    }
    expect(view.dialog).toHaveBeenCalledOnce();
    expect(row()?.recovery_entry_id).toBe(before?.recovery_entry_id);
    expect(row()?.state_json).toBe(before?.state_json);
});

it('lets two viewers reset the same file without dropping the first new view', async () => {
    let answer!: (choice: 'reset') => void;
    const first = viewer(vi.fn(() => new Promise<'reset'>(resolve => { answer = resolve; })));
    await vi.waitFor(() => expect(first.dialog).toHaveBeenCalledOnce());
    const second = viewer();
    await vi.waitFor(second.loaded);
    const absence = () => peer.prepare('SELECT absence_revision FROM state_meta').get()?.absence_revision;
    const after_reset = absence();
    answer('reset');
    await vi.waitFor(first.loaded);
    expect(absence()).toBe(after_reset);
    expect(second.dialog).toHaveBeenCalledOnce();
});

it('keeps a damaged entry that another open view is using', async () => {
    const set_state = (json: string) => peer.prepare('UPDATE entries SET state_json = ? WHERE path = ?').run(json, file);
    set_state('{}');
    await vi.waitFor(viewer().loaded);
    set_state(damage);
    const second = viewer();
    await vi.waitFor(() => expect(second.close).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(second.dialog).not.toHaveBeenCalled();
    expect(second.error).toHaveBeenCalledOnce();
    expect(row()?.state_json).toBe(damage);
});

it('ignores reset once another view has started using the entry', async () => {
    const set_state = (json: string) => peer.prepare('UPDATE entries SET state_json = ? WHERE path = ?').run(json, file);
    let answer!: (choice: 'reset') => void;
    const first = viewer(vi.fn(() => new Promise<'reset'>(resolve => { answer = resolve; })));
    await vi.waitFor(() => expect(first.dialog).toHaveBeenCalledOnce());
    set_state('{}');
    await vi.waitFor(viewer().loaded);
    set_state(damage);
    answer('reset');
    await vi.waitFor(() => expect(first.close).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(first.error).toHaveBeenCalledOnce();
    expect(row()?.state_json).toBe(damage);
});

it('ignores an answer superseded by a watcher reload', async () => {
    const answers: ((choice: 'reset' | 'cancel') => void)[] = [];
    const view = viewer(() => new Promise(resolve => answers.push(resolve)));
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    const reload = vscode.__getWatchers()[0].__fireChange();
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[0]('reset');
    await view.ready;
    answers[1]('cancel');
    await reload;
    await vi.waitFor(() => expect(view.close).toHaveBeenCalledOnce());
    expect(row()?.state_json).toBe(damage);
});

it('offers reset only for a fresh, isolated view failure', async () => {
    const failure = await opened.store.read(file).catch(error => error);
    const prepare = opened.store.prepare_saved_view_reset!;
    expect(await prepare(failure)).toBeTypeOf('function');
    for (const category of ['contention', 'io', 'schema', 'protocol', 'corrupt', 'counter', 'malformed-state'] as const) {
        expect(await prepare(new SqliteFileStateError(category))).toBeUndefined();
    }
    peer.prepare(`INSERT INTO authority_stages VALUES
        (?, 'working', 'physical', 0, 1, 5, NULL, NULL, ?)`).run(file, Date.now());
    const staged = await opened.store.read(file).catch(error => error);
    expect(await prepare(staged)).toBeUndefined();
    peer.prepare('DELETE FROM authority_stages WHERE entry_path = ?').run(file);
    peer.prepare("UPDATE entries SET state_json = '{}' WHERE path = ?").run(file);
    expect(await prepare(failure)).toBe('retry');
});

it('keeps retention and copying independent of damaged views', async () => {
    await expect(opened.store.lease_entry!(file, key => key)).rejects.toMatchObject({ category: 'malformed-state' });
    await expect(opened.store.copy_entry_if_absent!(file, '/copy.csv', 'from')).rejects.toMatchObject({ category: 'malformed-state' });
    await expect(opened.store.copy_entry_if_absent!('/other.csv', file, 'to')).rejects.toMatchObject({ category: 'malformed-state' });
    peer.prepare('UPDATE entries SET updated_at_ms = 9223372036854775807 WHERE path = ?').run(file);
    peer.exec("INSERT INTO authority_stages VALUES ('/other.csv', 'old', 'physical', 0, 1, 0, NULL, NULL, 0)");
    await opened.store.cleanup_authority_transactions('/other.csv');
    expect(peer.prepare('SELECT count(*) AS n FROM authority_stages').get()?.n).toBe(0);
    await opened.close();
    opened = await open_sqlite_file_state_store(database.databasePath, database.options, () => 1);
    await opened.store.touch('/other.csv');
    expect(row()).toBeUndefined();
    expect((await opened.store.read('/draft.csv')).state).toEqual(draft);
});

it.each([
    ['wrong shape', "state_json = json_set(state_json, '$.activeSheetIndex', 'oops')"],
    ['cut-off text', "state_json = '{'"],
    ['bad authority', 'authority_revision = 6'],
    ['bad counter', 'updated_at_ms = 9223372036854775807'],
    ['invalid flag', 'has_pending_edits = 2'],
    ['cleared flag', 'has_pending_edits = 0'],
    ['cleared flag and cut-off text', "has_pending_edits = 0, state_json = substr(state_json, 1, length(state_json) - 1)"],
    ['cleared flag and escaped key', String.raw`has_pending_edits = 0, state_json = replace(state_json, 'pendingEdits', 'pending\u0045dits')`],
    ['cleared flag and NUL', `has_pending_edits = 0, state_json = '{"a":"' || char(0) || '",' || substr(state_json, 2)`],
    ['cleared flag and NUL after an object', `has_pending_edits = 0, state_json = '{"a":1}' || char(0) || substr(state_json, 2)`],
    ['unfinished structural save', `has_pending_edits = 0, state_json = '{"structuralRekeyIntent":{}}'`],
])('isolates unreadable edits and requires confirmation to clear them (%s)', async (_, damaged) => {
    await opened.close();
    peer.exec('PRAGMA ignore_check_constraints = ON');
    peer.prepare(`UPDATE entries SET state_json = (SELECT state_json FROM entries WHERE path = '/draft.csv'),
        has_pending_edits = 1 WHERE path = ?`).run(file);
    peer.prepare(`UPDATE entries SET ${damaged} WHERE path = ?`).run(file);
    expect_strict_refusal();
    await check_damaged_draft();
});

const stage = (id: string, next: string | null = null) => peer.prepare(`INSERT INTO authority_stages
    VALUES (?, ?, 'physical', 0, 1, 5, ?, NULL, 0)`).run(file, id, next);
const set_stage = (values: string) => peer.exec(`UPDATE authority_stages SET ${values} WHERE stage_id = 'old'`);

it.each([
    ['payload', () => set_stage("next_state_json = '{'")],
    // Within the store's own count, so only the entry shows that it's wrong.
    ['expected revision', () => set_stage('expected_state_revision = 2')],
    ['expected commit', () => set_stage('expected_commit_sequence = 6')],
    ['time', () => set_stage('created_at_ms = -1')],
    ['payload beside a readable stage', () => { set_stage("next_state_json = '{'"); stage('good'); }],
    ['payload on an unreadable view', () => {
        set_stage("next_state_json = '{'");
        peer.prepare('UPDATE entries SET state_json = ? WHERE path = ?').run(damage, file);
    }],
    ['nothing, but on an unreadable view', () =>
        peer.prepare('UPDATE entries SET state_json = ? WHERE path = ?').run(damage, file)],
    ['nothing, but on a copy newer than itself', () => peer.prepare(`UPDATE entries SET copy_id = 'copy',
        copy_source_path = '/other.csv', copy_source_revision = state_revision WHERE path = ?`).run(file)],
    ['nothing, but on unreadable edits', () => peer.prepare(`UPDATE entries SET has_pending_edits = 1,
        state_json = '{"pendingEdits":{}}' WHERE path = ?`).run(file)],
])('keeps unsaved edits in a stale stage until confirmed (%s)', async (_, damage_stage) => {
    await opened.close();
    peer.exec('PRAGMA ignore_check_constraints = ON');
    // The stage holds the only edits. The entry itself is an ordinary view.
    peer.prepare("UPDATE entries SET state_json = '{}' WHERE path = ?").run(file);
    stage('old', stringify_stored_per_file_state(draft));
    damage_stage();
    await check_damaged_draft();
});

function expect_strict_refusal() {
    expect(recognize_sqlite_initialization_candidate(database.databasePath, database.options.identity).recognized).toBe(false);
}

async function check_damaged_draft() {
    const stored = () => [row(), peer.prepare('SELECT * FROM authority_stages WHERE entry_path = ?').all(file)];
    const before = stored();
    opened = await open_sqlite_file_state_store(database.databasePath, database.options, () => 1);
    const other = '/draft.csv';
    const lease = await opened.store.lease_entry!(other, key => key);
    const { state, revision } = await opened.store.read(other);
    expect(state).toEqual(draft);
    const edit = await opened.store.compare_and_set(other, revision, {
        pendingEdits: sheet_edits({ '0:0': { value: 'another', base: 'original' } }),
    });
    expect(edit.type).toBe('committed');
    await opened.store.stage_authority_transaction(other, {
        id: 'save', kind: 'physical', ordinal: 0, expectedStateRevision: edit.snapshot.revision,
        expectedCommitSequence: 0, nextState: {},
    });
    const save = await opened.store.finalize_authority_transaction(other, 'save');
    expect(save.type).toBe('finalized');
    const again = await opened.store.compare_and_set(other, save.snapshot.revision, draft);
    expect(again.type).toBe('committed');
    expect((await opened.store.compare_and_set(other, again.snapshot.revision, {})).type).toBe('committed');
    expect((await opened.store.copy_entry_if_absent!(other, '/copy.csv', 'copy')).type).toBe('copied');
    await opened.store.canonicalize_path!('/renamed.csv', key => key === '/copy.csv' ? '/renamed.csv' : key);
    await lease.release();
    await expect(opened.store.lease_entry!(file, key => key)).rejects.toThrow("can't read the unsaved edits");
    const view = viewer();
    await vi.waitFor(() => expect(view.close).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(view.error).toHaveBeenCalledWith("Table Viewer can't read the unsaved edits it saved for this file. "
        + "They haven't been deleted. The file itself hasn't been changed. "
        + "To open the file without them, use Stored File State… to clear this file's entry. "
        + "This deletes the edits for good.");
    expect(view.dialog).not.toHaveBeenCalled();
    expect(stored()).toEqual(before);
    const { maintenance } = opened;
    expect((await maintenance.inspect()).entries.find(entry => entry.path === file))
        .toMatchObject({ hasPendingEdits: true, isProtected: false });
    const paths = [file];
    const preview = await maintenance.preview({ kind: 'paths', paths });
    expect(preview.pendingEditPaths).toEqual(paths);
    expect((await maintenance.trim({ paths, confirmedPendingEditPaths: [] })).skippedUnconfirmedPaths).toEqual(paths);
    expect(stored()).toEqual(before);
    expect((await maintenance.trim({ paths, confirmedPendingEditPaths: paths })).deletedPaths).toEqual(paths);
    const fresh = viewer();
    await vi.waitFor(fresh.loaded);
    expect(fresh.dialog).not.toHaveBeenCalled();
}

// Just before its values, a row says how long that header is, then what each
// column holds, starting with the path.
async function damage_draft_layout(column: number, change: (type: number) => number) {
    const json = peer.prepare("SELECT state_json FROM entries WHERE path = '/draft.csv'").get()!.state_json as string;
    await opened.close();
    peer.exec('VACUUM');
    const bytes = fs.readFileSync(database.databasePath);
    const values = bytes.lastIndexOf('/draft.csv', bytes.indexOf(json));
    let header = 1;
    while (header < 40 && bytes[values - header] !== header) header++;
    const types = values - header + 1;
    expect(bytes[types]).toBe(13 + 2 * '/draft.csv'.length);
    bytes[types + column] = change(bytes[types + column]!);
    fs.writeFileSync(database.databasePath, bytes);
}

it.each([
    ['row SQLite calls corrupt', 5, () => 40, 'corrupt'],
    ['path that is no longer text', 0, (type: number) => type ^ 1, 'schema'],
] as const)('refuses to launch with a %s', async (_, column, change, category) => {
    await damage_draft_layout(column, change);
    await expect(open_sqlite_file_state_store(database.databasePath, database.options)).rejects.toMatchObject({ category });
});

it('lists every entry when the edits of one read as missing', async () => {
    // SQLite reads this reserved type as NULL, even in a column that forbids it.
    await damage_draft_layout(2, () => 10);
    opened = await open_sqlite_file_state_store(database.databasePath, database.options);
    const { entries } = await opened.maintenance.inspect();
    expect(entries.map(entry => [entry.path, entry.hasPendingEdits]).sort())
        .toEqual([[file, false], ['/draft.csv', true], ['/other.csv', false]].sort());
    await expect(opened.store.read('/draft.csv')).rejects.toThrow("can't read the unsaved edits");
});

it('keeps writing other files when the list of old staged changes is damaged', async () => {
    peer.prepare(`INSERT INTO authority_stages VALUES (?, 'old', 'physical', 0, 1, 5, NULL, NULL, 0)`).run('/other.csv');
    peer.exec('VACUUM');
    const bytes = fs.readFileSync(database.databasePath);
    const rows = [...bytes.toString('latin1').matchAll(/\/other\.csvold/g)].map(match => match.index);
    expect(rows).toHaveLength(2);
    for (const at of rows) {
        // The index holds the time first. Only the table's row has a kind.
        if (bytes.subarray(at, at + 30).includes('physical')) continue;
        const type = bytes.lastIndexOf(13 + 2 * '/other.csv'.length, at);
        expect(at - type).toBeLessThan(10);
        bytes[type]! ^= 1;
    }
    await opened.close();
    fs.writeFileSync(database.databasePath, bytes);
    opened = await open_sqlite_file_state_store(database.databasePath, database.options);
    expect((await opened.store.compare_and_set('/new.csv', 0, draft)).type).toBe('committed');
    expect((await opened.store.read('/draft.csv')).state).toEqual(draft);
});

it('keeps a hidden draft and evicts a view mentioning pendingEdits without taking an extra victim', async () => {
    const view = { excelFirstRowHeaderActive: { pendingEdits: true } };
    await opened.store.compare_and_set('/named.xlsx', 0, view);
    await opened.close();
    opened = await open_sqlite_file_state_store(database.databasePath, database.options, () => 1);
    peer.exec('PRAGMA ignore_check_constraints = ON');
    peer.prepare(`UPDATE entries SET state_json = (SELECT state_json FROM entries WHERE path = '/draft.csv')
        WHERE path = ?`).run(file);
    const before = row();
    expect((await opened.store.read('/named.xlsx')).state).toEqual(view);
    expect((await opened.maintenance.preview({ kind: 'paths', paths: ['/named.xlsx'] })).pendingEditPaths).toEqual([]);
    await opened.store.touch('/other.csv');
    expect(row()).toEqual(before);
    expect((await opened.store.read('/named.xlsx')).state).toEqual({});
    expect((await opened.store.read('/other.csv')).state).toEqual({ activeSheetIndex: 2 });
});

it('does not offer to reset a damaged entry whose edits are still stored without their flag', async () => {
    peer.exec('PRAGMA ignore_check_constraints = ON');
    peer.exec(`UPDATE entries SET has_pending_edits = 0, touched_at_ms = 9223372036854775807
        WHERE path = '/draft.csv'`);
    const failure = await opened.store.read('/draft.csv').catch(error => error);
    expect(failure).toMatchObject({ category: 'counter' });
    expect(await opened.store.prepare_saved_view_reset!(failure)).toBeUndefined();
});
