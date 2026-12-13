import { describe, expect, it } from 'vitest';
import { create_edit_session_store, reported_kind_mark } from '../webview/edit-session-store';
import { commit_staged_transaction } from '../webview/staged-mutation';
import { create_edit_session_registry } from '../webview/edit-session-registry';
import {
    dirty_entries_equal,
    dirty_entry_observed_base,
    dirty_entry_with_known_file_kind,
    is_strict_wire_dirty_entry,
    sanitized_wire_dirty_entry,
} from '../types';
import { collect_save_payload } from '../webview/csv-save-model';

// Models the paged cache: a row absent from `rows` is a page that is NOT
// resident and yields undefined, distinct from a loaded-but-blank cell ('').
function make_get_cell_raw(rows: Record<number, string[]>) {
    return (r: number, c: number): string | undefined => {
        const row = rows[r];
        if (row === undefined) return undefined;
        return row[c] ?? '';
    };
}

function make_get_cell_base(rows: Record<number, string[]>) {
    const get_raw = make_get_cell_raw(rows);
    return (r: number, c: number) => {
        const value = get_raw(r, c);
        return value === undefined ? undefined : { value };
    };
}

function count_notifications(store: ReturnType<typeof create_edit_session_store>) {
    const counter = { n: 0 };
    store.subscribe(() => { counter.n += 1; });
    return counter;
}

describe('edit session store', () => {
    it('does not reuse a live insertion rank after a value-equal reconcile', () => {
        const store = create_edit_session_store({ session_id: 'session' });
        store.commit('session', '0:0', { value: 'A', base: 'old' });
        store.commit('session', '1:0', { value: 'B', base: 'old' });
        store.commit('session', '2:0', { value: 'C', base: 'old' });
        store.remove('session', '1:0');
        store.reconcile(
            { session_id: 'session' },
            Object.fromEntries(store.snapshot()),
        );

        store.commit('session', '3:0', { value: 'D', base: 'old' });

        expect(store.insertion_order('3:0')).toBeGreaterThan(
            store.insertion_order('2:0') ?? -1,
        );
    });

    it('install replaces the map and stamps the identity', () => {
        const store = create_edit_session_store(
            { session_id: 'first' },
            { '0:0': { value: 'a', base: 'A' } },
        );

        store.install({ session_id: 'second' }, { '1:1': { value: 'b', base: 'B' } });

        expect(store.identity()).toEqual({ session_id: 'second' });
        expect(Object.fromEntries(store.snapshot())).toEqual({
            '1:1': { value: 'b', base: 'B' },
        });
    });

    it('normalizes an old-format string entry to base_pending and sets the flag', () => {
        const store = create_edit_session_store({ session_id: 's' }, { '0:0': 'typed' });

        expect(store.get('0:0')).toEqual({ value: 'typed', base: '', base_pending: true });
        expect(store.has_pending_base()).toBe(true);
    });

    it.each([
        ['null container', null],
        ['array container', []],
        ['Date container', new Date(0)],
        ['Map container', new Map([['1:1', { value: 'b', base: 'B' }]])],
        ['Set container', new Set([{ value: 'b', base: 'B' }])],
        ['null entry', { '1:1': null }],
        ['number legacy scalar', { '1:1': 7 }],
        ['boolean legacy scalar', { '1:1': false }],
        ['non-string value', { '1:1': { value: 7, base: 'B' } }],
        ['non-string base', { '1:1': { value: 'b', base: null } }],
    ])('retains valid state when install receives a malformed %s', (_label, candidate) => {
        const store = create_edit_session_store(
            { session_id: 'first' },
            { '0:0': 'typed' },
        );

        store.install({ session_id: 'second' }, candidate);

        expect(store.identity()).toEqual({ session_id: 'second' });
        expect(Object.fromEntries(store.snapshot())).toEqual({
            '0:0': { value: 'typed', base: '', base_pending: true },
        });
        expect(store.has_pending_base()).toBe(true);
        store.commit('second', '2:2', { value: 'later', base: 'base' });
        expect(store.get('2:2')).toEqual({ value: 'later', base: 'base' });
    });

    it('re-stamps but retains valid state when reconcile receives malformed entries', () => {
        const store = create_edit_session_store(
            { session_id: 'first' },
            { '0:0': { value: 'safe', base: 'base' } },
        );
        const before = store.snapshot();
        const notifications = count_notifications(store);

        store.reconcile({ session_id: 'second' }, { '1:1': null });

        expect(store.identity()).toEqual({ session_id: 'second' });
        expect(store.snapshot()).toBe(before);
        expect(notifications.n).toBe(0);
        store.commit('second', '2:2', { value: 'later', base: 'base' });
        expect(store.get('2:2')).toEqual({ value: 'later', base: 'base' });
    });

    it('ignores malformed replacement maps without clearing valid state', () => {
        const store = create_edit_session_store(
            { session_id: 's' },
            { '0:0': { value: 'safe', base: 'base' } },
        );
        const before = store.snapshot();
        const notifications = count_notifications(store);

        store.replace('s', { '1:1': null });

        expect(store.snapshot()).toBe(before);
        expect(notifications.n).toBe(0);
        store.replace('s', { '2:2': { value: 'later', base: 'base' } });
        expect(store.get('2:2')).toEqual({ value: 'later', base: 'base' });
    });

    it('drops a mutator whose session does not match the stamp', () => {
        const store = create_edit_session_store(
            { session_id: 'current' },
            { '0:0': { value: 'a', base: 'A' } },
        );
        const notifications = count_notifications(store);

        store.commit('stale', '9:9', { value: 'x', base: 'y' });
        store.remove('stale', '0:0');
        store.clear('stale');
        store.replace('stale', {});
        store.retain('stale', () => false);
        store.remove_keys('stale', new Set(['0:0']));
        store.clear_saved('stale', { '0:0': 'a' });

        expect(Object.fromEntries(store.snapshot())).toEqual({
            '0:0': { value: 'a', base: 'A' },
        });
        expect(store.identity()).toEqual({ session_id: 'current' });
        expect(notifications.n).toBe(0);
    });

    it('treats an undefined session as a distinct value in both directions', () => {
        const granted = create_edit_session_store({ session_id: 'granted' });
        granted.commit(undefined, '0:0', { value: 'x', base: '' });
        expect(granted.size()).toBe(0);

        const ungranted = create_edit_session_store({ session_id: undefined });
        ungranted.commit('granted', '0:0', { value: 'x', base: '' });
        expect(ungranted.size()).toBe(0);
        ungranted.commit(undefined, '0:0', { value: 'x', base: '' });
        expect(ungranted.size()).toBe(1);
    });

    it('accepts any writer before an identity has ever been stamped', () => {
        const store = create_edit_session_store();
        expect(store.identity()).toBeNull();
        store.commit('anything', '0:0', { value: 'x', base: '' });
        expect(store.size()).toBe(1);
    });

    // This is the useSyncExternalStore getSnapshot contract; pin it here rather
    // than in a React test, where a violation surfaces as an infinite loop.
    it('returns an identical snapshot reference until a mutation, and a new one after', () => {
        const store = create_edit_session_store({ session_id: 's' });

        expect(store.snapshot()).toBe(store.snapshot());

        const before = store.snapshot();
        store.commit('s', '0:0', { value: 'x', base: '' });
        const after = store.snapshot();
        expect(after).not.toBe(before);
        expect(store.snapshot()).toBe(after);
    });

    it('resolve_pending_bases stays silent until the page is resident, then notifies once', () => {
        const store = create_edit_session_store({ session_id: 's' }, { '1:0': 'D' });
        const notifications = count_notifications(store);

        // Row 1 not resident: nothing to capture, so nothing to notify about —
        // get_cell_base rebinds on every page load, so a notification here would
        // re-render on every scroll.
        store.resolve_pending_bases('s', make_get_cell_base({ 0: ['a'] }));
        expect(notifications.n).toBe(0);
        expect(store.has_pending_base()).toBe(true);

        store.resolve_pending_bases('s', make_get_cell_base({ 0: ['a'], 1: ['d'] }));
        expect(notifications.n).toBe(1);
        expect(store.has_pending_base()).toBe(false);
        expect(store.get('1:0')).toEqual({
            value: 'D', base: 'd', formattingKnown: true,
        });

        // Nothing pending left: a further call must not notify.
        store.resolve_pending_bases('s', make_get_cell_base({ 0: ['a'], 1: ['d'] }));
        expect(notifications.n).toBe(1);
    });

    it('writes a resolved equal-value legacy entry after the file moves', () => {
        const store = create_edit_session_store({ session_id: 's' }, { '1:0': 'A' });
        store.resolve_pending_bases('s', make_get_cell_base({ 1: ['A'] }));
        expect(store.get('1:0')).toEqual({
            value: 'A', base: 'A', formattingKnown: true,
        });

        store.observe_file_bases('s', new Map([['1:0', { value: 'C' }]]));
        expect(store.get('1:0')).toEqual({
            value: 'A',
            base: 'A',
            formattingKnown: true,
            observedBase: { value: 'C' },
        });
        const payload = collect_save_payload(store.snapshot());
        expect(payload.status).toBe('ready');
        if (payload.status !== 'ready') throw new Error('expected ready save payload');
        expect(payload.edits).toEqual({ '1:0': 'A' });
    });

    it('captures rich formatting when resolving a legacy base', () => {
        const store = create_edit_session_store({ session_id: 's' }, { '1:0': 'A' });
        const rich = { runs: [{ text: 'A', style: { bold: true as const } }] };
        store.resolve_pending_bases('s', () => ({ value: 'A', runs: rich }));

        expect(store.get('1:0')).toEqual({
            value: 'A',
            base: 'A',
            valueRuns: rich,
            baseRuns: rich,
            formattingKnown: true,
        });
        store.observe_file_bases('s', new Map([[
            '1:0',
            { value: 'A', runs: rich },
        ]]));
        expect(store.get('1:0')?.observedBase).toBeUndefined();
        const payload = collect_save_payload(store.snapshot());
        expect(payload.status).toBe('ready');
        if (payload.status !== 'ready') throw new Error('expected ready save payload');
        expect(payload.edits).toEqual({});
    });

    it('does not invent a formatting change for an older resolved equal-value entry', () => {
        const store = create_edit_session_store(
            { session_id: 's' },
            { '1:0': { value: 'A', base: 'A' } },
        );
        const rich = { runs: [{ text: 'A', style: { bold: true as const } }] };

        store.observe_file_bases('s', new Map([[
            '1:0',
            { value: 'A', runs: rich },
        ]]));

        expect(store.get('1:0')).toEqual({ value: 'A', base: 'A' });
        const payload = collect_save_payload(store.snapshot());
        expect(payload.status).toBe('ready');
        if (payload.status !== 'ready') throw new Error('expected ready save payload');
        expect(payload.edits).toEqual({});
    });

    it('does not invent a formatting change for an older changed-text entry', () => {
        const store = create_edit_session_store(
            { session_id: 's' },
            { '1:0': { value: 'B', base: 'A' } },
        );
        const rich = { runs: [{ text: 'A', style: { bold: true as const } }] };

        store.observe_file_bases('s', new Map([[
            '1:0',
            { value: 'A', runs: rich },
        ]]));

        expect(store.get('1:0')).toEqual({ value: 'B', base: 'A' });
        const payload = collect_save_payload(store.snapshot());
        expect(payload.status).toBe('ready');
        if (payload.status !== 'ready') throw new Error('expected ready save payload');
        expect(payload.edits).toEqual({ '1:0': 'B' });
    });

    it('keeps formatting drift visible for an explicit equal-value write', () => {
        const store = create_edit_session_store(
            { session_id: 's' },
            {
                '1:0': {
                    value: 'A',
                    base: 'A',
                    observedBase: { value: 'C' },
                    writeValue: true,
                    formattingKnown: true,
                },
            },
        );
        const rich = { runs: [{ text: 'A', style: { bold: true as const } }] };

        store.observe_file_bases('s', new Map([[
            '1:0',
            { value: 'A', runs: rich },
        ]]));

        expect(store.get('1:0')).toEqual({
            value: 'A',
            base: 'A',
            observedBase: { value: 'A', runs: rich },
            writeValue: true,
            formattingKnown: true,
        });
        const payload = collect_save_payload(store.snapshot());
        expect(payload.status).toBe('ready');
        if (payload.status !== 'ready') throw new Error('expected ready save payload');
        expect(payload.edits).toEqual({ '1:0': 'A' });
    });

    it('replace clears the pending-base flag', () => {
        const store = create_edit_session_store({ session_id: 's' }, { '1:0': 'D' });
        expect(store.has_pending_base()).toBe(true);

        store.replace('s', { '1:0': { value: 'D', base: 'd' } });

        expect(store.has_pending_base()).toBe(false);
        expect(store.get('1:0')).toEqual({ value: 'D', base: 'd' });
    });

    it('replace carries a still-pending entry rather than promoting its placeholder base', () => {
        // The save-lifecycle restore path reads the live map, filters it through
        // resolve_csv_save_hydration (which preserves entry objects) and hands it
        // straight back to replace. A base_pending entry's `base` is the '' set at
        // normalize time, so clearing the flag here would promote that placeholder
        // to a real base: conflict detection would compare against '' and
        // collect_save_payload would admit the save instead of holding it.
        const store = create_edit_session_store({ session_id: 's' }, { '1:0': 'D' });
        const pending = store.get('1:0');
        expect(pending).toEqual({ value: 'D', base: '', base_pending: true });

        store.replace('s', { '5:0': { value: 'E', base: 'e' }, '1:0': pending! });

        expect(store.has_pending_base()).toBe(true);
        expect(store.get('1:0')).toEqual({ value: 'D', base: '', base_pending: true });
        expect(store.get('5:0')).toEqual({ value: 'E', base: 'e' });
    });

    it('clears the pending-base flag once the last pending entry is dropped', () => {
        // The dropping mutators used to carry the old flag forward, leaving it
        // stuck true for the rest of the session. Nothing reads the flag as
        // authority (the save gate checks per-entry base_pending), so it was
        // self-healing rather than wrong — but a stale true defeats the hot-path
        // guard in use-editing's base-capture effect, which then rescans on every
        // page load and every keystroke.
        const store = create_edit_session_store({ session_id: 's' }, {
            '1:0': 'D',
            '2:0': 'E',
        });
        expect(store.has_pending_base()).toBe(true);

        store.remove('s', '1:0');
        expect(store.has_pending_base()).toBe(true);

        store.remove('s', '2:0');
        expect(store.has_pending_base()).toBe(false);
    });

    it('clear and retain recompute the pending-base flag', () => {
        const store = create_edit_session_store({ session_id: 's' }, { '1:0': 'D' });
        store.retain('s', () => true);
        expect(store.has_pending_base()).toBe(true);

        store.retain('s', () => false);
        expect(store.has_pending_base()).toBe(false);

        store.install({ session_id: 's' }, { '1:0': 'D' });
        expect(store.has_pending_base()).toBe(true);
        store.clear('s');
        expect(store.has_pending_base()).toBe(false);
    });

    it('install carries the pending-base flag across a hydration boundary', () => {
        const store = create_edit_session_store({ session_id: 's' });
        expect(store.has_pending_base()).toBe(false);

        store.install({ session_id: 't' }, { '2:0': 'X' });
        expect(store.has_pending_base()).toBe(true);

        // A still-unresolved entry round-tripping back through the prop keeps
        // its flag; the entry itself already records base_pending.
        store.install({ session_id: 't' }, Object.fromEntries(store.snapshot()));
        expect(store.has_pending_base()).toBe(true);
    });

    it('subscribe returns a working unsubscribe', () => {
        const store = create_edit_session_store({ session_id: 's' });
        let calls = 0;
        const unsubscribe = store.subscribe(() => { calls += 1; });

        store.commit('s', '0:0', { value: 'x', base: '' });
        expect(calls).toBe(1);

        unsubscribe();
        store.commit('s', '0:1', { value: 'y', base: '' });
        expect(calls).toBe(1);
    });

    it('adopt_session re-stamps without notifying or changing contents', () => {
        const store = create_edit_session_store({ session_id: 'old' }, { '1:0': 'D' });
        const notifications = count_notifications(store);
        const before = store.snapshot();

        store.adopt_session('new');

        expect(store.identity()).toEqual({ session_id: 'new' });
        expect(store.snapshot()).toBe(before);
        expect(store.has_pending_base()).toBe(true);
        expect(notifications.n).toBe(0);

        // The adopted session is now the one that may write.
        store.commit('new', '0:0', { value: 'x', base: '' });
        expect(store.get('0:0')).toEqual({ value: 'x', base: '' });
        store.commit('old', '0:1', { value: 'y', base: '' });
        expect(store.get('0:1')).toBeUndefined();
    });

    it('clear_saved drops a saved entry and rebases one changed since', () => {
        const store = create_edit_session_store({ session_id: 's' }, {
            '0:0': { value: 'newer', base: 'a' },
            '0:1': { value: 'saved', base: 'b' },
        });

        store.clear_saved('s', { '0:0': 'sent', '0:1': 'saved' });

        expect(store.get('0:0')).toEqual({ value: 'newer', base: 'sent' });
        expect(store.get('0:1')).toBeUndefined();
    });

    // A mutation that changes nothing must not notify. Downstream a notification
    // is not cheap or side-effect-free: a React re-render via
    // useSyncExternalStore, two Object.fromEntries over the whole dirty map in
    // grid-shell, a postMessage, a host-side structuredClone and an async
    // workspace-state write — and the host's pendingEditsChanged handler clears
    // the failed-save tombstone and retires the save lifecycle, so a no-op post
    // is not purely wasted work. These tests pin the store's half of that: the
    // notification does not fire. The other half now lives elsewhere — a failed
    // save still re-installs and install force-notifies, but grid-shell dedupes
    // against the last payload it posted and the host's handler only clears the
    // tombstone for a post that genuinely supersedes the failed operation.
    describe('suppresses no-op mutations', () => {
        it('commit with an identical value and base', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
            });
            const notifications = count_notifications(store);

            store.commit('s', '0:0', { value: 'a', base: 'A' });

            expect(notifications.n).toBe(0);
            expect(Object.fromEntries(store.snapshot())).toEqual({
                '0:0': { value: 'a', base: 'A' },
            });
            expect(store.has_pending_base()).toBe(false);
        });

        it('clear on an already-empty map', () => {
            const store = create_edit_session_store({ session_id: 's' });
            const notifications = count_notifications(store);

            store.clear('s');

            expect(notifications.n).toBe(0);
            expect(store.size()).toBe(0);
            expect(store.has_pending_base()).toBe(false);
        });

        it('remove_keys matching no keys', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
            });
            const notifications = count_notifications(store);

            store.remove_keys('s', new Set(['9:9', '8:8']));

            expect(notifications.n).toBe(0);
            expect(Object.fromEntries(store.snapshot())).toEqual({
                '0:0': { value: 'a', base: 'A' },
            });
            expect(store.has_pending_base()).toBe(false);
        });

        it('retain with a predicate that keeps everything', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
                '0:1': { value: 'b', base: 'B' },
            });
            const notifications = count_notifications(store);

            store.retain('s', () => true);

            expect(notifications.n).toBe(0);
            expect(Object.fromEntries(store.snapshot())).toEqual({
                '0:0': { value: 'a', base: 'A' },
                '0:1': { value: 'b', base: 'B' },
            });
            expect(store.has_pending_base()).toBe(false);
        });

        it('clear_saved matching nothing', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
            });
            const notifications = count_notifications(store);

            store.clear_saved('s', { '9:9': 'whatever' });

            expect(notifications.n).toBe(0);
            expect(Object.fromEntries(store.snapshot())).toEqual({
                '0:0': { value: 'a', base: 'A' },
            });
            expect(store.has_pending_base()).toBe(false);
        });

        it('replace with the same contents', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
            });
            const notifications = count_notifications(store);

            store.replace('s', { '0:0': { value: 'a', base: 'A' } });

            expect(notifications.n).toBe(0);
            expect(store.has_pending_base()).toBe(false);
        });

        // base_pending is written only when true by the mutators, but `normalize`
        // stores a restored object verbatim, so an explicit `base_pending: false`
        // really can be sitting in the map while the entry a mutator builds omits
        // the field. Absent, undefined and false are the same entry, so the
        // comparison normalizes to a boolean; an === on the raw field would read
        // `false !== undefined` and notify on a rewrite that changed nothing.
        it('an entry rewritten without the explicit base_pending: false it was stored with', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A', base_pending: false },
            });
            expect(store.get('0:0')).toEqual({ value: 'a', base: 'A', base_pending: false });
            expect(store.has_pending_base()).toBe(false);
            const notifications = count_notifications(store);

            // commit builds `{value, base}` with no flag at all.
            store.commit('s', '0:0', { value: 'a', base: 'A' });
            // ...and replace omits it for a non-pending entry, in both directions.
            store.replace('s', { '0:0': { value: 'a', base: 'A', base_pending: false } });

            expect(notifications.n).toBe(0);
            expect(store.has_pending_base()).toBe(false);
        });

        // The getSnapshot contract again, from the other side: a suppressed
        // mutation must not hand out a churning reference. The guard keeps the
        // *existing* map rather than swapping in the equal candidate, so the
        // reference is not merely stable from here on — it is the same one a
        // subscriber already read. A new-but-equal map would be tolerable (no
        // notify, so React never re-reads immediately) but it would then look like
        // a change at the next unrelated render; identity is strictly better.
        it('without churning the snapshot reference', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
            });
            const before = store.snapshot();

            store.commit('s', '0:0', { value: 'a', base: 'A' });
            store.retain('s', () => true);
            store.remove_keys('s', new Set(['9:9']));
            store.clear_saved('s', {});

            expect(store.snapshot()).toBe(before);
            expect(store.snapshot()).toBe(store.snapshot());
        });
    });

    // The other side of the guard: every real change must still notify exactly
    // once. These pass with or without the guard by design — they are the
    // regression fence that keeps a future tightening of the comparison from
    // swallowing a genuine mutation.
    describe('still notifies once for a real change', () => {
        it('commit of a new key', () => {
            const store = create_edit_session_store({ session_id: 's' });
            const notifications = count_notifications(store);

            store.commit('s', '0:0', { value: 'a', base: 'A' });

            expect(notifications.n).toBe(1);
        });

        it('commit that changes only the value', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
            });
            const notifications = count_notifications(store);

            store.commit('s', '0:0', { value: 'a2', base: 'A' });

            expect(notifications.n).toBe(1);
            expect(store.get('0:0')).toEqual({ value: 'a2', base: 'A' });
        });

        // `base` drives conflict detection (is_entry_conflicted compares the
        // current cell against it), so a base-only rebase is a real change even
        // though the displayed value is identical. An equality check that only
        // looked at `value` would suppress this and leave conflict detection
        // judging against a stale base.
        it('commit that changes only the base', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
            });
            const notifications = count_notifications(store);

            store.commit('s', '0:0', { value: 'a', base: 'A2' });

            expect(notifications.n).toBe(1);
            expect(store.get('0:0')).toEqual({ value: 'a', base: 'A2' });
        });

        it('clear on a non-empty map', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
            });
            const notifications = count_notifications(store);

            store.clear('s');

            expect(notifications.n).toBe(1);
            expect(store.size()).toBe(0);
        });

        it('remove_keys matching one of two keys', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
                '0:1': { value: 'b', base: 'B' },
            });
            const notifications = count_notifications(store);

            store.remove_keys('s', new Set(['0:0', '9:9']));

            expect(notifications.n).toBe(1);
            expect(Object.fromEntries(store.snapshot())).toEqual({
                '0:1': { value: 'b', base: 'B' },
            });
        });

        it('retain that drops one of two entries', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
                '0:1': { value: 'b', base: 'B' },
            });
            const notifications = count_notifications(store);

            store.retain('s', (key) => key !== '0:0');

            expect(notifications.n).toBe(1);
            expect(Object.fromEntries(store.snapshot())).toEqual({
                '0:1': { value: 'b', base: 'B' },
            });
        });

        it('clear_saved that rebases an entry changed since the send', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'newer', base: 'a' },
            });
            const notifications = count_notifications(store);

            store.clear_saved('s', { '0:0': 'sent' });

            expect(notifications.n).toBe(1);
            expect(store.get('0:0')).toEqual({ value: 'newer', base: 'sent' });
        });

        it('clear_saved that drops a saved entry', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'saved', base: 'a' },
            });
            const notifications = count_notifications(store);

            store.clear_saved('s', { '0:0': 'saved' });

            expect(notifications.n).toBe(1);
            expect(store.size()).toBe(0);
        });

        // Equal sizes with a different key set: the single forward pass has to
        // catch this, and does — a key of `prev` missing from `next` forces some
        // key of `next` to be missing from `prev`.
        it('a same-size replace that swaps which key is dirty', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
            });
            const notifications = count_notifications(store);

            store.replace('s', { '0:1': { value: 'a', base: 'A' } });

            expect(notifications.n).toBe(1);
            expect(Object.fromEntries(store.snapshot())).toEqual({
                '0:1': { value: 'a', base: 'A' },
            });
        });

        // Contents identical, base_pending flipped: the flag gates the base-capture
        // effect's hot-path guard and the save gate, so it is part of the state the
        // guard compares, not just a derived hint.
        it('a replace that only sets base_pending', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
            });
            const notifications = count_notifications(store);

            store.replace('s', { '0:0': { value: 'a', base: 'A', base_pending: true } });

            expect(notifications.n).toBe(1);
            expect(store.has_pending_base()).toBe(true);
        });

        // install crosses a hydration boundary and re-stamps the session, so it
        // notifies unconditionally — it runs once per grant or restore, never on a
        // keystroke, and a silently-swallowed install is the kind of bug that
        // surfaces as a grid that never re-reads.
        it('install with an identical map', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
            });
            const notifications = count_notifications(store);

            store.install({ session_id: 't' }, { '0:0': { value: 'a', base: 'A' } });

            expect(notifications.n).toBe(1);
            expect(store.identity()).toEqual({ session_id: 't' });
        });
    });

    describe('a staged set of writes', () => {
        // The store's only bulk mutator, so these cover what a plan does to the
        // map; the staging protocol itself is exercised below.
        const applied = (
            store: ReturnType<typeof create_edit_session_store>,
            session_id: string | undefined,
            writes: Parameters<ReturnType<typeof create_edit_session_store>['stage_writes']>[1],
        ): void => {
            const staged = store.stage_writes(session_id, writes);
            if (!staged?.valid()) return;
            staged.commit();
            staged.notify();
        };

        it('sets and removes in one mutation', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
                '0:1': { value: 'b', base: 'B' },
            });
            const notifications = count_notifications(store);

            applied(store, 's', [
                { key: '0:0', entry: undefined },
                { key: '0:1', entry: { value: 'B2', base: 'B' } },
                { key: '0:2', entry: { value: 'c', base: 'C' } },
            ]);

            expect(Object.fromEntries(store.snapshot())).toEqual({
                '0:1': { value: 'B2', base: 'B' },
                '0:2': { value: 'c', base: 'C' },
            });
            // One, not three: the intermediate states are not states the user
            // ever had, and each would cost a render, a post and a host write.
            expect(notifications.n).toBe(1);
        });

        it('publishes no state where only part of the plan has landed', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
            });
            const seen: unknown[] = [];
            store.subscribe(() => { seen.push(Object.fromEntries(store.snapshot())); });

            applied(store, 's', [
                { key: '0:0', entry: undefined },
                { key: '0:1', entry: { value: 'b', base: 'B' } },
            ]);

            expect(seen).toEqual([{ '0:1': { value: 'b', base: 'B' } }]);
        });

        it('lets a later write to one key win', () => {
            // Replay order: a cell a gesture touched twice ends where the last
            // write puts it.
            const store = create_edit_session_store({ session_id: 's' }, {});

            applied(store, 's', [
                { key: '0:0', entry: { value: 'first', base: 'A' } },
                { key: '0:0', entry: { value: 'second', base: 'A' } },
            ]);

            expect(store.get('0:0')?.value).toBe('second');
        });

        it('does not notify when the writes land on the state already showing', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
            });
            const notifications = count_notifications(store);

            applied(store, 's', [{ key: '0:0', entry: { value: 'a', base: 'A' } }]);

            expect(notifications.n).toBe(0);
        });

        it('is dropped whole when the session moved on', () => {
            const store = create_edit_session_store({ session_id: 'current' }, {
                '0:0': { value: 'a', base: 'A' },
            });

            applied(store, 'stale', [
                { key: '0:0', entry: undefined },
                { key: '0:1', entry: { value: 'b', base: 'B' } },
            ]);

            expect(Object.fromEntries(store.snapshot())).toEqual({
                '0:0': { value: 'a', base: 'A' },
            });
        });

        it('copies each entry rather than adopting the caller\'s object', () => {
            const store = create_edit_session_store({ session_id: 's' }, {});
            const entry = { value: 'a', base: 'A' };

            applied(store, 's', [{ key: '0:0', entry }]);
            entry.value = 'mutated';

            expect(store.get('0:0')?.value).toBe('a');
        });

        it('clears the pending-base flag when the last pending entry goes', () => {
            const store = create_edit_session_store({ session_id: 's' }, { '0:0': 'legacy' });
            expect(store.has_pending_base()).toBe(true);

            applied(store, 's', [{ key: '0:0', entry: undefined }]);

            expect(store.has_pending_base()).toBe(false);
        });

        it('restores a pending base rather than promoting the placeholder', () => {
            // Undoing the discard of a legacy edit whose page was never resident
            // puts back an entry whose base is a placeholder. Dropping the flag
            // would make '' read as observed content: the cell would stop being
            // held back, and a save would be admitted against a base the user
            // never saw.
            const store = create_edit_session_store({ session_id: 's' }, {});

            applied(store, 's', [
                { key: '0:0', entry: { value: 'B', base: '', base_pending: true } },
            ]);

            expect(store.get('0:0')?.base_pending).toBe(true);
            expect(store.has_pending_base()).toBe(true);
        });

        it('accepts an empty plan without notifying', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
            });
            const notifications = count_notifications(store);

            applied(store, 's', []);

            expect(notifications.n).toBe(0);
            expect(store.size()).toBe(1);
        });
    });

    describe('stage_writes', () => {
        it('keeps staged insertion ranks aligned with Map order', () => {
            const store = create_edit_session_store({ session_id: 's' });
            const staged = store.stage_writes('s', [
                { key: '0:0', entry: { value: 'A1', base: 'old' } },
                { key: '1:0', entry: { value: 'B', base: 'old' } },
                { key: '0:0', entry: { value: 'A2', base: 'old' } },
            ]);
            staged?.commit();

            expect(store.insertion_order('0:0')).toBeLessThan(
                store.insertion_order('1:0') ?? -1,
            );

            const reordered = store.stage_writes('s', [
                { key: '0:0', entry: undefined },
                { key: '0:0', entry: { value: 'A3', base: 'old' } },
            ]);
            reordered?.commit();

            expect(store.insertion_order('0:0')).toBeGreaterThan(
                store.insertion_order('1:0') ?? Number.MAX_SAFE_INTEGER,
            );
        });

        it('does not publish until the commit', () => {
            const store = create_edit_session_store({ session_id: 's' }, {});
            const notifications = count_notifications(store);

            const staged = store.stage_writes('s', [
                { key: '0:0', entry: { value: 'a', base: 'A' } },
            ]);
            expect(store.size()).toBe(0);
            expect(notifications.n).toBe(0);

            staged?.commit();
            expect(store.size()).toBe(1);
            // Swapped, but the subscribers have not been told: the caller is
            // still staging the other worksheets of the gesture.
            expect(notifications.n).toBe(0);

            staged?.notify();
            expect(notifications.n).toBe(1);
        });

        it('lets two stores swap before either notifies', () => {
            // The reason this exists: a plan spans worksheets, and a subscriber
            // must never see one sheet replayed while the rest hold the old
            // state — that half-replayed gesture is what gets posted as
            // pendingEdits.
            const first = create_edit_session_store({ session_id: 's' }, {});
            const second = create_edit_session_store({ session_id: 's' }, {});
            const seen: number[] = [];
            first.subscribe(() => { seen.push(first.size() + second.size()); });
            second.subscribe(() => { seen.push(first.size() + second.size()); });

            const staged = [
                first.stage_writes('s', [{ key: '0:0', entry: { value: 'a', base: 'A' } }]),
                second.stage_writes('s', [{ key: '0:0', entry: { value: 'b', base: 'B' } }]),
            ];
            expect(staged.every((stage) => stage?.valid())).toBe(true);
            for (const stage of staged) stage?.commit();
            for (const stage of staged) stage?.notify();

            expect(seen).toEqual([2, 2]);
        });

        it('refuses to stage for a session that moved on', () => {
            const store = create_edit_session_store({ session_id: 'current' }, {});

            expect(store.stage_writes('stale', [
                { key: '0:0', entry: { value: 'a', base: 'A' } },
            ])).toBeUndefined();
        });

        it('drops a staged swap when the session moved on before the commit', () => {
            // A staged plan is held while every other store is staged, so a
            // hydration boundary can cross in between.
            const store = create_edit_session_store({ session_id: 'first' }, {});
            const staged = store.stage_writes('first', [
                { key: '0:0', entry: { value: 'a', base: 'A' } },
            ]);

            store.install({ session_id: 'second' }, {});

            expect(staged?.valid()).toBe(false);
            staged?.commit();
            expect(store.size()).toBe(0);
        });

        it('invalidates a staging whose store moved under it', () => {
            // Not only a session change: a staging rebased onto a map it never
            // saw would silently drop whatever landed in between.
            const store = create_edit_session_store({ session_id: 's' }, {});
            const staged = store.stage_writes('s', [
                { key: '0:0', entry: { value: 'a', base: 'A' } },
            ]);

            store.commit('s', '0:1', { value: 'meanwhile', base: 'B' });

            expect(staged?.valid()).toBe(false);
            expect(staged?.commit()).toBe(false);
            expect(Object.fromEntries(store.snapshot()))
                .toEqual({ '0:1': { value: 'meanwhile', base: 'B' } });
        });

        it('answers for every store before any of them swaps', () => {
            // The reason validity is its own pass. Checking inside each commit
            // would leave the first store replayed by the time the second
            // discovered its session had moved — a half-replayed gesture that is
            // observable through snapshot() whether or not anything notified.
            const first = create_edit_session_store({ session_id: 's' }, {});
            const second = create_edit_session_store({ session_id: 's' }, {});
            const staged = [
                first.stage_writes('s', [{ key: '0:0', entry: { value: 'a', base: 'A' } }]),
                second.stage_writes('s', [{ key: '0:0', entry: { value: 'b', base: 'B' } }]),
            ];

            second.install({ session_id: 'other' }, {});

            expect(staged.every((stage) => stage?.valid())).toBe(false);
            // The caller abandons, and neither store has moved.
            expect(first.size()).toBe(0);
            expect(second.size()).toBe(0);
        });

        it('notifies once however often the caller runs the list', () => {
            const store = create_edit_session_store({ session_id: 's' }, {});
            const notifications = count_notifications(store);

            const staged = store.stage_writes('s', [
                { key: '0:0', entry: { value: 'a', base: 'A' } },
            ]);
            staged?.commit();
            staged?.commit();
            staged?.notify();
            staged?.notify();

            expect(notifications.n).toBe(1);
            expect(store.size()).toBe(1);
        });

        it('stays silent when the staged state is the one already showing', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
            });
            const notifications = count_notifications(store);

            const staged = store.stage_writes('s', [
                { key: '0:0', entry: { value: 'a', base: 'A' } },
            ]);

            expect(staged?.commit()).toBe(false);
            staged?.notify();
            expect(notifications.n).toBe(0);
        });

        it('leaves the store untouched when a staging is abandoned', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
            });

            store.stage_writes('s', [{ key: '0:0', entry: undefined }]);

            expect(store.size()).toBe(1);
        });
    });

    describe('stage_clear', () => {
        it('empties the whole map, once, at the commit', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
                '9:9': { value: 'b', base: 'B' },
            });
            const notifications = count_notifications(store);

            const staged = store.stage_clear('s');
            expect(store.size()).toBe(2);
            expect(notifications.n).toBe(0);

            expect(staged?.commit()).toBe(true);
            expect(store.size()).toBe(0);
            expect(notifications.n).toBe(0);

            staged?.notify();
            expect(notifications.n).toBe(1);
        });

        it('clears the pending-base flag with the entries that carried it', () => {
            const store = create_edit_session_store({ session_id: 's' }, { '0:0': 'legacy' });
            expect(store.has_pending_base()).toBe(true);

            const staged = store.stage_clear('s');
            staged?.commit();

            expect(store.has_pending_base()).toBe(false);
        });

        it('refuses to stage for a session that moved on', () => {
            const store = create_edit_session_store({ session_id: 'current' }, {
                '0:0': { value: 'a', base: 'A' },
            });
            expect(store.stage_clear('stale')).toBeUndefined();
        });

        it('invalidates a staging whose store moved under it', () => {
            // A discard stages every sheet before any of them swaps, so a
            // keystroke can land in between — and it must not be swallowed by a
            // clear that was staged before it existed.
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
            });
            const staged = store.stage_clear('s');

            store.commit('s', '0:1', { value: 'meanwhile', base: 'B' });

            expect(staged?.valid()).toBe(false);
            expect(staged?.commit()).toBe(false);
            expect(store.size()).toBe(2);
        });

        it('stays silent when there was nothing to clear', () => {
            const store = create_edit_session_store({ session_id: 's' }, {});
            const notifications = count_notifications(store);

            const staged = store.stage_clear('s');

            expect(staged?.commit()).toBe(false);
            staged?.notify();
            expect(notifications.n).toBe(0);
        });

        it('leaves the store untouched when a staging is abandoned', () => {
            const store = create_edit_session_store({ session_id: 's' }, {
                '0:0': { value: 'a', base: 'A' },
            });

            store.stage_clear('s');

            expect(store.size()).toBe(1);
        });
    });

    it('retain filters by the caller predicate', () => {
        const store = create_edit_session_store({ session_id: 's' }, {
            '0:0': { value: 'a', base: 'A' },
            '0:1': { value: 'b', base: 'B' },
        });

        store.retain('s', (key) => key !== '0:0');

        expect(Object.fromEntries(store.snapshot())).toEqual({
            '0:1': { value: 'b', base: 'B' },
        });
    });
});

describe('edit session store: a removed entry\'s known stored kind', () => {
    const acknowledged = {
        value: '81', base: '42', baseKind: 'n' as const, observedBase: { value: '42', kind: 't' as const },
    };

    it('keeps the file side a removed entry knew a kind for, until the cell has an entry again', () => {
        const store = create_edit_session_store({ session_id: 's' }, { '3:0': acknowledged, '4:0': { value: 'x', base: 'y' } });
        expect(store.known_file_side('3:0')).toBeUndefined();
        const removal = store.stage_writes('s', [{ key: '3:0', entry: undefined }, { key: '4:0', entry: undefined }])!;
        removal.commit();
        // The acknowledged observation, not the receipt's base kind; an entry
        // with no kind leaves nothing.
        expect(store.known_file_side('3:0')).toEqual({ value: '42', kind: 't' });
        expect(store.known_file_side('4:0')).toBeUndefined();
        store.commit('s', '3:0', { value: '90', base: '42' });
        expect(store.known_file_side('3:0')).toBeUndefined();
        store.remove('s', '3:0');
        expect(store.known_file_side('3:0')).toBeUndefined();
    });

    it('keeps the base kind when the entry observed nothing newer, through remove, clear and discard', () => {
        const receipt = { value: '', base: '42', baseKind: 'n' as const };
        const store = create_edit_session_store({ session_id: 's' }, { '3:0': receipt, '5:1': receipt });
        store.remove('s', '3:0');
        expect(store.known_file_side('3:0')).toEqual({ value: '42', kind: 'n' });
        store.clear('s');
        expect(store.known_file_side('5:1')).toEqual({ value: '42', kind: 'n' });
        store.commit('s', '5:1', receipt);
        store.stage_clear('s')!.commit();
        expect(store.known_file_side('5:1')).toEqual({ value: '42', kind: 'n' });
    });
});

describe('edit session store: known stored kinds against the host\'s map', () => {
    const acknowledged = {
        value: '', base: '42', baseKind: 'n' as const, observedBase: { value: '42', kind: 't' as const },
    };

    it('remembers an entry a same-session refresh removed', () => {
        const store = create_edit_session_store({ session_id: 's' }, { '3:0': acknowledged });
        store.reconcile({ session_id: 's' }, {});
        expect(store.known_file_side('3:0')).toEqual({ value: '42', kind: 't' });
    });

    it('gives an entry the host brings back the remembered kind, and keeps a kind the host\'s older copy lacks', () => {
        const store = create_edit_session_store({ session_id: 's' }, { '3:0': { value: '', base: '42', baseKind: 'n' as const } });
        store.remove('s', '3:0');
        store.reconcile({ session_id: 's' }, { '3:0': { value: '81', base: '42' } });
        expect(store.get('3:0')).toMatchObject({ value: '81', base: '42', baseKind: 'n' });
        // The host has not seen that kind yet: its copy comes back without it.
        store.reconcile({ session_id: 's' }, { '3:0': { value: '81', base: '42' } });
        expect(store.get('3:0')).toMatchObject({ value: '81', base: '42', baseKind: 'n' });
        // A different entry from the host is taken as it is.
        store.reconcile({ session_id: 's' }, { '3:0': { value: '90', base: '42' } });
        expect(store.get('3:0')!.baseKind).toBeUndefined();
    });

    it('forgets the keys a Save wrote, and only those', () => {
        const store = create_edit_session_store({ session_id: 's' }, {
            '3:0': { value: '', base: '42', baseKind: 'n' as const },
            '4:0': { value: '', base: '42', baseKind: 'n' as const },
        });
        store.clear('s');
        store.forget_known_file_sides_at(['3:0']);
        expect(store.known_file_side('3:0')).toBeUndefined();
        expect(store.known_file_side('4:0')).toEqual({ value: '42', kind: 'n' });
    });
});

describe('edit session store: the memory of known stored kinds is bounded', () => {
    it('keeps long text as a digest that matches only that text (Sol r26 S4)', () => {
        const long = `${'a'.repeat(40)}1`;
        const store = create_edit_session_store({ session_id: 's' }, {
            '3:0': { value: 'x', base: long, baseKind: 'n' },
        });
        store.remove('s', '3:0');
        const known = store.known_file_side('3:0')!;
        expect(known).not.toHaveProperty('value');
        expect(known).toMatchObject({ kind: 'n' });
        expect(JSON.stringify(known).length).toBeLessThan(80);
        // The same text takes the kind back; another of the same length does not.
        const kind_of = (base: string) => dirty_entry_observed_base(
            dirty_entry_with_known_file_kind({ value: 'y', base }, known),
        ).kind;
        expect(kind_of(long)).toBe('n');
        expect(kind_of(`${'a'.repeat(40)}2`)).toBeUndefined();
    });

    it('does not retain removed entries\' base text (Sol r26 S4)', () => {
        const registry = create_edit_session_registry(() => 's');
        const cells = registry.for_sheet(0);
        const rows = 512;
        const size = 32766;
        for (let row = 0; row < rows; row += 1) {
            const base = `${row}:`.padEnd(size, 'a');
            cells.commit('s', `${row}:0`, { value: 'pending', base, baseKind: 't' });
            cells.remove('s', `${row}:0`);
        }
        expect(cells.size()).toBe(0);
        let retained = 0;
        for (let row = 0; row < rows; row += 1) {
            const known = cells.known_file_side(`${row}:0`);
            expect(known?.kind).toBe('t');
            retained += JSON.stringify(known).length;
        }
        expect(retained).toBeLessThan(rows * 80);
    });

    it('past the workbook\'s limit puts the sheet keeping the most in unknown mode instead of forgetting a kind', () => {
        const registry = create_edit_session_registry(() => 's', 3);
        const first = registry.for_sheet(0);
        const second = registry.for_sheet(1);
        const remember = (store: typeof first, key: string) => {
            store.commit('s', key, { value: 'x', base: '42', baseKind: 'n' });
            store.remove('s', key);
        };
        remember(first, '1:0');
        remember(first, '2:0');
        remember(second, '1:0');
        first.commit('s', '8:0', { value: 'kept', base: 'k' });
        // Full: the sheet keeping the most keeps nothing, and every cell of it
        // with no entry reads as unknown, those it remembered and any other.
        remember(second, '2:0');
        expect(first.in_unknown_kind_mode()).toBe(true);
        expect(first.known_file_side_count()).toBe(0);
        expect(first.known_file_side('1:0')).toEqual({ unknown: true });
        expect(first.known_file_side('9:9')).toEqual({ unknown: true });
        // An entry it already had is as it was; one written there takes the sentinel.
        expect(first.get('8:0')!.fileKindUnknown).toBeUndefined();
        first.commit('s', '9:9', { value: 'typed', base: 'old' });
        expect(first.get('9:9')!.fileKindUnknown).toBe(true);
        // The requesting sheet keeps its kinds, the new one too.
        expect(second.in_unknown_kind_mode()).toBe(false);
        expect(second.known_file_side('1:0')).toMatchObject({ kind: 'n' });
        expect(second.known_file_side('2:0')).toMatchObject({ kind: 'n' });
        // The requester itself when it keeps the most.
        remember(second, '3:0');
        expect(second.in_unknown_kind_mode()).toBe(false);
        remember(second, '4:0');
        expect(second.in_unknown_kind_mode()).toBe(true);
        expect(second.known_file_side('3:0')).toEqual({ unknown: true });
        expect(second.known_file_side('4:0')).toEqual({ unknown: true });
        // Forgetting does not leave the mode; a new document's stores start without it.
        registry.forget_known_file_sides();
        expect(first.known_file_side('1:0')).toEqual({ unknown: true });
        registry.replace_document();
        expect(registry.for_sheet(0).in_unknown_kind_mode()).toBe(false);
    });
});

describe('edit session store: a kind no longer trusted (r26)', () => {
    const acknowledged = {
        value: '81', base: '42', baseKind: 'n' as const, observedBase: { value: '42', kind: 't' as const },
    };

    it('turns remembered kinds into the sentinel, which every entry written there takes', () => {
        const store = create_edit_session_store({ session_id: 's' }, { '3:0': acknowledged, '4:0': { value: 'x', base: 'y' } });
        store.remove('s', '3:0');
        store.remove('s', '4:0');
        store.distrust_known_file_sides();
        expect(store.known_file_side('3:0')).toEqual({ unknown: true });
        // Only cells a kind was known for.
        expect(store.known_file_side('4:0')).toBeUndefined();
        // Whatever path writes it, and whatever kind it derived for itself.
        store.commit('s', '3:0', { value: '90', base: '42', baseKind: 'n', observedBase: { value: '42', kind: 'n' } });
        expect(store.get('3:0')!.fileKindUnknown).toBe(true);
        expect(store.known_file_side('3:0')).toEqual({ unknown: true });
        // An entry written over it keeps it; removed, the cell is still unknown.
        store.stage_writes('s', [{ key: '3:0', entry: { value: '91', base: '42', baseKind: 'n' } }])!.commit();
        expect(store.get('3:0')!.fileKindUnknown).toBe(true);
        store.remove('s', '3:0');
        expect(store.known_file_side('3:0')).toEqual({ unknown: true });
        store.commit('s', '4:0', { value: 'z', base: 'y' });
        expect(store.get('4:0')!.fileKindUnknown).toBeUndefined();
        // A whole map put back (replace) is no way around it.
        store.replace('s', { '3:0': { value: '92', base: '42', baseKind: 'n' }, '4:0': { value: 'z', base: 'y' } });
        expect(store.get('3:0')!.fileKindUnknown).toBe(true);
        expect(store.get('4:0')!.fileKindUnknown).toBeUndefined();
    });

    it('records the host\'s read with its kind, and settles only when the person acknowledges it', () => {
        const store = create_edit_session_store({ session_id: 's' }, {
            '3:0': { value: '81', base: '42', baseKind: 'n', fileKindUnknown: true },
            '4:0': { value: '81', base: '42', baseKind: 'n', fileKindUnknown: true },
        });
        // The renderer's own observation derives a kind from the base.
        store.observe_file_bases('s', new Map([['3:0', { value: '42', kind: 'n' as const }]]));
        expect(store.get('3:0')!.fileKindUnknown).toBe(true);
        // The host's read without a kind reports nothing to acknowledge.
        store.observe_file_bases('s', new Map([['3:0', { value: '42' }]]), { read_by_host: true });
        store.acknowledge_reported_kinds('s');
        expect(store.get('3:0')!.fileKindUnknown).toBe(true);
        // With a kind: recorded at adoption, still unconfirmed there.
        store.observe_file_bases('s', new Map([
            ['3:0', { value: '42', kind: 't' as const }],
            ['4:0', { value: '42', kind: 'n' as const }],
        ]), { read_by_host: true });
        expect(store.get('3:0')).toMatchObject({ observedBase: { value: '42', kind: 't' }, fileKindUnknown: true });
        expect(store.get('4:0')).toMatchObject({ baseKind: 'n', fileKindUnknown: true });
        // An entry changed since is a new edit, not the one acknowledged.
        store.commit('s', '4:0', { value: '82', base: '42', baseKind: 'n' });
        store.acknowledge_reported_kinds('s');
        expect(store.get('3:0')).toMatchObject({ observedBase: { value: '42', kind: 't' } });
        expect(store.get('3:0')!.fileKindUnknown).toBeUndefined();
        expect(store.get('4:0')!.fileKindUnknown).toBe(true);
    });

    it('gives the sentinel to a staged write committed after the cell\'s kind was distrusted', () => {
        const store = create_edit_session_store({ session_id: 's' }, {
            '3:0': { value: '81', base: '42', baseKind: 'n' },
        });
        store.remove('s', '3:0');
        expect(store.known_file_side('3:0')).toEqual({ value: '42', kind: 'n' });
        // Planned while the remembered kind was trusted...
        const staged = store.stage_writes('s', [{ key: '3:0', entry: { value: '90', base: '42', baseKind: 'n' } }])!;
        // ...another panel's Save distrusts it before the write lands.
        store.distrust_known_file_sides({ entries: true });
        expect(commit_staged_transaction([staged])).toBe(true);
        expect(store.get('3:0')).toMatchObject({ value: '90', fileKindUnknown: true });
        expect(store.known_file_side('3:0')).toEqual({ unknown: true });
    });

    it('marks an entry a host map brings when the same map\'s removals overflow the sheet into unknown mode', () => {
        const registry = create_edit_session_registry(() => 's', 2);
        const store = registry.for_sheet(0);
        store.install({ session_id: 's' }, { '1:0': { value: 'x', base: '42', baseKind: 'n' }, '2:0': { value: 'x', base: '42', baseKind: 'n' } });
        store.remove('s', '1:0');
        store.remove('s', '2:0');
        store.commit('s', '5:0', { value: 'x', base: '42', baseKind: 'n' });
        expect(store.known_file_side_count()).toBe(2);
        // The host's map drops 5:0 (remembering it overflows the workbook)
        // and brings a new entry at 9:0.
        store.reconcile({ session_id: 's' }, { '9:0': { value: 'typed', base: 'old' } });
        expect(store.in_unknown_kind_mode()).toBe(true);
        expect(store.get('9:0')).toMatchObject({ value: 'typed', fileKindUnknown: true });
    });

    it('acknowledges only reads shown by the time Save was pressed', () => {
        const store = create_edit_session_store({ session_id: 's' }, {
            '3:0': { value: '81', base: '42', baseKind: 'n', fileKindUnknown: true },
            '4:0': { value: '81', base: '42', baseKind: 'n', fileKindUnknown: true },
        });
        store.observe_file_bases('s', new Map([['3:0', { value: '42', kind: 'n' as const }]]), { read_by_host: true });
        const pressed = reported_kind_mark();
        store.observe_file_bases('s', new Map([['4:0', { value: '42', kind: 'n' as const }]]), { read_by_host: true });
        store.acknowledge_reported_kinds('s', pressed);
        expect(store.get('3:0')!.fileKindUnknown).toBeUndefined();
        expect(store.get('4:0')!.fileKindUnknown).toBe(true);
        // Kept for the next press.
        store.acknowledge_reported_kinds('s');
        expect(store.get('4:0')!.fileKindUnknown).toBeUndefined();
    });

    it('is kept when the host\'s map brings a different entry for the cell', () => {
        const store = create_edit_session_store({ session_id: 's' }, {
            '3:0': { value: '81', base: '42', fileKindUnknown: true },
        });
        // A refresh landing before a replay's answer: the host already has
        // the replay's entry, without the sentinel this store gives it.
        store.reconcile({ session_id: 's' }, { '3:0': { value: '90', base: '42', baseKind: 'n' } });
        expect(store.get('3:0')).toMatchObject({ value: '90', fileKindUnknown: true });
        store.install({ session_id: 's' }, { '3:0': { value: '91', base: '42' } });
        expect(store.get('3:0')).toMatchObject({ value: '91', fileKindUnknown: true });
    });

    it('goes to an entry still waiting for its base, and stays when the base arrives', () => {
        const store = create_edit_session_store({ session_id: 's' }, {
            '3:0': { value: '81', base: '42', baseKind: 'n' },
        });
        store.remove('s', '3:0');
        store.distrust_known_file_sides();
        // The host's legacy text form: the base is read once the page loads,
        // as text alone, so without the sentinel Save would compare text only.
        store.install({ session_id: 's' }, { '3:0': '90' });
        expect(store.get('3:0')).toMatchObject({ base_pending: true, fileKindUnknown: true });
        store.resolve_pending_bases('s', () => ({ value: '42' }));
        expect(store.get('3:0')).toMatchObject({ value: '90', base: '42', fileKindUnknown: true });
        expect(store.get('3:0')!.base_pending).toBeUndefined();
        // Removed while waiting, the cell is still unknown.
        store.install({ session_id: 's' }, { '3:0': '91' });
        store.remove('s', '3:0');
        expect(store.known_file_side('3:0')).toEqual({ unknown: true });
    });

    it('marks existing entries that record a kind only when asked to', () => {
        const store = create_edit_session_store({ session_id: 's' }, {
            '1:0': { value: '81', base: '42', baseKind: 'n' },
            '2:0': { value: '81', base: '42', observedBase: { value: '42', kind: 't' } },
            '3:0': { value: 'x', base: 'y' },
            '4:0': '90',
        });
        store.distrust_known_file_sides();
        expect(store.get('1:0')!.fileKindUnknown).toBeUndefined();
        store.distrust_known_file_sides({ entries: true });
        expect(store.get('1:0')!.fileKindUnknown).toBe(true);
        expect(store.get('2:0')!.fileKindUnknown).toBe(true);
        // No kind recorded, nothing to distrust; a pending base records none.
        expect(store.get('3:0')!.fileKindUnknown).toBeUndefined();
        expect(store.get('4:0')!.fileKindUnknown).toBeUndefined();
    });

    it('survives the wire and the durable guard', () => {
        const entry = { value: '81', base: '42', baseKind: 'n' as const, fileKindUnknown: true as const };
        expect(sanitized_wire_dirty_entry(entry)).toMatchObject({ fileKindUnknown: true });
        expect(is_strict_wire_dirty_entry(entry)).toBe(true);
        expect(is_strict_wire_dirty_entry({ ...entry, fileKindUnknown: false })).toBe(false);
        expect(dirty_entries_equal(entry, { ...entry, fileKindUnknown: undefined } as never)).toBe(false);
        const store = create_edit_session_store({ session_id: 's' }, {});
        store.install({ session_id: 's' }, { '3:0': entry });
        expect(store.get('3:0')!.fileKindUnknown).toBe(true);
    });
});
