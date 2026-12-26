// The format an inserted or appended row copies, read from the one row it
// names: the open's support scan notes where each row is, so a gesture must
// neither scan the worksheet again nor answer differently from a scan.
import { afterEach, describe, expect, it, vi } from 'vitest';

const scanned = vi.hoisted(() => ({ rows: 0 }));

vi.mock('../ooxml-worksheet-scan', async (import_original) => {
    const original = await import_original<typeof import('../ooxml-worksheet-scan')>();
    return {
        ...original,
        scan_rows: (...args: Parameters<typeof original.scan_rows>) => {
            const rows = original.scan_rows(...args);
            scanned.rows += rows.size;
            return rows;
        },
    };
});

import { simulate_process_restart_for_tests } from '../viewer-controller';
import { indexed_row_elements } from '../ooxml-worksheet-scan';
import { observe_xlsx_structure } from '../xlsx-structural-observation';
import {
    capture_xlsx_append_row_format,
    xlsx_append_row_format_reader,
    type XlsxAppendRowFormatRequest,
} from '../xlsx-package';
import { ZipPackage } from '../zip-package';
import { build_fixture_xlsx, cell, MAIN_NS, row } from './helpers/xlsx-structure-fixture';
import { open_xlsx, with_parts } from './helpers/xlsx-viewer';
import * as vscode_mock from './mocks/vscode';

afterEach(() => {
    for (const panel of vscode_mock.__getPanels()) panel.dispose();
    vi.restoreAllMocks();
    vscode_mock.__reset();
    simulate_process_restart_for_tests();
});

const SHEET = 'xl/worksheets/sheet1.xml';
const ROWS = 200;

/** `ROWS` rows whose first cell's style repeats every three rows, starting at `first_style`. */
function striped(first_style = 0): Uint8Array {
    return build_fixture_xlsx({
        sheets: [{
            name: 'Data',
            body: `<sheetData>${Array.from({ length: ROWS }, (_, index) => row(index + 1, [
                cell(`A${index + 1}`, index, (index + first_style) % 3),
                cell(`B${index + 1}`, 'text'),
            ], index % 5 === 0 ? ' ht="30" customHeight="1"' : '')).join('')}</sheetData>`,
        }],
    });
}

/** The rows scanned and worksheet parts inflated while `gesture` runs. */
async function work_of<T>(gesture: () => Promise<T>): Promise<{ result: T; rows: number; parts: number }> {
    const read = vi.spyOn(ZipPackage.prototype, 'read');
    const before = scanned.rows;
    const result = await gesture();
    const parts = read.mock.calls.filter(([path]) => path === `/${SHEET}`).length;
    read.mockRestore();
    return { result, rows: scanned.rows - before, parts };
}

describe('the work of an insert or append', () => {
    it('reads the rows it copies and no others, for every gesture and after a Save', async () => {
        const viewer = await open_xlsx(striped());
        const insert = async (requestId: string, anchor: number, count = 1) => {
            const work = await work_of(() => viewer.insert({ requestId, anchor, side: 'before', count }));
            expect(work.result.reason).toBeUndefined();
            // The copied row, and the last row for the band's basis.
            expect(work.rows).toBeLessThanOrEqual(2);
            expect(work.parts).toBe(1);
            // Above row `anchor`, whose own format is the stripe's.
            expect(work.result.formatTemplate!.format).toEqual(capture_xlsx_append_row_format(
                viewer.file.bytes, 0, ROWS, 2, undefined, undefined, anchor - 1,
            ));
            return work.result;
        };
        for (const [index, anchor] of [1, ROWS / 2, ROWS - 1].entries()) {
            const id = `insert-${index}`;
            await insert(id, anchor, index === 1 ? 1000 : 1);
            await viewer.settle(id, false);
        }
        const append = await work_of(() => viewer.append('append', 5000));
        expect(append.result).toMatchObject({ granted: true });
        expect(append).toMatchObject({ rows: 1, parts: 1 });
        await viewer.settle('append', false);

        const generation = viewer.generation();
        const saved = await viewer.save([{ sheetIndex: 0, cells: { '0:1': { value: 'a longer text', base: 'text' } } }]);
        expect(saved).toMatchObject({ success: true });
        await vi.waitFor(() => expect(viewer.generation()).toBeGreaterThan(generation));
        await viewer.renew_session();
        await insert('after-save', 7);
    });

    it('follows the file when another program replaces it', async () => {
        const viewer = await open_xlsx(striped());
        const styles = async (requestId: string) => {
            const { result, rows } = await work_of(() => viewer.insert({ requestId, anchor: 9, side: 'before' }));
            expect(rows).toBeLessThanOrEqual(2);
            await viewer.settle(requestId, false);
            return (result.formatTemplate!.format as { cellStyleIndexes: unknown }).cellStyleIndexes;
        };
        expect(await styles('before')).toEqual([2, null]);
        // Its rows also sit elsewhere, so the old file's note would name other bytes.
        await viewer.change(with_parts(striped(1), {
            [SHEET]: ZipPackage.open(striped(1)).read_text(`/${SHEET}`)!.replace('<sheetData>', '<sheetData><!-- moved -->\n'),
        }));
        await viewer.renew_session();
        expect(await styles('after')).toEqual([0, null]);
    });

    it('refuses a file that changed since it was opened, reading no row of it', async () => {
        const viewer = await open_xlsx(striped());
        viewer.file.bytes = striped(1);
        const reason = 'The workbook changed while the row format was being captured.';
        const insert = await work_of(() => viewer.insert({ requestId: 'stale', anchor: 9, side: 'before' }));
        expect(insert).toMatchObject({ result: { granted: false, reason }, rows: 0, parts: 0 });
        const append = await work_of(() => viewer.append('stale-append', 1));
        expect(append).toMatchObject({ result: { granted: false, reason }, rows: 0, parts: 0 });
    });
});

/** Every answer the reader gives for `raw`'s first sheet: each row's, then each append template's. */
function answers(raw: Uint8Array, indexed: boolean): string[] {
    const row_elements = indexed ? observe_xlsx_structure(raw).rowElements?.[0] : undefined;
    const counts = { source_row_count: 12, column_count: 3 };
    const requests: XlsxAppendRowFormatRequest[][] = [
        ...Array.from({ length: 12 }, (_, anchor_row) => [{ ...counts, anchor_row }]),
        [{ ...counts, anchor_row: null }],
        ...[1, 3, 5, 12].flatMap((source_row_count) => [undefined, 0, source_row_count - 1].map((header_source_row) => [
            { ...counts, source_row_count, header_source_row },
        ])),
        // An insert's two rows, read together.
        [{ ...counts, anchor_row: 1 }, { ...counts, source_row_count: 3 }],
    ];
    return requests.map((batch) => {
        try {
            const format_at = xlsx_append_row_format_reader(raw, 0, batch, row_elements);
            return JSON.stringify(batch.map((_request, index) => format_at(index)));
        } catch (error) {
            return `${(error as Error).name}: ${(error as Error).message}`;
        }
    });
}

describe('a row read where the open found it', () => {
    const plain = (number: number, style: number, attributes = '') =>
        row(number, [cell(`A${number}`, number, style), cell(`B${number}`, 'b')], attributes);

    it.each([
        ['rows out of order, with gaps', plain(5, 3) + plain(2, 1) + plain(9, 2) + plain(1, 2)],
        ['rows without r', `<row>${cell('A1', 1, 1)}</row>${plain(2, 2)}<row s="3" customFormat="1">${cell('B3', 3, 2)}</row><row/>`],
        ['two elements for one row', plain(1, 1) + plain(2, 1) + plain(3, 2) + row(2, [cell('C2', 1, 3)])],
        ['a cell of another row', row(1, [cell('A1', 1, 1), cell('C2', 5, 3)]) + plain(3, 2)],
        ['two rows in one element', `<row>${cell('A2', 1, 1)}${cell('A3', 1, 2)}${cell('B2', 1, 3)}</row>`],
        ['one cell twice', row(2, [cell('A2', 1, 1), cell('A2', 2, 2)]) + plain(3, 1)],
        ['row styles, heights and flags', plain(1, 1, ' s="2" customFormat="1" ht="21.5" customHeight="1" thickTop="1" thickBot="true" ph="1"')
            + plain(2, 1, ' s="3" hidden="1" ht="0.75"') + '<row r="3" s="1" customFormat="1"/>'],
        ['row attributes the format refuses', plain(1, 1, ' ht="tall"') + plain(2, 1, ' customFormat="yes"') + plain(3, 1, ' s="1x"')],
        ['styles that do not exist', plain(1, 1) + row(2, ['<c r="A2" s="99"/>']) + row(3, ['<c r="A3" s=""/>'])],
        ['comments, CDATA, single quotes, and entities', '<!-- <row r="1"><c r="A1" s="3"/></row> -->'
            + `<row r='&#49;' note="1 > 0"><c r='A1' s='1' t="inlineStr"><is><t><![CDATA[</row><c r="B1" s="2"/>]]></t></is></c></row >${plain(2, 2)}`],
        // 4294967298 is 2 in the index's 32 bits.
        ['row numbers no worksheet has', `${plain(1, 1)}${plain(2, 2)}<row r="0"/><row r="4294967298" s="3" customFormat="1"/><row r="99999999999"/>`],
        ['cells with no reference, which no write accepts', plain(1, 1) + '<row r="2"><c><v>1</v></c></row>'],
        ['no rows at all', ''],
    ])('answers as a scan of the worksheet does: %s', (_label, rows) => {
        const raw = build_fixture_xlsx({ sheets: [{ name: 'Data', body: `<sheetData>${rows}</sheetData>` }] });
        expect(answers(raw, true)).toEqual(answers(raw, false));

        const prefixed = with_parts(raw, {
            [SHEET]: `<x:worksheet xmlns:x="${MAIN_NS}"><x:sheetData>${
                rows.replace(/<(\/?)(row|c|v|is|t)(?=[\s/>])/g, '<$1x:$2')}</x:sheetData></x:worksheet>`,
        });
        expect(answers(prefixed, true)).toEqual(answers(prefixed, false));
        // The prefix changes where the bytes are, not what the rows are.
        expect(answers(prefixed, true)).toEqual(answers(raw, true));
    });

    it('notes each row once, and says which it cannot describe', () => {
        const raw = build_fixture_xlsx({ sheets: [
            { name: 'Data', body: `<sheetData>${plain(3, 1)}${plain(1, 1)}${plain(3, 2)}<row r="0"/></sheetData>` },
            { name: 'Refused', body: '<sheetData><row r="1"><c><v>1</v></c></row></sheetData>' },
        ] });
        const [data, refused] = observe_xlsx_structure(raw).rowElements!;
        const xml = ZipPackage.open(raw).read_text(`/${SHEET}`)!;
        const { start, end } = indexed_row_elements(data!, new Set([0, 1]))!.get(0)!;
        expect(xml.slice(start, end)).toBe(plain(1, 1));
        expect(indexed_row_elements(data!, new Set([1]))).toEqual(new Map());
        expect(indexed_row_elements(data!, new Set([0, 2]))).toBeUndefined();
        expect(refused).toBeUndefined();
    });
});
