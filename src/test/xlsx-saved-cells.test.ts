// A panel's own Save, taken over the open source instead of parsed again:
// when it is, when the file has to be parsed, and that what is left is what
// opening the file gives.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DataSource } from '../data-source/interface';
import { XlsxDataSource } from '../data-source/xlsx-source';
import type { ViewerHost } from '../host-ports';
import { make_dirty_entry, type CsvDirtyEntry } from '../types';
import { profile_for, simulate_process_restart_for_tests } from '../viewer-controller';
import { MAX_SAVED_CELLS, type XlsxSavedCell } from '../xlsx-saved-cells';
import { run_xlsx_workbook_write_job } from '../xlsx-workbook-write-job';
import { ZipPackage } from '../zip-package';
import { awkward_workbooks, saved_cells_differential, source_differences } from './helpers/saved-cells-differential';
import { build_fixture_xlsx, cell, row } from './helpers/xlsx-structure-fixture';
import { disk, FILE, open_xlsx, with_parts } from './helpers/xlsx-viewer';
import { fake_viewer_host } from './mocks/host-ports';
import * as vscode_mock from './mocks/vscode';

afterEach(() => {
    for (const panel of vscode_mock.__getPanels()) panel.dispose();
    vi.restoreAllMocks();
    vscode_mock.__reset();
    simulate_process_restart_for_tests();
});

const NUMBERS = build_fixture_xlsx({ sheets: [{
    name: 'Data',
    body: '<dimension ref="A1:C4"/><sheetData>'
        + row(1, [cell('A1', 'Item'), cell('B1', 'Qty'), cell('C1', 'Note')])
        + row(2, [cell('A2', 'Apple'), cell('B2', 3), cell('C2', 'x')])
        + row(3, [cell('A3', 'Pear'), cell('B3', 5), cell('C3', 'y', 1)])
        + row(4, [cell('A4', 'Fig'), cell('B4', 7)])
        + '</sheetData>',
}] });

/** The file opened with its parses counted, and the last source a panel adopted. */
async function open_counting(raw: Uint8Array, options: { readonly host?: ViewerHost; readonly file?: ReturnType<typeof disk> } = {}) {
    const profile = profile_for(FILE);
    const build_source = vi.fn(profile.build_source);
    let adopted: DataSource | undefined;
    const viewer = await open_xlsx(raw, {
        profile: { ...profile, build_source, on_source_adopted: (source) => { adopted = source; } },
        ...(options.host === undefined ? {} : { host: options.host }),
        ...(options.file === undefined ? {} : { disk: options.file }),
    });
    build_source.mockClear();
    const snapshot = () => ([...viewer.messages()].reverse().find(({ type }) => type === 'workbookSnapshot') as never as {
        snapshot: {
            meta: unknown;
            capabilities: { structuralEditing?: unknown };
            identity: { sourceBasis: { physicalRevision: number } };
        };
    }).snapshot;
    const physical_revision = () => snapshot().identity.sourceBasis.physicalRevision;
    return {
        viewer,
        parses: () => build_source.mock.calls.length,
        source: () => adopted!,
        snapshot,
        /** Save `cells`, wait for the refresh a finished Save starts, and take another edit session. */
        async save(cells: Record<string, CsvDirtyEntry>) {
            const since = physical_revision();
            const result = await viewer.save([{ sheetIndex: 0, cells }], { liveCellVersions: [] });
            if (result.success) await vi.waitFor(() => expect(physical_revision()).toBeGreaterThan(since));
            await viewer.renew_session();
            return result;
        },
        /** What a fresh open of the file as it is on disk differs in. */
        async differences() {
            return source_differences(adopted!, await profile.build_source(viewer.file.bytes, FILE, {}));
        },
    };
}

const text_at = (source: DataSource, sheet: number, source_row: number, col: number) =>
    source.read_rows(sheet, source.projected_row_index!(sheet, source_row)!, 1).rows[0]![col]!.raw;

describe('random Saves against a fresh open of the file each wrote', () => {
    it('are the same source, and the next Save writes the same bytes', async () => {
        const result = await saved_cells_differential(awkward_workbooks(), 7, (saves) => saves < 600);
        expect(result.differences).toEqual([]);
        expect(result.adopted).toBeGreaterThan(250);
        expect(result.undone).toBeGreaterThan(50);
        // Every workbook above took some Save over its open source.
        expect(result.adopted_by_workbook.size).toBe(awkward_workbooks().length);
    }, 60_000);

    it.each([
        ['as usual', '<c r="B1" t="s"><v>1</v></c>'],
        ['with an entity', '<c r="B1" t="&#115;"><v>1</v></c>'],
        ['with a tab', '<c r="B1"\tt="s"><v>1</v></c>'],
        ['with a space in its end tag', '<c r="B1" t="s"><v>1</v></c >'],
        ['in another row element', '<c r="B1" t="s"><v>1</v></c></row><row r="8">'],
    ])('leave a file to be parsed when a removed cell uncovers one stored earlier, spelled %s', async (_how, earlier) => {
        // The file stores B1 twice, and pasting A1, a cell that is not there, over it takes out the last.
        const raw = build_fixture_xlsx({
            sheets: [{ name: 'Data', body: `<sheetData><row r="1">${earlier}<c r="B1"><v>2</v></c></row></sheetData>` }],
            sharedStrings: ['zero', 'one'],
        });
        const open = await open_counting(raw);
        expect(text_at(open.source(), 0, 0, 1)).toBe('2');
        const { cells } = await open.viewer.capture({
            type: 'captureCellVersions', requestId: 'copy', sheetIndex: 0, sourceGeneration: open.viewer.generation(), keys: ['0:0'],
        });
        const removed = make_dirty_entry('', '2', undefined, undefined, undefined, undefined, {
            storedValue: { value: '', cell: cells['0:0']! },
        });
        expect(await open.save({ '0:1': removed })).toMatchObject({ success: true });
        expect(open.parses()).toBe(1);
        expect(text_at(open.source(), 0, 0, 1)).toBe('one');
        expect(await open.differences()).toEqual([]);
    });

    it('hold for the workbooks other programs wrote', async () => {
        const directory = join(__dirname, 'fixtures');
        const workbooks = [];
        for (const name of readdirSync(directory)) {
            // Too many rows to open at all, and too large to parse this often.
            if (!name.endsWith('.xlsx') || name === 'notes.xlsx' || name.startsWith('undesa')) continue;
            workbooks.push({ name, raw: new Uint8Array(readFileSync(join(directory, name))) });
        }
        const result = await saved_cells_differential(workbooks, 11, (saves) => saves < 60);
        expect(result.differences).toEqual([]);
        expect(result.adopted).toBeGreaterThan(15);
    }, 60_000);
});

describe('a Save of literal cells', () => {
    it('is on screen without parsing the file it wrote, ten times in a row', async () => {
        const open = await open_counting(NUMBERS);
        const structural = () => open.snapshot().capabilities.structuralEditing;
        let base = '3';
        for (let step = 0; step < 10; step += 1) {
            const value = step % 2 === 0 ? `text ${step}` : `${step}.5`;
            expect(await open.save({ '1:1': { value, base } })).toMatchObject({ success: true });
            base = value;
            expect(text_at(open.source(), 0, 1, 1)).toBe(value);
        }
        expect(open.parses()).toBe(0);
        expect(open.viewer.file.writes).toHaveLength(10);
        expect(await open.differences()).toEqual([]);
        const kept = { meta: open.snapshot().meta, structural: structural() };
        const bytes = open.viewer.file.bytes;
        open.viewer.dispose();
        vscode_mock.__reset();
        simulate_process_restart_for_tests();
        const fresh = await open_counting(bytes);
        expect(kept.meta).toEqual(fresh.snapshot().meta);
        expect(kept.structural).toEqual(fresh.snapshot().capabilities.structuralEditing);
    });

    it('renames the column of an active header row', async () => {
        const open = await open_counting(NUMBERS);
        expect(open.source().meta().sheets[0]!.columnNames).toEqual(['Item', 'Qty', 'Note']);
        await open.save({ '0:1': { value: 'Count', base: 'Qty' } });
        expect(open.parses()).toBe(0);
        expect(open.source().meta().sheets[0]!.columnNames).toEqual(['Item', 'Count', 'Note']);
        expect(await open.differences()).toEqual([]);
    });

    it('can be undone, saved, and undone again', async () => {
        const open = await open_counting(NUMBERS);
        await open.save({ '1:0': { value: 'Plum', base: 'Apple' } });
        await open.save({ '1:0': {
            value: 'Apple', base: 'Plum',
            storedValue: { value: 'Apple', cell: { t: 'inlineStr', is: [{ n: 't', c: ['Apple'] }] } },
        } });
        expect(open.parses()).toBe(0);
        expect(text_at(open.source(), 0, 1, 0)).toBe('Apple');
        expect(await open.differences()).toEqual([]);
        // A replay checks that the file still holds the adopted bytes.
        const redo = make_dirty_entry('Plum', 'Apple');
        expect(await open.viewer.replay('redo', [{
            ordinal: 0, worksheet: { sheetIndex: 0, sheetName: 'Data' }, sourceRow: 1, sourceColumn: 0,
            overlay: { kind: 'absent' },
        }], [redo])).toBeDefined();
        expect(open.viewer.durable().pendingEdits?.[0]?.cells?.['1:0']).toMatchObject({ value: 'Plum' });
    });

    it('gives appended and inserted rows the formats and basis a fresh open does', async () => {
        const admitted = async (open: Awaited<ReturnType<typeof open_counting>>) => {
            const insert = await open.viewer.insert({ requestId: 'insert', anchor: 2, side: 'after' });
            await open.viewer.settle('insert', false);
            const append = await open.viewer.append('append', 1);
            return {
                insert: [insert.granted, insert.formatTemplate?.format, insert.structuralBasis, insert.appendBasis],
                append: [append.granted, append.formatTemplate?.format, append.appendBasis],
            };
        };
        const open = await open_counting(NUMBERS);
        await open.save({ '2:1': { value: '51', base: '5' }, '3:0': { value: 'Kiwi', base: 'Fig' } });
        expect(open.parses()).toBe(0);
        const kept = await admitted(open);
        expect(kept.insert[0]).toBe(true);
        expect(kept.append[0]).toBe(true);
        const bytes = open.viewer.file.bytes;
        open.viewer.dispose();
        vscode_mock.__reset();
        simulate_process_restart_for_tests();
        expect(kept).toEqual(await admitted(await open_counting(bytes)));
    });

    it('is still what a watcher finds: its echo parses nothing, another program\'s bytes are parsed', async () => {
        const open = await open_counting(NUMBERS);
        await open.save({ '1:1': { value: '30', base: '3' } });
        await open.viewer.change(open.viewer.file.bytes);
        expect(open.parses()).toBe(0);
        const theirs = run_xlsx_workbook_write_job({
            raw: open.viewer.file.bytes, worksheets: [{ sheetIndex: 0, edits: [{ row: 2, col: 1, value: '50' }] }],
        }).bytes;
        await open.viewer.change(theirs);
        expect(open.parses()).toBe(1);
        expect(text_at(open.source(), 0, 2, 1)).toBe('50');
    });
});

describe('another program writing the file as Save finishes', () => {
    const with_quantity = (value: string) => run_xlsx_workbook_write_job({
        raw: NUMBERS, worksheets: [{ sheetIndex: 0, edits: [{ row: 1, col: 1, value }] }],
    }).bytes;

    it('wins when its bytes are on disk before Save reads its own back', async () => {
        const file = disk(NUMBERS);
        const open = await open_counting(NUMBERS, { file });
        // The size Save writes, so only the digest tells the two files apart.
        const size = with_quantity('30').length;
        const other = Array.from({ length: 60 }, (_, index) => String(31 + index))
            .find((value) => with_quantity(value).length === size)!;
        file.write = async () => {
            file.bytes = with_quantity(other);
            file.mtime += 1;
        };
        expect(await open.save({ '1:1': { value: '30', base: '3' } })).toMatchObject({ success: true });
        expect(file.bytes.length).toBe(file.writes[0]!.length);
        expect(open.parses()).toBeGreaterThan(0);
        expect(text_at(open.source(), 0, 1, 1)).toBe(other);
        expect(await open.differences()).toEqual([]);
        // An edit made against the cells Save wrote is a conflict, not an overwrite.
        file.write = undefined;
        const stale = await open.save({ '1:1': { value: '99', base: '30' } });
        expect(stale).toMatchObject({ success: false, rejection: { reason: 'baseMismatch' } });
        expect(file.writes).toHaveLength(1);
    });

    it('is seen when it writes between the read and the check after it', async () => {
        const file = disk(NUMBERS);
        let theirs: Uint8Array | undefined;
        const host: ViewerHost = { ...fake_viewer_host, fs: { ...fake_viewer_host.fs, async read_digest(resource) {
            const read = await fake_viewer_host.fs.read_file(resource);
            const { content_digest } = await import('../content-digest');
            const answer = { digest: content_digest(read), byteLength: read.byteLength };
            if (theirs === undefined && file.writes.length === 1) {
                file.bytes = theirs = with_quantity('31');
                file.mtime += 1;
            }
            return answer;
        } } };
        const open = await open_counting(NUMBERS, { file, host });
        await open.save({ '1:1': { value: '30', base: '3' } });
        await vi.waitFor(() => expect(text_at(open.source(), 0, 1, 1)).toBe('31'));
        expect(await open.differences()).toEqual([]);
    });

    it('does not lose the Save when the drive goes away before it is read back', async () => {
        const file = disk(NUMBERS);
        let gone = 0;
        const host: ViewerHost = { ...fake_viewer_host, fs: { ...fake_viewer_host.fs, async read_digest(resource) {
            if (file.writes.length === 1 && gone < 2) {
                gone += 1;
                throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
            }
            const { content_digest } = await import('../content-digest');
            const read = await fake_viewer_host.fs.read_file(resource);
            return { digest: content_digest(read), byteLength: read.byteLength };
        } } };
        const open = await open_counting(NUMBERS, { file, host });
        await open.viewer.save([{ sheetIndex: 0, cells: { '1:1': { value: '30', base: '3' } } }], { liveCellVersions: [] });
        await vi.waitFor(() => expect(text_at(open.source(), 0, 1, 1)).toBe('30'));
        expect(gone).toBe(2);
        expect(open.parses()).toBe(0);
        expect(await open.differences()).toEqual([]);
    });
});

describe('a Save that changes more than literal cells is parsed', () => {
    const linked = build_fixture_xlsx({ sheets: [{
        name: 'Data',
        body: '<sheetData>'
            + row(1, [cell('A1', 'Item'), cell('B1', 'Qty'), cell('C1', { f: 'SUM(B2:B3)', v: 8 })])
            + row(2, [cell('A2', 'Apple'), cell('B2', 3), cell('C2', 'x')])
            + row(3, [cell('A3', 'Pear'), cell('B3', 5), cell('C3', 'y', 1)])
            + '<row r="4" ht="20"/>'
            + row(5, [cell('A5', 'Fig')])
            + '</sheetData><hyperlinks><hyperlink ref="A5" location="Data!A1"/></hyperlinks>',
    }] });

    it.each<[string, Record<string, CsvDirtyEntry>]>([
        ['a value a formula reads', { '1:1': { value: '4', base: '3' } }],
        ['a formula', { '1:2': { value: '=1+1', base: 'x' } }],
        ['a literal over a formula', { '0:2': { value: '8', base: '=SUM(B2:B3)', baseFormula: true } }],
        ['styled text', { '1:2': { value: 'xy', base: 'x', valueRuns: { runs: [
            { text: 'x', style: { bold: true } }, { text: 'y' },
        ] } } }],
        ['a link', { '1:0': { value: 'Apple', base: 'Apple', link: { kind: 'internal', location: 'Data!A1' }, baseLink: null } as CsvDirtyEntry }],
        ['the text of a linked cell', { '4:0': { value: 'Date', base: 'Fig' } }],
        ['a cell in a row that held none', { '3:0': { value: 'Kiwi', base: '' } }],
        ['the last formatted cell, cleared', { '2:2': { value: '', base: 'y' } }],
    ])('%s', async (_name, cells) => {
        const open = await open_counting(linked);
        expect(await open.save(cells)).toMatchObject({ success: true });
        expect(open.parses()).toBe(1);
        expect(await open.differences()).toEqual([]);
    });

    it('a value that takes the file past the size up to which its tables are looked for', async () => {
        const raw = Buffer.from(with_parts(NUMBERS, { 'customXml/pad.bin': 'x'.repeat(100) }));
        // The part nobody reads says it unpacks to so much that the whole is just under that size.
        const local = raw.indexOf('customXml/pad.bin') - 30;
        const central = raw.lastIndexOf('customXml/pad.bin') - 46;
        const declare = (size: number) => { raw.writeUInt32LE(size, local + 22); raw.writeUInt32LE(size, central + 24); };
        let size = 512 * 1024 * 1024;
        for (declare(size); !ZipPackage.open(raw).canReadOptionalParts; declare(size)) size -= 100;

        const open = await open_counting(raw);
        expect(await open.save({ '1:0': make_dirty_entry('Kiwi', 'Apple') })).toMatchObject({ success: true });
        expect(open.parses()).toBe(0);
        expect(await open.save({ '1:0': make_dirty_entry('Kiwi'.repeat(50), 'Kiwi') })).toMatchObject({ success: true });
        expect(ZipPackage.open(open.viewer.file.bytes).canReadOptionalParts).toBe(false);
        expect(open.parses()).toBe(1);
        expect(await open.differences()).toEqual([]);
    });
});

describe('XlsxDataSource.with_saved_cells', () => {
    const saved = (cells: readonly XlsxSavedCell[], sheetIndex = 0) => ({ sheets: [{ sheetIndex, partDigest: '', rowElements: undefined, cells }] });
    const literal = (row_index: number, col: number, raw: string): XlsxSavedCell => ({
        row: row_index, col, formatted: false, cell: { raw, formatted: raw, bold: false, italic: false, rawType: 'string' },
    });

    it('gives up once a page of rows could carry too much text, counting every Save', async () => {
        const rows = 300;
        const source = await XlsxDataSource.create(build_fixture_xlsx({ sheets: [{
            name: 'Data',
            body: `<sheetData>${Array.from({ length: rows }, (_, index) => row(index + 1, [cell(`A${index + 1}`, 1)])).join('')}</sheetData>`,
        }] }));
        // A hundred rows of 32,000 characters weigh 12.8 MB, past the 8 MiB one page may.
        const heavy = (from: number, count: number) => saved(Array.from({ length: count }, (_, index) =>
            literal(from + index, 0, 'x'.repeat(32_000))));
        const half = source.with_saved_cells(heavy(0, 50))!;
        expect(half.meta().sheets[0]!.estimatedRowBytes).toBeUndefined();
        expect(half.with_saved_cells(heavy(50, 50))).toBeUndefined();
    });

    it('starts over from a parse past MAX_SAVED_CELLS, however few each Save changed', async () => {
        const columns = 250;
        const rows = MAX_SAVED_CELLS / columns + 1;
        const source = await XlsxDataSource.create(build_fixture_xlsx({ sheets: [{
            name: 'Data',
            body: `<dimension ref="A1:IP${rows}"/><sheetData>${Array.from({ length: rows }, (_, index) =>
                row(index + 1, [cell(`A${index + 1}`, 1)])).join('')}</sheetData>`,
        }, { name: 'Other', body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>' }] }));
        const step = 10_000;
        let current: XlsxDataSource | undefined = source;
        for (let from = 0; from < MAX_SAVED_CELLS; from += step) {
            current = current!.with_saved_cells(saved(Array.from({ length: step }, (_, index) =>
                literal(Math.floor((from + index) / columns), (from + index) % columns, String(from + index)))));
            expect(current).toBeDefined();
        }
        // The same cells again add none; one more does.
        expect(current!.with_saved_cells(saved([literal(0, 0, 'again')]))).toBeDefined();
        expect(current!.with_saved_cells(saved([literal(rows - 1, 0, 'one more')]))).toBeUndefined();
        expect(current!.with_saved_cells(saved([literal(0, 0, 'one more, elsewhere')], 1))).toBeUndefined();
        expect(current!.read_rows(0, rows - 2, 1).rows[0]![columns - 1]!.raw).toBe('49999');
    });
});
