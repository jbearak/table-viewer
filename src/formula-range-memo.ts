// What one calculation has learned about the cells its ranges read, so a
// column of running totals, or of shares of a total, reads each cell once
// instead of once per row. Nothing here changes a result: a cell is kept only
// when evaluating it again would give the same answer, and numbers are added in
// the order a fresh read adds them, so they round the same.

const BLOCK_ROWS = 1_024;
/** A kept cell takes 9 bytes, so this many blocks hold 2 million cells in 19 MB. */
const MAX_BLOCKS = 2_048;
/** Remembered range starts, and totals per start: a few hundred kilobytes. */
const MAX_STARTS = 1_024;
const MAX_TOTALS_PER_START = 4;

// What a kept cell adds to a range. Higher codes name the reason it stops one.
const NOT_KEPT = 0;
const NO_NUMBER = 1;
const NUMBER = 2;
const FIRST_STOP = 3;
const MAX_CODE = 255;

interface Block {
    readonly codes: Uint8Array;
    readonly numbers: Float64Array;
}

export interface RangeColumns {
    readonly sheetIndex: number;
    readonly firstColumn: number;
    readonly lastColumn: number;
}

export interface RangeTotal {
    total: number;
    count: number;
}

/** The total of a whole range, for a longer range with the same start to go on from. */
export interface FinishedRange extends Readonly<RangeTotal> {
    readonly lastRow: number;
    /** Where the last read of the range began; a longer range is charged for that read again. */
    readonly lastRead: number;
}

export class FormulaRangeMemo<Stop extends string> {
    private readonly blocks = new Map<number, Block>();
    private readonly stops: Stop[] = [];
    private readonly starts = new Map<string, FinishedRange[]>();

    /** Keep what one cell adds to a range: a number, nothing, or the reason it stops there. */
    keep(sheet_index: number, row: number, column: number, value: number | Stop | undefined): void {
        let code = value === undefined ? NO_NUMBER : NUMBER;
        if (typeof value === 'string') {
            const known = this.stops.indexOf(value);
            code = FIRST_STOP + (known < 0 ? this.stops.push(value) - 1 : known);
            if (code > MAX_CODE) return;
        }
        const key = block_key(sheet_index, column, row);
        let block = this.blocks.get(key);
        if (block === undefined) {
            // Starting over costs one more read of each cell still in use, and
            // needs no record of which blocks those are.
            if (this.blocks.size >= MAX_BLOCKS) this.blocks.clear();
            block = { codes: new Uint8Array(BLOCK_ROWS), numbers: new Float64Array(BLOCK_ROWS) };
            this.blocks.set(key, block);
        }
        const slot = row % BLOCK_ROWS;
        block.codes[slot] = code;
        if (typeof value === 'number') block.numbers[slot] = value;
    }

    /**
     * Add the kept cells of rows `row` to `row_end`, row by row, until one
     * stops the range or a row isn't kept. Returns the reason, or the row
     * reached: everything before it is added, and nothing in it.
     */
    add(range: RangeColumns, row: number, row_end: number, into: RangeTotal): number | Stop {
        let { total, count } = into;
        let code = NO_NUMBER;
        while (row < row_end && (code === NO_NUMBER || code === NUMBER)) {
            const blocks = this.blocks_at(range, row);
            if (blocks === undefined) break;
            let slot = row % BLOCK_ROWS;
            const base = row - slot;
            const slot_end = Math.min(row_end - base, BLOCK_ROWS);
            if (blocks.length === 1) {
                // Nearly every range is one column, and a column of ranges that
                // each start lower than the last adds up most of it every time.
                const { codes, numbers } = blocks[0];
                for (; slot < slot_end; slot += 1) {
                    code = codes[slot];
                    if (code === NUMBER) {
                        total += numbers[slot];
                        count += 1;
                    } else if (code !== NO_NUMBER) break;
                }
            } else {
                for (; slot < slot_end; slot += 1) {
                    const row_total = total;
                    const row_count = count;
                    for (const { codes, numbers } of blocks) {
                        code = codes[slot];
                        if (code === NUMBER) {
                            total += numbers[slot];
                            count += 1;
                        } else if (code !== NO_NUMBER) break;
                    }
                    if (code === NUMBER || code === NO_NUMBER) continue;
                    if (code === NOT_KEPT) {
                        total = row_total;
                        count = row_count;
                    }
                    break;
                }
            }
            row = base + slot;
        }
        into.total = total;
        into.count = count;
        return code >= FIRST_STOP ? this.stops[code - FIRST_STOP] : row;
    }

    /** The first row from `row` that `add` could go on with, or `row_end`. */
    next_kept_row(range: RangeColumns, row: number, row_end: number): number {
        while (row < row_end) {
            const base = row - row % BLOCK_ROWS;
            const blocks = this.blocks_at(range, row);
            if (blocks !== undefined) {
                for (; row < Math.min(row_end, base + BLOCK_ROWS); row += 1) {
                    if (is_kept(blocks, row - base)) return row;
                }
            }
            row = base + BLOCK_ROWS;
        }
        return row_end;
    }

    /** The longest finished range from this start that ends by `last_row`. */
    longest_finished(start: string, last_row: number): FinishedRange | undefined {
        let longest: FinishedRange | undefined;
        for (const finished of this.starts.get(start) ?? []) {
            if (finished.lastRow <= last_row && finished.lastRow > (longest?.lastRow ?? -1)) longest = finished;
        }
        return longest;
    }

    /**
     * Remember a finished range. It takes the place of the one it went on
     * from, so a running total and the grand total of the same column, asked
     * for in turn, each keep their own.
     */
    finish(start: string, from: FinishedRange | undefined, finished: FinishedRange): void {
        const totals = this.starts.get(start) ?? [];
        const replaced = from === undefined ? -1 : totals.indexOf(from);
        if (replaced >= 0) totals.splice(replaced, 1);
        else if (totals.length >= MAX_TOTALS_PER_START) totals.shift();
        totals.push(finished);
        // The start used longest ago is first.
        this.starts.delete(start);
        if (this.starts.size >= MAX_STARTS) this.starts.delete(this.starts.keys().next().value!);
        this.starts.set(start, totals);
    }

    private blocks_at(range: RangeColumns, row: number): Block[] | undefined {
        const blocks: Block[] = [];
        for (let column = range.firstColumn; column <= range.lastColumn; column += 1) {
            const block = this.blocks.get(block_key(range.sheetIndex, column, row));
            if (block === undefined) return undefined;
            blocks.push(block);
        }
        return blocks;
    }
}

function block_key(sheet_index: number, column: number, row: number): number {
    // Room for more columns and rows than Excel has, and 65,536 sheets.
    return (sheet_index * 65_536 + column) * 2 ** 21 + Math.floor(row / BLOCK_ROWS);
}

/** Whether every cell of a row is kept, up to one that stops the range. */
function is_kept(blocks: readonly Block[], slot: number): boolean {
    for (const { codes } of blocks) {
        if (codes[slot] === NOT_KEPT) return false;
        if (codes[slot] >= FIRST_STOP) return true;
    }
    return true;
}
