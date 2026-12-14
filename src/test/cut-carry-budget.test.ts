// A cut carries the stored `<c>` of the cell it moved. A real cut moves each
// cell once, so the file's own size bounds what a Save carries. A move message
// that names one stored cell as the value of many cuts would write that cell
// once per destination: 20,000 entries naming one 20 KB cell wrote a 400 MB
// worksheet from a 2 MB message, which Table Viewer then could not reopen.
// Past a budget the repeats are written as their values, and the Save says
// how many.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { build_source_from_buffer } from '../data-source/from-buffer';
import { MAX_REPEATED_CARRY_BYTES } from '../xlsx-package';
import type { CsvDirtyEntry } from '../types';
import { build_fixture_xlsx } from './helpers/xlsx-structure-fixture';
import { open_xlsx, part_text } from './helpers/xlsx-viewer';
import * as vscode_mock from './mocks/vscode';
import { fake_viewer_host } from './mocks/host-ports';
import { run_xlsx_workbook_write_job } from '../xlsx-workbook-write-job';

// A cell that shows "x" and stores `size` more bytes in its phonetic reading.
const phonetic_cell = (ref: string, size: number, character = 'y'): string =>
    `<c r="${ref}" t="inlineStr"><is><t>x</t><rPh sb="0" eb="1"><t>${character.repeat(size)}</t></rPh></is></c>`;

/** Row 1 holds `sources` such cells in column A; rows below exist so destinations are in range. */
function workbook(sources: number, size: number, rows: number, character = 'y'): Uint8Array {
    const body = Array.from({ length: Math.max(sources, rows) }, (_, index) => {
        const r = index + 1;
        const cells = [
            ...(index < sources ? [phonetic_cell(`A${r}`, size, character)] : []),
            `<c r="D${r}"><v>0</v></c>`,
        ];
        return `<row r="${r}">${cells.join('')}</row>`;
    }).join('');
    return build_fixture_xlsx({ sheets: [{ name: 'Data', body: `<sheetData>${body}</sheetData>` }] });
}

const phonetic_copies = (bytes: Uint8Array): number =>
    part_text(bytes, 'xl/worksheets/sheet1.xml')!.split('<rPh').length - 1;

describe('cut Save carries each stored cell once', () => {
    let dispose: (() => void) | undefined;
    afterEach(() => {
        dispose?.();
        dispose = undefined;
        vi.restoreAllMocks();
    });

    const SIZE = 20_000;
    // Every carry of A1 past its first counts; enough to pass the budget.
    const over = Math.ceil(MAX_REPEATED_CARRY_BYTES / SIZE) + 2;

    /** What each repeat of A1 carries: its attributes and inner XML, in UTF-8 bytes. */
    const per_carry = (bytes: Uint8Array): number => {
        const a1 = /<c r="A1"( [^>]*)>([\s\S]*?)<\/c>/.exec(part_text(bytes, 'xl/worksheets/sheet1.xml')!)!;
        return Buffer.byteLength(a1[1], 'utf8') + Buffer.byteLength(a1[2], 'utf8');
    };

    it.each([
        ['distinct empty sources that each name A1 as their content', 'content'],
        ['A1 cut again and again, at a new order each time', 'order'],
    ] as const)('saves a move message with %s past the budget, the moves past it as their values, and says how many', async (_name, mode) => {
        const bytes = workbook(1, SIZE, over + 1);
        const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
        dispose = viewer.dispose;
        const warnings = vi.spyOn(vscode_mock.window, 'showWarningMessage');
        const errors = vi.spyOn(vscode_mock.window, 'showErrorMessage');
        const cells: Record<string, CsvDirtyEntry> = mode === 'order' ? { '0:0': { value: '', base: 'x' } } : {};
        for (let index = 0; index < over; index += 1) {
            cells[`${index + 1}:1`] = {
                value: 'x',
                base: '',
                movedFrom: mode === 'content'
                    ? { row: index + 1, col: 0, order: 0, content: { row: 0, col: 0 } }
                    : { row: 0, col: 0, order: index, content: { row: 0, col: 0 } },
            };
        }
        // A1's first carry is free; its repeats fill the budget.
        const values = over - 1 - Math.floor(MAX_REPEATED_CARRY_BYTES / per_carry(bytes));

        const saved = await viewer.save([{ sheetIndex: 0, cells }]);

        expect(saved.success).toBe(true);
        expect(errors).not.toHaveBeenCalled();
        expect(warnings).toHaveBeenCalledWith(expect.stringContaining(
            `${values.toLocaleString()} moved cells were saved as their values`,
        ));
        // The carries that fit hold the stored cell; the rest its value.
        expect(phonetic_copies(viewer.file.bytes)).toBe(over - values + (mode === 'content' ? 1 : 0));
        const reopened = await build_source_from_buffer(viewer.file.bytes, 'reopened.xlsx');
        const rows = reopened.read_rows(0, 0, over + 1).rows as unknown as { raw: unknown }[][];
        expect(rows.slice(1, over + 1).map((row) => row[1]?.raw)).toEqual(Array(over).fill('x'));
    }, 60_000);

    it('says how many moves were saved as their values when the write runs through a writer port', async () => {
        const bytes = workbook(1, SIZE, over + 1);
        const viewer = await open_xlsx(bytes, {
            state: { excelFirstRowHeaders: { Data: 'off' } },
            // As the desktop worker does: the job and its output cross as plain data.
            host: { ...fake_viewer_host, xlsxWorkbookWriter: { async write(job) {
                return structuredClone(run_xlsx_workbook_write_job(structuredClone(job)));
            } } },
        });
        dispose = viewer.dispose;
        const warnings = vi.spyOn(vscode_mock.window, 'showWarningMessage');
        const cells: Record<string, CsvDirtyEntry> = {};
        for (let index = 0; index < over; index += 1) {
            cells[`${index + 1}:1`] = {
                value: 'x', base: '', movedFrom: { row: index + 1, col: 0, order: 0, content: { row: 0, col: 0 } },
            };
        }
        const values = over - 1 - Math.floor(MAX_REPEATED_CARRY_BYTES / per_carry(bytes));
        expect(await viewer.save([{ sheetIndex: 0, cells }])).toMatchObject({ success: true });
        expect(warnings).toHaveBeenCalledWith(expect.stringContaining(`${values.toLocaleString()} moved cells were saved as their values`));
    }, 60_000);

    it('counts the bytes a carry writes, not its characters', async () => {
        // Each 日 is one character and three UTF-8 bytes: half the budget in
        // characters is half again past it in bytes.
        const size = 8_000;
        const repeats = Math.ceil(MAX_REPEATED_CARRY_BYTES / 2 / size) + 1;
        const bytes = workbook(1, size, repeats + 1, '日');
        const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
        dispose = viewer.dispose;
        const warnings = vi.spyOn(vscode_mock.window, 'showWarningMessage');
        const cells: Record<string, CsvDirtyEntry> = {};
        for (let index = 0; index < repeats; index += 1) {
            cells[`${index + 1}:1`] = {
                value: 'x',
                base: '',
                movedFrom: { row: index + 1, col: 0, order: 0, content: { row: 0, col: 0 } },
            };
        }
        const values = repeats - 1 - Math.floor(MAX_REPEATED_CARRY_BYTES / per_carry(bytes));
        expect(values).toBeGreaterThan(0);

        expect(await viewer.save([{ sheetIndex: 0, cells }])).toMatchObject({ success: true });
        expect(warnings).toHaveBeenCalledWith(expect.stringContaining(`${values.toLocaleString()} moved cells were saved as their values`));
    }, 60_000);

    it('saves repeats of one stored cell just within the budget, and the file reopens', async () => {
        // Each carry writes the `<c>`'s attributes and inner XML: SIZE and a little markup.
        const repeats = Math.floor(MAX_REPEATED_CARRY_BYTES / (SIZE + 100)) + 1;
        const bytes = workbook(1, SIZE, repeats + 1);
        const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
        dispose = viewer.dispose;
        const cells: Record<string, CsvDirtyEntry> = {};
        for (let index = 0; index < repeats; index += 1) {
            cells[`${index + 1}:1`] = {
                value: 'x',
                base: '',
                movedFrom: { row: index + 1, col: 0, order: 0, content: { row: 0, col: 0 } },
            };
        }

        expect(await viewer.save([{ sheetIndex: 0, cells }])).toMatchObject({ success: true });

        // A1 and each destination hold the stored cell, phonetic reading and all.
        expect(phonetic_copies(viewer.file.bytes)).toBe(repeats + 1);
        const reopened = await build_source_from_buffer(viewer.file.bytes, 'reopened.xlsx');
        const rows = reopened.read_rows(0, 0, repeats + 1).rows as unknown as { raw: unknown }[][];
        expect(rows.slice(1).map((row) => row[1]?.raw)).toEqual(Array(repeats).fill('x'));
    }, 60_000);

    it('saves a real cut of many large cells, far past the budget in all, each moved once', async () => {
        const size = 100_000;
        const sources = Math.ceil((MAX_REPEATED_CARRY_BYTES * 1.25) / size);
        const bytes = workbook(sources, size, sources);
        const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
        dispose = viewer.dispose;
        // A1:A{n} cut to B1:B{n}: each source cleared, each destination naming its own.
        const cells: Record<string, CsvDirtyEntry> = {};
        for (let row = 0; row < sources; row += 1) {
            cells[`${row}:0`] = { value: '', base: 'x' };
            cells[`${row}:1`] = { value: 'x', base: '', movedFrom: { row, col: 0, order: 1, content: { row, col: 0 } } };
        }

        expect(await viewer.save([{ sheetIndex: 0, cells }])).toMatchObject({ success: true });

        const sheet = part_text(viewer.file.bytes, 'xl/worksheets/sheet1.xml')!;
        expect(sheet.split('<rPh').length - 1).toBe(sources);
        expect(sheet).not.toMatch(/<c r="A\d+"[^>]*t="inlineStr"/);
    }, 60_000);
});
