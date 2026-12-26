// The desktop host hashes a file without holding it (`read_digest`); the shared
// fake host has only `read_file`, so these open a file the desktop's way.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page_cells } from './helpers/row-page';
import { content_digest } from '../content-digest';
import { build_fixture_xlsx } from './helpers/xlsx-structure-fixture';
import { disk, open_xlsx, type OpenXlsx } from './helpers/xlsx-viewer';
import { fake_viewer_host } from './mocks/host-ports';
import * as vscode_mock from './mocks/vscode';

const book = (value: number) => build_fixture_xlsx({ sheets: [{
    name: 'Data', body: `<sheetData><row r="1"><c r="A1"><v>${value}</v></c></row></sheetData>`,
}] });

let viewer: OpenXlsx | undefined;
beforeEach(() => vscode_mock.__reset());
afterEach(() => {
    viewer?.dispose();
    viewer = undefined;
    vi.restoreAllMocks();
});

async function open(before_digest: (file: ReturnType<typeof disk>, call: number) => void = () => {}) {
    const file = disk(book(11));
    const read_file = vi.fn(fake_viewer_host.fs.read_file);
    const read_digest = vi.fn(async () => {
        before_digest(file, read_digest.mock.calls.length);
        return { digest: content_digest(file.bytes), byteLength: file.bytes.byteLength };
    });
    viewer = await open_xlsx(file.bytes, {
        disk: file,
        state: { excelFirstRowHeaders: { Data: 'off' } },
        host: { ...fake_viewer_host, fs: { ...fake_viewer_host.fs, read_file, read_digest } },
    });
    return { file, read_file, read_digest, viewer };
}

async function first_cell(): Promise<string | null | undefined> {
    await vi.waitFor(() => expect(viewer!.messages().some((message) => message.type === 'workbookSnapshot')).toBe(true));
    const requestId = `rows-${viewer!.messages().length}`;
    await viewer!.receive({
        type: 'requestRows', sheetIndex: 0, startRow: 0, count: 1, requestId, generation: viewer!.generation(),
    } as never);
    const reply = viewer!.messages().find((message) => message.type === 'rowData' && message.requestId === requestId);
    return page_cells(reply!.rows)[0][0]?.raw;
}

describe('a host that can hash a file without reading it whole', () => {
    it('reads the file once to open it, and hashes it to check it is unchanged', async () => {
        const { read_file, read_digest } = await open();
        expect(await first_cell()).toBe('11');
        expect(read_file).toHaveBeenCalledTimes(1);
        expect(read_digest).toHaveBeenCalled();
    });

    it('opens the new contents when the hash finds a rewrite the stat does not show', async () => {
        const { read_file } = await open((file, call) => {
            // The same size and time, so only the contents tell.
            if (call === 1) {
                const next = book(22);
                expect(next.byteLength).toBe(file.bytes.byteLength);
                file.bytes = next;
            }
        });
        expect(await first_cell()).toBe('22');
        expect(read_file).toHaveBeenCalledTimes(2);
    });

    it('takes up a change made after the file opened', async () => {
        const { viewer: opened } = await open();
        await opened.change(book(33));
        expect(await first_cell()).toBe('33');
    });
});
