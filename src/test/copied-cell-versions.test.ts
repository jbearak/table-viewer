// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
    CopiedCellVersions, type CaptureRequest, type CopiedVersions,
} from '../webview/copied-cell-versions';
import {
    currentClipboardOperationId, forgetClipboardOperation, recordTextCopy, resolveTextCopy, verifiedCopyOrigin,
} from '../webview/glide-data-grid/data-editor/copy-paste';

function copy(versions: Promise<CopiedVersions>, text = '42') {
    const html = recordTextCopy(text, 'Data', [[text]], [
        { displayRow: 0, rowIdentity: { kind: 'source', sourceRow: 5 }, locationRow: 5 },
    ], [{ displayColumn: 0, sourceColumn: 8 }], Uint8Array.of(1), versions);
    return { html, text, id: currentClipboardOperationId() };
}

describe('workbook copy lifetime', () => {
    afterEach(forgetClipboardOperation);

    it('holds an already accepted Paste through clipboard replacement and out-of-order replies', async () => {
        const requests: CaptureRequest[] = [];
        const clipboard = new CopiedCellVersions((request) => requests.push(request));
        const capture = (revision: number) => clipboard.capture(revision, 2, [[5, 8]], new Map(),
            () => ({ raw: '42', rawType: 'number' }));
        const first = copy(capture(3));
        const paste = resolveTextCopy(first.html, first.text)!;
        const second = copy(capture(4));
        expect(resolveTextCopy(first.html, first.text)).toBeUndefined();
        expect(resolveTextCopy(second.html, 'changed')).toBeUndefined();
        expect(requests.map(({ sourceGeneration, sheetIndex, keys }) => [sourceGeneration, sheetIndex, keys]))
            .toEqual([[3, 2, ['5:8']], [4, 2, ['5:8']]]);
        const newer = { version: 'b'.repeat(43), kind: 'n' as const };
        const older = { version: 'a'.repeat(43), kind: 'n' as const, format: { italic: true as const } };
        clipboard.receive({ type: 'cellVersionsCaptured', requestId: requests[1]!.requestId, cells: { '5:8': newer } });
        clipboard.receive({ type: 'cellVersionsCaptured', requestId: requests[0]!.requestId, cells: { '5:8': older } });
        const pinned = await paste.versions;
        expect(verifiedCopyOrigin(paste[0]![0]!, 'Data', first.id, pinned)?.version?.image).toEqual(older);
        expect(verifiedCopyOrigin(paste[0]![0]!, 'Other', first.id, pinned)?.version).toBeUndefined();
        expect([...clipboard.live()]).toEqual([newer.version]);
        expect(first.html).not.toContain(older.version);
        forgetClipboardOperation();
        expect(resolveTextCopy(second.html, second.text)).toBeUndefined();
    });

    it('bounds outstanding reservations, preserves literal fallback, and releases on close', async () => {
        const requests: CaptureRequest[] = [];
        const clipboard = new CopiedCellVersions((request) => requests.push(request), 1);
        const capture = () => clipboard.capture(3, 2, [[5, 8]], new Map(),
            () => ({ raw: '42', rawType: 'string' }));
        const first = capture();
        const next = copy(capture());
        const paste = resolveTextCopy(next.html, next.text)!;
        expect(requests).toHaveLength(1);
        expect(verifiedCopyOrigin(paste[0]![0]!, 'Data', next.id, await paste.versions)?.valueOnly).toBe(true);
        clipboard.clear();
        expect((await first).get('5:8')).toEqual({ cleanGeneration: 3, parsed: { text: '42' }, literal: 'string' });
        expect([...clipboard.live()]).toEqual([]);
    });

    it('preserves an effective pending version and requests a pending Cut by origin, excluding formulas', async () => {
        const requests: CaptureRequest[] = [];
        const clipboard = new CopiedCellVersions((msg) => requests.push(msg));
        const cell = { version: 'c'.repeat(43), kind: 'n' as const };
        const versions = clipboard.capture(5, 0, [[0, 0], [0, 1], [0, 2], [0, 3]], new Map([
            ['0:0', { value: '42', base: 'abc', storedValue: { value: '42', cell } }],
            ['0:1', { value: '123', base: '', movedFrom: { order: 1, row: 3, col: 5, content: { row: 2, col: 6 } } }],
            ['0:2', { value: '=A1', base: '' }],
            ['0:3', { value: '7', base: '', storedValue: { value: '7', cell: { ...cell, fixed: true as const } } }],
        ]), () => undefined);
        expect(requests[0]?.keys).toEqual(['2:6']);
        clipboard.receive({ type: 'cellVersionsCaptured', requestId: requests[0]!.requestId, cells: {} });
        const captured = await versions;
        expect(captured.get('0:0')?.image).toBe(cell);
        expect(captured.get('0:1')).toEqual({ parsed: { text: '123' } });
        expect(captured.has('0:2')).toBe(false);
        expect(captured.get('0:3')?.image).toBeUndefined();
    });
});
