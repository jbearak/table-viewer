import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
    DataSource, RawCell, RawColumnWindow, RowWindow, WorkbookMeta,
} from '../data-source/interface';
import { ColumnAnalysisLruCache } from '../column-analysis-cache';
import { compute_column_histogram } from '../histograms';
import {
    compute_transform,
    type TransformCellOverrides,
    type TransformSortInstrumentation,
} from '../table-transform';
import type { FilterEntry, SheetTransformState, SortDirection } from '../types';
import { cancellation_checkpoint } from '../work-slices';

const text = (raw: string): RawCell => ({ raw, rawType: 'string' });

class Source implements DataSource {
    /** First row and column of each read, in order. */
    readonly reads: [row: number, column: number][] = [];
    on_read?: () => void;
    header_row: number | undefined;

    constructor(private readonly columns: readonly (readonly (RawCell | null)[])[]) {}

    private get offset(): number { return this.header_row === undefined ? 0 : 1; }

    meta(): WorkbookMeta {
        const rows = this.columns[0].length;
        return {
            hasFormatting: false,
            sheets: [{
                name: 'Sheet1', rowCount: rows - this.offset, sourceRowCount: rows,
                columnCount: this.columns.length, merges: [], hasFormatting: false,
            }],
        };
    }

    row_projection_signature(): string { return `header:${this.header_row}`; }

    source_row_indices(_sheet: number, rows: ArrayLike<number>): Uint32Array {
        return Uint32Array.from(rows, (row) => row >= (this.header_row ?? Infinity) ? row + 1 : row);
    }

    read_raw_columns(
        _sheet: number, start: number, count: number, columns: readonly number[],
    ): RawColumnWindow {
        this.reads.push([start, columns[0]]);
        this.on_read?.();
        const end = Math.min(start + count, this.meta().sheets[0].rowCount);
        const rows = this.source_row_indices(0, Array.from({ length: end - start }, (_, at) => start + at));
        return {
            startRow: start,
            rows: Array.from(rows, (row) => columns.map((column) => this.columns[column][row])),
        };
    }

    read_rows(): RowWindow { throw new Error('unused'); }
    close(): void {}

    /** The columns scanned from their first row since the last call. */
    take_scans(): number[] {
        return this.reads.splice(0).filter(([row]) => row === 0).map(([, column]) => column);
    }
}

const sorted_by = (colIndex: number, direction: SortDirection = 'asc'): SheetTransformState => (
    { sort: [{ colIndex, direction }], filters: [] }
);
const filter = (
    colIndex: number, operator: FilterEntry['operator'], value?: string, more?: Partial<FilterEntry>,
): FilterEntry => ({
    id: `${operator}-${colIndex}`, colIndex, operator, value, caseSensitive: false, enabled: true, ...more,
});

const caches: ColumnAnalysisLruCache[] = [];
function cache_of(...budgets: ConstructorParameters<typeof ColumnAnalysisLruCache>): ColumnAnalysisLruCache {
    const cache = new ColumnAnalysisLruCache(...budgets);
    caches.push(cache);
    return cache;
}

afterEach(() => {
    for (const cache of caches.splice(0)) cache.clear();
    vi.restoreAllMocks();
});

async function order_of(
    source: Source,
    state: SheetTransformState,
    cache?: ColumnAnalysisLruCache,
    overrides?: TransformCellOverrides,
    instrumentation?: TransformSortInstrumentation,
): Promise<number[]> {
    const { indices } = await compute_transform(
        source, 0, state, undefined, instrumentation, cache, undefined, overrides,
    );
    return [...indices ?? []];
}

describe('sorts and filters over a kept column', () => {
    const ROWS = 2_000;
    const table = () => new Source([
        Array.from({ length: ROWS }, (_, row) => text(`Name ${(row * 617) % ROWS}`)),
        Array.from({ length: ROWS }, (_, row) => text(String((row * 7) % 50))),
    ]);
    /** Less than the 72 bytes a row the old column cache charged at the least. */
    const BYTES = ROWS * 60;

    it('reads and compares a column once, whatever is then done with it', async () => {
        const source = table();
        const cache = cache_of(BYTES);
        const counts: TransformSortInstrumentation = { numericSortKeyBuilds: 0, numericSortComparisons: 0 };
        const key = (colIndex: number, direction: SortDirection = 'asc') => ({ colIndex, direction });
        await order_of(source, sorted_by(0), cache, undefined, counts);
        await order_of(source, sorted_by(1), cache, undefined, counts);
        expect(source.take_scans()).toEqual([0, 1]);
        const ranked = counts.rankedValues;
        const compared = counts.numericSortComparisons;
        expect(ranked).toBe(ROWS + 50);

        const steps: SheetTransformState[] = [
            sorted_by(0, 'desc'),
            sorted_by(0),
            { sort: [key(0), key(1, 'desc')], filters: [] },
            { sort: [key(1), key(0)], filters: [filter(1, 'greaterThan', '10')] },
            { sort: [key(1), key(0)], filters: [filter(1, 'greaterThan', '30')] },
            { sort: [key(1), key(0)], filters: [filter(1, 'isOneOf', undefined, { excludedValues: ['31', '32'] })] },
            { sort: [key(0)], filters: [filter(0, 'contains', '12')], hiddenRows: [3] },
        ];
        for (const state of steps) {
            const kept = await order_of(source, state, cache, undefined, counts);
            expect(source.take_scans()).toEqual([]);
            expect(kept).toEqual(await order_of(source, state));
            source.take_scans();
        }
        expect(counts.rankedValues).toBe(ranked);
        expect(counts.numericSortComparisons).toBe(compared);
    });

    it('sorts beside an unsaved cell without reading the column again', async () => {
        const source = table();
        const cache = cache_of(BYTES);
        const saved = await order_of(source, sorted_by(1), cache);
        source.take_scans();
        const counts: TransformSortInstrumentation = { numericSortKeyBuilds: 0, numericSortComparisons: 0 };

        const unsaved = await order_of(
            source, sorted_by(1), cache, new Map([[1, new Map([[7, text('-1')]])]]), counts,
        );
        expect(unsaved[0]).toBe(7);
        expect(counts.rankedValues).toBe(1);

        // A cell that makes the column text sorts it as text, then keeps that too.
        const as_text = new Map([[1, new Map([[7, text('n/a')]])]]);
        const first = await order_of(source, sorted_by(1), cache, as_text, counts);
        expect(first.at(-1)).toBe(7);
        expect(counts.rankedValues).toBe(1 + 50 + 1);
        expect(await order_of(source, sorted_by(1), cache, as_text, counts)).toEqual(first);
        expect(counts.rankedValues).toBe(1 + 50 + 1 + 1);

        expect(await order_of(source, sorted_by(1), cache)).toEqual(saved);
        expect(source.take_scans()).toEqual([]);
    });

    it('sorts as numbers once unsaved numbers replace every text the column holds', async () => {
        const source = new Source([['3', 'n/a', '1', 'TRUE', '2'].map(text)]);
        const cache = cache_of();
        const numbers = new Map([[0, new Map([[1, text('10')], [3, text('0')]])]]);
        for (const kept of [undefined, cache]) {
            expect(await order_of(source, sorted_by(0), kept, numbers)).toEqual([3, 2, 4, 0, 1]);
            expect(await order_of(source, sorted_by(0, 'desc'), kept, numbers)).toEqual([1, 0, 4, 2, 3]);
        }
        // Undone, the column is text again; done again, it is numbers.
        expect(await order_of(source, sorted_by(0), cache)).toEqual(await order_of(source, sorted_by(0)));
        expect(await order_of(source, sorted_by(0), cache, numbers)).toEqual([3, 2, 4, 0, 1]);
    });

    it('ranks only the values a filter lets through, and adds the rest later', async () => {
        const source = table();
        const cache = cache_of(BYTES);
        const counts: TransformSortInstrumentation = { numericSortKeyBuilds: 0, numericSortComparisons: 0 };
        const few: SheetTransformState = { ...sorted_by(0), filters: [filter(1, 'equals', '3')] };

        expect(await order_of(source, few, cache, undefined, counts)).toEqual(await order_of(source, few));
        expect(counts.rankedValues).toBe(ROWS / 50);
        expect(await order_of(source, sorted_by(0), cache, undefined, counts))
            .toEqual(await order_of(source, sorted_by(0)));
        expect(counts.rankedValues).toBe(ROWS);
    });

    it('shares its read with the filter popover', async () => {
        const source = table();
        const cache = cache_of(BYTES);
        const histogram = await compute_column_histogram(source, 0, 1, () => false, cache);
        expect(histogram.distinctValues).toHaveLength(50);
        expect(histogram.bins.reduce((total, { count }) => total + count, 0)).toBe(ROWS);
        source.take_scans();

        await order_of(source, { ...sorted_by(1), filters: [filter(1, 'greaterThan', '10')] }, cache);
        expect(await compute_column_histogram(source, 0, 1, () => false, cache)).toEqual(histogram);
        expect(source.take_scans()).toEqual([]);
    });

    it('reads a column again once a header choice moves its rows', async () => {
        const source = new Source([['b', 'c', 'a'].map(text)]);
        const cache = cache_of();
        expect(await order_of(source, sorted_by(0), cache)).toEqual([2, 0, 1]);
        source.take_scans();

        source.header_row = 0;
        expect(await order_of(source, sorted_by(0), cache)).toEqual([1, 0]);
        // A row further down has the same number of rows after it.
        source.header_row = 2;
        expect(await order_of(source, sorted_by(0), cache)).toEqual([0, 1]);
        expect(source.take_scans()).toEqual([0, 0]);
    });

    it('never reuses a scan or a ranking that was cancelled', async () => {
        const expected = await order_of(table(), sorted_by(0));
        const source = table();
        const cache = cache_of();
        const cancel = (is_cancelled: () => boolean, counts?: TransformSortInstrumentation) => expect(
            compute_transform(source, 0, sorted_by(0), is_cancelled, counts, cache),
        ).rejects.toMatchObject({ name: 'AbortError' });

        await cancel(() => source.reads.length >= 3);
        expect(source.reads).toHaveLength(3);
        expect(cache.get(0, 0)).toBeUndefined();
        source.take_scans();

        // Three buffers: the rows, and the two that sort the values.
        const counts: TransformSortInstrumentation = { numericSortKeyBuilds: 0, numericSortComparisons: 0 };
        await cancel(() => (counts.indexBufferAllocations ?? 0) >= 3, counts);
        expect(cache.get(0, 0)?.ranks).toEqual({});

        // Cancelled as the last value is ranked: too late to stop, not to keep.
        counts.rankedValues = 0;
        await cancel(() => (counts.rankedValues ?? 0) > 0, counts);
        expect(cache.get(0, 0)?.ranks).toEqual({});

        expect(await order_of(source, sorted_by(0), cache)).toEqual(expected);
        // Only the finished scan served the last sort.
        expect(source.take_scans()).toEqual([0]);
    });
});

describe('the budget for kept columns', () => {
    /** More values than a checklist lists, so a column holds no list of them. */
    const ROWS = 1_024;
    /** Each value is new and 20 characters long, so a column is mostly text. */
    const table = () => new Source(Array.from({ length: 3 }, (_, column) => (
        Array.from({ length: ROWS }, (_, row) => text(`${column}-${String((row * 37) % ROWS).padStart(18, '0')}`))
    )));
    /** Codes, ranks and value kinds; and with them, 24 bytes of text and its end. */
    const RANKED = ROWS * 9;
    const WHOLE = RANKED + ROWS * 24;
    const contains_1: SheetTransformState = { sort: [], filters: [filter(0, 'contains', '1')] };

    it('drops the text of the least recently used column first, and keeps its order', async () => {
        const source = table();
        const cache = cache_of(WHOLE + RANKED);
        await order_of(source, sorted_by(0), cache);
        await order_of(source, sorted_by(1), cache);
        expect(cache.get(0, 0)?.texts).toBeUndefined();
        expect(cache.get(0, 1)?.texts).toBeDefined();
        expect(source.take_scans()).toEqual([0, 1]);

        // Sorting it needs no text. Filtering it does, and ranks nothing again.
        await order_of(source, sorted_by(0, 'desc'), cache);
        expect(source.take_scans()).toEqual([]);
        const counts: TransformSortInstrumentation = { numericSortKeyBuilds: 0, numericSortComparisons: 0 };
        const both = { ...contains_1, ...sorted_by(0), filters: contains_1.filters };
        expect(await order_of(source, both, cache, undefined, counts))
            .toEqual(await order_of(table(), both));
        expect(source.take_scans()).toEqual([0]);
        expect(counts.rankedValues ?? 0).toBe(0);
        expect(cache.get(0, 1)?.texts).toBeUndefined();
    });

    it('keeps the ranks it has when the column is dropped while its text is read back', async () => {
        const source = table();
        const cache = cache_of(RANKED * 2);
        const few: SheetTransformState = { ...sorted_by(0), filters: [filter(0, 'contains', '7')] };
        await order_of(source, few, cache);
        await order_of(source, sorted_by(1), cache);
        expect(cache.get(0, 0)?.texts).toBeUndefined();
        const counts: TransformSortInstrumentation = { numericSortKeyBuilds: 0, numericSortComparisons: 0 };
        source.take_scans();
        source.on_read = () => cache.clear();
        const order = await order_of(source, sorted_by(0), cache, undefined, counts);
        source.on_read = undefined;
        expect(source.take_scans()).toEqual([0]);
        expect(counts.rankedValues).toBeLessThan(ROWS);
        expect(order).toEqual(await order_of(source, sorted_by(0)));
    });

    it('drops whole columns once no text is left to drop', async () => {
        const source = table();
        const cache = cache_of(RANKED * 2);
        for (const column of [0, 1, 0, 2]) await order_of(source, sorted_by(column), cache);
        expect(source.take_scans()).toEqual([0, 1, 2]);
        expect([0, 1, 2].map((column) => cache.get(0, column) !== undefined)).toEqual([true, false, true]);
        await order_of(source, sorted_by(0, 'desc'), cache);
        expect(source.take_scans()).toEqual([]);
    });

    it('keeps a column without its order when only that is over the budget', async () => {
        const source = table();
        const cache = cache_of(RANKED - 1);
        const expected = await order_of(source, sorted_by(0));
        expect(await order_of(source, sorted_by(0), cache)).toEqual(expected);
        expect(cache.get(0, 0)?.ranks).toEqual({});
        expect(await order_of(source, sorted_by(0), cache)).toEqual(expected);
    });

    it('drops no other column for one that is over the budget by itself', async () => {
        const source = new Source([
            Array.from({ length: ROWS }, (_, row) => text(`Group ${row % 4}`)),
            Array.from({ length: ROWS }, (_, row) => text(`Name ${(row * 37) % ROWS}`)),
        ]);
        // Room for a row's code, but not for a kind and a place for each row too.
        const cache = cache_of(ROWS * 4.5);
        await order_of(source, sorted_by(0), cache);
        expect(await order_of(source, sorted_by(1), cache)).toEqual(await order_of(source, sorted_by(1)));
        expect(cache.get(0, 1)).toBeUndefined();
        expect(cache.get(0, 0)?.ranks.text?.count).toBe(4);
    });

    it('drops no other column for one whose order is over the budget', async () => {
        const source = new Source([
            Array.from({ length: ROWS }, (_, row) => text(`Group ${row % 4}`)),
            Array.from({ length: ROWS }, (_, row) => text(`Name ${(row * 37) % ROWS}`)),
        ]);
        // Room for the codes and kinds of the second column, but not for its order.
        const cache = cache_of(RANKED - 1);
        await order_of(source, sorted_by(0), cache);
        expect(await order_of(source, sorted_by(1), cache)).toEqual(await order_of(source, sorted_by(1)));
        expect(cache.get(0, 1)).toBeUndefined();
        source.take_scans();
        await order_of(source, sorted_by(0, 'desc'), cache);
        expect(source.take_scans()).toEqual([]);
    });

    it('keeps the text it has when that of another column is over the budget', async () => {
        // Column 0 fits whole, and beside the codes and order of column 1, but never the text of that one.
        const source = new Source([
            Array.from({ length: ROWS }, (_, row) => text(`Name ${(row * 37) % ROWS}`)),
            Array.from({ length: ROWS }, (_, row) => text(`${'x'.repeat(60)}${row}`)),
        ]);
        const cache = cache_of(RANKED * 2 + ROWS * 14);
        const contains = (...columns: number[]): SheetTransformState => ({
            sort: [], filters: columns.map((column) => filter(column, 'contains', '1')),
        });
        await order_of(source, contains(0), cache);
        await order_of(source, contains(0, 1), cache);
        expect(cache.get(0, 1)).toBeDefined();
        expect(cache.get(0, 1)?.texts).toBeUndefined();
        source.take_scans();
        await order_of(source, contains(0), cache);
        expect(source.take_scans()).toEqual([]);
    });

    it('holds every open viewer to one total, and takes from the one used longest ago', async () => {
        const source = table();
        const viewers = [0, 1, 2].map(() => cache_of(undefined, RANKED * 2));
        for (const viewer of viewers) await order_of(source, sorted_by(0), viewer);
        expect(viewers.map((viewer) => viewer.get(0, 0) !== undefined)).toEqual([false, true, true]);

        // A viewer that closes gives its share back.
        viewers[1].clear();
        await order_of(source, sorted_by(1), viewers[0]);
        expect(viewers.map((viewer) => viewer.get(0, 0) !== undefined)).toEqual([false, false, true]);
        expect(viewers[0].get(0, 1)).toBeDefined();
    });
});

it('orders rows the same from kept columns as from the source, whatever was dropped between', async () => {
    let seed = 1;
    const random = (below: number) => {
        seed = Math.imul(seed ^ (seed >>> 15), seed | 1) + 0x6D2B79F5 | 0;
        return (seed >>> 8) % below;
    };
    const pick = <Value>(values: readonly Value[]): Value => values[random(values.length)];
    const numbers = [
        '0', '-0', '1', '1.0', '1e0', '10', '01', '.5', '9007199254740992', '9007199254740993',
        '9007199254740992.0', '0.1', '0.10000000000000000555', '1e-320', '-3',
    ];
    const words = ['a', 'A', 'á', 'file2', 'file10', 'ß', 'ss', ' ', '日本', '\ud800', '1', '2020-01-02'];
    const cells: (() => RawCell | null)[] = [
        () => random(8) === 0 ? null : { raw: pick(numbers), rawType: 'number' },
        () => ({ raw: pick([...numbers, '.', '.a', '.z']), rawType: 'number' }),
        () => text(pick([...words, ...numbers])),
        () => ({ raw: pick(['2020-01-02', '1999-12-31']), rawType: 'date' }),
        () => ({ raw: pick(['1', '0']), rawType: pick(['number', 'string', 'boolean'] as const) }),
        () => text(`k${random(1e6)}`),
    ];
    for (let round = 0; round < 12; round++) {
        const rows = pick([2, 40, 700]);
        const source = new Source(cells.map((make) => Array.from({ length: rows }, make)));
        const cache = cache_of(pick([undefined, rows * 30, rows * 11]));
        for (let step = 0; step < 12; step++) {
            const state: SheetTransformState = {
                sort: Array.from({ length: random(4) }, () => (
                    { colIndex: random(cells.length), direction: pick(['asc', 'desc'] as const) }
                )),
                filters: Array.from({ length: random(3) }, (_, id) => {
                    const operator = pick(['contains', 'greaterThan', 'lessThanOrEqual', 'isEmpty', 'isOneOf'] as const);
                    return filter(random(cells.length), operator, pick(numbers), {
                        id: String(id),
                        ...(operator === 'isOneOf' ? { excludedValues: [pick(words), pick(numbers), null] } : {}),
                    });
                }),
                hiddenRows: random(3) === 0 ? [random(rows)] : [],
            };
            const edited = random(cells.length);
            const overrides = random(3) === 0
                ? new Map([[edited, new Map([[random(rows), text(pick([...words, ...numbers]))]])]])
                : undefined;
            expect(await order_of(source, state, cache, overrides), JSON.stringify(state))
                .toEqual(await order_of(source, state, undefined, overrides));
        }
    }
});

it('gives each of two long operations an event-loop turn of its own', async () => {
    // Every look at the clock finds the slice spent, so every checkpoint yields.
    let clock = performance.now();
    vi.spyOn(performance, 'now').mockImplementation(() => clock += 1_000);
    let turn = 0;
    let running = true;
    const count_turns = () => {
        turn += 1;
        if (running) setImmediate(count_turns);
    };
    setImmediate(count_turns);
    const run = async () => {
        const resumed_in: number[] = [];
        for (let step = 0; step < 10; step++) {
            await cancellation_checkpoint(() => false);
            resumed_in.push(turn);
        }
        return resumed_in;
    };
    const [first, second] = await Promise.all([run(), run()]);
    running = false;
    expect(first.filter((resumed) => second.includes(resumed))).toEqual([]);
});
