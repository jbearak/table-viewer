// Spells the cells of table rows as records of one size, so that a row can be
// digested whole though its columns arrive one at a time and in any order.
import { hash } from 'node:crypto';
import type { StoredColumn } from '../data-source/interface';
import { TextBytes, cell_value } from './stored-cells';
import type { RowsInPart } from './stored-rows';

/** `number`: a column of numbers on both sides. `cell`: any other. */
export type RecordColumn = 'number' | 'cell';

const NUMBER_BYTES = 8;
/** What the cell is, then its text or a digest of it. A cell that is not there is all zeros. */
const CELL_BYTES = 32;
const TEXT = 1;
const TEXT_DIGEST = 2;
const BYTES_DIGEST = 3;
const MISSING = 4;
const NULL = 5;
/** Bytes digested between yields. */
const BYTES_PER_YIELD = 1024 * 1024;

const sha256 = (data: Uint8Array): string => hash('sha256', data, 'binary');

/** Two cells are spelled alike exactly when they are equal, or two texts share a SHA-256 digest. */
export class RowRecords {
    /** Rows there is room for. */
    readonly rows: number;
    private readonly offsets: readonly number[];
    private readonly row_bytes: number;
    private readonly bytes: Uint8Array;
    private readonly words: Int32Array;
    private readonly numbers: Float64Array;
    private readonly text_bytes = new TextBytes();

    constructor(private readonly columns: readonly RecordColumn[], room: number, most_rows: number) {
        let row_bytes = 0;
        this.offsets = columns.map((column) => {
            const offset = row_bytes;
            row_bytes += column === 'number' ? NUMBER_BYTES : CELL_BYTES;
            return offset;
        });
        this.row_bytes = row_bytes;
        this.rows = Math.min(most_rows, Math.floor(room / Math.max(1, row_bytes)));
        this.bytes = new Uint8Array(this.rows * row_bytes);
        this.words = new Int32Array(this.bytes.buffer);
        this.numbers = new Float64Array(this.bytes.buffer);
    }

    clear(rows: number): void {
        this.bytes.fill(0, 0, rows * this.row_bytes);
    }

    /** Spells a part's cells of the rows asked for, of which `sorted[first]` is row 0. */
    *add({ part, sorted, from, to, shift }: RowsInPart, first: number): Generator<void, void> {
        const offset = this.offsets[part.column] - first * this.row_bytes;
        if (this.columns[part.column] === 'number') {
            for (let i = from; i < to; i++) {
                this.add_number(offset + i * this.row_bytes, part.values as NumberColumn, sorted[i] + shift);
            }
            return;
        }
        // A long text that many rows share is digested once.
        const digests = new Map<string, string>();
        let work = 0;
        for (let i = from; i < to; i++) {
            work += this.add_cell(offset + i * this.row_bytes, part.values, sorted[i] + shift, digests);
            if (work >= BYTES_PER_YIELD) {
                work = 0;
                yield;
            }
        }
    }

    /** The SHA-256 digest of a row, a character a byte. */
    digest(row: number): string {
        return sha256(this.bytes.subarray(row * this.row_bytes, (row + 1) * this.row_bytes));
    }

    private add_number(at: number, { values, missing }: NumberColumn, index: number): void {
        const value = values[index];
        if (missing[index] !== 0 || value !== value) {
            // One NaN for every missing value, and one for all the others.
            this.words[at / 4] = missing[index];
            this.words[at / 4 + 1] = 0x7ff80000;
        } else {
            // 0 and -0 read the same.
            this.numbers[at / 8] = value + 0;
        }
    }

    /** The bytes it digested to spell the cell. */
    private add_cell(
        at: number, values: StoredColumn, index: number, digests: Map<string, string>,
    ): number {
        const cell = cell_value(values, index);
        if (cell === '') return 0;
        if (cell === null) this.bytes[at] = NULL;
        else if (cell instanceof Uint8Array) {
            this.add_digest(at, BYTES_DIGEST, sha256(cell));
            return cell.length;
        } else if (typeof cell === 'object') {
            this.bytes[at] = MISSING;
            this.bytes[at + 1] = cell.code;
        } else {
            const text = String(cell);
            if (this.add_short_text(at, text)) return 0;
            const known = digests.get(text);
            const digest = known ?? sha256(this.text_bytes.of(text));
            this.add_digest(at, TEXT_DIGEST, digest);
            if (known !== undefined) return 0;
            digests.set(text, digest);
            return text.length * 2;
        }
        return 0;
    }

    /** Text of one byte a character that fits, spelled out; false for any other. */
    private add_short_text(at: number, text: string): boolean {
        if (text.length > CELL_BYTES - 2) return false;
        for (let i = 0; i < text.length; i++) {
            const unit = text.charCodeAt(i);
            if (unit > 0xff) return false;
            this.bytes[at + 2 + i] = unit;
        }
        this.bytes[at] = TEXT;
        this.bytes[at + 1] = text.length;
        return true;
    }

    private add_digest(at: number, kind: number, digest: string): void {
        this.bytes[at] = kind;
        for (let i = 1; i < CELL_BYTES; i++) this.bytes[at + i] = digest.charCodeAt(i);
    }
}

type NumberColumn = Extract<StoredColumn, { kind: 'number' }>;
