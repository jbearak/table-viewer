import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { open_sqlite_file_state_store, type OpenedSqliteFileStateStore } from '../sqlite-file-state-persistence';
import { SqliteFileStateError } from '../sqlite-file-state-errors';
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
    peer.prepare(`INSERT INTO authority_stages VALUES
        (?, 'old', 'physical', 0, 1, 5, NULL, NULL, 0)`).run(file);
    await opened.store.cleanup_authority_transactions('/other.csv');
    expect(peer.prepare('SELECT count(*) AS n FROM authority_stages').get()?.n).toBe(0);
    await opened.close();
    opened = await open_sqlite_file_state_store(database.databasePath, database.options, () => 1);
    await opened.store.touch('/other.csv');
    expect(row()).toBeUndefined();
    expect((await opened.store.read('/draft.csv')).state).toEqual(draft);
});

it.each([
    ['invalid flag', 'has_pending_edits = 2'],
    ['cleared flag', 'has_pending_edits = 0'],
    ['cleared flag and cut-off text', "has_pending_edits = 0, state_json = substr(state_json, 1, length(state_json) - 1)"],
    ['cleared flag and escaped key', String.raw`has_pending_edits = 0, state_json = replace(state_json, 'pendingEdits', 'pending\u0045dits')`],
    ['cleared flag and NUL', `has_pending_edits = 0, state_json = '{"a":"' || char(0) || '",' || substr(state_json, 2)`],
    ['cleared flag and NUL after an object', `has_pending_edits = 0, state_json = '{"a":1}' || char(0) || substr(state_json, 2)`],
    ['unfinished structural save', `has_pending_edits = 0, state_json = '{"structuralRekeyIntent":{}}'`],
])('still refuses to launch when unsaved work could be hidden (%s)', async (_, damaged) => {
    await opened.close();
    peer.exec('PRAGMA ignore_check_constraints = ON');
    peer.exec(`UPDATE entries SET ${damaged} WHERE path = '/draft.csv'`);
    await expect(open_sqlite_file_state_store(database.databasePath, database.options))
        .rejects.toMatchObject({ category: 'malformed-state' });
});

it('launches with an ordinary view of a sheet named like the draft key', async () => {
    const view = { excelFirstRowHeaderActive: { pendingEdits: true } };
    await opened.store.compare_and_set('/named.xlsx', 0, view);
    await opened.close();
    opened = await open_sqlite_file_state_store(database.databasePath, database.options);
    expect((await opened.store.read('/named.xlsx')).state).toEqual(view);
});

it('does not offer to reset a damaged entry whose edits are still stored without their flag', async () => {
    peer.exec('PRAGMA ignore_check_constraints = ON');
    peer.exec(`UPDATE entries SET has_pending_edits = 0, touched_at_ms = 9223372036854775807
        WHERE path = '/draft.csv'`);
    const failure = await opened.store.read('/draft.csv').catch(error => error);
    expect(failure).toMatchObject({ category: 'counter' });
    expect(await opened.store.prepare_saved_view_reset!(failure)).toBeUndefined();
});

it('does not offer to reset a damaged draft', async () => {
    peer.prepare(`UPDATE entries SET state_json = json_set(state_json, '$.activeSheetIndex', 'oops')
        WHERE path = '/draft.csv'`).run();
    file = '/draft.csv';
    const failure = await opened.store.read(file).catch(error => error);
    expect(await opened.store.prepare_saved_view_reset!(failure)).toBeUndefined();
    const before = row();
    const view = viewer();
    await vi.waitFor(() => expect(view.close).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(view.error).toHaveBeenCalledOnce();
    expect(view.dialog).not.toHaveBeenCalled();
    expect(row()).toEqual(before);
    await opened.close();
    await expect(open_sqlite_file_state_store(database.databasePath, database.options))
        .rejects.toMatchObject({ category: 'malformed-state' });
});
