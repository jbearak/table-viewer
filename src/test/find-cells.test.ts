import { describe, expect, it, vi } from 'vitest';
import { find_cells, find_cells_request_valid } from '../find-cells';
import { CsvDataSource } from '../data-source/csv-source';
import { text_screen_test } from '../data-source/text-screen';
import type { DataSource, RenderedCell } from '../data-source/interface';
import { MAX_ROW_TEXT_BYTES } from '../data-source/row-text-weight';
import { SourceFileChangedError } from '../data-source/source-file';
import { ViewerPanelCore } from '../panel-core';
import { text_fold } from '../text-fold';
import { transform_schema_for_sheet, type FindCellsRequest, type HostMessage } from '../types';
import { find_matcher, scan_for_match } from '../webview/find-model';
import { candidates_between } from '../webview/find-request';

/** A repeatable random sequence. */
function random_from(seed: number) {
    let state = seed >>> 0;
    const next = () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    return {
        below: (count: number) => Math.floor(next() * count),
        pick: <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)],
    };
}

const csv = (text: string | Uint8Array, delimiter: ',' | '\t' = ',') => (
    new CsvDataSource(typeof text === 'string' ? new TextEncoder().encode(text) : text, delimiter, 1_000_000)
);

function request_of(source: DataSource, over: Partial<FindCellsRequest> = {}): FindCellsRequest {
    const { rowCount, columnCount } = source.meta().sheets[0];
    return {
        sheetIndex: 0,
        query: 'needle',
        locale: 'en-US',
        formatted: false,
        columns: Array.from({ length: columnCount }, (_, column) => column),
        rowRuns: [0, 0, rowCount],
        changed: [],
        pageRows: 100,
        from: { row: 0, column: 0 },
        to: { row: rowCount - 1, column: columnCount - 1 },
        direction: 1,
        ...over,
    };
}

const search = (source: DataSource, over?: Partial<FindCellsRequest>, indices?: Uint32Array) => (
    find_cells(source, indices, request_of(source, over), () => false)
);

const text_cell = (raw: string, formatted = raw): RenderedCell => ({ raw, formatted, bold: false, italic: false });

function memory_source(rows: (RenderedCell | null)[][], sheet: object = {}, extra: Partial<DataSource> = {}) {
    const read_rows = vi.fn((_sheet: number, start: number, count: number) => ({
        startRow: start, rows: rows.slice(start, start + count),
    }));
    const source: DataSource = {
        meta: () => ({
            hasFormatting: false,
            sheets: [{
                name: 'Sheet1', rowCount: rows.length, sourceRowCount: rows.length,
                columnCount: rows[0].length, merges: [], hasFormatting: false, ...sheet,
            }],
        }),
        read_rows,
        close: () => {},
        ...extra,
    };
    return { source, read_rows };
}

describe('text_fold', () => {
    it('folds every character as toLocaleLowerCase does in the locale, but Latin-1 text and an i', () => {
        // Apart, and in the contexts Unicode lower-cases differently.
        const characters = Array.from({ length: 0x110000 }, (_, code) => code)
            .filter((code) => code < 0xd800 || code > 0xdfff);
        let all = '';
        for (let i = 0; i < characters.length; i += 4_096) {
            all += `${characters.slice(i, i + 4_096).map((code) => String.fromCodePoint(code)).join(' ')} `;
        }
        // The first characters make each text one V8 applies the locale to.
        const contexts = ['ş', 'ΑΣ', 'ΑΣΑ', 'Σ', 'ΑΣ.Β', 'I\u0307', 'I', 'İ', 'I\u0300', 'Ì', 'J\u0301', 'Į\u0303', 'I"\u0307'].join('|');
        const letters = 'abcdefghijklmnopqrstuvwxyz';
        const locales = Intl.DateTimeFormat.supportedLocalesOf(
            [...letters].flatMap((first) => [...letters].map((second) => first + second)),
        );
        expect(locales.length).toBeGreaterThan(100);
        // In the three languages an i is one letter, whichever of the two ways V8 lower-cases it.
        const one_i = (folded: string, locale: string) => {
            if (/^(tr|az)\b/.test(locale)) return folded.replace(/[ıi]\u0307?/g, 'i');
            if (!/^lt\b/.test(locale)) return folded;
            return folded.replace(/[ìíĩ]/g, (i) => i.normalize('NFD')).replace(/([ijį])\u0307+/g, '$1');
        };
        for (const locale of [...locales, 'tr-TR', 'az-Latn-AZ', 'lt-LT', 'en-US-u-nu-latn']) {
            expect(text_fold(locale)(contexts), locale).toBe(one_i(contexts.toLocaleLowerCase(locale), locale));
        }
        for (const locale of ['en-US', 'el', 'de', 'nl', 'hy', 'tr', 'az', 'lt']) {
            expect(text_fold(locale)(all) === one_i(all.toLocaleLowerCase(locale), locale), locale).toBe(true);
        }
        const latin_1 = String.fromCharCode(...Array.from({ length: 256 }, (_, code) => code));
        for (const locale of ['en-US', 'tr', 'az', 'lt']) {
            expect(text_fold(locale)(latin_1)).toBe(one_i(latin_1.toLowerCase(), locale));
        }
        for (const [locale, query, text] of [
            ['tr', 'istanbul', 'ISTANBUL'], ['tr', 'istanbul', 'İSTANBUL'], ['tr', 'ısparta', 'ISPARTA'],
            ['tr', 'isparta', 'ISPARTA'], ['tr', 'ışık', 'IŞIK'], ['tr', 'İ', 'i'], ['tr', 'I\u0307', 'İ'],
            ['lt', 'ti', 'MARTÍNEZ'], ['lt', 'tí', 'MARTÍNEZ'], ['lt', 'ti\u0307\u0301', 'MARTÍNEZ'],
        ] as const) {
            expect(find_matcher(query, locale)!(text), `${query} in ${text}`).toBe(true);
        }
    });
});

describe('the CSV text screen', () => {
    it('never rules out a record that holds a matching cell', () => {
        const random = random_from(20261224);
        const pieces = [
            'a', 'B', 'needle', 'NEE', 'dle', '1', ' ', '"', '""', '"""', ',', '\t', '\n', '\r', '\r\n', '\ufeff', '\u0000',
            'Σ', 'ς', 'σ', 'ΑΣ', 'İ', 'I', 'ı', 'i', '\u0307', 'Ì', '\u0300', 'J', 'Į', 'é', 'e\u0301', 'ß', 'ẞ', '日本', '😀', '𐐀', '.', "'",
        ];
        const encoder = new TextEncoder();
        let matches_found = 0;
        for (let round = 0; round < 12_000; round += 1) {
            const delimiter = random.pick([',', '\t'] as const);
            const text = Array.from({ length: 1 + random.below(24) }, () => (
                random.below(3) === 0 ? random.pick([delimiter, '"', `"${delimiter}"`]) : random.pick(pieces)
            )).join('');
            let bytes = encoder.encode(random.below(10) === 0 ? `\ufeff${text}` : text);
            const damage = random.below(6);
            // UTF-16 read as UTF-8, then bytes that are not UTF-8 at all.
            if (damage === 0) bytes = new Uint8Array(Buffer.from(`\ufeff${text}`, 'utf16le'));
            if (damage === 1) {
                bytes = bytes.slice();
                for (let hit = 0; hit < 3; hit += 1) bytes[random.below(bytes.length)] = 0x80 + random.below(0x80);
            }
            const source = csv(bytes, delimiter);
            const rows = source.read_rows(0, 0, 1_000).rows;
            const cells = rows.flat().flatMap((cell) => cell?.raw ?? []);
            const locale = random.pick(['en-US', 'tr', 'az', 'lt', 'el']);
            // Slices of what is there, some in the other case, and noise.
            const from = [...(random.below(4) === 0 || cells.length === 0 ? text : random.pick(cells))];
            const start = random.below(from.length);
            let query = from.slice(start, start + 1 + random.below(5)).join('');
            if (random.below(3) === 0) query = query.toLocaleUpperCase(locale);
            if (random.below(3) === 0) query = query.toLocaleLowerCase(locale);
            if (query === '') continue;
            const matches = find_matcher(query, locale)!;
            const screen = source.screen_text(0, query, locale);
            rows.forEach((row, index) => {
                if (!row.some((cell) => cell !== null && matches(cell.raw!))) return;
                matches_found += 1;
                expect(screen.block_at(index).may_match, JSON.stringify({ text, query, locale })).toBe(true);
            });
        }
        expect(matches_found).toBeGreaterThan(5_000);
    });

    it('covers every row with blocks of whole records', () => {
        const rows = Array.from({ length: 9_000 }, (_, row) => (
            row % 100 === 0 ? `${row},"${'x'.repeat(9_000)}\n${row}"` : `${row},b`
        ));
        rows[4_321] = `4321,"${'y'.repeat(600_000)}NEEDLE"`;
        const source = csv(rows.join('\n'));
        const screen = source.screen_text(0, 'needle', 'en-US');
        let next = 0;
        let blocks = 0;
        while (next < rows.length) {
            const block = screen.block_at(next);
            expect(block.first).toBe(next);
            expect(screen.block_at(block.last)).toBe(block);
            expect(block.may_match).toBe(block.first <= 4_321 && block.last >= 4_321);
            next = block.last + 1;
            blocks += 1;
        }
        expect(blocks).toBeGreaterThan(3);
    });

    it('needs a quote in the text for a query that holds a separator or a line end', () => {
        for (const query of ['a,b', 'a\nb', 'a\rb']) {
            const may_match = text_screen_test(query, 'en-US', ',');
            expect(may_match(`x,${query},y`)).toBe(false);
            expect(may_match(`x,"${query}",y`)).toBe(true);
        }
        // A comma is ordinary text in a tab-separated file.
        expect(text_screen_test('a,b', 'en-US', '\t')('x\ta,b')).toBe(true);
    });
});

describe('find_cells', () => {
    const rows = 60_000;
    const lines = (needle_at?: number) => Array.from({ length: rows }, (_, row) => (
        `${row},name ${row},${row === needle_at ? 'a Needle' : `note ${row}`}`
    )).join('\n');

    it('parses no CSV row to learn that nothing matches, and few to find a far match', async () => {
        const none = csv(lines());
        const read = vi.spyOn(none, 'read_rows');
        const read_indexed = vi.spyOn(none, 'read_rows_indexed');
        expect(await search(none)).toEqual({ cells: [], reached: { row: rows - 1, column: 2 } });
        expect([...read.mock.calls, ...read_indexed.mock.calls]).toEqual([]);

        const far = csv(lines(55_555));
        const read_far = vi.spyOn(far, 'read_rows');
        expect(await search(far)).toEqual({
            cells: [{ row: 55_555, column: 2, sourceRow: 55_555, cell: expect.objectContaining({ raw: 'a Needle' }) }],
            reached: { row: 55_555, column: 2 },
        });
        const parsed = read_far.mock.calls.reduce((sum, [, , count]) => sum + count, 0);
        expect(parsed).toBeLessThan(20_000);
    });

    it('reads only the changed cell\'s row when one cell is changed and nothing matches', async () => {
        const source = csv(lines());
        const read = vi.spyOn(source, 'read_rows');
        expect(await search(source, { changed: [1, 30_000, 30_000] })).toMatchObject({
            cells: [{ row: 30_000, column: 1, sourceRow: 30_000, cell: { raw: 'name 30000' } }],
            reached: { row: rows - 1, column: 2 },
        });
        expect(read.mock.calls).toEqual([[0, 30_000, 1]]);
    });

    it('skips a sorted CSV by the same text, reading only rows that could match', async () => {
        const source = csv(lines(17));
        const reversed = Uint32Array.from({ length: rows }, (_, row) => rows - 1 - row);
        const read = vi.spyOn(source, 'read_rows_indexed');
        const read_window = vi.spyOn(source, 'read_rows');
        expect(await search(source, {}, reversed)).toMatchObject({
            cells: [{ row: rows - 1 - 17, column: 2, sourceRow: 17 }],
        });
        const parsed = read.mock.calls.reduce((sum, [, indexes]) => sum + indexes.length, 0)
            + read_window.mock.calls.reduce((sum, [, , count]) => sum + count, 0);
        expect(parsed).toBeLessThan(20_000);
        expect(await search(source, { query: 'absent' }, reversed)).toMatchObject({ cells: [] });
    });

    it('answers a changed cell whatever it holds, and stops at the first other match', async () => {
        const { source } = memory_source([
            [text_cell('needle 1'), text_cell('b')],
            [text_cell('c'), text_cell('d')],
            [text_cell('needle 2'), text_cell('needle 3')],
        ]);
        expect(await search(source, { changed: [0, 0, 1] })).toEqual({
            cells: [
                { row: 0, column: 0, sourceRow: 0, cell: text_cell('needle 1') },
                { row: 1, column: 0, sourceRow: 1, cell: text_cell('c') },
                { row: 2, column: 0, sourceRow: 2, cell: text_cell('needle 2') },
            ],
            reached: { row: 2, column: 0 },
        });
        expect(await search(source, {
            from: { row: 2, column: 1 }, to: { row: 0, column: 0 }, direction: -1,
        })).toMatchObject({ cells: [{ row: 2, column: 1 }], reached: { row: 2, column: 1 } });
    });

    it('matches the text shown: formatted or raw, `??` for a result the file lacks, no unsaved column', async () => {
        const { source } = memory_source([[
            text_cell('1234.5', '$1,234.50'),
            { ...text_cell('', ''), formula: '=A1', formulaResultPending: true },
        ]]);
        const found = async (query: string, formatted: boolean) => (
            (await search(source, { query, formatted, columns: [-1, 0, 1], to: { row: 0, column: 2 } }))!.cells.map(({ column }) => column)
        );
        expect(await found('$1,234', true)).toEqual([1]);
        expect(await found('$1,234', false)).toEqual([]);
        expect(await found('1234', false)).toEqual([1]);
        expect(await found('??', true)).toEqual([2]);
        expect(await found('…', true)).toEqual([]);
    });

    it('answers in parts once it holds enough, and the parts add up', async () => {
        const { source } = memory_source(Array.from({ length: 10_000 }, (_, row) => [text_cell(`${row}`)]));
        const seen: number[] = [];
        let from = { row: 0, column: 0 };
        for (let parts = 1; ; parts += 1) {
            const answer = (await search(source, { changed: [0, 0, 9_999], from }))!;
            seen.push(...answer.cells.map(({ row }) => row));
            if (answer.reached.row === 9_999) {
                expect(parts).toBeGreaterThan(1);
                break;
            }
            from = { row: answer.reached.row + 1, column: 0 };
        }
        expect(seen).toEqual(Array.from({ length: 10_000 }, (_, row) => row));
    });

    it('reads a row too heavy to post as blank, as the grid is sent it, and says so', async () => {
        const heavy = text_cell(`needle ${'x'.repeat(MAX_ROW_TEXT_BYTES / 4)}`);
        const light = text_cell('light');
        // Measured (Parquet, .dta): the row keeps its source row.
        const measured = memory_source([[light], [heavy], [light]], { pagedByMeasuredText: true });
        expect(await search(measured.source, { changed: [0, 1, 1] })).toEqual({
            cells: [{ row: 1, column: 0, sourceRow: 1, cell: null }],
            reached: { row: 2, column: 0 },
            skipped: true,
        });
        const unreadable = memory_source([[null], [light]], { pagedByMeasuredText: true }, {
            row_unreadable: (_sheet, row) => row === 0,
        });
        expect(await search(unreadable.source)).toMatchObject({ cells: [], skipped: true });
        // A workbook's row is withheld only from the one-row pages it is asked for by.
        const workbook = memory_source([[light], [heavy]]);
        expect(await search(workbook.source, { pageRows: 1, changed: [0, 1, 1] })).toEqual({
            cells: [{ row: 1, column: 0, cell: null }],
            reached: { row: 1, column: 0 },
            skipped: true,
        });
        expect(await search(workbook.source)).toMatchObject({ cells: [{ row: 1 }] });
    });

    it('goes on past a page the source cannot read, and says rows were skipped', async () => {
        const { source, read_rows } = memory_source(
            Array.from({ length: 1_000 }, (_, row) => [text_cell(row === 230 || row === 950 ? 'needle' : 'a')]),
        );
        const read = read_rows.getMockImplementation()!;
        read_rows.mockImplementation((sheet, start, count) => {
            if (start <= 230 && start + count > 230) throw new Error('damaged');
            return read(sheet, start, count);
        });
        expect(await search(source)).toMatchObject({ cells: [{ row: 950 }], skipped: true });
    });

    it('never holds the host longer than a slice, and stops at the next one once cancelled', async () => {
        const slow = memory_source(Array.from({ length: 6_000 }, () => [text_cell('a')]));
        const read = slow.read_rows.getMockImplementation()!;
        // Work, by the clock the scan reads.
        let now = 0;
        const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
        try {
            slow.read_rows.mockImplementation((sheet, start, count) => {
                now += count * 0.05;
                return read(sheet, start, count);
            });
            let longest = 0;
            let slice_began = 0;
            let turns = 0;
            let running = true;
            const beat = () => {
                longest = Math.max(longest, now - slice_began);
                slice_began = now;
                turns += 1;
                if (running) setImmediate(beat);
            };
            setImmediate(beat);
            slice_began = now;
            await search(slow.source);
            running = false;
            expect(turns).toBeGreaterThan(10);
            // A slice, and the read that ended it.
            expect(longest).toBeLessThanOrEqual(16);

            slow.read_rows.mockClear();
            let checks = 0;
            expect(await find_cells(slow.source, undefined, request_of(slow.source), () => {
                checks += 1;
                return checks === 2;
            })).toBeUndefined();
            expect(slow.read_rows.mock.calls.length).toBeLessThan(10);
        } finally {
            clock.mockRestore();
        }
    });

    it('ends a slice between the text blocks of a sorted sheet, and still reads its first row first', async () => {
        const { source } = memory_source(Array.from({ length: 1_000 }, () => [text_cell('needle')]));
        let now = 0;
        const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
        try {
            const tested = new Set<number>();
            source.screen_text = () => ({
                block_at: (row) => {
                    if (!tested.has(row)) now += 3;
                    tested.add(row);
                    return { first: row, last: row, may_match: true };
                },
            });
            const reversed = Uint32Array.from({ length: 1_000 }, (_, row) => 999 - row);
            expect(await search(source, {}, reversed)).toMatchObject({ cells: [{ row: 0, sourceRow: 999 }] });
            expect(tested.size).toBeLessThan(5);
            // The search goes on past it with the blocks tested before, and another tests its own.
            const screened = vi.spyOn(source, 'screen_text');
            await search(source, { from: { row: 1, column: 0 } }, reversed);
            expect(screened).not.toHaveBeenCalled();
            await search(source, { query: 'need' }, reversed);
            expect(screened).toHaveBeenCalledOnce();
        } finally {
            clock.mockRestore();
        }
    });

    it.each([1, -1] as const)('hands over a changed cell soon, and goes on from there, walking %s', async (direction) => {
        const { source, read_rows } = memory_source(Array.from({ length: 6_000 }, (_, row) => [text_cell(`${row}`), text_cell('b')]));
        const read = read_rows.getMockImplementation()!;
        let now = 0;
        const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
        try {
            read_rows.mockImplementation((sheet, start, count) => {
                now += count * 0.05;
                return read(sheet, start, count);
            });
            const [first, last] = direction === 1 ? [0, 5_999] : [5_999, 0];
            const to = { row: last, column: direction === 1 ? 1 : 0 };
            const near = first + 10 * direction;
            const answer = (await search(source, {
                changed: [0, near, near], direction, from: { row: first, column: direction === 1 ? 0 : 1 }, to,
            }))!;
            expect(answer.cells).toMatchObject([{ row: near, column: 0 }]);
            // Every row up to here was tested, to its last column.
            expect(answer.reached.column).toBe(to.column);
            const rows_read = read_rows.mock.calls.reduce((sum, [, , count]) => sum + count, 0);
            expect(Math.abs(answer.reached.row - first) + 1).toBe(rows_read);
            expect(rows_read).toBeLessThan(2_000);
        } finally {
            clock.mockRestore();
        }
    });

    it('says no more was searched than the run of rows it is in, though a text block goes on', async () => {
        const { source } = memory_source(Array.from({ length: 300 }, () => [text_cell('b')]));
        let now = 0;
        const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
        try {
            source.screen_text = () => ({
                block_at: () => {
                    now += 60;
                    return { first: 0, last: 299, may_match: false };
                },
            });
            // Row 200 is shown after row 100, and both ways the answer ends in the first run.
            const rowRuns = [0, 0, 101, 101, 200, 1, 102, 101, 99, 201, 201, 99];
            for (const [from, to, changed, found, reached] of [
                [0, 299, 50, 50, 100], [100, 0, 50, 50, 0], [200, 0, 150, 151, 102],
            ] as const) {
                const direction = from < to ? 1 : -1;
                expect(await search(source, {
                    rowRuns, direction, changed: [0, changed, changed],
                    from: { row: from, column: 0 }, to: { row: to, column: 0 },
                })).toMatchObject({ cells: [{ row: found }], reached: { row: reached } });
            }
        } finally {
            clock.mockRestore();
        }
    });

    it('answers in parts for a window with rows of its own, whatever it finds', async () => {
        const { source, read_rows } = memory_source(Array.from({ length: 6_000 }, () => [text_cell('a')]));
        const read = read_rows.getMockImplementation()!;
        let now = 0;
        const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
        try {
            read_rows.mockImplementation((sheet, start, count) => {
                now += count * 0.05;
                return read(sheet, start, count);
            });
            const { cells, reached } = (await search(source, { inParts: true }))!;
            expect(cells).toEqual([]);
            expect(reached.row).toBeLessThan(2_000);
            expect((await search(source))!.reached.row).toBe(5_999);
        } finally {
            clock.mockRestore();
        }
    });

    it('reads no more heavy rows at once than the grid, after however many light ones', async () => {
        const { source, read_rows } = memory_source(
            Array.from({ length: 1_024 }, () => [text_cell('a')]), { readsFileOnDemand: true, pagedByMeasuredText: true },
        );
        await search(source, { pageRows: 10 });
        expect(Math.max(...read_rows.mock.calls.map(([, , count]) => count))).toBe(10);
        // Nor out of the file's order, a few rows of a sorted sheet at a time.
        const indexed = vi.fn((_sheet: number, wanted: ArrayLike<number>) => ({ rows: Array.from(wanted, () => [text_cell('a')]) }));
        source.read_rows_indexed = indexed;
        await search(source, { pageRows: 3 }, Uint32Array.from({ length: 1_024 }, (_, row) => 1_023 - row));
        expect(Math.max(...indexed.mock.calls.map(([, wanted]) => wanted.length))).toBe(3);
    });

    it('does not split a read that is slow however few rows it is for', async () => {
        const { source, read_rows } = memory_source(Array.from({ length: 6_000 }, () => [text_cell('a')]));
        const read = read_rows.getMockImplementation()!;
        let now = 0;
        const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
        try {
            read_rows.mockImplementation((sheet, start, count) => {
                now += 50;
                return read(sheet, start, count);
            });
            await search(source);
        } finally {
            clock.mockRestore();
        }
        // As many as the grid's own pages, not one a row.
        expect(read_rows.mock.calls.length).toBeLessThanOrEqual(60);
    });

    describe('a sorted sheet read from its file on demand', () => {
        const rows = 40_040;
        const on_demand = { pagedByMeasuredText: true, readsFileOnDemand: true };
        /** Rows shown shuffled, the same way each time, with the last tenth filtered out. */
        const shuffled = () => {
            const random = random_from(7);
            const order = Uint32Array.from({ length: rows }, (_, row) => row);
            for (let i = rows - 1; i > 0; i -= 1) {
                const j = random.below(i + 1);
                [order[i], order[j]] = [order[j], order[i]];
            }
            return order.slice(0, rows * 0.9);
        };
        /** `alike`: no row can be much heavier than another. `heavy` rows can't be read ahead. */
        const sheet = (matching: ReadonlySet<number>, { alike = true, heavy = (_row: number): boolean => false } = {}) => {
            const cells = Array.from({ length: rows }, (_, row) => [
                text_cell('a'), text_cell(matching.has(row) ? 'needle' : `b${row}`), text_cell(matching.has(row) ? 'needle' : 'c'),
            ]);
            const { source, read_rows } = memory_source(cells, on_demand);
            const read_rows_indexed = vi.fn((_sheet: number, wanted: ArrayLike<number>) => (
                { rows: Array.from(wanted, (row) => cells[row]) }
            ));
            source.read_rows_indexed = read_rows_indexed;
            source.read_rows_ahead = (sheet_index, wanted, max_text_bytes) => {
                expect(max_text_bytes).toBe(8 * 1024 * 1024);
                return Array.from(wanted).some(heavy) ? undefined : read_rows_indexed(sheet_index, wanted);
            };
            source.rows_weigh_alike = () => alike;
            return { source, read_rows, read_rows_indexed };
        };
        const alone = ({ read_rows_indexed }: ReturnType<typeof sheet>) => (
            read_rows_indexed.mock.calls.reduce((sum, [, wanted]) => sum + wanted.length, 0)
        );

        it('reads a sorted sheet a piece at a time at first, and then the rest of it at once', async () => {
            const none = sheet(new Set());
            expect(await search(none.source, { rowRuns: [0, 0, rows * 0.9], to: { row: rows * 0.9 - 1, column: 2 } }, shuffled()))
                .toEqual({ cells: [], reached: { row: rows * 0.9 - 1, column: 2 } });
            expect(alone(none)).toBeLessThan(rows / 5);
            // A few stretches also for a piece that has many of their rows.
            expect(none.read_rows.mock.calls.reduce((sum, [, , count]) => sum + count, 0)).toBeLessThan(rows * 1.1);
        });

        it('finds the match that comes first as shown, from any cell, either way', async () => {
            const random = random_from(11);
            const matching = new Set(Array.from({ length: 25 }, () => random.below(rows)));
            const sources = [
                sheet(matching), sheet(matching, { alike: false }),
                sheet(matching, { alike: false, heavy: (row) => row > rows / 3 && row % 5 === 0 }),
            ];
            // Most rows shown, few, and few in parts of the file; and a filter alone.
            const kept = (row: number) => matching.has(row) || (row >> 12) % 3 === 0 || row % 97 === 0;
            const orders = [shuffled(), shuffled().filter((row) => matching.has(row) || row % 97 === 0), shuffled().filter(kept)];
            orders.push(orders[2].slice().sort());
            for (let round = 0; round < 180; round += 1) {
                const order = orders[round % orders.length];
                const { source } = sources[Math.floor(round / orders.length) % sources.length];
                const matched_rows = [...order.keys()].filter((row) => matching.has(order[row]));
                const last = order.length - 1;
                const direction = random.pick([1, -1] as const);
                const from = { row: random.below(order.length), column: random.below(3) };
                const to = direction === 1 ? { row: last, column: 2 } : { row: 0, column: 0 };
                const first = matched_rows
                    .flatMap((row) => [{ row, column: 1 }, { row, column: 2 }])
                    .filter(({ row, column }) => ((row - from.row) || (column - from.column)) * direction >= 0)
                    .sort((left, right) => ((left.row - right.row) || (left.column - right.column)) * direction)[0];
                const pageRows = random.pick([100, 7]);
                const answer = (await search(source, { rowRuns: [0, 0, order.length], from, to, direction, pageRows }, order))!;
                expect(answer.reached).toEqual(first ?? to);
                expect(answer.cells.map(({ row, column, sourceRow }) => ({ row, column, sourceRow })))
                    .toEqual(first === undefined ? [] : [{ ...first, sourceRow: order[first.row] }]);
            }
        });

        it('reads a filtered sheet in the file\'s order at once, and stops at the first match', async () => {
            const kept = Uint32Array.from({ length: rows / 2 }, (_, row) => row * 2);
            for (const [direction, first] of [[1, 12_000], [-1, 30_000]] as const) {
                const filtered = sheet(new Set([12_000, 20_000, 30_000]));
                expect(await search(filtered.source, {
                    rowRuns: [0, 0, kept.length], direction,
                    from: { row: direction === 1 ? 0 : kept.length - 1, column: direction === 1 ? 0 : 2 },
                    to: { row: direction === 1 ? kept.length - 1 : 0, column: direction === 1 ? 2 : 0 },
                }, kept)).toMatchObject({ reached: { row: first / 2, column: direction === 1 ? 1 : 2 } });
                // Hardly any of it alone or twice, where the pieces meet.
                expect(alone(filtered)).toBeLessThan(1_500);
                expect(filtered.read_rows.mock.calls.reduce((sum, [, , count]) => sum + count, 0)).toBeLessThan(13_000);
            }
        });

        it('reads more rows apart together while that is quick', async () => {
            const order = shuffled();
            // Quick, slow, and slow from the seventh read on.
            for (const [ms, later, most, at_last] of [[1, 1, 1_024, 1_024], [20, 20, 256, 256], [1, 20, 1_024, 256]]) {
                const none = sheet(new Set(), { alike: false });
                const read = none.read_rows_indexed.getMockImplementation()!;
                let now = 0;
                none.read_rows_indexed.mockImplementation((sheet_index, wanted) => {
                    now += none.read_rows_indexed.mock.calls.length < 7 ? ms : later;
                    return read(sheet_index, wanted);
                });
                const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
                try {
                    await search(none.source, { rowRuns: [0, 0, order.length], to: { row: order.length - 1, column: 2 } }, order);
                } finally {
                    clock.mockRestore();
                }
                const together = none.read_rows_indexed.mock.calls.map(([, wanted]) => wanted.length);
                expect([Math.max(...together), Math.max(...together.slice(10))]).toEqual([most, at_last]);
            }
        });

        it('keeps to as many rows at a time as are not slow, though a few at the end of a piece are quick', async () => {
            const order = shuffled();
            const none = sheet(new Set(), { alike: false });
            const read = none.read_rows_indexed.getMockImplementation()!;
            let now = 0;
            none.read_rows_indexed.mockImplementation((sheet_index, wanted) => {
                // 512 rows are neither quick nor slow, and the 455 a piece ends with are quick.
                now += wanted.length / 60;
                return read(sheet_index, wanted);
            });
            const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
            try {
                await search(none.source, { rowRuns: [0, 0, order.length], to: { row: order.length - 1, column: 2 } }, order);
            } finally {
                clock.mockRestore();
            }
            expect(Math.max(...none.read_rows_indexed.mock.calls.map(([, wanted]) => wanted.length))).toBe(512);
        });

        it('reads on past a match by no more than a sixteenth of a file whose rows are read one by one', async () => {
            // The first row of a piece, found last where it is at the far end of the file.
            const at = 13_862;
            for (const pageRows of [100, 50]) {
                const read = await Promise.all([0, rows - 1].map(async (row) => {
                    const order = Uint32Array.from({ length: rows }, (_, i) => (i * 7_919) % rows);
                    order[order.indexOf(row)] = order[at];
                    order[at] = row;
                    const far = sheet(new Set([row]), { alike: false });
                    expect(await search(far.source, {
                        rowRuns: [0, 0, rows], to: { row: rows - 1, column: 2 }, pageRows,
                    }, order)).toMatchObject({ reached: { row: at } });
                    return alone(far) + far.read_rows.mock.calls.reduce((sum, [, , count]) => sum + count, 0);
                }));
                expect(Math.max(...read)).toBeGreaterThan(at);
                expect(Math.max(...read)).toBeLessThan(at + rows / 16 + 256);
            }
        });

        it('takes no fewer than 256 rows at a time of a small file', async () => {
            const cells = Array.from({ length: 1_000 }, (_, row) => [text_cell(`b${row}`)]);
            const { source } = memory_source(cells, on_demand);
            const read_rows_indexed = vi.fn((_sheet: number, wanted: ArrayLike<number>) => (
                { rows: Array.from(wanted, (row) => cells[row]) }
            ));
            source.read_rows_indexed = read_rows_indexed;
            const order = Uint32Array.from({ length: 999 }, (_, i) => (i * 7) % 999);
            expect(await search(source, { rowRuns: [0, 0, 999], to: { row: 998, column: 0 } }, order)).toMatchObject({ cells: [] });
            expect(read_rows_indexed.mock.calls.length).toBeLessThanOrEqual(4);
        });

        it('reads no row a filter hides, or a sort puts further on, where one could be much heavier', async () => {
            // Every other row of the first half, and all of the second.
            const kept = Uint32Array.from({ length: rows * 0.75 }, (_, i) => (i < rows / 4 ? i * 2 : i + rows / 4));
            const none = sheet(new Set(), { alike: false });
            await search(none.source, { rowRuns: [0, 0, kept.length], to: { row: kept.length - 1, column: 2 } }, kept);
            const whole = none.read_rows.mock.calls.flatMap(([, start, count]) => Array.from({ length: count }, (_, i) => start + i));
            const read = [...whole, ...none.read_rows_indexed.mock.calls.flatMap(([, wanted]) => Array.from(wanted))];
            expect(read.sort((left, right) => left - right)).toEqual([...kept]);
            // Those shown whole are read whole, which is quicker.
            expect(whole.length).toBeGreaterThan(rows / 4);

            const order = shuffled();
            const near = sheet(new Set([order[700]]), { alike: false });
            expect(await search(near.source, { rowRuns: [0, 0, order.length], to: { row: order.length - 1, column: 2 } }, order))
                .toMatchObject({ reached: { row: 700 } });
            expect(near.read_rows).not.toHaveBeenCalled();
            const first_rows = new Set(order.slice(0, 768));
            expect(near.read_rows_indexed.mock.calls.flatMap(([, wanted]) => Array.from(wanted))
                .filter((row) => !first_rows.has(row))).toEqual([]);
        });

        it('reads no more than 256 rows together once their text is too much', async () => {
            const kept = Uint32Array.from({ length: rows / 2 }, (_, row) => row * 2);
            const some_heavy = sheet(new Set([30_000]), { alike: false, heavy: (row) => row >= 10_000 && row < 20_000 });
            const read_ahead = some_heavy.source.read_rows_ahead!;
            let refused = 0;
            some_heavy.source.read_rows_ahead = (...args) => {
                const read = read_ahead(...args);
                if (read === undefined) refused += 1;
                return read;
            };
            let now = 0;
            const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
            try {
                expect(await search(some_heavy.source, {
                    rowRuns: [0, 0, kept.length], to: { row: kept.length - 1, column: 2 },
                }, kept)).toMatchObject({ reached: { row: 15_000 } });
            } finally {
                clock.mockRestore();
            }
            const in_part = (from: number, to: number) => some_heavy.read_rows_indexed.mock.calls
                .map(([, wanted]) => wanted).filter((wanted) => wanted[0] >= from && wanted[0] < to);
            const most = (from: number, to: number) => Math.max(...in_part(from, to).map((wanted) => wanted.length));
            expect([most(0, 9_000), most(10_000, 20_000), most(20_000, rows)]).toEqual([1_024, 256, 1_024]);
            // Tried together once for every batch, not again for what is left of it.
            expect(refused).toBeLessThan(in_part(10_000, 20_000).length / 2);
            expect(some_heavy.read_rows).not.toHaveBeenCalled();
        });

        it('reads heavy rows a page at a time, and only those shown', async () => {
            const { source, read_rows, read_rows_indexed } = sheet(new Set());
            const kept = Uint32Array.of(6, 7, 300, 20_001, 20_002, 20_003, 30_000);
            await search(source, { rowRuns: [0, 0, kept.length], pageRows: 4, to: { row: kept.length - 1, column: 2 } }, kept);
            expect(read_rows_indexed.mock.calls.map(([, wanted]) => Array.from(wanted)))
                .toEqual([[6, 7, 300, 20_001], [20_002, 20_003, 30_000]]);
            // All of a stretch, too.
            const all = Uint32Array.from({ length: 1_024 }, (_, row) => row);
            read_rows_indexed.mockClear();
            await search(source, { rowRuns: [0, 0, all.length], pageRows: 4, to: { row: all.length - 1, column: 2 } }, all);
            expect(Math.max(...read_rows_indexed.mock.calls.map(([, wanted]) => wanted.length))).toBe(4);
            expect(read_rows).not.toHaveBeenCalled();
        });

        it('says so when a row it passed by is shown blank', async () => {
            const order = shuffled();
            const { source } = sheet(new Set());
            source.row_unreadable = (_sheet, row) => row === order[20_000];
            const over = { rowRuns: [0, 0, order.length], to: { row: order.length - 1, column: 2 } };
            expect(await search(source, over, order)).toMatchObject({ cells: [], skipped: true });
            expect(await search(source, { ...over, to: { row: 19_999, column: 2 } }, order)).not.toHaveProperty('skipped');
        });

        it('reads only the rows shown, many together, when a filter leaves few', async () => {
            const kept = Uint32Array.from({ length: rows / 100 }, (_, row) => row * 100);
            for (const order of [kept, kept.slice().reverse()]) {
                const none = sheet(new Set());
                await search(none.source, { rowRuns: [0, 0, order.length], to: { row: order.length - 1, column: 2 } }, order);
                expect(alone(none)).toBe(kept.length);
                expect(none.read_rows_indexed.mock.calls.length).toBeLessThan(4);
                expect(none.read_rows).not.toHaveBeenCalled();
            }
        });

        it('finds a near match in a filtered sheet without reading on, either way, from anywhere', async () => {
            const kept = Uint32Array.from({ length: rows / 2 }, (_, row) => row * 2);
            // Few rows of the first 256 are left to search, the match among them, and all of the next.
            for (const [from, found, direction, pageRows] of [
                [125, 127, 1, 100], [10_242, 10_240, -1, 100], [19_000, 19_001, 1, 1], [900, 899, -1, 1],
                [19_000, 19_000, 1, 1], [900, 900, -1, 1],
            ] as const) {
                const near = sheet(new Set([kept[found]]));
                let now = 0;
                const clock = vi.spyOn(performance, 'now').mockImplementation(() => now += 0.001);
                try {
                    expect(await search(near.source, {
                        rowRuns: [0, 0, kept.length], direction, pageRows,
                        from: { row: from, column: direction === 1 ? 0 : 2 },
                        to: { row: direction === 1 ? kept.length - 1 : 0, column: direction === 1 ? 2 : 0 },
                    }, kept)).toMatchObject({ reached: { row: found } });
                } finally {
                    clock.mockRestore();
                }
                expect(alone(near) + near.read_rows.mock.calls.reduce((sum, [, , count]) => sum + count, 0)).toBeLessThan(520);
                // It looks at the clock for every stretch of the file it passes by.
                expect(now).toBeLessThan(0.1);
            }
        });

        it('finds a near match in a sorted sheet with few reads, whatever the order', async () => {
            for (const order of [shuffled(), shuffled().sort().reverse()]) {
                const near = sheet(new Set([order[700], order[2_000]]));
                expect(await search(near.source, { rowRuns: [0, 0, order.length], to: { row: order.length - 1, column: 2 } }, order))
                    .toMatchObject({ reached: { row: 700 } });
                expect(near.read_rows_indexed.mock.calls.length + near.read_rows.mock.calls.length).toBeLessThan(6);
            }
            // One further down takes the pieces up to it, not the whole file.
            const order = shuffled();
            for (const alike of [true, false]) {
                const further = sheet(new Set([order[4_500]]), { alike });
                expect(await search(further.source, { rowRuns: [0, 0, order.length], to: { row: order.length - 1, column: 2 } }, order))
                    .toMatchObject({ reached: { row: 4_500 } });
                expect(alone(further) + further.read_rows.mock.calls.reduce((sum, [, , count]) => sum + count, 0)).toBeLessThan(12_000);
            }
            // In the reverse of the file's order, a far one takes no more than the rows before it.
            const reversed = shuffled().sort().reverse();
            const far = sheet(new Set([reversed[17_000]]));
            expect(await search(far.source, { rowRuns: [0, 0, reversed.length], to: { row: reversed.length - 1, column: 2 } }, reversed))
                .toMatchObject({ reached: { row: 17_000 } });
            expect(alone(far) + far.read_rows.mock.calls.reduce((sum, [, , count]) => sum + count, 0)).toBeLessThan(21_000);
        });

        it('lets other work in while it passes by rows that cannot come first', async () => {
            const order = shuffled();
            // Not in the first pieces, but near the start of the file.
            const early = order.slice(400, 2_000).indexOf(Math.min(...order.slice(400, 2_000))) + 400;
            const { source, read_rows_indexed } = sheet(new Set([order[early]]));
            let now = 0;
            const clock = vi.spyOn(performance, 'now').mockImplementation(() => now += 0.1);
            try {
                let turns = 0;
                expect(await find_cells(source, order, request_of(source, {
                    rowRuns: [0, 0, order.length], pageRows: 1, to: { row: order.length - 1, column: 2 },
                }), () => { turns += 1; return false; })).toMatchObject({ reached: { row: early } });
                // The clock is looked at after each row read, and for each stretch of the file.
                expect(read_rows_indexed.mock.calls.length).toBeLessThan(3_000);
                expect(turns).toBeGreaterThan((read_rows_indexed.mock.calls.length + 1_000) * 0.1 / 8);
            } finally {
                clock.mockRestore();
            }
        });

        it('goes back to the shown order when the file has a part it cannot read', async () => {
            const order = shuffled();
            const { source, read_rows } = sheet(new Set([order[20_000]]));
            read_rows.mockImplementation(() => { throw new Error('damaged'); });
            expect(await search(source, { rowRuns: [0, 0, order.length], to: { row: order.length - 1, column: 2 } }, order))
                .toMatchObject({ reached: { row: 20_000, column: 1 } });
        });
    });

    it('refuses a request that does not describe the sheet', () => {
        const { source } = memory_source([[text_cell('a'), text_cell('b')], [text_cell('c'), text_cell('d')]]);
        const valid = (over: object) => (
            find_cells_request_valid({ ...request_of(source), ...over } as FindCellsRequest, source, () => 2)
        );
        expect(valid({})).toBe(true);
        expect(valid({ columns: [1, -1, 0], from: { row: 0, column: 2 }, to: { row: 0, column: 2 } })).toBe(true);
        for (const over of [
            { sheetIndex: 1 }, { sheetIndex: 'constructor' }, { query: '' }, { query: 7 }, { locale: 'not a locale' },
            { locale: undefined }, { columns: [2] }, { columns: [0.5] }, { columns: 'ab' }, { pageRows: 0 },
            { rowRuns: [0, 0] }, { rowRuns: [0, 1, 2] }, { rowRuns: [0, 0, 0] }, { rowRuns: [1, 0, 1, 0, 1, 1] },
            { rowRuns: [0, -1, 1] }, { rowRuns: [0, 0, Infinity] }, { changed: [2, 0, 0] }, { changed: [0, 1, 0] },
            { changed: [0, 0] }, { from: { row: 1, column: 0 }, to: { row: 0, column: 1 } }, { direction: 2 },
            { direction: -1 }, { from: undefined }, { to: { row: 1, column: 2 } },
        ]) expect(valid(over), JSON.stringify(over)).toBe(false);
    });
});

describe('a whole search', () => {
    it('finds the cell a plain walk over every painted cell finds', async () => {
        const random = random_from(5_000);
        const words = ['alpha', 'Beta', 'a,b', 'say "x"', 'line\nend', 'ΑΣ', 'İx', 'ISIK', 'ışık', '', '', '12.5', 'NEEDLE'];
        const word = () => `${random.pick(words)}${random.below(3) === 0 ? random.below(9) : ''}`;
        const kinds: Record<string, number> = {};
        for (let round = 0; round < 5_000; round += 1) {
            const row_count = 1 + random.below(40);
            const column_count = 1 + random.below(4);
            const texts = Array.from({ length: row_count }, () => Array.from({ length: column_count }, word));
            const kind = random.pick(['csv', 'workbook', 'on demand'] as const);
            const source = kind === 'csv'
                ? csv(texts.map((row) => row.map((text) => `"${text.replaceAll('"', '""')}"`).join(',')).join('\n'))
                : memory_source(
                    texts.map((row) => row.map((text) => text === '' ? null : text_cell(text))),
                    kind === 'on demand' ? { pagedByMeasuredText: true, readsFileOnDemand: true } : {},
                ).source;
            // Sorted, with some rows filtered out.
            const order = Array.from({ length: row_count }, (_, row) => row);
            if (random.below(2) === 0) {
                order.sort((left, right) => texts[left][0] < texts[right][0] ? -1 : 1);
                order.splice(random.below(row_count), random.below(3));
            }
            const sorted = order.some((row, at) => row !== at) || order.length !== row_count;
            // Columns hidden and moved, one of them unsaved.
            const columns = Array.from({ length: column_count }, (_, column) => column)
                .filter(() => random.below(5) > 0).reverse();
            if (random.below(3) === 0) columns.splice(random.below(columns.length + 1), 0, -1);
            // A row of the window's own, shown in the middle; and unsaved edits.
            const own_row = random.below(3) === 0 ? random.below(order.length + 1) : undefined;
            const edits = new Map(Array.from({ length: random.pick([0, 0, 1, 6]) }, () => (
                [`${random.below(row_count)}:${random.below(columns.length)}`, word()]
            )));
            const grid_rows: (number | undefined)[] = [...order];
            if (own_row !== undefined) grid_rows.splice(own_row, 0, undefined);
            const text_at = (row: number, column: number) => {
                const source_row = grid_rows[row];
                if (source_row === undefined) return `own ${column} beta`;
                return edits.get(`${source_row}:${column}`) ?? texts[source_row][columns[column]] ?? '';
            };
            const query = (random.pick([word(), 'zzz', 'own', 'I', ',']) || 'a').slice(random.below(2)) || 'e';
            const locale = random.pick(['en-US', 'tr', 'lt']);
            const matches = find_matcher(query, locale)!;
            const direction = random.pick([1, -1] as const);
            const inclusive = random.below(2) === 0;
            const total = grid_rows.length * columns.length;
            const start = random.below(4) === 0 || total === 0 ? undefined : random.below(total);

            const first = start === undefined
                ? direction === 1 ? 0 : total - 1
                : (start + (inclusive ? 0 : direction) + total) % total;
            let expected: object = { kind: 'none' };
            for (let step = 0; step < total; step += 1) {
                const index = (first + step * direction + total) % total;
                const position = { row: Math.floor(index / columns.length), column: index % columns.length };
                if (!matches(text_at(position.row, position.column))) continue;
                expected = { kind: 'match', position };
                break;
            }

            const before = own_row ?? grid_rows.length;
            const row_runs = [[0, 0, before], [before + 1, before, order.length - before]].flatMap((run) => run[2] > 0 ? run : []);
            const result = await scan_for_match({
                start: start === undefined
                    ? undefined
                    : { row: Math.floor(start / columns.length), column: start % columns.length },
                direction,
                inclusive,
                row_count: grid_rows.length,
                column_count: columns.length,
                matches,
                read_span: async (from, to) => {
                    const request = request_of(source, {
                        query, locale, columns, direction, from, to, rowRuns: row_runs,
                        changed: [...edits.keys()].flatMap((key) => {
                            const [row, column] = key.split(':').map(Number);
                            return [column, row, row];
                        }),
                    });
                    expect(find_cells_request_valid(request, source, () => order.length)).toBe(true);
                    const answer = (await find_cells(
                        source, sorted ? Uint32Array.from(order) : undefined, request, () => false,
                    ))!;
                    return {
                        reached: answer.reached,
                        candidates: candidates_between({
                            from, reached: answer.reached, direction, column_count: columns.length,
                            found: answer.cells.map((cell) => ({
                                position: { row: cell.row, column: cell.column },
                                text: () => edits.get(`${cell.sourceRow}:${cell.column}`) ?? cell.cell?.raw ?? '',
                            })),
                            own_rows: own_row === undefined ? [] : [own_row],
                            own_text: ({ row, column }) => text_at(row, column),
                        }),
                    };
                },
                is_stale: () => false,
                yield_to_ui: async () => {},
            });
            expect(result, JSON.stringify({ round, kind, query, locale, direction })).toEqual(expected);
            kinds[result.kind] = (kinds[result.kind] ?? 0) + 1;
        }
        expect(kinds.match).toBeGreaterThan(1_000);
        expect(kinds.none).toBeGreaterThan(500);
    }, 60_000);
});

describe('ViewerPanelCore Find', () => {
    function panel(source: DataSource) {
        const messages: HostMessage[] = [];
        const on_source_changed = vi.fn();
        const core = new ViewerPanelCore(
            { webview: { postMessage: (message) => { messages.push(message as HostMessage); return true; } } },
            source,
            { onSourceChanged: on_source_changed },
        );
        const ask = (over: Partial<FindCellsRequest> = {}, requestId = 'find', generation = core.generation) => (
            core.handle_message({ type: 'requestFindCells', requestId, generation, ...request_of(source, over) })
        );
        return { core, messages, ask, on_source_changed };
    }
    const schema_of = (core: ViewerPanelCore) => (
        transform_schema_for_sheet(core.snapshot_material().core.meta.sheets[0])
    );
    /** A sheet that takes many turns to read. */
    const long_sheet = () => {
        const sheet = memory_source(Array.from({ length: 20_000 }, () => [text_cell('a')]));
        const read = sheet.read_rows.getMockImplementation()!;
        sheet.read_rows.mockImplementation((index, start, count) => {
            const until = performance.now() + 5;
            while (performance.now() < until) { /* a slow read */ }
            return read(index, start, count);
        });
        return sheet;
    };

    it('answers with the cells of the installed view', async () => {
        const { core, messages, ask } = panel(csv('b,1\na,needle\nc,needle'));
        await core.handle_message({
            type: 'setTransform', sheetIndex: 0, requestId: 'sort', generation: core.generation,
            sourceGeneration: core.source_generation, intent: 'user',
            state: { sort: [{ colIndex: 0, direction: 'desc' }], filters: [], schema: schema_of(core) },
        });
        messages.length = 0;
        await ask();
        expect(messages).toEqual([{
            type: 'findCells', requestId: 'find', generation: core.generation,
            answer: {
                cells: [{ row: 0, column: 1, sourceRow: 2, cell: expect.objectContaining({ raw: 'needle' }) }],
                reached: { row: 0, column: 1 },
            },
        }]);
    });

    it.each<[string, (core: ViewerPanelCore) => unknown]>([
        ['a cancel', (core) => core.handle_message({ type: 'cancelFindCells', requestId: 'find' })],
        ['a new sort', (core) => core.handle_message({
            type: 'setTransform', sheetIndex: 0, requestId: 'sort', generation: core.generation,
            sourceGeneration: core.source_generation, intent: 'user',
            state: { sort: [], filters: [], hiddenRows: [1], schema: schema_of(core) },
        })],
        ['a reload', (core) => core.adopt_source(csv('a'))],
        ['another window', (core) => core.begin_receiver_epoch(7)],
        ['closing the file', (core) => core.dispose()],
    ])('%s ends the search, and stops its reads', async (name, end) => {
        const { source, read_rows } = long_sheet();
        const { core, messages, ask } = panel(source);
        const searching = ask();
        await end(core);
        await searching;
        const reads = read_rows.mock.calls.reduce((sum, [, , count]) => sum + count, 0);
        expect(reads).toBeLessThan(2_000);
        // A sort says so, because the window can still be waiting then.
        expect(messages.filter((message) => message.type === 'findCells')).toEqual(name !== 'a new sort' ? [] : [
            { type: 'findCells', requestId: 'find', generation: 1, answer: 'stopped' },
        ]);
    });

    it('answers only the latest of two searches, and a cancel of an older one leaves it alone', async () => {
        const { source } = memory_source(Array.from({ length: 3_000 }, () => [text_cell('a')]));
        const { core, messages, ask } = panel(source);
        await Promise.all([
            ask({}, 'first'),
            ask({ query: 'a' }, 'second'),
            core.handle_message({ type: 'cancelFindCells', requestId: 'first' }),
        ]);
        expect(messages.map((message) => 'requestId' in message && message.requestId)).toContain('second');
        await ask({}, 'stale', core.generation - 1);
        expect(messages.some((message) => 'requestId' in message && message.requestId === 'stale')).toBe(false);
    });

    it('says the file changed and asks for a reload, whether told before or by a read', async () => {
        const { source, read_rows } = memory_source([[text_cell('needle')]]);
        read_rows.mockImplementation(() => { throw new SourceFileChangedError('Parquet'); });
        const read = panel(source);
        await read.ask();
        expect(read.messages).toEqual([expect.objectContaining({ type: 'findCells', answer: 'unavailable' })]);
        expect(read.on_source_changed).toHaveBeenCalledTimes(1);
        const known = panel(memory_source([[text_cell('needle')]], {}, { file_changed: () => true }).source);
        await known.ask();
        expect(known.messages).toEqual([expect.objectContaining({ type: 'findCells', answer: 'unavailable' })]);
    });

    it('answers a malformed request as stopped, so the window does not wait on it', async () => {
        const { messages, ask } = panel(csv('a'));
        await ask({ columns: [9] });
        expect(messages).toEqual([expect.objectContaining({ type: 'findCells', answer: 'stopped' })]);
    });
});
