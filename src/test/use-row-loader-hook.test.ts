// @vitest-environment jsdom

import React, { act } from 'react';
import { row_cells } from './helpers/row-page';
import { pack_row_page } from '../row-page-codec';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PAGE_SIZE } from '../webview/grid-model';
import type { HostMessage, WebviewMessage } from '../types';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let hook_result: Awaited<ReturnType<typeof load_hook>>['result'] | null = null;

async function load_hook() {
    const postMessage = vi.fn();
    vi.stubGlobal('acquireVsCodeApi', () => ({
        postMessage,
        getState: vi.fn(),
        setState: vi.fn(),
    }));
    const { use_row_loader } = await import('../webview/use-row-loader');
    return {
        use_row_loader,
        postMessage,
        result: null as ReturnType<typeof use_row_loader> | null,
    };
}

function row_data(
    startRow: number,
    generation: number,
    requestId: string,
    sourceRows = Array.from({ length: PAGE_SIZE }, (_, i) => startRow + i),
): HostMessage {
    return {
        type: 'rowData',
        sheetIndex: 0,
        startRow,
        rows: pack_row_page(Array.from({ length: PAGE_SIZE }, () => [])),
        sourceRows,
        requestId,
        generation,
    };
}

afterEach(() => {
    act(() => {
        root?.unmount();
    });
    root = null;
    container?.remove();
    container = null;
    hook_result = null;
    vi.unstubAllGlobals();
    vi.resetModules();
});

describe('use_row_loader', () => {
    it('keeps row access callback identities stable across page-load re-renders', async () => {
        const { use_row_loader, postMessage } = await load_hook();

        function Harness() {
            hook_result = use_row_loader(0, 10_000, 1);
            return null;
        }

        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);

        await act(async () => {
            root!.render(React.createElement(Harness));
        });

        const first = hook_result!;
        first.ensure_rows(500, 540);
        const request = postMessage.mock.calls.at(-1)?.[0] as
            | Extract<WebviewMessage, { type: 'requestRows' }>
            | undefined;
        expect(request?.type).toBe('requestRows');

        await act(async () => {
            window.dispatchEvent(new MessageEvent('message', {
                data: row_data(500, 1, request!.requestId),
            }));
        });

        expect(hook_result!.version).toBeGreaterThan(first.version);
        expect(hook_result!.get_source_row(500)).toBe(500);
        expect(hook_result!.ensure_rows).toBe(first.ensure_rows);
        expect(hook_result!.get_row).toBe(first.get_row);
        expect(hook_result!.get_source_row).toBe(first.get_source_row);
        expect(hook_result!.sample_loaded_rows).toBe(first.sample_loaded_rows);
    });

    it('is configured for its sheet before the layout effects of the component that mounts it', async () => {
        const { use_row_loader, postMessage } = await load_hook();
        let load: Promise<boolean> | null = null;

        // GridShell mounts with a Go to cell waiting for it and loads the
        // cell's row from a layout effect.
        function Harness() {
            hook_result = use_row_loader(1, 3, 1);
            const loader = hook_result;
            React.useLayoutEffect(() => {
                load = loader.ensure_rows_loaded(1, 1);
            }, [loader]);
            return null;
        }

        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        let settled: boolean | null = null;
        await act(async () => {
            root!.render(React.createElement(Harness));
        });
        void load!.then((loaded) => { settled = loaded; });
        await act(async () => {});
        // Not settled before the row arrives: an unconfigured loader has no
        // rows, so it would report row 1 loaded without asking for it.
        expect(settled).toBeNull();
        const request = postMessage.mock.calls.map(([message]) => message as WebviewMessage)
            .find((message): message is Extract<WebviewMessage, { type: 'requestRows' }> =>
                message.type === 'requestRows');
        expect(request).toMatchObject({ sheetIndex: 1, startRow: 0, generation: 1 });

        await act(async () => {
            window.dispatchEvent(new MessageEvent('message', {
                data: { ...row_data(0, 1, request!.requestId, [0, 1, 2]), sheetIndex: 1, rows: pack_row_page([[], [], []]) },
            }));
        });
        expect(settled).toBe(true);
        expect(hook_result!.get_display_row_for_source(1)).toBe(1);
    });

    it('repumps only the mounted view when a prior generation finishes its merge reads', async () => {
        const { use_row_loader, postMessage } = await load_hook();
        function Harness({ generation }: { generation: number }) {
            hook_result = use_row_loader(0, 1_000, generation);
            return null;
        }
        container = document.createElement('div');
        root = createRoot(container);
        const show = async (generation: number) => {
            await act(async () => root!.render(React.createElement(Harness, { key: generation, generation })));
            hook_result!.ensure_row_intervals([{ start: 500, end: 501 }], [
                { row: 1, column: 0 }, { row: 101, column: 1 }, { row: 201, column: 2 },
            ]);
            const request = postMessage.mock.calls.at(-1)![0];
            await act(async () => {
                window.dispatchEvent(new MessageEvent('message', {
                    data: row_data(500, generation, request.requestId),
                }));
            });
        };
        const tagged = () => postMessage.mock.calls.map(([msg]) => msg).filter(msg => msg.mergeAnchor);
        await show(1);
        expect(tagged()).toHaveLength(2);
        await show(2);
        expect(tagged()).toHaveLength(2);
        await act(async () => {
            window.dispatchEvent(new MessageEvent('message', {
                data: { type: 'mergeAnchorComplete', requestId: tagged()[0].requestId },
            }));
        });
        expect(tagged().map(msg => msg.generation)).toEqual([1, 1, 2]);
    });

    it('settles a pending bulk load to false when the hook unmounts', async () => {
        const { use_row_loader } = await load_hook();

        function Harness() {
            hook_result = use_row_loader(0, 10_000, 1);
            return null;
        }

        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        await act(async () => {
            root!.render(React.createElement(Harness));
        });

        // A whole-sheet copy load is in flight (pages still requested from host).
        const load = hook_result!.ensure_rows_loaded(0, 500);
        let resolved: boolean | null = null;
        void load.then((v) => { resolved = v; });

        // The keyed GridShell unmounts on a sheet switch/reload before the rows
        // arrive; the load must settle (false) rather than dangle forever.
        await act(async () => {
            root!.unmount();
        });
        root = null;
        await load;
        expect(resolved).toBe(false);
    });

    it('ignores malformed messages and keeps a mismatched sourceRows request pending', async () => {
        const { use_row_loader, postMessage } = await load_hook();

        function Harness() {
            hook_result = use_row_loader(0, 10_000, 1);
            return null;
        }

        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);

        await act(async () => {
            root!.render(React.createElement(Harness));
        });

        hook_result!.ensure_rows(500, 540);
        const request = postMessage.mock.calls.at(-1)?.[0] as
            Extract<WebviewMessage, { type: 'requestRows' }>;
        const initial_version = hook_result!.version;

        await act(async () => {
            window.dispatchEvent(new MessageEvent('message', { data: null }));
            window.dispatchEvent(new MessageEvent('message', { data: 'not a message' }));
            window.dispatchEvent(new MessageEvent('message', {
                data: row_data(500, 1, request.requestId, [500]),
            }));
        });

        expect(hook_result!.version).toBe(initial_version);
        expect(hook_result!.get_row(500)).toBeUndefined();
        expect(hook_result!.get_source_row(500)).toBeUndefined();

        await act(async () => {
            window.dispatchEvent(new MessageEvent('message', {
                data: row_data(500, 1, request.requestId),
            }));
        });

        expect(hook_result!.version).toBeGreaterThan(initial_version);
        expect(row_cells(hook_result!.get_row(500)!)).toEqual([]);
        expect(hook_result!.get_source_row(500)).toBe(500);
    });
});
