import CFB from 'cfb';

/**
 * Hand-written BIFF8 records and a one-stream compound file around them, for
 * tests that need an .xls shape the fixtures do not have (dense sheets,
 * duplicate cell records, cells past the DIMENSION).
 */
export function biff_record(type: number, data: Buffer): Buffer {
    const header = Buffer.alloc(4);
    header.writeUInt16LE(type, 0);
    header.writeUInt16LE(data.length, 2);
    return Buffer.concat([header, data]);
}

function bof(kind: number): Buffer {
    const data = Buffer.alloc(16);
    data.writeUInt16LE(0x0600, 0);
    data.writeUInt16LE(kind, 2);
    return biff_record(0x0809, data);
}

const EOF = biff_record(0x000A, Buffer.alloc(0));

function cell_head(size: number, row: number, col: number, xf: number): Buffer {
    const data = Buffer.alloc(size);
    data.writeUInt16LE(row, 0);
    data.writeUInt16LE(col, 2);
    data.writeUInt16LE(xf, 4);
    return data;
}

export function dimension(rows: number, cols: number): Buffer {
    const data = Buffer.alloc(14);
    data.writeUInt32LE(rows, 4);
    data.writeUInt16LE(cols, 10);
    return biff_record(0x0200, data);
}

export function number_cell(row: number, col: number, value: number, xf = 0): Buffer {
    const data = cell_head(14, row, col, xf);
    data.writeDoubleLE(value, 6);
    return biff_record(0x0203, data);
}

export function rk_cell(row: number, col: number, integer: number, xf = 0): Buffer {
    const data = cell_head(10, row, col, xf);
    data.writeInt32LE((integer << 2) | 2, 6);
    return biff_record(0x027E, data);
}

/** One MULRK record: integers in consecutive columns from `first_col`. */
export function mulrk_cells(row: number, first_col: number, integers: readonly number[], xf = 0): Buffer {
    const data = Buffer.alloc(4 + 6 * integers.length + 2);
    data.writeUInt16LE(row, 0);
    data.writeUInt16LE(first_col, 2);
    integers.forEach((integer, index) => {
        data.writeUInt16LE(xf, 4 + 6 * index);
        data.writeInt32LE((integer << 2) | 2, 6 + 6 * index);
    });
    data.writeUInt16LE(first_col + integers.length - 1, 4 + 6 * integers.length);
    return biff_record(0x00BD, data);
}

export function shared_string_cell(row: number, col: number, index: number, xf = 0): Buffer {
    const data = cell_head(10, row, col, xf);
    data.writeUInt32LE(index, 6);
    return biff_record(0x00FD, data);
}

export function label_cell(row: number, col: number, text: string, xf = 0): Buffer {
    const data = cell_head(9 + text.length, row, col, xf);
    data.writeUInt16LE(text.length, 6);
    data.write(text, 9, 'latin1');
    return biff_record(0x0204, data);
}

export function boolerr_cell(row: number, col: number, value: number, is_error: boolean, xf = 0): Buffer {
    const data = cell_head(8, row, col, xf);
    data[6] = value;
    data[7] = is_error ? 1 : 0;
    return biff_record(0x0205, data);
}

export function blank_cell(row: number, col: number, xf = 0): Buffer {
    return biff_record(0x0201, cell_head(6, row, col, xf));
}

/** A FORMULA record with a cached result; a 'string' result needs a following {@link formula_string}. */
export function formula_cell(
    row: number,
    col: number,
    result: { number: number } | 'string' | { boolean: boolean } | { error: number } | 'empty',
    xf = 0,
): Buffer {
    const data = cell_head(26, row, col, xf);
    if (typeof result === 'object' && 'number' in result) {
        data.writeDoubleLE(result.number, 6);
    } else {
        data[6] = result === 'string' ? 0 : result === 'empty' ? 3 : 'boolean' in result ? 1 : 2;
        if (typeof result === 'object') data[8] = 'boolean' in result ? Number(result.boolean) : result.error;
        data.writeUInt16LE(0xFFFF, 12);
    }
    return biff_record(0x0006, data);
}

export function formula_string(text: string): Buffer {
    const data = Buffer.alloc(3 + text.length);
    data.writeUInt16LE(text.length, 0);
    data.write(text, 3, 'latin1');
    return biff_record(0x0207, data);
}

/** MERGECELLS from [firstRow, lastRow, firstCol, lastCol] ranges. */
export function merge_cells(ranges: readonly (readonly [number, number, number, number])[]): Buffer {
    const data = Buffer.alloc(2 + 8 * ranges.length);
    data.writeUInt16LE(ranges.length, 0);
    ranges.forEach((range, index) => range.forEach((value, at) => data.writeUInt16LE(value, 2 + 8 * index + 2 * at)));
    return biff_record(0x00E5, data);
}

export function font(bold: boolean, italic: boolean): Buffer {
    const data = Buffer.alloc(17);
    data.writeUInt16LE(200, 0);
    data.writeUInt16LE(italic ? 2 : 0, 2);
    data.writeUInt16LE(bold ? 700 : 400, 6);
    data[14] = 1;
    data.write('A', 16, 'latin1');
    return biff_record(0x0031, data);
}

export function xf(font_index: number, format_index: number): Buffer {
    const data = Buffer.alloc(20);
    data.writeUInt16LE(font_index, 0);
    data.writeUInt16LE(format_index, 2);
    return biff_record(0x00E0, data);
}

export function number_format(index: number, code: string): Buffer {
    const data = Buffer.alloc(5 + code.length);
    data.writeUInt16LE(index, 0);
    data.writeUInt16LE(code.length, 2);
    data.write(code, 5, 'latin1');
    return biff_record(0x041E, data);
}

export function shared_strings(strings: readonly string[]): Buffer {
    const parts: Buffer[] = [];
    const header = Buffer.alloc(8);
    header.writeUInt32LE(strings.length, 0);
    header.writeUInt32LE(strings.length, 4);
    parts.push(header);
    for (const text of strings) {
        const head = Buffer.alloc(3);
        head.writeUInt16LE(text.length, 0);
        parts.push(head, Buffer.from(text, 'latin1'));
    }
    return biff_record(0x00FC, Buffer.concat(parts));
}

/** An .xls holding `globals` in its workbook globals and one worksheet per entry. */
export function biff8_workbook(
    globals: readonly Buffer[],
    sheets: readonly { name: string; records: readonly Buffer[] }[],
): Buffer {
    const boundsheet = (name: string, offset: number) => {
        const data = Buffer.alloc(8 + name.length);
        data.writeUInt32LE(offset, 0);
        data[6] = name.length;
        data.write(name, 8, 'latin1');
        return biff_record(0x0085, data);
    };
    const globals_length = bof(5).length
        + sheets.reduce((sum, sheet) => sum + boundsheet(sheet.name, 0).length, 0)
        + globals.reduce((sum, record) => sum + record.length, 0)
        + EOF.length;
    let offset = globals_length;
    const entries: Buffer[] = [];
    const bodies: Buffer[] = [];
    for (const sheet of sheets) {
        entries.push(boundsheet(sheet.name, offset));
        const body = Buffer.concat([bof(0x10), ...sheet.records, EOF]);
        bodies.push(body);
        offset += body.length;
    }
    const stream = Buffer.concat([bof(5), ...entries, ...globals, EOF, ...bodies]);
    const file = CFB.utils.cfb_new();
    CFB.utils.cfb_add(file, '/Workbook', stream);
    return Buffer.from(CFB.write(file, { type: 'buffer' }) as Uint8Array);
}

/** A one-sheet .xls of `rows` MULRK records, each `cols` integers wide. */
export function dense_mulrk_workbook(rows: number, cols: number, value = (r: number, c: number) => (r + c) % 7): Buffer {
    const records: Buffer[] = [dimension(rows, cols)];
    for (let r = 0; r < rows; r++) {
        records.push(mulrk_cells(r, 0, Array.from({ length: cols }, (_unused, c) => value(r, c))));
    }
    return biff8_workbook([], [{ name: 'Sheet1', records }]);
}
