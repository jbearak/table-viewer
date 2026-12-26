// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount_state_inspector } from '../state-inspector/ui';
import type {
    StateInspectorRequest,
    StateInspectorResponse,
    StoredFileStateEntry,
} from '../state-inspector/protocol';

interface Harness {
    readonly root: HTMLElement;
    readonly requests: StateInspectorRequest[];
    readonly trimmed: () => StateInspectorRequest | undefined;
}

const ENTRIES: StoredFileStateEntry[] = [
    { path: '/files/plain.csv', sizeBytes: 400, hasPendingEdits: false, isProtected: false, openHere: false },
    { path: '/files/unsaved.csv', sizeBytes: 900, hasPendingEdits: true, isProtected: false, openHere: false },
    { path: '/files/open.csv', sizeBytes: 100, hasPendingEdits: false, isProtected: true, openHere: true },
];

/** Mount the inspector over a scripted host and wait for its first render. */
async function mount(entries: StoredFileStateEntry[] = ENTRIES): Promise<Harness> {
    const requests: StateInspectorRequest[] = [];
    let live = [...entries];

    const send = async (request: StateInspectorRequest): Promise<StateInspectorResponse> => {
        requests.push(request);
        switch (request.kind) {
            case 'inspect':
                return {
                    kind: 'inventory',
                    inventory: {
                        entries: live,
                        totalEntryCount: live.length,
                        databaseSizeBytes: 2048,
                        databasePath: '/state/file-state.sqlite3',
                    },
                };
            case 'preview': {
                const selection = request.selection;
                const matched = selection.kind === 'paths'
                    ? live.filter((entry) => selection.paths.includes(entry.path))
                    : live;
                const targets = matched.filter((entry) => !entry.isProtected);
                return {
                    kind: 'preview',
                    preview: {
                        selection,
                        targetPaths: targets.map((entry) => entry.path),
                        totalSizeBytes: targets.reduce((sum, entry) => sum + entry.sizeBytes, 0),
                        pendingEditPaths: targets
                            .filter((entry) => entry.hasPendingEdits)
                            .map((entry) => entry.path),
                        protectedPaths: matched
                            .filter((entry) => entry.isProtected)
                            .map((entry) => entry.path),
                    },
                };
            }
            case 'trim': {
                const removed = new Set(request.paths);
                live = live.filter((entry) => !removed.has(entry.path));
                return {
                    kind: 'trimmed',
                    summary: {
                        deletedCount: removed.size,
                        skippedProtectedCount: 0,
                        skippedUnconfirmedCount: 0,
                        vacuum: 'vacuumed',
                        reclaimedBytes: 1024,
                    },
                };
            }
        }
    };

    const root = document.createElement('div');
    document.body.append(root);
    mount_state_inspector(root, { send });
    await settle();
    return {
        root,
        requests,
        trimmed: () => requests.find((request) => request.kind === 'trim'),
    };
}

/** Let queued promise callbacks run. No timers, so nothing to wait on. */
async function settle(): Promise<void> {
    for (let index = 0; index < 8; index++) await Promise.resolve();
}

function rows(root: HTMLElement): HTMLTableRowElement[] {
    return Array.from(root.querySelectorAll('tbody tr'));
}

function button(root: HTMLElement, label: string): HTMLButtonElement {
    const all = Array.from(root.querySelectorAll('button'));
    const match = all.find((candidate) => candidate.textContent === label);
    if (!match) {
        throw new Error(`No button labelled ${label}. `
            + `Found: ${all.map((candidate) => candidate.textContent).join(', ')}`);
    }
    return match;
}

function dialog(root: HTMLElement): HTMLElement {
    const found = root.querySelector('.dialog');
    if (!found) throw new Error('No dialog is open.');
    return found as HTMLElement;
}

/** The one clearing button in the window, labelled with the live count. */
function clearButton(root: HTMLElement): HTMLButtonElement {
    return root.querySelector<HTMLButtonElement>('.review-clear')!;
}

function chip(root: HTMLElement, kind: 'chip-missing' | 'chip-stale'): HTMLButtonElement {
    return root.querySelector<HTMLButtonElement>(`.${kind}`)!;
}

/** Tick the header checkbox, then clear — the route that replaced a
 *  "clear everything" button, and the only way to act on every row. */
async function clearAll(root: HTMLElement): Promise<void> {
    const selectAll = root.querySelector<HTMLInputElement>('thead input')!;
    await click(selectAll);
    await click(clearButton(root));
}

async function click(target: HTMLElement): Promise<void> {
    target.click();
    await settle();
}

beforeEach(() => {
    document.body.replaceChildren();
});

describe('the inspector listing', () => {
    it('shows every entry with its size and the database total', async () => {
        const { root } = await mount();

        expect(rows(root)).toHaveLength(3);
        // Both figures, and the stored one is the sum of the Size column rather
        // than the file size: a lone file size invites subtracting the column
        // from it, and on a near-empty database the remainder is all fixed
        // schema overhead, not anything this window could free.
        expect(root.querySelector('.summary')?.textContent)
            .toBe('3 files · 1.4 KB stored · 2.0 KB database file');
        expect(root.querySelector('.database-path')?.textContent)
            .toBe('/state/file-state.sqlite3');
    });

    it('marks unsaved edits and open files, and defaults to largest first', async () => {
        const { root } = await mount();

        const listed = rows(root).map((row) => row.querySelector('.path')?.textContent);
        expect(listed).toEqual(['/files/unsaved.csv', '/files/plain.csv', '/files/open.csv']);
        expect(root.textContent).toContain('Unsaved edits');
        expect(root.textContent).toContain('Open');
    });

    it('will not let an open entry be selected', async () => {
        const { root } = await mount();

        const openRow = rows(root)
            .find((row) => row.querySelector('.path')?.textContent === '/files/open.csv')!;
        expect(openRow.querySelector<HTMLInputElement>('input')!.disabled).toBe(true);
    });

    it('filters by path without touching what is stored', async () => {
        const { root, requests } = await mount();

        const filter = root.querySelector<HTMLInputElement>('.filter-input')!;
        filter.value = 'unsaved';
        filter.dispatchEvent(new Event('input'));
        await settle();

        expect(rows(root)).toHaveLength(1);
        expect(requests.filter((request) => request.kind !== 'inspect')).toEqual([]);
    });

    it('refreshes the whole inventory from the header and reports freshness', async () => {
        const { root, requests } = await mount();
        const refresh = root.querySelector<HTMLButtonElement>('.header-refresh')!;

        expect(refresh.getAttribute('aria-label')).toBe('Refresh stored file state');
        await click(refresh);

        expect(requests.filter((request) => request.kind === 'inspect')).toHaveLength(2);
        expect(root.querySelector('.status-bar')?.textContent).toBe('Updated just now.');
        expect(refresh.disabled).toBe(false);
        expect(refresh.getAttribute('aria-busy')).toBe('false');
    });
});

describe('deleting a selection', () => {
    async function selectPlain(root: HTMLElement): Promise<void> {
        const row = rows(root)
            .find((candidate) => candidate.querySelector('.path')?.textContent === '/files/plain.csv')!;
        await click(row.querySelector<HTMLInputElement>('input')!);
    }

    it('asks first, and does nothing if the user cancels', async () => {
        const harness = await mount();
        await selectPlain(harness.root);

        expect(clearButton(harness.root).textContent).toBe('Clear 1 entry…');
        await click(clearButton(harness.root));
        expect(dialog(harness.root).textContent).toContain('Clear stored state for 1 file?');

        await click(button(dialog(harness.root), 'Cancel'));

        expect(harness.trimmed()).toBeUndefined();
        expect(rows(harness.root)).toHaveLength(3);
    });

    it('deletes once confirmed, and reports what it reclaimed', async () => {
        const harness = await mount();
        await selectPlain(harness.root);

        await click(clearButton(harness.root));
        await click(button(dialog(harness.root), 'Clear'));

        expect(harness.trimmed()).toMatchObject({
            kind: 'trim',
            paths: ['/files/plain.csv'],
            confirmedPendingEditPaths: [],
        });
        expect(rows(harness.root)).toHaveLength(2);
        expect(harness.root.querySelector('.status-bar')?.textContent)
            .toContain('Reclaimed 1.0 KB');
    });
});

describe('the unsaved-edits gate', () => {
    it('names the affected files in a second confirmation', async () => {
        const harness = await mount();

        await clearAll(harness.root);
        await click(button(dialog(harness.root), 'Clear'));

        const second = dialog(harness.root);
        expect(second.textContent).toContain('Discard unsaved changes to 1 file?');
        expect(second.querySelector('.file-list')?.textContent).toContain('/files/unsaved.csv');
    });

    it('deletes nothing when the second confirmation is refused', async () => {
        const harness = await mount();

        await clearAll(harness.root);
        await click(button(dialog(harness.root), 'Clear'));
        await click(button(dialog(harness.root), 'Cancel'));

        expect(harness.trimmed()).toBeUndefined();
        expect(rows(harness.root)).toHaveLength(3);
    });

    it('passes the confirmed paths through only after that second yes', async () => {
        const harness = await mount();

        await clearAll(harness.root);
        await click(button(dialog(harness.root), 'Clear'));
        await click(button(dialog(harness.root), 'Discard Edits and Clear'));

        expect(harness.trimmed()).toMatchObject({
            confirmedPendingEditPaths: ['/files/unsaved.csv'],
        });
    });

    it('applies the same gate to a bulk action as to a hand-picked one', async () => {
        // The gate is decided by what the selection resolved to, so every route
        // to a clear has to pass through it.
        const harness = await mount();

        // Hand-picked: tick only the unsaved row.
        const unsaved = rows(harness.root)
            .find((row) => row.querySelector('.path')?.textContent === '/files/unsaved.csv')!;
        await click(unsaved.querySelector<HTMLInputElement>('input')!);
        await click(clearButton(harness.root));
        await click(button(dialog(harness.root), 'Clear'));
        expect(dialog(harness.root).textContent)
            .toContain('Discard unsaved changes to 1 file?');
        await click(button(dialog(harness.root), 'Cancel'));

        // Bulk: every row at once, via the header checkbox.
        await clearAll(harness.root);
        await click(button(dialog(harness.root), 'Clear'));
        expect(dialog(harness.root).textContent)
            .toContain('Discard unsaved changes to 1 file?');
    });

    it('never shows the second step when no target holds unsaved work', async () => {
        const harness = await mount([ENTRIES[0]]);

        await clearAll(harness.root);
        await click(button(dialog(harness.root), 'Clear'));

        expect(harness.root.querySelector('.dialog')).toBeNull();
        expect(harness.trimmed()).toMatchObject({ confirmedPendingEditPaths: [] });
    });

    it('cancels on Escape rather than deleting', async () => {
        const harness = await mount();

        await clearAll(harness.root);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        await settle();

        expect(harness.root.querySelector('.dialog')).toBeNull();
        expect(harness.trimmed()).toBeUndefined();
    });
});

describe('when every match is in use', () => {
    it('says so, and ticks nothing, instead of arming the clear button', async () => {
        // Reachable through a suggestion chip, which can match a row the user
        // could not have ticked by hand: an open entry is never selectable.
        const harness = await mount([{
            path: '/open-and-gone.csv',
            sizeBytes: 100,
            hasPendingEdits: false,
            isProtected: true, openHere: true,
            isMissing: true,
        }]);

        await click(chip(harness.root, 'chip-missing'));

        expect(harness.root.querySelector('.dialog')).toBeNull();
        expect(harness.root.querySelector('.status-bar')?.textContent)
            .toContain('currently open');
        // The protected row is still shown — that is what explains the message
        // — but nothing is selected, so the clear button has nothing to do.
        expect(rows(harness.root)).toHaveLength(1);
        expect(clearButton(harness.root).disabled).toBe(true);
    });
});

describe('cleanup suggestions', () => {
    const DAY = 86_400_000;
    const NOW = Date.now();
    const SUGGESTIBLE: StoredFileStateEntry[] = [
        { path: '/gone.csv', sizeBytes: 300, hasPendingEdits: false, isProtected: false, openHere: false, isMissing: true, touchedAtMs: NOW - 5 * DAY },
        { path: '/stale.csv', sizeBytes: 500, hasPendingEdits: false, isProtected: false, openHere: false, isMissing: false, touchedAtMs: NOW - 200 * DAY },
        { path: '/fresh.csv', sizeBytes: 100, hasPendingEdits: false, isProtected: false, openHere: false, isMissing: false, touchedAtMs: NOW - 1 * DAY },
    ];

    it('reports each chip’s count and size before it is pressed', async () => {
        const { root } = await mount(SUGGESTIBLE);

        expect(chip(root, 'chip-missing').textContent).toBe('Not on disk · 1 · 300 B');
        expect(chip(root, 'chip-stale').textContent).toBe('1 · 500 B');
    });

    it('disables a chip that would match nothing', async () => {
        // The default entries carry no isMissing flag and no timestamps, so
        // neither suggestion has anything to show.
        const { root } = await mount();

        expect(chip(root, 'chip-missing').disabled).toBe(true);
        expect(chip(root, 'chip-stale').disabled).toBe(true);
    });

    it('narrows the table to the matches and ticks them, clearing by paths', async () => {
        const harness = await mount(SUGGESTIBLE);

        await click(chip(harness.root, 'chip-missing'));

        // The criterion is now a visible selection, not an invisible rule.
        expect(rows(harness.root)).toHaveLength(1);
        expect(chip(harness.root, 'chip-missing').getAttribute('aria-pressed')).toBe('true');
        expect(clearButton(harness.root).textContent).toBe('Clear 1 entry…');

        await click(clearButton(harness.root));
        await click(button(dialog(harness.root), 'Clear'));

        // Always an explicit list of paths: the chip chose them, the host
        // still previews and re-checks them like any hand-picked selection.
        expect(harness.trimmed()).toMatchObject({
            kind: 'trim',
            paths: ['/gone.csv'],
        });
        expect(rows(harness.root)).toHaveLength(2);
    });

    it('lets a matched row be unticked before clearing', async () => {
        const harness = await mount(SUGGESTIBLE.map((entry) => ({
            ...entry,
            isMissing: entry.path !== '/fresh.csv',
        })));

        await click(chip(harness.root, 'chip-missing'));
        const spare = rows(harness.root)
            .find((row) => row.querySelector('.path')?.textContent === '/stale.csv')!;
        await click(spare.querySelector<HTMLInputElement>('input')!);

        expect(clearButton(harness.root).textContent).toBe('Clear 1 entry…');
        await click(clearButton(harness.root));
        await click(button(dialog(harness.root), 'Clear'));

        expect(harness.trimmed()).toMatchObject({ paths: ['/gone.csv'] });
    });

    it('follows the days threshold and matches only genuinely stale rows', async () => {
        const harness = await mount(SUGGESTIBLE);
        const days = harness.root
            .querySelector<HTMLInputElement>('input[type="number"]')!;

        days.value = '3';
        days.dispatchEvent(new Event('input'));
        await settle();

        // 3 days catches the 5-day-old missing file too; the 1-day-old one
        // stays out, and so would a row with no timestamp at all.
        expect(chip(harness.root, 'chip-stale').textContent).toBe('2 · 800 B');
        await click(chip(harness.root, 'chip-stale'));

        expect(rows(harness.root)).toHaveLength(2);
        expect(clearButton(harness.root).textContent).toBe('Clear 2 entries…');
    });

    it('steps back out through Deselect with nothing changed', async () => {
        const harness = await mount(SUGGESTIBLE);

        await click(chip(harness.root, 'chip-missing'));
        await click(button(harness.root, 'Deselect'));

        expect(rows(harness.root)).toHaveLength(3);
        expect(harness.root.querySelector<HTMLElement>('.review-bar')!.hidden).toBe(true);
        expect(chip(harness.root, 'chip-missing').getAttribute('aria-pressed')).toBe('false');
        expect(harness.trimmed()).toBeUndefined();
    });

    it('shows the review bar for a hand-made selection too', async () => {
        const harness = await mount(SUGGESTIBLE);
        expect(harness.root.querySelector<HTMLElement>('.review-bar')!.hidden).toBe(true);

        const row = rows(harness.root)
            .find((candidate) => candidate.querySelector('.path')?.textContent === '/stale.csv')!;
        await click(row.querySelector<HTMLInputElement>('input')!);

        const bar = harness.root.querySelector<HTMLElement>('.review-bar')!;
        expect(bar.hidden).toBe(false);
        expect(bar.querySelector('.review-summary')?.textContent).toBe('1 selected · 500 B');
    });
});

describe('host failures', () => {
    it('reports them in the status bar rather than throwing', async () => {
        const root = document.createElement('div');
        document.body.append(root);
        const send = vi.fn(async (): Promise<StateInspectorResponse> => ({
            kind: 'error',
            message: 'database is locked',
        }));

        mount_state_inspector(root, { send });
        await settle();

        const status = root.querySelector('.status-bar')!;
        expect(status.textContent).toBe('database is locked');
        expect(status.classList.contains('error')).toBe(true);
    });
});

describe('dialog stacking', () => {
    it('paints the confirmation above the sticky table header', async () => {
        // The header is sticky with a z-index of its own. A scrim that does not
        // out-rank it leaves the confirmation half-hidden behind the column
        // titles — which is worst exactly when the dialog is the unsaved-edits
        // warning the user most needs to read.
        const harness = await mount();
        await clearAll(harness.root);

        const header = harness.root.querySelector('th')!;
        const scrim = harness.root.querySelector('.scrim')!;
        const layer = (node: Element): number => Number(getComputedStyle(node).zIndex || '0');

        expect(getComputedStyle(header).position).toBe('sticky');
        expect(layer(scrim)).toBeGreaterThan(layer(header));
    });
});

describe('missing files', () => {
    it('names a missing file on its own row, not only in the bulk action', async () => {
        // Without this the "Clear Missing Files" button asks the user to trust a
        // criterion they cannot see anywhere in the list.
        const harness = await mount([
            { path: '/gone.csv', sizeBytes: 100, hasPendingEdits: false, isProtected: false, openHere: false, isMissing: true },
            { path: '/here.csv', sizeBytes: 100, hasPendingEdits: false, isProtected: false, openHere: false, isMissing: false },
        ]);

        const rowFor = (path: string) => rows(harness.root)
            .find((row) => row.querySelector('.path')?.textContent === path)!;

        expect(rowFor('/gone.csv').textContent).toContain('Not on disk');
        expect(rowFor('/here.csv').textContent).not.toContain('Not on disk');
    });
});

describe('the standing explanation', () => {
    it('says the files on disk are untouched, before any button is pressed', async () => {
        const { root } = await mount();

        const explanation = root.querySelector('.explanation')!.textContent!;
        expect(explanation).toContain('never deletes, moves, or changes the file on disk');
    });

    // Standing text, not a tooltip: the two numbers sit next to each other and
    // do not add up, so the reason has to be readable without hovering anything.
    it('accounts for the gap between the stored total and the file size', async () => {
        const { root } = await mount();

        const note = root.querySelector('.size-note')!.textContent!;
        expect(note).toContain('always larger than the total stored');
        expect(note).toContain('its own structure');
    });
});

describe('sorting', () => {
    const MIXED: StoredFileStateEntry[] = [
        { path: '/plain-b.csv', sizeBytes: 100, hasPendingEdits: false, isProtected: false, openHere: false, isMissing: false },
        { path: '/open.csv', sizeBytes: 100, hasPendingEdits: false, isProtected: true, openHere: true, isMissing: false },
        { path: '/gone.csv', sizeBytes: 100, hasPendingEdits: false, isProtected: false, openHere: false, isMissing: true },
        { path: '/unsaved.csv', sizeBytes: 100, hasPendingEdits: true, isProtected: false, openHere: false, isMissing: false },
        { path: '/plain-a.csv', sizeBytes: 100, hasPendingEdits: false, isProtected: false, openHere: false, isMissing: false },
    ];

    function header(root: HTMLElement, label: string): HTMLElement {
        return Array.from(root.querySelectorAll('th'))
            .find((cell) => cell.textContent === label)!;
    }

    function paths(root: HTMLElement): (string | undefined)[] {
        return rows(root).map((row) => row.querySelector('.path')?.textContent ?? undefined);
    }

    it('sorts by status, most notable first', async () => {
        const { root } = await mount(MIXED);

        await click(header(root, 'Status'));

        // Unsaved work first — it is the one thing clearing cannot give back —
        // then not-on-disk, then merely open, then everything unremarkable.
        expect(paths(root)).toEqual([
            '/unsaved.csv', '/gone.csv', '/open.csv', '/plain-a.csv', '/plain-b.csv',
        ]);
    });

    it('reverses when the same header is clicked again', async () => {
        const { root } = await mount(MIXED);

        await click(header(root, 'Status'));
        await click(header(root, 'Status'));

        expect(paths(root)!.slice(-1)).toEqual(['/unsaved.csv']);
        expect(header(root, 'Status').getAttribute('aria-sort')).toBe('ascending');
    });

    it('breaks ties by path so equal rows hold a stable order', async () => {
        // Every row here has the same size, so only the fallback decides.
        const { root } = await mount(MIXED);

        await click(header(root, 'Size'));
        const first = paths(root);
        await click(header(root, 'Status'));
        await click(header(root, 'Size'));

        expect(paths(root)).toEqual(first);
    });
});


describe('entries left leased by a departed session', () => {
    it('shows no status and can be selected like any other row', async () => {
        const harness = await mount([{
            path: '/leftover.csv',
            sizeBytes: 100,
            hasPendingEdits: false,
            isProtected: false,
            openHere: false,
        }]);

        const row = rows(harness.root)[0];
        expect(row.textContent).not.toContain('Open');
        expect(row.querySelector<HTMLInputElement>('input')!.disabled).toBe(false);
    });
});

describe('a list too long to draw whole', () => {
    const ROW = 40;
    const HEADER = 30;
    const VIEWPORT = 400;
    const COUNT = 2000;
    // Every size is the same, so the default order is by path.
    const MANY: StoredFileStateEntry[] = Array.from({ length: COUNT }, (_, index) => ({
        path: `/files/${index % 2 ? 'odd' : 'even'}-${String(index).padStart(4, '0')}.csv`,
        sizeBytes: 100,
        hasPendingEdits: index === 1999,
        isProtected: index === 1997,
        openHere: index === 1997,
    }));
    const ODD_CLEARABLE = MANY
        .filter((entry) => entry.path.includes('odd') && !entry.isProtected)
        .map((entry) => entry.path);

    /** How tall a row is at the window's width. */
    let row_height: number;

    /**
     * jsdom lays nothing out, so stand in for the few numbers the list reads. It
     * reads them for every row, and `children` and `style` are slow there.
     */
    beforeEach(() => {
        row_height = ROW;
        const height_of = (node: Element): number => {
            if (node.tagName === 'THEAD') return HEADER;
            if (node instanceof HTMLTableRowElement) {
                return node.hasAttribute('style') ? parseFloat(node.style.height) : row_height;
            }
            let total = 0;
            for (let child = node.firstElementChild; child; child = child.nextElementSibling) {
                total += height_of(child);
            }
            return total;
        };
        const top_of = (node: Element): number => {
            let top = node instanceof HTMLTableRowElement ? top_of(node.parentElement!) : 0;
            for (let before = node.previousElementSibling; before; before = before.previousElementSibling) {
                top += height_of(before);
            }
            return top;
        };
        const heights = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get');
        heights.mockImplementation(function (this: HTMLElement) { return height_of(this); });
        const tops = vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get');
        tops.mockImplementation(function (this: HTMLElement) { return top_of(this); });
        vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(VIEWPORT);
        vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
            return Array.from(this.querySelectorAll('thead, tbody'))
                .reduce((total, part) => total + height_of(part), 0);
        });
    });
    afterEach(() => { vi.restoreAllMocks(); });

    function drawn(root: HTMLElement): string[] {
        return Array.from(root.querySelectorAll('tbody td.path'))
            .map((cell) => cell.textContent!);
    }

    function checkbox(root: HTMLElement, path: string): HTMLInputElement | undefined {
        return Array.from(root.querySelectorAll<HTMLInputElement>('tbody input'))
            .find((candidate) => candidate.getAttribute('aria-label') === `Select ${path}`);
    }

    function scroll_to(root: HTMLElement, top: number): void {
        const scroller = root.querySelector('.table-scroll')!;
        scroller.scrollTop = top;
        scroller.dispatchEvent(new Event('scroll'));
    }

    async function search(root: HTMLElement, text: string): Promise<void> {
        const filter = root.querySelector<HTMLInputElement>('.filter-input')!;
        filter.value = text;
        filter.dispatchEvent(new Event('input'));
        await settle();
    }

    it('builds only the rows near the screen, on opening, searching and sorting', async () => {
        const created = vi.spyOn(document, 'createElement');
        const checkboxes_built = (): number => {
            const built = created.mock.calls.filter(([tag]) => tag === 'input').length;
            created.mockClear();
            return built;
        };

        const { root } = await mount(MANY);
        expect(checkboxes_built()).toBeLessThan(200);

        await search(root, 'files');
        expect(checkboxes_built()).toBeLessThan(200);
        await click(root.querySelector<HTMLElement>('th[aria-sort]')!);
        expect(checkboxes_built()).toBeLessThan(200);
        expect(root.querySelector('.summary')!.textContent).toContain('2000 files');
    });

    it('opens at its top, where the pinned header covers no row', async () => {
        const { root } = await mount(MANY);
        const scroller = root.querySelector('.table-scroll')!;
        expect(scroller.scrollTop).toBe(0);

        // Drawing the list again leaves it there.
        await search(root, 'files');
        expect(scroller.scrollTop).toBe(0);
    });

    it('selects and clears everything the filter shows, drawn or not', async () => {
        const harness = await mount(MANY);
        await search(harness.root, 'odd');
        expect(drawn(harness.root).length).toBeLessThan(200);

        await clearAll(harness.root);
        await click(button(dialog(harness.root), 'Clear'));
        // The one with unsaved edits is the last row, nowhere near the screen.
        expect(dialog(harness.root).querySelector('.file-list')!.textContent)
            .toBe('/files/odd-1999.csv');
        await click(button(dialog(harness.root), 'Discard Edits and Clear'));

        expect(harness.trimmed()).toEqual({
            kind: 'trim',
            paths: ODD_CLEARABLE,
            confirmedPendingEditPaths: ['/files/odd-1999.csv'],
        });
    });

    it('unticks "select all" when one row is unticked, with the rest undrawn', async () => {
        const { root } = await mount(MANY);
        const select_all = root.querySelector<HTMLInputElement>('thead input')!;
        await click(select_all);
        const header = root.querySelector<HTMLInputElement>('thead input')!;
        expect(header.checked).toBe(true);

        await click(checkbox(root, '/files/even-0000.csv')!);
        expect(header.checked).toBe(false);
        expect(clearButton(root).textContent).toBe('Clear 1998 entries…');
        await click(checkbox(root, '/files/even-0000.csv')!);
        expect(header.checked).toBe(true);
    });

    it('keeps the same rows in place while boxes are ticked', async () => {
        const { root } = await mount(MANY);
        const before = rows(root);

        await click(checkbox(root, '/files/even-0004.csv')!);

        expect(rows(root)).toEqual(before);
        rows(root).forEach((row, index) => expect(row).toBe(before[index]));
    });

    it('draws rows where the list is scrolled to and remembers their ticks', async () => {
        const { root } = await mount(MANY);
        // Past the first rows, which stay drawn for Tab.
        scroll_to(root, 60 * ROW);
        await click(checkbox(root, '/files/even-0104.csv')!);
        const height = root.querySelector('.table-scroll')!.scrollHeight;
        expect(height).toBe(HEADER + COUNT * ROW);

        scroll_to(root, height - VIEWPORT);
        expect(drawn(root).at(-1)).toBe('/files/odd-1999.csv');
        expect(drawn(root).length).toBeLessThan(200);
        expect(checkbox(root, '/files/even-0104.csv')).toBeUndefined();
        expect(root.querySelector('.table-scroll')!.scrollHeight).toBe(height);

        scroll_to(root, 60 * ROW);
        expect(checkbox(root, '/files/even-0104.csv')!.checked).toBe(true);
        expect(checkbox(root, '/files/even-0106.csv')!.checked).toBe(false);
    });

    it('stays at the same row when "select all" or Deselect redraws the list', async () => {
        const { root } = await mount(MANY);
        const scroller = root.querySelector('.table-scroll')!;
        scroll_to(root, 1000 * ROW + 15);
        const before = drawn(root);
        expect(before).toContain('/files/odd-0001.csv');

        await click(root.querySelector<HTMLInputElement>('thead input')!);
        expect([scroller.scrollTop, drawn(root)]).toEqual([1000 * ROW + 15, before]);
        await click(button(root, 'Deselect'));
        expect([scroller.scrollTop, drawn(root)]).toEqual([1000 * ROW + 15, before]);
    });

    it('keeps a focused checkbox, and the row after it, when scrolled away', async () => {
        const { root } = await mount(MANY);
        // The last row of its block, so the next row belongs to another one.
        scroll_to(root, 70 * ROW);
        const focused = checkbox(root, '/files/even-0198.csv')!;
        focused.focus();

        scroll_to(root, 1500 * ROW);
        expect(document.activeElement).toBe(focused);
        expect(checkbox(root, '/files/even-0200.csv')).toBeDefined();

        focused.blur();
        scroll_to(root, 1500 * ROW + 1);
        expect(checkbox(root, '/files/even-0198.csv')).toBeUndefined();
    });

    it('keeps the rows around a path that was clicked, where Tab goes on from', async () => {
        const { root } = await mount(MANY);
        scroll_to(root, 70 * ROW);
        const clicked = Array.from(root.querySelectorAll('tbody td.path'))
            .find((cell) => cell.textContent === '/files/even-0198.csv')!;
        clicked.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
        scroll_to(root, 1500 * ROW);
        expect(checkbox(root, '/files/even-0198.csv')).toBeDefined();
        expect(checkbox(root, '/files/even-0200.csv')).toBeDefined();
    });

    it('draws the row Tab goes to from one just clicked', async () => {
        const { root } = await mount(MANY.slice(0, 1000).map((entry, index): StoredFileStateEntry => ({
            ...entry, path: `/files/${String(index).padStart(4, '0')}.csv`, isProtected: index >= 210 && index < 400,
        })));
        scroll_to(root, 205 * ROW);
        const clicked = Array.from(root.querySelectorAll('tbody td.path')).find((cell) => cell.textContent === '/files/0220.csv')!;
        clicked.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
        const after = Array.from(root.querySelectorAll<HTMLInputElement>('table input:not(:disabled)'))
            .find((stop) => clicked.compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_FOLLOWING)!;
        expect(after.getAttribute('aria-label')).toBe('Select /files/0400.csv');
    });

    it('lets Tab reach every row that can be ticked, in order, from wherever it is scrolled', async () => {
        // Protected rows cannot be ticked, and here they fill whole blocks: the first, and some in between.
        const entries = MANY.slice(0, 400).map((entry, index): StoredFileStateEntry => ({
            ...entry,
            path: `/files/${String(index).padStart(4, '0')}.csv`,
            isProtected: index < 60 || (index >= 110 && index < 320) || index >= 345,
        }));
        const order = entries.filter((entry) => !entry.isProtected).map((entry) => `Select ${entry.path}`);
        const { root } = await mount(entries);
        /** What Tab goes through from the focus on: within a block all of it is there, so only the last of each is focused. */
        const walk = (step: 1 | -1): string[] => {
            const seen: string[] = [];
            for (;;) {
                const stops = Array.from(root.querySelectorAll<HTMLInputElement>('table input:not(:disabled)'));
                if (step === -1) stops.reverse();
                const next = stops.indexOf(document.activeElement as HTMLInputElement) + 1;
                if (next === stops.length) return seen;
                const passed = stops.slice(next).filter((stop) => stop.closest('table > *') === stops[next].closest('table > *'));
                seen.push(...passed.map((stop) => stop.getAttribute('aria-label')!));
                passed.at(-1)!.focus();
            }
        };

        scroll_to(root, 200 * ROW);
        root.querySelector<HTMLInputElement>('thead input')!.focus();
        expect(walk(1)).toEqual(order);
        expect(walk(-1)).toEqual([...order.slice(0, -1).reverse(), 'Select all shown entries']);
        // Back into the list from what follows it.
        scroll_to(root, 200 * ROW);
        expect(Array.from(root.querySelectorAll('table input:not(:disabled)')).at(-1)!.getAttribute('aria-label')).toBe(order.at(-1));
    });

    it('keeps the row Tab went to on screen while shorter rows above it are drawn', async () => {
        // The third block is all protected, so Tab passes over it and it is drawn only once it is near the screen.
        const { root } = await mount(MANY.slice(0, 250).map((entry, index): StoredFileStateEntry => ({
            ...entry, path: `/files/${String(index).padStart(4, '0')}.csv`, isProtected: index >= 100 && index < 150,
        })));
        const scroller = root.querySelector('.table-scroll')!;
        scroll_to(root, 70 * ROW);
        checkbox(root, '/files/0099.csv')!.focus();
        const reached = checkbox(root, '/files/0150.csv')!;
        const passed_over = reached.closest('tbody')!.previousElementSibling!;
        expect(passed_over.querySelector('[aria-hidden]')).not.toBeNull();

        // Blank, it was taken to be as tall as the first block. Its rows are half that.
        const height = vi.mocked(Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')!.get!).getMockImplementation()!;
        const top = vi.mocked(Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop')!.get!).getMockImplementation()!;
        const lost = () => passed_over.querySelector('[aria-hidden]') === null ? 25 * ROW : 0;
        vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
            return height.call(this) - (this === passed_over ? lost() : 0);
        });
        vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
            const after = (passed_over.compareDocumentPosition(this) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 && !passed_over.contains(this);
            return top.call(this) - (after ? lost() : 0);
        });
        reached.focus();
        const row = reached.closest('tr')!;
        scroll_to(root, row.offsetTop - 200);

        expect(passed_over.querySelector('[aria-hidden]')).toBeNull();
        expect(row.offsetTop - scroller.scrollTop).toBe(200);
    });

    it('stays at the same row when a narrower window wraps the paths above it', async () => {
        const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1000);
        const { root } = await mount(MANY);
        const scroller = root.querySelector('.table-scroll')!;
        scroll_to(root, 1030 * ROW);
        const row = rows(root).find((candidate) => candidate.offsetTop >= scroller.scrollTop)!;
        const above = row.offsetTop - scroller.scrollTop;

        width.mockReturnValue(500);
        row_height = 2 * ROW;
        expect(row.offsetTop - scroller.scrollTop).toBeGreaterThan(VIEWPORT);
        window.dispatchEvent(new Event('resize'));

        expect(Math.abs(row.offsetTop - scroller.scrollTop - above)).toBeLessThanOrEqual(ROW);
    });

    it('goes on to the end when rows drawn on the way there moved it', async () => {
        // The list tells one trip from the next by the time between two scrolls,
        // so a slow machine must not add to it.
        let now = 1_000;
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        const { root } = await mount(MANY);
        const scroller = root.querySelector('.table-scroll')!;
        const stop_at = (top: number): void => {
            scroll_to(root, top);
            scroller.dispatchEvent(new Event('scrollend'));
        };
        const press = (key: string, on: Element = document.body): void => {
            on.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        };

        press('End');
        stop_at(1500 * ROW);
        expect(scroller.scrollTop).toBeGreaterThanOrEqual(scroller.scrollHeight - VIEWPORT);
        press('Home');
        stop_at(90 * ROW);
        expect(scroller.scrollTop).toBe(0);
        // The browser was still on its way: the end of an earlier trip came first.
        stop_at(50 * ROW);
        expect(scroller.scrollTop).toBe(0);

        // Turning the wheel, pressing the button or another key takes over from it.
        const takeovers = [new Event('wheel', { bubbles: true }), new Event('pointerdown', { bubbles: true }),
            new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true })];
        for (const takeover of takeovers) {
            press('End');
            document.body.dispatchEvent(takeover);
            stop_at(1500 * ROW);
            expect(scroller.scrollTop).toBe(1500 * ROW);
        }
        // In the search box End only moves the caret, so a later scroll is not its doing.
        press('End', root.querySelector('.filter-input')!);
        stop_at(1400 * ROW);
        expect(scroller.scrollTop).toBe(1400 * ROW);
        // Nor one long after, as when a screen reader moves the focus.
        press('End');
        stop_at(1500 * ROW);
        now += 1_500;
        stop_at(1400 * ROW);
        expect(scroller.scrollTop).toBe(1400 * ROW);
        // Nor is one that resizing the window causes.
        press('End');
        window.dispatchEvent(new Event('resize'));
        stop_at(1500 * ROW);
        expect(scroller.scrollTop).toBe(1500 * ROW);
    });

    it('tells a screen reader how long the list is and where each row sits', async () => {
        const { root } = await mount(MANY);
        scroll_to(root, 1000 * ROW);

        expect(root.querySelector('table')!.getAttribute('aria-rowcount')).toBe('2001');
        expect(root.querySelector('thead tr')!.getAttribute('aria-rowindex')).toBe('1');
        const by_path = [...MANY].sort((left, right) => left.path.localeCompare(right.path));
        for (const row of rows(root)) {
            const index = row.getAttribute('aria-rowindex');
            if (index === null) expect(row.getAttribute('aria-hidden')).toBe('true');
            else expect(row.querySelector('.path')!.textContent).toBe(by_path[Number(index) - 2].path);
        }
    });

    it('says nothing of the kind about a list that is all there', async () => {
        const { root } = await mount();
        expect(root.querySelector('[aria-rowcount], [aria-rowindex], [aria-hidden="true"] td')).toBeNull();
    });
});
