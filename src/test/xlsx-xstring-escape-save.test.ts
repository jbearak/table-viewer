import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { simulate_process_restart_for_tests } from '../viewer-controller';
import { parse_xlsx } from '../parse-xlsx';
import { write_xlsx_cell_edits } from '../xlsx-package';
import { open_xlsx, part_text } from './helpers/xlsx-viewer';
import * as vscode_mock from './mocks/vscode';

afterEach(() => {
    for (const panel of vscode_mock.__getPanels()) panel.dispose();
    vi.restoreAllMocks();
    vscode_mock.__reset();
    simulate_process_restart_for_tests();
});

function workbook(): Uint8Array {
    return write_xlsx_cell_edits(readFileSync('src/test/fixtures/empty-sheet.xlsx'), 0, [
        { row: 0, col: 0, value: 'h1' },
        { row: 0, col: 1, value: 'h2' },
        { row: 1, col: 0, value: 'a' },
        { row: 2, col: 0, value: 'z' },
    ]);
}

it('saves escape-shaped header and cell text as typed and echoes it back unchanged', async () => {
    const viewer = await open_xlsx(workbook(), { state: { excelFirstRowHeaders: { FilledSheet: 'on' } } });
    const before = viewer.messages().length;
    const result = await viewer.save([{
        sheetIndex: 0,
        cells: {
            '0:0': { value: '_x0041_', base: 'h1' },
            '2:0': { value: 'q_x000D_\u0007r', base: 'z' },
        },
    }]);
    expect(result.success).toBe(true);

    const sheet = part_text(viewer.file.bytes, 'xl/worksheets/sheet1.xml')!;
    expect(sheet).toContain('>_x005F_x0041_</t>');
    expect(sheet).toContain('>q_x005F_x000D__x0007_r</t>');
    const rows = (await parse_xlsx(viewer.file.bytes)).data.sheets[0].rows;
    expect(rows[0][0]?.raw).toBe('_x0041_');
    expect(rows[2][0]?.raw).toBe('q_x000D_\u0007r');

    // The post-save snapshot carries the typed text, not a decoded "A".
    const echoed = JSON.stringify(viewer.messages().slice(before));
    expect(echoed).toContain('"_x0041_"');
    expect(echoed).not.toContain('x005F');
    expect(echoed).not.toContain('"A"');
    viewer.dispose();
});

it('refuses typed header and cell text longer than Excel\'s 32,767 characters, and writes nothing', async () => {
    for (const key of ['0:0', '2:0']) {
        const viewer = await open_xlsx(workbook(), { state: { excelFirstRowHeaders: { FilledSheet: 'on' } } });
        const original = viewer.file.bytes;
        const result = await viewer.save([{
            sheetIndex: 0,
            cells: { [key]: { value: 'x'.repeat(32_768), base: key === '0:0' ? 'h1' : 'z' } },
        }]);
        expect(result.success).toBe(false);
        expect(viewer.file.bytes).toBe(original);
        viewer.dispose();
    }
});
