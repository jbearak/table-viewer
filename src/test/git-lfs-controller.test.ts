/**
 * The controller side of Git LFS support: detecting a pointer on either side
 * before it reaches a parser, projecting it into the snapshot so the banner can
 * appear, and resolving it with the operation that side actually needs.
 *
 * The two sides are tested separately throughout, because they are not one
 * feature with a flag. A working-tree pointer means the grid has no data and
 * the fix is `pull`, which repairs the file on disk. A compare-original pointer
 * means the grid is fine and only the diff is missing, and the fix is `smudge`,
 * because a `git:` read returns the committed pointer blob however many times
 * it is retried.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import {
    attach_viewer,
    csv_table_profile,
    type ViewerControllerOptions,
} from '../viewer-controller';
import type { PerFileState } from '../types';
import type { UnresolvedLfsObject } from '../viewer-snapshot';
import { with_in_memory_authority_transactions } from '../state-authority';
import { versioned_state_store } from './helpers/versioned-state-store';
import * as vscode_mock from './mocks/vscode';
import {
    fake_git_lfs,
    fake_viewer_host,
    fake_viewer_host_without_lfs,
} from './mocks/host-ports';

const enc = new TextEncoder();

const OID = 'b'.repeat(64);
const POINTER = `version https://git-lfs.github.com/spec/v1\noid sha256:${OID}\nsize 24\n`;
/** Exactly 24 bytes, so a smudge outcome matches the pointer's stated size. */
const RESOLVED_CSV = 'h,k\nreal,rows\nmore,rows\n';
/**
 * A second object, for the case where *both* sides of a comparison are
 * pointers. A distinct oid is the point: the two sides are separate objects
 * with separate fetches, and matching on oid is what keeps one side's bytes
 * from being served for the other.
 */
const OID_OTHER = 'c'.repeat(64);
const POINTER_OTHER =
    `version https://git-lfs.github.com/spec/v1\noid sha256:${OID_OTHER}\nsize 24\n`;
/** Also exactly 24 bytes. */
const RESOLVED_OTHER_CSV = 'h,k\nolder,rows\nolder,rows\n';
const MODIFIED = 'h\na\nb\n';
const ORIGINAL = 'h\nA\n';

type Posted = { type: string } & Record<string, unknown>;

function open_table(options: ViewerControllerOptions = {}, host = fake_viewer_host) {
    const panel = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'table');
    const controller = attach_viewer(
        panel as unknown as Parameters<typeof attach_viewer>[0],
        vscode_mock.Uri.file('/tmp/data.csv') as unknown as vscode.Uri,
        with_in_memory_authority_transactions(versioned_state_store().store),
        csv_table_profile(),
        host,
        options,
    );
    panel.onDidDispose(() => controller.dispose());
    return panel;
}

/**
 * A comparison whose *modified* side is itself a `git:` revision — what a
 * staged-vs-HEAD diff of an LFS file actually looks like.
 */
function open_git_main_compare(host = fake_viewer_host) {
    const panel = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'table');
    const controller = attach_viewer(
        panel as unknown as Parameters<typeof attach_viewer>[0],
        vscode_mock.Uri.parse(
            'git:/tmp/data.csv?%7B%22path%22%3A%22/tmp/data.csv%22%7D',
        ) as unknown as vscode.Uri,
        with_in_memory_authority_transactions(versioned_state_store().store),
        csv_table_profile(),
        host,
        {
            compare: {
                originalUri: vscode_mock.Uri.file('/tmp/original.csv') as unknown as vscode.Uri,
            },
        },
    );
    panel.onDidDispose(() => controller.dispose());
    return panel;
}

function open_compare(host = fake_viewer_host) {
    return open_table({
        compare: {
            originalUri: vscode_mock.Uri.file('/tmp/original.csv') as unknown as vscode.Uri,
        },
    }, host);
}

function posted(panel: ReturnType<typeof open_table>, type: string): Posted[] {
    return (panel.__messages as Posted[]).filter((message) => message.type === type);
}

let resolve_request_seq = 0;

/** A resolve request with a fresh id, so its `lfsResolveEnded` can be matched. */
function resolve_request(): { type: 'resolveLfsObject'; requestId: string } {
    resolve_request_seq += 1;
    return { type: 'resolveLfsObject', requestId: `req-${resolve_request_seq}` };
}

/** The requestIds of every `lfsResolveEnded` posted so far, in order. */
function resolve_endings(panel: ReturnType<typeof open_table>): string[] {
    return posted(panel, 'lfsResolveEnded').map((m) => m.requestId as string);
}

/** Send a resolve request and wait for its own lifecycle settlement. */
async function resolve(panel: ReturnType<typeof open_table>): Promise<string> {
    const request = resolve_request();
    await panel.__receive(request);
    // The handler settles in a `finally` whose post may still be in flight
    // when `__receive` returns; every terminal path must produce it.
    await vi.waitFor(() => {
        expect(resolve_endings(panel)).toContain(request.requestId);
    });
    return request.requestId;
}

function snapshots(panel: ReturnType<typeof open_table>) {
    return posted(panel, 'workbookSnapshot').map((message) => message.snapshot as {
        configuration: {
            unresolvedLfs?: UnresolvedLfsObject;
            gitCompare?: unknown;
        };
        meta: { sheets: { rowCount: number; columnCount: number }[] };
    });
}

/** The most recent snapshot's LFS payload, once at least one has arrived. */
async function latest_lfs(
    panel: ReturnType<typeof open_table>,
    predicate: (value: UnresolvedLfsObject | undefined) => boolean = () => true,
): Promise<UnresolvedLfsObject | undefined> {
    let result: UnresolvedLfsObject | undefined;
    await vi.waitFor(() => {
        const all = snapshots(panel);
        expect(all.length).toBeGreaterThan(0);
        result = all[all.length - 1].configuration.unresolvedLfs;
        expect(predicate(result)).toBe(true);
    });
    return result;
}

/** Serve the pointer for the named side and real content for the other. */
function serve(pointer_side: 'file' | 'original' | 'both' | 'none'): void {
    vscode_mock.__setReadFileImplementation(async (uri) => {
        const is_original = String(uri.fsPath ?? uri).includes('original');
        const pointer_here = pointer_side === 'both'
            || (pointer_side === 'file' && !is_original)
            || (pointer_side === 'original' && is_original);
        if (pointer_here) {
            return enc.encode(is_original && pointer_side === 'both' ? POINTER_OTHER : POINTER);
        }
        return enc.encode(is_original ? ORIGINAL : MODIFIED);
    });
}

beforeEach(() => {
    for (const panel of vscode_mock.__getPanels()) panel.dispose();
    vi.restoreAllMocks();
    vscode_mock.__reset();
    fake_git_lfs.reset();
    vscode_mock.__setStatImplementation(async () => ({ size: 8, mtime: 1 }));
    serve('none');
});

describe('a working-tree file that is an LFS pointer', () => {
    it('reports the pointer instead of parsing it into a grid', async () => {
        serve('file');
        const panel = open_table();
        await panel.__receive({ type: 'ready' });
        const unresolved = await latest_lfs(panel, (value) => value !== undefined);
        expect(unresolved).toEqual({
            side: 'file',
            oid: OID,
            size: 24,
            resolvable: true,
        });
        // The regression this feature exists for: CSV happily parses the
        // pointer's three lines into a grid that looks like real data.
        const { sheets } = snapshots(panel)[snapshots(panel).length - 1].meta;
        expect(sheets[0].rowCount).toBe(0);
        expect(sheets[0].columnCount).toBe(0);
    });

    it('does not read a pulled object past the size limit to check it is no pointer', async () => {
        serve('file');
        const panel = open_table();
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        // The pull lands a 4 GB object; the rebuild declines it for its size,
        // and the only question left is whether the file is still a pointer.
        fake_git_lfs.pull_outcomes.push({ type: 'resolved' });
        vscode_mock.__setStatImplementation(async () => ({ size: 4096 * 1024 * 1024, mtime: 9 }));
        let reads_after_pull = 0;
        vscode_mock.__setReadFileImplementation(async () => {
            reads_after_pull += 1;
            return enc.encode(RESOLVED_CSV);
        });
        await resolve(panel);
        await vi.waitFor(() => expect(fake_git_lfs.calls.length).toBe(1));
        expect(reads_after_pull).toBe(0);
    });

    it('says the object is unresolvable on a host with no git-lfs port', async () => {
        serve('file');
        const panel = open_table({}, fake_viewer_host_without_lfs);
        await panel.__receive({ type: 'ready' });
        // The notice still stands — this is the point of reporting it at all —
        // it just cannot offer a button.
        expect(await latest_lfs(panel, (value) => value !== undefined))
            .toMatchObject({ side: 'file', resolvable: false });
    });

    it('pulls the file, then shows the real table', async () => {
        serve('file');
        const panel = open_table();
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        // git lfs pull materializes the bytes on disk, so the next read finds
        // real content — which is exactly what the fake filesystem models here.
        fake_git_lfs.pull_outcomes.push({ type: 'resolved' });
        serve('none');
        await resolve(panel);
        await latest_lfs(panel, (value) => value === undefined);
        expect(fake_git_lfs.calls).toEqual([
            { operation: 'pull', path: '/tmp/data.csv' },
        ]);
        const latest = snapshots(panel)[snapshots(panel).length - 1];
        expect(latest.meta.sheets[0].rowCount).toBeGreaterThan(0);
    });

    it('keeps the notice and explains why when the pull fails', async () => {
        serve('file');
        const panel = open_table();
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        fake_git_lfs.pull_outcomes.push({
            type: 'failed',
            reason: 'failed',
            detail: 'Object does not exist on the remote',
        });
        await resolve(panel);
        // The banner has to be able to say *why*: a silent no-op on the second
        // click is the failure mode this replaces.
        expect(await latest_lfs(panel, (value) => value?.failure !== undefined))
            .toMatchObject({
                side: 'file',
                failure: { reason: 'failed', detail: 'Object does not exist on the remote' },
            });
    });

    it('reports a missing git-lfs distinctly from a failed download', async () => {
        serve('file');
        const panel = open_table();
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        fake_git_lfs.pull_outcomes.push({ type: 'failed', reason: 'lfsNotInstalled' });
        await resolve(panel);
        // Distinct because it is the one failure where retrying is pointless,
        // and the banner drops the button for it.
        expect((await latest_lfs(panel, (value) => value?.failure !== undefined))
            ?.failure?.reason).toBe('lfsNotInstalled');
    });

    it('keeps the notice when git-lfs claims success but changes nothing', async () => {
        // Not hypothetical: verified against git-lfs 3.7.1, where a repository
        // without `git lfs install` makes `git lfs pull` print "Skipping object
        // checkout" and exit 0 with the pointer untouched. The port converts
        // that into a failure, and the banner has to survive it — clearing it
        // would leave an empty grid with nothing to press.
        serve('file');
        const panel = open_table();
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        fake_git_lfs.pull_outcomes.push({
            type: 'failed',
            reason: 'filtersNotConfigured',
        });
        await resolve(panel);
        expect(await latest_lfs(panel, (value) => value?.failure !== undefined))
            .toMatchObject({ side: 'file', failure: { reason: 'filtersNotConfigured' } });
    });

    it('reports a failure when the port throws instead of returning one', async () => {
        // A port is not supposed to throw, which is why this is worth pinning:
        // an escaping rejection would skip the failure delivery, leaving a
        // banner with nothing to explain itself and no reason to retry.
        serve('file');
        const panel = open_table();
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        fake_git_lfs.throw_on_next = new Error('spawn ENOENT');
        await resolve(panel);
        expect(await latest_lfs(panel, (value) => value?.failure !== undefined))
            .toMatchObject({ side: 'file', failure: { reason: 'failed' } });
    });

    it('refuses a second click while the first resolve is still running', async () => {
        // The in-flight guard: a slow download invites an impatient second
        // click, and two concurrent pulls of the same object is work nobody
        // asked for. The refused duplicate still settles — with its OWN
        // ending, immediately — and that settlement must not release the
        // in-flight guard the admitted resolve is holding, or a third click
        // would start the concurrent pull the guard exists to prevent.
        serve('file');
        const panel = open_table();
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        fake_git_lfs.open_gate();
        const first_request = resolve_request();
        const first = panel.__receive(first_request);
        await fake_git_lfs.gate!.entered;
        const duplicate_id = await resolve(panel);
        // The duplicate settled while the first is still gated: its ending
        // arrived, the first's has not, and no second download started.
        expect(resolve_endings(panel)).toEqual([duplicate_id]);
        expect(fake_git_lfs.calls).toHaveLength(1);
        // Nor did the duplicate's settlement clear the guard: a third click
        // is refused the same way rather than admitted.
        await resolve(panel);
        expect(fake_git_lfs.calls).toHaveLength(1);
        serve('none');
        fake_git_lfs.gate!.release();
        await first;
        await latest_lfs(panel, (value) => value === undefined);
        expect(fake_git_lfs.calls).toHaveLength(1);
        // The admitted resolve settles once its work actually ends.
        await vi.waitFor(() => {
            expect(resolve_endings(panel)).toContain(first_request.requestId);
        });
    });

    it('does not restore the banner when the reload it triggered was superseded', async () => {
        // The bug that made the button look broken on a real file. A successful
        // `git lfs pull` rewrites the working tree, which wakes the file-refresh
        // watcher, whose reload supersedes the resolve's own. Supersession makes
        // `refresh_panel_source` return false exactly as a failure does, so the
        // handler treated the win as a loss and put the banner back — over the
        // real table the superseding load had already delivered.
        serve('file');
        const panel = open_table();
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        fake_git_lfs.pull_outcomes.push({ type: 'resolved' });
        // Stand in for git-lfs writing the file: real content from here on, and
        // a watcher event landing while the resolve is still in flight.
        serve('none');
        vscode_mock.__setStatImplementation(async () => ({ size: 99, mtime: 9 }));
        const resolving = panel.__receive(resolve_request());
        for (const watcher of vscode_mock.__getWatchers()) await watcher.__fireChange();
        await resolving;
        // The file is no longer a pointer, so no banner — whichever load won.
        await vi.waitFor(() => {
            const all = snapshots(panel);
            expect(all[all.length - 1].configuration.unresolvedLfs).toBeUndefined();
            expect(all[all.length - 1].meta.sheets[0].rowCount).toBeGreaterThan(0);
        });
    });

    it('ends the resolve without manufacturing a snapshot when the reload cannot load', async () => {
        // The download really did finish, so "Downloading…" must end even
        // though what should have replaced the pointer will not load. That
        // ending is `lfsResolveEnded`, not a snapshot: nothing the panel
        // shows changed here, so delivering one would be a snapshot standing
        // in for an action acknowledgement — the coupling the lifecycle
        // response exists to remove.
        serve('file');
        const panel = open_table();
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        fake_git_lfs.pull_outcomes.push({ type: 'resolved' });
        // Real bytes on disk now, but the file has grown past what the panel
        // will open — the rebuild fails outright rather than being superseded.
        serve('none');
        vscode_mock.__setStatImplementation(async () => ({
            size: 4096 * 1024 * 1024,
            mtime: 9,
        }));
        const before = snapshots(panel).length;
        await resolve(panel);
        expect(fake_git_lfs.calls).toHaveLength(1);
        expect(snapshots(panel).length).toBe(before);
    });

    it('ends a resolve request when nothing is unresolved', async () => {
        // The button is not shown in this state, but a stale renderer can
        // still ask — and it set "Downloading…" when it did, so even a
        // request refused at the door must be settled.
        const panel = open_table();
        await panel.__receive({ type: 'ready' });
        await vi.waitFor(() => expect(snapshots(panel).length).toBeGreaterThan(0));
        await resolve(panel);
        expect(fake_git_lfs.calls).toEqual([]);
    });

    it('ends a resolve request on a host with no git-lfs port', async () => {
        // `resolvable: false` hides the button, but the guard cannot rely on
        // that: an unsettled request is a spinner that never stops.
        serve('file');
        const panel = open_table({}, fake_viewer_host_without_lfs);
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        await resolve(panel);
        expect(fake_git_lfs.calls).toEqual([]);
    });

    it('does not settle a resolve into a receiver that replaced the requester', async () => {
        // A webview that reloads mid-resolve starts over with fresh local
        // state and a request it never made. Settling the old request into it
        // would be harmless today only by accident of id matching; the epoch
        // gate makes it structural.
        serve('file');
        const panel = open_table();
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        fake_git_lfs.open_gate();
        const request = resolve_request();
        const resolving = panel.__receive(request);
        await fake_git_lfs.gate!.entered;
        // The webview reloads: a new `ready` begins a new receiver epoch.
        await panel.__receive({ type: 'ready' });
        serve('none');
        fake_git_lfs.gate!.release();
        await resolving;
        // The resolve ran to completion — the pull happened — but its
        // settlement was epoch-rejected rather than posted to the newcomer.
        await latest_lfs(panel, (value) => value === undefined);
        expect(resolve_endings(panel)).not.toContain(request.requestId);
    });
});

describe('a comparison whose own modified side is an LFS pointer', () => {
    it('smudges the main side instead of pulling a file it never reads', async () => {
        // The bug this covers, reproduced from a real staged-vs-HEAD diff of an
        // LFS-tracked .xlsx: `pull` repairs the *working tree*, but this panel
        // reads a `git:` revision. The working-tree file was already smudged,
        // so `pull` exited 0 and reported success while the next read returned
        // the pointer again — so the banner came straight back, every click,
        // forever.
        serve('file');
        const panel = open_git_main_compare();
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        fake_git_lfs.smudge_outcomes.push({
            type: 'resolved',
            content: enc.encode(RESOLVED_CSV),
        });
        await resolve(panel);
        await latest_lfs(panel, (value) => value === undefined);
        // Smudge, not pull: nothing on disk needs repairing, and pulling would
        // "succeed" without changing what this panel reads.
        expect(fake_git_lfs.calls.map((call) => call.operation)).toEqual(['smudge']);
        const latest = snapshots(panel)[snapshots(panel).length - 1];
        expect(latest.meta.sheets[0].rowCount).toBeGreaterThan(0);
    });

    it('keeps showing the resolved table across a later rebuild', async () => {
        // A `git:` read returns the pointer blob forever, so the smudged bytes
        // have to survive in memory or the banner returns on the next refresh.
        serve('file');
        const panel = open_git_main_compare();
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        fake_git_lfs.smudge_outcomes.push({
            type: 'resolved',
            content: enc.encode(RESOLVED_CSV),
        });
        await resolve(panel);
        await latest_lfs(panel, (value) => value === undefined);
        vscode_mock.__setStatImplementation(async () => ({ size: 24, mtime: 77 }));
        for (const watcher of vscode_mock.__getWatchers()) await watcher.__fireChange();
        // The rebuild may legitimately deduplicate, so what matters is not that
        // a snapshot arrived but that the banner never came back and no second
        // download was attempted — the two ways stale bytes would show up.
        await vi.waitFor(() => {
            const latest = snapshots(panel)[snapshots(panel).length - 1];
            expect(latest.configuration.unresolvedLfs).toBeUndefined();
            expect(latest.meta.sheets[0].rowCount).toBeGreaterThan(0);
        });
        expect(fake_git_lfs.calls.filter((c) => c.operation === 'smudge')).toHaveLength(1);
    });

    it('reports a missing object without offering a retry', async () => {
        serve('file');
        const panel = open_git_main_compare();
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        fake_git_lfs.smudge_outcomes.push({
            type: 'failed',
            reason: 'objectMissing',
            detail: 'remote missing object …',
        });
        await resolve(panel);
        expect(await latest_lfs(panel, (value) => value?.failure !== undefined))
            .toMatchObject({ side: 'file', failure: { reason: 'objectMissing' } });
    });
});

describe('a comparison with a pointer on both sides', () => {
    it('resolves both from a single click', async () => {
        // What a real staged-vs-HEAD diff of an LFS file looks like: two
        // objects, two fetches. Resolving only the side the banner names left
        // the user with a second, differently-worded banner — which reads as
        // the first download having half-failed rather than as there being two.
        serve('both');
        const panel = open_git_main_compare();
        await panel.__receive({ type: 'ready' });
        expect(await latest_lfs(panel, (value) => value !== undefined))
            .toMatchObject({ side: 'file', oid: OID });
        // Queued in the order the sides are reached: the main side must parse
        // before the original is read at all.
        fake_git_lfs.smudge_outcomes.push(
            { type: 'resolved', content: enc.encode(RESOLVED_CSV) },
            { type: 'resolved', content: enc.encode(RESOLVED_OTHER_CSV) },
        );
        const before = snapshots(panel).length;
        await resolve(panel);
        await latest_lfs(panel, (value) => value === undefined);
        // Both objects fetched, and each by its own oid — one click.
        expect(fake_git_lfs.calls.map((call) => call.oid)).toEqual([OID, OID_OTHER]);
        await vi.waitFor(() => {
            const latest = snapshots(panel)[snapshots(panel).length - 1];
            expect(latest.configuration.unresolvedLfs).toBeUndefined();
            // The diff is the point: both sides resolved means a real
            // comparison, not just a populated grid.
            expect(latest.configuration.gitCompare).toBeDefined();
        });
        // And one delivery, too: nothing between the click and the comparison
        // mentions a pointer. The modified side used to be fetched, the panel
        // rebuilt to discover the second pointer, and that rebuild delivered —
        // so the window flashed through an undiffed file carrying a second
        // Download button on the way to the comparison the user asked for.
        for (const snapshot of snapshots(panel).slice(before)) {
            expect(snapshot.configuration.unresolvedLfs).toBeUndefined();
        }
    });

    it('stops at the side that fails rather than looping', async () => {
        // The loop is bounded by the objects it has attempted, so a side that
        // stays a pointer ends it — with its own failure on the banner, still
        // retryable, and no second fetch of the side that worked.
        serve('both');
        const panel = open_git_main_compare();
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        fake_git_lfs.smudge_outcomes.push(
            { type: 'resolved', content: enc.encode(RESOLVED_CSV) },
            { type: 'failed', reason: 'objectMissing', detail: 'remote missing object …' },
        );
        await resolve(panel);
        expect(await latest_lfs(panel, (value) => value?.failure !== undefined))
            .toMatchObject({
                side: 'original',
                oid: OID_OTHER,
                failure: { reason: 'objectMissing' },
            });
        expect(fake_git_lfs.calls.map((call) => call.oid)).toEqual([OID, OID_OTHER]);
    });
});

describe('a compare original that is an LFS pointer', () => {
    it('shows the file plainly and reports the unresolved original', async () => {
        serve('original');
        const panel = open_compare();
        await panel.__receive({ type: 'ready' });
        const unresolved = await latest_lfs(panel, (value) => value !== undefined);
        expect(unresolved).toMatchObject({ side: 'original', oid: OID, size: 24 });
        // The modified side is real and readable, so the user still gets their
        // table — only the diff is missing.
        const latest = snapshots(panel)[snapshots(panel).length - 1];
        expect(latest.meta.sheets[0].rowCount).toBeGreaterThan(0);
        // Asserted as absence, not as "some other count": `not.toHaveProperty`
        // with a value passes for *any* other number, so an unintended diff
        // would have slipped through. Degrading to a plain open is the whole
        // contract for an unresolved original, so there must be no comparison
        // at all.
        expect(latest.configuration.gitCompare).toBeUndefined();
    });

    it('smudges rather than pulling, and then produces a real diff', async () => {
        serve('original');
        const panel = open_compare();
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        fake_git_lfs.smudge_outcomes.push({
            type: 'resolved',
            content: enc.encode(RESOLVED_CSV),
        });
        await resolve(panel);
        await latest_lfs(panel, (value) => value === undefined);
        // Smudge, not pull: there is no working-tree file behind a `git:`
        // revision to repair, and pulling would fix the wrong thing.
        expect(fake_git_lfs.calls).toEqual([
            { operation: 'smudge', path: '/tmp/original.csv', oid: OID },
        ]);
        const latest = snapshots(panel)[snapshots(panel).length - 1] as unknown as {
            configuration: { gitCompare?: { counts: { addedRows: number } } };
        };
        expect(latest.configuration.gitCompare).toBeDefined();
    });

    it('keeps the smudged bytes when the rebuild after them reports failure', async () => {
        // The original side has no disk state to consult, so the pointer check
        // has to answer from the cache. When the rebuild that follows a
        // successful smudge returns `false` — a superseded load, or a transient
        // read failure as staged here — a check that ignored the cache would
        // call the side unresolved, throw the fetched bytes away, and download
        // the same object again on the next click.
        serve('original');
        const panel = open_compare();
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        fake_git_lfs.smudge_outcomes.push({
            type: 'resolved',
            content: enc.encode(RESOLVED_CSV),
        });
        // Fails the rebuild the resolve itself kicks off, so the handler reaches
        // its "did that actually work?" guard.
        let fail_next_read = true;
        vscode_mock.__setReadFileImplementation(async (uri) => {
            if (fail_next_read) {
                fail_next_read = false;
                throw new Error('EBUSY');
            }
            const is_original = String(uri.fsPath ?? uri).includes('original');
            return enc.encode(is_original ? POINTER : MODIFIED);
        });
        await resolve(panel);
        // The bytes are in hand, so the banner must not come back...
        await latest_lfs(panel, (value) => value === undefined);
        // ...and they must not have been discarded: a later rebuild finds the
        // same pointer on disk and has to reuse them rather than re-download.
        vscode_mock.__setStatImplementation(async () => ({ size: 9, mtime: 6 }));
        await vscode_mock.__getWatchers()[0].__fireChange();
        await vi.waitFor(() => {
            const latest = snapshots(panel)[snapshots(panel).length - 1];
            expect(latest.configuration.unresolvedLfs).toBeUndefined();
        });
        expect(fake_git_lfs.calls.filter((call) => call.operation === 'smudge'))
            .toHaveLength(1);
    });

    it('reuses the smudged bytes across a refresh instead of downloading again', async () => {
        serve('original');
        const panel = open_compare();
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        fake_git_lfs.smudge_outcomes.push({
            type: 'resolved',
            content: enc.encode(RESOLVED_CSV),
        });
        await resolve(panel);
        await latest_lfs(panel, (value) => value === undefined);
        // A `git:` read returns the pointer blob forever, so without the cache
        // a second click — or any later rebuild — would download it again. The
        // resolve is what proves it: the banner is gone, so a rebuild that had
        // not reused the bytes would have put it straight back.
        expect(fake_git_lfs.calls.filter((call) => call.operation === 'smudge'))
            .toHaveLength(1);
        // And a redundant request now does nothing, because nothing is
        // unresolved any more.
        await resolve(panel);
        expect(fake_git_lfs.calls.filter((call) => call.operation === 'smudge'))
            .toHaveLength(1);

        // The case the cache actually exists for: a genuine rebuild. Changing
        // the modified side and firing the watcher re-reads the original, which
        // is still a pointer on disk and always will be — so a rebuild that did
        // not reuse the cached bytes would either smudge again or put the banner
        // back. Neither may happen.
        vscode_mock.__setReadFileImplementation(async (uri) => {
            const is_original = String(uri.fsPath ?? uri).includes('original');
            return enc.encode(is_original ? POINTER : 'h\na\nb\nc\n');
        });
        vscode_mock.__setStatImplementation(async () => ({ size: 9, mtime: 2 }));
        const before = snapshots(panel).length;
        await vscode_mock.__getWatchers()[0].__fireChange();
        await vi.waitFor(() => {
            expect(snapshots(panel).length).toBeGreaterThan(before);
        });
        expect(fake_git_lfs.calls.filter((call) => call.operation === 'smudge'))
            .toHaveLength(1);
        expect(await latest_lfs(panel, (value) => value === undefined))
            .toBeUndefined();
    });

    it('keeps the notice when the smudge fails', async () => {
        serve('original');
        const panel = open_compare();
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        fake_git_lfs.smudge_outcomes.push({ type: 'failed', reason: 'failed' });
        await resolve(panel);
        expect(await latest_lfs(panel, (value) => value?.failure !== undefined))
            .toMatchObject({ side: 'original', failure: { reason: 'failed' } });
    });
});

describe('the outcome of a download delivered while a layout change waits', () => {
    /**
     * Open a panel on a pointer, with one layout write being stored and a
     * second waiting behind it: a scroll to row 77 with formatting off.
     *
     * The first write is held after it commits, outside the per-file queue:
     * it has left that queue and still occupies the layout queue.
     */
    async function open_with_a_layout_change_waiting(options: ViewerControllerOptions = {}) {
        const versioned = versioned_state_store();
        let committed!: () => void;
        const first_committed = new Promise<void>((done) => { committed = done; });
        let release!: () => void;
        const released = new Promise<void>((done) => { release = done; });
        let hold = true;
        const queued = with_in_memory_authority_transactions(versioned.store);
        const store: typeof queued = {
            ...queued,
            async compare_and_set(path, expected, next, validate, basis) {
                const result = await queued.compare_and_set(path, expected, next, validate, basis);
                if (hold && next.scrollPosition?.[0]?.top === 50 && result.type === 'committed') {
                    hold = false;
                    committed();
                    await released;
                }
                return result;
            },
        };
        const panel = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'table');
        const controller = attach_viewer(
            panel as unknown as Parameters<typeof attach_viewer>[0],
            vscode_mock.Uri.file('/tmp/data.csv') as unknown as vscode.Uri,
            store,
            csv_table_profile(),
            fake_viewer_host,
            options,
        );
        panel.onDidDispose(() => controller.dispose());
        await panel.__receive({ type: 'ready' });
        await latest_lfs(panel, (value) => value !== undefined);
        const latest = () => posted(panel, 'workbookSnapshot').at(-1)!.snapshot as {
            sourceGeneration: number;
            identity: unknown;
            state: PerFileState;
        };
        // Acknowledged here, not left to the mock panel's own turn: a layout
        // change is refused until the snapshot it names is acknowledged.
        const ready = latest();
        await panel.__receive({ type: 'snapshotApplied', identity: ready.identity, disposition: 'applied' });
        const layout = (state: PerFileState) => panel.__receive({
            type: 'stateChanged',
            sourceGeneration: ready.sourceGeneration,
            snapshotIdentity: ready.identity,
            state: { ...ready.state, ...state },
        });
        const first = layout({ scrollPosition: [{ top: 50, left: 0 }] });
        await first_committed;
        const second = layout({ scrollPosition: [{ top: 77, left: 0 }], showFormatting: [false] });
        return { panel, versioned, ready, latest, release, writes: Promise.all([first, second]) };
    }

    /**
     * Let the held write go. The waiting change must be stored, and a
     * snapshot carrying it must follow the `delivered` already posted.
     */
    async function expect_the_waiting_change_kept(
        context: Awaited<ReturnType<typeof open_with_a_layout_change_waiting>>,
        delivered: number,
    ): Promise<void> {
        const { panel, versioned, latest, release, writes } = context;
        expect(latest().state.showFormatting).not.toEqual([false]);

        release();
        await writes;
        await vi.waitFor(() => expect(posted(panel, 'workbookSnapshot').length).toBeGreaterThan(delivered));

        const durable = versioned.get_state('/tmp/data.csv') as PerFileState;
        expect(durable.scrollPosition).toEqual([{ top: 77, left: 0 }]);
        expect(durable.showFormatting).toEqual([false]);
        expect(latest().state.scrollPosition).toEqual([{ top: 77, left: 0 }]);
        expect(latest().state.showFormatting).toEqual([false]);
    }

    it('keeps the layout change, and delivers it after a failure is explained', async () => {
        // The compare window shows the table while the original side is still
        // a pointer, so the person can scroll in it. One layout write is being
        // stored and a second waits behind it when the download fails. The
        // rebuild that would carry the explanation adopts nothing (the file
        // has grown past what the panel opens), so the explanation is
        // delivered on the source already shown, from outside the layout
        // queue. That used to make the host refuse the waiting change for
        // naming the snapshot before it.
        //
        // When the rebuild does adopt a source, the waiting change is refused
        // as one made on the contents before it, like any change that meets a
        // reload; that is not what this covers.
        serve('original');
        const context = await open_with_a_layout_change_waiting({
            compare: { originalUri: vscode_mock.Uri.file('/tmp/original.csv') as unknown as vscode.Uri },
        });
        const { panel, ready, latest } = context;
        fake_git_lfs.smudge_outcomes.push({ type: 'failed', reason: 'failed' });
        vscode_mock.__setStatImplementation(async () => ({ size: 4096 * 1024 * 1024, mtime: 9 }));
        await resolve(panel);
        await latest_lfs(panel, (value) => value?.failure !== undefined);
        expect(latest().sourceGeneration).toBe(ready.sourceGeneration);

        await expect_the_waiting_change_kept(context, posted(panel, 'workbookSnapshot').length);

        // The window still has the explanation.
        expect(await latest_lfs(panel)).toMatchObject({ side: 'original', failure: { reason: 'failed' } });
    });

    it('keeps the layout change, and delivers it after the banner is put back', async () => {
        // The other delivery a download makes from outside the layout queue.
        // git-lfs reports the object fetched, and the rebuild that would show
        // it adopts nothing (the person cancels the file-size prompt, or the
        // file is past what the panel opens). The file is still a pointer, so
        // the banner and its button are put back, on the source already shown.
        serve('file');
        const context = await open_with_a_layout_change_waiting();
        const { panel, ready, latest } = context;
        fake_git_lfs.pull_outcomes.push({ type: 'resolved' });
        // The rebuild sees a file past the limit; by the time the controller
        // checks, the file is a pointer again, at a pointer's size. (A probe
        // that sees the large size knows without reading that it is no pointer.)
        let rebuild_stats = 1;
        vscode_mock.__setStatImplementation(async () => (rebuild_stats-- > 0
            ? { size: 4096 * 1024 * 1024, mtime: 9 }
            : { size: POINTER.length, mtime: 10 }));
        const before = posted(panel, 'workbookSnapshot').length;
        await resolve(panel);
        // Put back, not explained: there is no failure to name.
        await vi.waitFor(() => expect(posted(panel, 'workbookSnapshot').length).toBeGreaterThan(before));
        expect(await latest_lfs(panel)).toEqual(expect.objectContaining({ side: 'file' }));
        expect((await latest_lfs(panel))?.failure).toBeUndefined();
        expect(latest().sourceGeneration).toBe(ready.sourceGeneration);

        await expect_the_waiting_change_kept(context, posted(panel, 'workbookSnapshot').length);

        // The window still has the banner.
        expect(await latest_lfs(panel)).toEqual(expect.objectContaining({ side: 'file' }));
    });
});

describe('both sides at once', () => {
    it('reports the file rather than the original, and does not fetch the original', async () => {
        // Both sides are pointers. The file's emptiness is the fact that
        // matters: there is nothing to diff against, and fetching the original
        // would spend a download on an alignment against an empty grid.
        vscode_mock.__setReadFileImplementation(async () => enc.encode(POINTER));
        const panel = open_compare();
        await panel.__receive({ type: 'ready' });
        expect(await latest_lfs(panel, (value) => value !== undefined))
            .toMatchObject({ side: 'file' });
        fake_git_lfs.pull_outcomes.push({ type: 'resolved' });
        await resolve(panel);
        await vi.waitFor(() => expect(fake_git_lfs.calls.length).toBeGreaterThan(0));
        expect(fake_git_lfs.calls[0].operation).toBe('pull');
    });
});
