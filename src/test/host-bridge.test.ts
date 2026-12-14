import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

async function setup_pending_edit_durability() {
    const injected = { postMessage: vi.fn() };
    (globalThis as { __tableViewerHostBridge?: unknown })
        .__tableViewerHostBridge = injected;
    const { pending_edit_durability } = await import('../webview/host-bridge');
    return { injected, pending_edit_durability };
}

describe('host-bridge', () => {
    beforeEach(() => {
        vi.resetModules();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        delete (globalThis as { __tableViewerHostBridge?: unknown })
            .__tableViewerHostBridge;
        delete (globalThis as { __tableViewerPendingEditMessageDispatch?: unknown })
            .__tableViewerPendingEditMessageDispatch;
        delete (globalThis as { __tableViewerPendingEditMessageListenerWindow?: unknown })
            .__tableViewerPendingEditMessageListenerWindow;
    });

    it('wraps acquireVsCodeApi in VS Code hosts', async () => {
        const post_message = vi.fn();
        vi.stubGlobal('acquireVsCodeApi', () => ({
            postMessage: post_message,
            getState: () => undefined,
            setState: () => undefined,
        }));

        const { host_bridge } = await import('../webview/host-bridge');
        host_bridge.postMessage({ type: 'ready' });

        expect(post_message).toHaveBeenCalledWith({ type: 'ready' });
    });

    it('answers a pre-session flush from the always-mounted bridge with sequence zero', async () => {
        const injected = { postMessage: vi.fn() };
        (globalThis as { __tableViewerHostBridge?: unknown })
            .__tableViewerHostBridge = injected;
        const target = new EventTarget();
        vi.stubGlobal('window', target);
        await import('../webview/host-bridge');

        target.dispatchEvent(new MessageEvent('message', { data: {
            type: 'requestPendingEditsFlush',
            requestId: 'close-before-grid',
        } }));
        await vi.waitFor(() => expect(injected.postMessage).toHaveBeenCalledWith({
            type: 'pendingEditsFlush',
            requestId: 'close-before-grid',
            editSessionId: undefined,
            highestProducedSequence: 0,
        }));
    });

    it.each<[string, () => never | Promise<never>]>([
        ['synchronous throw', () => { throw new Error('private sync detail'); }],
        ['asynchronous rejection', () => Promise.reject(new Error('private async detail'))],
    ])('reports flush failure after a responder %s without exposing its reason', async (_name, fail) => {
        const injected = { postMessage: vi.fn() };
        (globalThis as { __tableViewerHostBridge?: unknown })
            .__tableViewerHostBridge = injected;
        const target = new EventTarget();
        vi.stubGlobal('window', target);
        const { install_pending_edit_flush_responder } = await import('../webview/host-bridge');
        install_pending_edit_flush_responder(fail);

        target.dispatchEvent(new MessageEvent('message', { data: {
            type: 'requestPendingEditsFlush',
            requestId: 'close-failed',
        } }));

        await vi.waitFor(() => expect(injected.postMessage).toHaveBeenCalledWith({
            type: 'pendingEditsFlushFailed',
            requestId: 'close-failed',
        }));
        expect(JSON.stringify(injected.postMessage.mock.calls)).not.toContain('private');
    });

    it('installs only one flush listener across fresh module evaluations', async () => {
        const first = { postMessage: vi.fn() };
        (globalThis as { __tableViewerHostBridge?: unknown })
            .__tableViewerHostBridge = first;
        const target = new EventTarget();
        vi.stubGlobal('window', target);
        await import('../webview/host-bridge');

        vi.resetModules();
        const second = { postMessage: vi.fn() };
        (globalThis as { __tableViewerHostBridge?: unknown })
            .__tableViewerHostBridge = second;
        await import('../webview/host-bridge');

        target.dispatchEvent(new MessageEvent('message', { data: {
            type: 'requestPendingEditsFlush',
            requestId: 'one-listener',
        } }));

        await vi.waitFor(() => expect(second.postMessage).toHaveBeenCalledTimes(1));
        expect(second.postMessage).toHaveBeenCalledWith({
            type: 'pendingEditsFlush',
            requestId: 'one-listener',
            editSessionId: undefined,
            highestProducedSequence: 0,
        });
        expect(first.postMessage).not.toHaveBeenCalled();
    });

    it('keeps monotonic pending-edit sequences across acknowledgements', async () => {
        const { injected, pending_edit_durability } =
            await setup_pending_edit_durability();
        const first = pending_edit_durability.publish('session:1', {
            '0:0': { value: 'b', base: 'a' },
        }, 0, 'People');
        const duplicate = pending_edit_durability.publish('session:1', {
            '0:0': { value: 'b', base: 'a' },
        }, 0, 'People');
        const second = pending_edit_durability.publish('session:1', null, 0, 'People');
        pending_edit_durability.acknowledge('session:1', first);

        expect([first, duplicate, second]).toEqual([1, 1, 2]);
        expect(injected.postMessage).toHaveBeenCalledTimes(2);
        expect(pending_edit_durability.snapshot('session:1')).toEqual({
            highestProducedSequence: 2,
        });

        pending_edit_durability.retire('session:1');
        expect(pending_edit_durability.publish('session:1', null, 0, 'People'))
            .toBe(1);
    });

    it('dedupes pending-edit payloads per sheet, not per session', async () => {
        const { injected, pending_edit_durability } =
            await setup_pending_edit_durability();
        const edits = { '0:0': { value: 'b', base: 'a' } };
        pending_edit_durability.publish('session:1', edits, 0, 'People');
        // A byte-identical map on another sheet is a distinct slot's content
        // and must reach the host — the host stores each sheet separately.
        pending_edit_durability.publish('session:1', edits, 1, 'Stock');
        expect(injected.postMessage).toHaveBeenCalledTimes(2);
        expect(injected.postMessage).toHaveBeenLastCalledWith({
            type: 'pendingEditsChanged',
            editSessionId: 'session:1',
            edits,
            sequence: 2,
            sheetIndex: 1,
            sheetName: 'Stock',
        });
        // But re-posting the same map on the same sheet still dedupes.
        expect(pending_edit_durability.publish('session:1', edits, 1, 'Stock'))
            .toBe(2);
        expect(injected.postMessage).toHaveBeenCalledTimes(2);
    });

    it('retries an unacknowledged payload at its sheet’s new index', async () => {
        const { injected, pending_edit_durability } =
            await setup_pending_edit_durability();
        const edits = { '0:0': { value: 'b', base: 'a' } };
        pending_edit_durability.publish('session:1', edits, 0, 'People');
        // The host can reject the old index/name pair without acknowledging it.
        // When the refresh remounts People at index 1, the identical full map
        // must go through again with corrected coordinates.
        expect(pending_edit_durability.publish('session:1', edits, 1, 'People'))
            .toBe(2);
        expect(injected.postMessage).toHaveBeenCalledTimes(2);
        expect(injected.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
            sequence: 2,
            sheetIndex: 1,
            sheetName: 'People',
        }));
    });

    it('dedupes an acknowledged payload by sheet name across a reorder', async () => {
        const { injected, pending_edit_durability } =
            await setup_pending_edit_durability();
        const edits = { '0:0': { value: 'b', base: 'a' } };
        const sequence = pending_edit_durability.publish(
            'session:1', edits, 0, 'People');
        pending_edit_durability.acknowledge('session:1', sequence);

        expect(pending_edit_durability.publish('session:1', edits, 1, 'People'))
            .toBe(1);
        expect(injected.postMessage).toHaveBeenCalledTimes(1);
        // The sheet now at index 0 still has an independent dedupe identity.
        expect(pending_edit_durability.publish('session:1', edits, 0, 'Stock'))
            .toBe(2);
        expect(injected.postMessage).toHaveBeenCalledTimes(2);
    });

    it('dedupes by worksheet ID across rename and reorder', async () => {
        const { injected, pending_edit_durability } =
            await setup_pending_edit_durability();
        const edits = { '0:0': { value: 'b', base: 'a' } };
        const sequence = pending_edit_durability.publish(
            'session:id-rename', edits, 0, 'Before', false, '7');
        pending_edit_durability.acknowledge('session:id-rename', sequence);

        expect(pending_edit_durability.publish(
            'session:id-rename', edits, 2, 'After', false, '7')).toBe(1);
        expect(injected.postMessage).toHaveBeenCalledTimes(1);
    });

    it('does not dedupe different worksheet IDs that share a name', async () => {
        const { injected, pending_edit_durability } =
            await setup_pending_edit_durability();
        const edits = { '0:0': { value: 'b', base: 'a' } };
        expect(pending_edit_durability.publish(
            'session:id-replaced', edits, 0, 'Data', false, 'old')).toBe(1);
        expect(pending_edit_durability.publish(
            'session:id-replaced', edits, 0, 'Data', false, 'new')).toBe(2);
        expect(injected.postMessage).toHaveBeenCalledTimes(2);
    });

    it('tracks acknowledgement against each sheet’s latest publication', async () => {
        const { pending_edit_durability } = await setup_pending_edit_durability();
        const people = pending_edit_durability.publish(
            'session:1', { '0:0': { value: 'P', base: 'p' } }, 0, 'People');
        const inventory = pending_edit_durability.publish(
            'session:1', { '0:0': { value: 'I', base: 'i' } }, 1, 'Inventory');
        pending_edit_durability.acknowledge('session:1', inventory);

        expect(pending_edit_durability.has_unacknowledged_payload(
            'session:1', 0, 'People')).toBe(true);
        expect(pending_edit_durability.has_unacknowledged_payload(
            'session:1', 1, 'Inventory')).toBe(false);

        const people_newer = pending_edit_durability.publish(
            'session:1', { '0:0': { value: 'P2', base: 'p' } }, 0, 'People');
        pending_edit_durability.acknowledge('session:1', people);
        expect(people_newer).toBe(3);
        expect(pending_edit_durability.has_unacknowledged_payload(
            'session:1', 0, 'People')).toBe(true);
    });

    it('recognizes an authoritative echo of the latest unacknowledged payload', async () => {
        const { pending_edit_durability } = await setup_pending_edit_durability();
        const edits = { '0:0': { value: 'P', base: 'p' } };
        const sequence = pending_edit_durability.publish(
            'session:echo', edits, 0, 'People');

        expect(pending_edit_durability.unacknowledged_payload_matches(
            'session:echo', edits, edits, 0, 'People')).toBe(true);
        expect(pending_edit_durability.unacknowledged_payload_matches(
            'session:echo', null, edits, 0, 'People')).toBe(false);
        expect(pending_edit_durability.unacknowledged_payload_matches(
            'session:echo', edits, null, 0, 'People')).toBe(false);

        pending_edit_durability.acknowledge('session:echo', sequence);
        expect(pending_edit_durability.unacknowledged_payload_matches(
            'session:echo', edits, edits, 0, 'People')).toBe(false);
    });

    it('matches an echo after renderer-only pending-base metadata is normalized', async () => {
        const { injected, pending_edit_durability } =
            await setup_pending_edit_durability();
        const local = {
            '0:0': { value: 'P', base: '', base_pending: true },
        };
        const authoritative = {
            '0:0': { value: 'P', base: '' },
        };
        const sequence = pending_edit_durability.publish(
            'session:legacy', local, 0, 'People');

        expect(pending_edit_durability.unacknowledged_payload_matches(
            'session:legacy', authoritative, local, 0, 'People')).toBe(true);
        expect(pending_edit_durability.publish(
            'session:legacy', authoritative, 0, 'People')).toBe(sequence);
        expect(injected.postMessage).toHaveBeenCalledTimes(1);
    });

    it('matches equivalent edit maps inserted in reverse key order', async () => {
        const { injected, pending_edit_durability } =
            await setup_pending_edit_durability();
        const published = {
            '2:1': { value: 'A', base: 'a' },
            '10:3': { value: 'B', base: 'b' },
        };
        const echoed = {
            '10:3': { value: 'B', base: 'b' },
            '2:1': { value: 'A', base: 'a' },
        };
        const sequence = pending_edit_durability.publish(
            'session:key-order', published, 0, 'People');

        expect(pending_edit_durability.unacknowledged_payload_matches(
            'session:key-order', echoed, published, 0, 'People')).toBe(true);
        expect(pending_edit_durability.publish(
            'session:key-order', echoed, 0, 'People')).toBe(sequence);
        expect(injected.postMessage).toHaveBeenCalledTimes(1);
    });

    it('posts nothing for an empty map when the session has published nothing yet', async () => {
        const injected = { postMessage: vi.fn() };
        (globalThis as { __tableViewerHostBridge?: unknown })
            .__tableViewerHostBridge = injected;
        const { pending_changes_durability } = await import('../webview/host-bridge');
        const empty = {
            sheetIndex: 0,
            sheetName: 'Sheet1',
            cells: {},
            formatTemplates: [],
            appendedRows: [],
            tailRemovals: [],
            conflicts: [],
        };

        // A session begins holding what its grant handed over. An empty map
        // then says only what the host knows, and saying it costs a durable
        // write and a snapshot refresh on every session acquired.
        expect(pending_changes_durability.publish('session:fresh', empty, 1)).toBe(0);
        expect(injected.postMessage).not.toHaveBeenCalled();
        expect(pending_changes_durability.has_publication('session:fresh', 0, 'Sheet1'))
            .toBe(false);

        // The first real edit is published, and so is the map going empty
        // again after it: the host has to hear that the edit was taken back.
        const edited = { ...empty, cells: { '0:0': { value: 'v', base: 'a' } } };
        expect(pending_changes_durability.publish('session:fresh', edited, 1)).toBe(1);
        expect(pending_changes_durability.publish('session:fresh', empty, 1)).toBe(2);
        expect(injected.postMessage.mock.calls.map(([message]) => message.edits))
            .toEqual([edited.cells, {}]);
    });

    it('still posts a forced empty map for a session that has published nothing', async () => {
        const injected = { postMessage: vi.fn() };
        (globalThis as { __tableViewerHostBridge?: unknown })
            .__tableViewerHostBridge = injected;
        const { pending_changes_durability } = await import('../webview/host-bridge');

        expect(pending_changes_durability.publish('session:forced', {
            sheetIndex: 0,
            sheetName: 'Sheet1',
            cells: {},
            formatTemplates: [],
            appendedRows: [],
            tailRemovals: [],
            conflicts: [],
        }, 1, true)).toBe(1);
        expect(injected.postMessage).toHaveBeenCalledTimes(1);
    });

    it('records a complete snapshot when a cells-only publication clears a layout', async () => {
        const injected = { postMessage: vi.fn() };
        (globalThis as { __tableViewerHostBridge?: unknown })
            .__tableViewerHostBridge = injected;
        const { pending_changes_durability } = await import('../webview/host-bridge');
        const base = {
            sheetIndex: 0,
            sheetName: 'Sheet1',
            formatTemplates: [],
            appendedRows: [],
            tailRemovals: [],
            conflicts: [],
        };
        pending_changes_durability.publish('session:layout', {
            ...base,
            cells: {},
            rowLayout: {
                runs: [{ kind: 'source', start: 0, count: 2 }],
                removedSourceRows: [{ start: 1, count: 1 }],
                discardedPendingRows: [],
            },
        }, 3);
        const cleared = { ...base, cells: { '0:0': { value: 'v', base: 'a' } } };
        pending_changes_durability.publish('session:layout', cleared, 3);

        // The clearing publication must go out as a structural snapshot, and the
        // retained base a refresh merges against must be that same snapshot.
        expect(injected.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
            type: 'pendingChangesChanged',
            changes: cleared,
        }));
        expect(pending_changes_durability.unacknowledged_structural_payload(
            'session:layout', 0, 'Sheet1',
        )).toEqual(cleared);
    });

    it('returns the original bases when a refresh merges packed structural publications', async () => {
        (globalThis as { __tableViewerHostBridge?: unknown }).__tableViewerHostBridge = { postMessage: vi.fn() };
        const { pending_changes_durability: drafts } = await import('../webview/host-bridge');
        const { make_dirty_entry } = await import('../types');
        const snapshot = (value: string) => {
            const entry = make_dirty_entry(value, '0', undefined, undefined, undefined, undefined, {
                baseDigest: 'd'.repeat(64), formattingKnown: true, baseKind: 'n',
            });
            const number = make_dirty_entry('0.3333333333333333', '0', undefined, undefined, undefined, undefined, {
                baseDigest: entry.baseDigest, formattingKnown: true, copiedNumber: true,
            });
            const restore = make_dirty_entry('3', '4', undefined, undefined, undefined, undefined, {
                storedValue: { value: '3', cell: { v: '3' } },
            });
            return {
                sheetIndex: 0, sheetName: 'Data', cells: { '0:0': entry, '0:1': number, '0:2': restore },
                formatTemplates: [], appendedRows: [], tailRemovals: [], conflicts: [],
                rowLayout: { runs: [{ kind: 'source' as const, start: 0, count: 2 }],
                    removedSourceRows: [], discardedPendingRows: [] },
            };
        };
        const before = snapshot('1');
        const after = snapshot('2');
        drafts.publish('bases', before, 1);
        drafts.publish('bases', after, 1);
        const current = drafts.unacknowledged_structural_payload('bases', 0, 'Data');
        const [previous] = drafts.superseded_structural_payloads('bases', 0, 'Data');
        expect(current).toEqual(after);
        expect(previous).toEqual(before);
        expect(JSON.stringify(current!.cells)).toBe(JSON.stringify(after.cells));
        expect(JSON.stringify(previous!.cells)).toBe(JSON.stringify(before.cells));
    });

    it('keeps structural publications superseded before acknowledgement until a later one is acknowledged', async () => {
        const injected = { postMessage: vi.fn() };
        (globalThis as { __tableViewerHostBridge?: unknown })
            .__tableViewerHostBridge = injected;
        const { pending_changes_durability, MAX_UNACKNOWLEDGED_STRUCTURAL_PUBLICATIONS } =
            await import('../webview/host-bridge');
        const changes = (start: number) => ({
            sheetIndex: 0,
            sheetName: 'Sheet1',
            cells: {},
            formatTemplates: [],
            appendedRows: [],
            tailRemovals: [],
            conflicts: [],
            rowLayout: {
                runs: [{ kind: 'source' as const, start, count: 1 }, { kind: 'source' as const, start: 1 - start, count: 1 }],
                removedSourceRows: [],
                discardedPendingRows: [],
            },
        });
        const superseded = () => pending_changes_durability
            .superseded_structural_payloads('session:echo', 0, 'Sheet1')
            .map((payload) => {
                const run = payload.rowLayout?.runs[0];
                return run?.kind === 'source' ? run.start : undefined;
            });
        const first = pending_changes_durability.publish('session:echo', changes(1), 1);
        expect(superseded()).toEqual([]);
        const second = pending_changes_durability.publish('session:echo', changes(0), 1);
        const third = pending_changes_durability.publish('session:echo', changes(1), 1);
        expect(superseded()).toEqual([1, 0]);
        // The first write landing proves nothing about the second.
        pending_changes_durability.acknowledge('session:echo', first);
        expect(superseded()).toEqual([0]);
        pending_changes_durability.acknowledge('session:echo', third);
        expect(superseded()).toEqual([]);
        expect(second).toBe(first + 1);
        // Never dropped before acknowledgement, however many pile up: a
        // refresh may still echo any of them. The backlog flag is App's
        // backpressure instead.
        expect(pending_changes_durability.structural_backlog_full('session:echo')).toBe(false);
        for (let gesture = 0; gesture < MAX_UNACKNOWLEDGED_STRUCTURAL_PUBLICATIONS; gesture += 1) {
            pending_changes_durability.publish('session:echo', changes(gesture % 2), 1);
        }
        expect(superseded()).toHaveLength(MAX_UNACKNOWLEDGED_STRUCTURAL_PUBLICATIONS - 1);
        expect(pending_changes_durability.structural_backlog_full('session:echo')).toBe(true);
        pending_changes_durability.acknowledge('session:echo', third + MAX_UNACKNOWLEDGED_STRUCTURAL_PUBLICATIONS);
        expect(superseded()).toEqual([]);
        expect(pending_changes_durability.structural_backlog_full('session:echo')).toBe(false);
    });

    describe('the publication fence', () => {
        const changes = (value: string) => ({
            sheetIndex: 0,
            sheetName: 'Sheet1',
            cells: { '0:0': { value, base: 'a' } },
            formatTemplates: [],
            appendedRows: [],
            tailRemovals: [],
            conflicts: [],
        });

        it('posts nothing while up, from either publisher, and resumes at the next sequence when lowered', async () => {
            const injected = { postMessage: vi.fn() };
            (globalThis as { __tableViewerHostBridge?: unknown })
                .__tableViewerHostBridge = injected;
            const { pending_edit_durability, pending_changes_durability, publication_fence } =
                await import('../webview/host-bridge');
            const first = pending_edit_durability.publish('session:f', { '0:0': { value: 'b', base: 'a' } }, 0, 'Sheet1');
            pending_edit_durability.acknowledge('session:f', first);
            injected.postMessage.mockClear();

            publication_fence.raise();
            expect(publication_fence.is_raised()).toBe(true);
            expect(pending_edit_durability.publish('session:f', { '0:0': { value: 'c', base: 'a' } }, 0, 'Sheet1', true))
                .toBe(1);
            expect(pending_changes_durability.publish('session:f', changes('d'), 1, true)).toBe(1);
            // A session the window has never published for gets no channel.
            expect(pending_changes_durability.publish('session:other', changes('d'), 1, true)).toBe(0);
            expect(injected.postMessage).not.toHaveBeenCalled();
            expect(pending_changes_durability.has_unacknowledged('session:f')).toBe(false);

            publication_fence.lower();
            expect(publication_fence.is_raised()).toBe(false);
            expect(pending_changes_durability.publish('session:f', changes('e'), 1)).toBe(2);
            expect(injected.postMessage).toHaveBeenCalledTimes(1);
            expect(pending_changes_durability.snapshot('session:f')).toEqual({ highestProducedSequence: 2 });
        });

        it('vouches only for what the host acknowledged before it rose, though a later publication superseded a dropped one', async () => {
            const injected = { postMessage: vi.fn() };
            (globalThis as { __tableViewerHostBridge?: unknown })
                .__tableViewerHostBridge = injected;
            const { pending_changes_durability, publication_fence } =
                await import('../webview/host-bridge');
            const acknowledged = pending_changes_durability.publish('session:v', changes('b'), 1);
            pending_changes_durability.acknowledge('session:v', acknowledged);
            // Two more on the same sheet, the second superseding the first
            // before either answers: the host takes one (2) and drops the
            // other (3, a replay commit was running).
            pending_changes_durability.publish('session:v', changes('c'), 1);
            const latest = pending_changes_durability.publish('session:v', changes('d'), 1);
            expect(latest).toBe(3);

            publication_fence.raise();
            expect(pending_changes_durability.snapshot('session:v')).toEqual({ highestProducedSequence: 1 });
            // The one the host took, acknowledged late, is vouched for.
            pending_changes_durability.acknowledge('session:v', 2);
            expect(pending_changes_durability.snapshot('session:v')).toEqual({ highestProducedSequence: 2 });
            // A session with no channel answers zero and gets none.
            expect(pending_changes_durability.snapshot('session:none')).toEqual({ highestProducedSequence: 0 });

            publication_fence.lower();
            // Nothing produced since: still only what was acknowledged.
            expect(pending_changes_durability.snapshot('session:v')).toEqual({ highestProducedSequence: 2 });
            expect(pending_changes_durability.publish('session:v', changes('e'), 1)).toBe(4);
            expect(pending_changes_durability.snapshot('session:v')).toEqual({ highestProducedSequence: 4 });
        });

        it('forgets the outstanding publications of the stores a new document replaced', async () => {
            const injected = { postMessage: vi.fn() };
            (globalThis as { __tableViewerHostBridge?: unknown })
                .__tableViewerHostBridge = injected;
            const { pending_changes_durability, publication_fence } =
                await import('../webview/host-bridge');
            const structural = (value: string) => ({
                ...changes(value),
                rowLayout: { runs: [{ kind: 'source' as const, start: 0, count: 1 }], removedSourceRows: [], discardedPendingRows: [] },
            });
            // Two structural publications, the first superseded by the second
            // before either is acknowledged.
            pending_changes_durability.publish('session:r', structural('b'), 1);
            pending_changes_durability.publish('session:r', structural('c'), 1);
            expect(pending_changes_durability.has_unacknowledged('session:r')).toBe(true);
            expect(pending_changes_durability.superseded_structural_payloads('session:r', 0, 'Sheet1')).toHaveLength(1);

            publication_fence.raise();
            publication_fence.forget_outstanding();
            publication_fence.lower();

            expect(pending_changes_durability.has_unacknowledged('session:r')).toBe(false);
            expect(pending_changes_durability.superseded_structural_payloads('session:r', 0, 'Sheet1')).toEqual([]);
            // The sequence never goes back: the host refuses one that does.
            expect(pending_changes_durability.publish('session:r', changes('d'), 1)).toBe(3);
        });
    });

    it('prefers an injected global bridge over acquireVsCodeApi', async () => {
        const injected = { postMessage: vi.fn() };
        (globalThis as { __tableViewerHostBridge?: unknown })
            .__tableViewerHostBridge = injected;
        const acquire = vi.fn();
        vi.stubGlobal('acquireVsCodeApi', acquire);

        const { host_bridge } = await import('../webview/host-bridge');
        host_bridge.postMessage({ type: 'ready' });

        expect(injected.postMessage).toHaveBeenCalledWith({ type: 'ready' });
        expect(acquire).not.toHaveBeenCalled();
    });
});
