import { expect } from 'vitest';
import { XlsxDataSource } from '../../data-source/xlsx-source';
import { parse_xlsx } from '../../parse-xlsx';
import { write_xlsx_workbook_cell_edits as save } from '../../xlsx-package';
import { run_xlsx_workbook_write_job } from '../../xlsx-workbook-write-job';
import { fake_viewer_host } from '../mocks/host-ports';
import { open_xlsx, part_text } from './xlsx-viewer';

// Inspect the stored XML, the dense reader and the streaming source. Missing
// caches must reopen as pending, never as an old number or a blank literal.
export async function check(bytes: Uint8Array, expectations: Record<number, Record<string, number | null>>) {
    const dense = (await parse_xlsx(bytes)).data.sheets;
    const streaming = await XlsxDataSource.create(bytes);
    for (const [index, cells] of Object.entries(expectations)) {
        const xml = part_text(bytes, 'xl/worksheets/sheet' + (+index + 1) + '.xml')!;
        for (const [ref, value] of Object.entries(cells)) {
            const stored = xml.match(new RegExp('<c r="' + ref + '"[^>]*>([\\s\\S]*?)</c>'))?.[1];
            expect(stored, ref).toContain('<f');
            const row = Number(ref.slice(1)) - 1, col = ref.charCodeAt(0) - 65;
            const parsed = dense[+index].rows[row][col];
            const rendered = streaming.read_rows(+index, row, 1).rows[0][col];
            if (value === null) {
                expect(stored, ref).not.toContain('<v>');
                expect(parsed?.formulaResultPending, ref).toBe(true);
                expect(rendered?.formulaResultPending, ref).toBe(true);
            } else {
                expect(stored, ref).toContain('<v>' + value + '</v>');
                expect(parsed?.raw, ref).toBe(value);
                expect(rendered?.raw, ref).toBe(String(value));
            }
        }
    }
}

export async function writes(raw: Uint8Array, sheetIndex: number, row: number, col: number, base: string) {
    const changes = [{ sheetIndex, edits: [{ row, col, value: '30' }] }];
    const sheets = (await parse_xlsx(raw)).data.sheets;
    const viewer = await open_xlsx(raw, { host: {
        ...fake_viewer_host, xlsxWorkbookWriter: { async write(job) { return run_xlsx_workbook_write_job(structuredClone(job)); } },
    } });
    expect((await viewer.save([{ sheetIndex, cells: { [row + ':' + col]: { value: '30', base } } }])).success).toBe(true);
    return [save(raw, changes), save(raw, changes, { formulaDependencies: sheets }), viewer.file.bytes];
}
