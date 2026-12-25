// What a stored cell is equal by, for cells not compared as plain numbers.
import { Buffer } from 'node:buffer';
import type { StoredColumn } from '../data-source/interface';

/** One object for each missing value's code, equal only to itself. */
const MISSING_CELLS = Array.from({ length: 28 }, (_, code) => ({ code }));
type MissingCell = (typeof MISSING_CELLS)[number];

/**
 * A cell of a column that is not a column of numbers on both sides: its text
 * (empty for a cell that is not there), its number, which is equal to the
 * text that spells it, its bytes, a missing value, or null.
 */
export type CellValue = string | number | bigint | Uint8Array | MissingCell | null;

export function cell_value(column: StoredColumn, index: number): CellValue {
    if (column.kind === 'text') {
        if (column.nulls !== undefined && column.nulls[index] !== 0) return null;
        return column.values[column.codes === undefined ? index : column.codes[index]];
    }
    return column.missing[index] !== 0 ? MISSING_CELLS[column.missing[index]] : column.values[index];
}

/** Copies a text's code units to bytes, far faster than they can be read one at a time. */
export class TextBytes {
    private room = Buffer.allocUnsafe(4096);

    /** Two bytes a unit, there until the next call. */
    of(text: string): Buffer {
        if (this.room.length < text.length * 2) {
            this.room = Buffer.allocUnsafe(Math.max(text.length * 2, this.room.length * 2));
        }
        return this.room.subarray(0, this.room.write(text, 0, 'utf16le'));
    }
}

export function same_value(left: CellValue, right: CellValue): boolean {
    if (left === right) return true;
    if (typeof left === 'string' && typeof right === 'string') return false;
    if (left === null || right === null) return false;
    if (typeof left === 'object' || typeof right === 'object') {
        return left instanceof Uint8Array && right instanceof Uint8Array
            && Buffer.compare(left, right) === 0;
    }
    return String(left) === String(right);
}
