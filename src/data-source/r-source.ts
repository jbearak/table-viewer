// Read-only source for R data files: an .rds file holds one object, an .rda
// file named ones. Each data frame or matrix is a sheet.
import { MAX_WORKBOOK_CELLS, MAX_WORKBOOK_SHEETS } from '../spreadsheet-safety';
import { cancellation_checkpoint } from '../work-slices';
import { capped_column_details, list_text } from './column-details';
import type {
    ColumnDetails,
    ColumnFilterMetadata,
    ColumnWindow,
    DataSource,
    IndexedRows,
    RawCell,
    RawColumnWindow,
    RenderedCell,
    RowWindow,
    WorkbookMeta,
} from './interface';
import { temporal_text, type TemporalColumn } from './parquet-temporal';
import { decompress_r_data } from './r-decompress';
import { is_na, is_too_much_text, na_tag, NA_INTEGER, r_number_text, read_r_data, type RNumbers, type RValue } from './r-unserialize';

const MAX_R_ROWS = 2_000_000;
const MAX_R_COLUMNS = 10_000;
/** Names a warning lists before it counts the rest. */
const MAX_WARNING_NAMES = 5;
const NUMBER_BYTES = 8;
const ROW_NAMES = 'row.names';

/** Marks a missing text, which is not an empty one. The same as in a Parquet file, so that the two compare equal. */
const NULL_TEXT_KEY = 'parquet:null';
const NA_TEXT: RawCell = { raw: null, rawType: 'empty', comparisonKey: NULL_TEXT_KEY };
/** A factor's level that is itself `NA`, as `addNA()` makes: `is.na()` is false of it. */
const NA_LEVEL: RawCell = { raw: null, rawType: 'empty', comparisonKey: 'r:NA-level' };
const NA_VALUE: RawCell = { raw: null, rawType: 'empty' };
/** `is.na(NaN)` is true, so it sorts and filters as missing, but it is not equal to `NA`. */
const NAN_VALUE: RawCell = { raw: null, rawType: 'empty', comparisonKey: 'r:NaN' };

interface RColumn {
    readonly name: string;
    readonly details: ColumnDetails;
    /** Bytes one of its cells takes, about. */
    readonly cell_bytes: number;
    raw(row: number): RawCell;
    /** The text shown with Formatting on, for a cell that is not missing, when it is not the raw text. */
    format?(row: number, raw: string): string;
    /** Labels of raw values, for a column of class `haven_labelled`. */
    readonly labels?: ReadonlyMap<string, string>;
}

interface RTable {
    readonly name: string;
    readonly rows: number;
    readonly columns: readonly RColumn[];
}

// -------------------------------------------------------------- attributes

function text_attribute(value: RValue, name: string): readonly (string | null)[] {
    return texts_of(value.attributes?.get(name));
}

/** The strings of names or levels, which R may hold as numbers to be written out. */
function texts_of(value: RValue | undefined): readonly (string | null)[] {
    if (value?.type === 'character') return value.values;
    // More than any table has rows or columns names nothing that is shown.
    if (value?.type !== 'number_text' || vector_length(value) > MAX_R_ROWS) return [];
    return Array.from({ length: vector_length(value) }, (_, index) => number_text_at(value, index));
}

/** One string of a vector R left as numbers to be written out; null for `NA`. */
function number_text_at({ numbers, scipen, decimal_mark }: Extract<RValue, { type: 'number_text' }>, index: number): string | null {
    const number = number_at(numbers, index);
    if (numbers.type === 'integer' || (numbers.type === 'sequence' && numbers.of === 'integer')) {
        return number === NA_INTEGER ? null : String(number);
    }
    if (numbers.type === 'double' && is_na(numbers.values, index)) return null;
    const text = r_number_text(number, scipen);
    return decimal_mark === '.' ? text : text.replace('.', decimal_mark);
}

function classes_of(value: RValue): readonly (string | null)[] {
    return text_attribute(value, 'class');
}

function dimensions_of(value: RValue): readonly number[] {
    const dim = value.attributes?.get('dim');
    // R stores consecutive ones, as in 2:3, as a sequence.
    if (dim?.type === 'sequence') return Array.from({ length: Math.min(dim.length, 3) }, (_, index) => number_at(dim, index));
    return dim?.type === 'integer' || dim?.type === 'double' ? [...dim.values] : [];
}

type RList = Extract<RValue, { type: 'list' }>;

function is_data_frame(value: RValue): boolean {
    return value.type === 'list' && classes_of(value).includes('data.frame');
}

type RVector = Extract<RValue, { type: 'logical' | 'integer' | 'double' | 'complex' | 'character' | 'raw' | 'sequence' | 'number_text' }>;

function is_vector(value: RValue): value is RVector {
    switch (value.type) {
        case 'logical':
        case 'integer':
        case 'double':
        case 'complex':
        case 'character':
        case 'raw':
        case 'sequence':
        case 'number_text':
            return true;
        default:
            return false;
    }
}

function vector_length(value: RVector): number {
    if (value.type === 'sequence') return value.length;
    if (value.type === 'number_text') return vector_length(value.numbers);
    return value.type === 'complex' ? value.values.length / 2 : value.values.length;
}

function is_matrix(value: RValue): value is RVector {
    if (!is_vector(value)) return false;
    const dimensions = dimensions_of(value);
    return dimensions.length === 2 && dimensions.every((size) => size >= 0) && dimensions[0] * dimensions[1] === vector_length(value);
}

const VECTOR_NAMES = {
    logical: 'logical', integer: 'integer', double: 'numeric', complex: 'complex', character: 'character', raw: 'raw',
} as const;

/** What an object is, for a message that says it is not shown. */
function described(value: RValue): string {
    if (is_data_frame(value)) return 'a data frame';
    if (value.type === 'other') {
        const [name] = classes_of(value);
        return name ? `an object of class ${name}` : value.what;
    }
    if (is_vector(value)) {
        const dimensions = dimensions_of(value).length;
        if (dimensions === 2) return 'a matrix';
        if (dimensions > 2) return 'an array';
        const [name] = classes_of(value);
        if (name) return `a vector of class ${name}`;
        const kind = value.type === 'sequence' ? value.of : value.type === 'number_text' ? 'character' : value.type;
        return `${kind === 'integer' ? 'an' : 'a'} ${VECTOR_NAMES[kind]} vector`;
    }
    const [name] = classes_of(value);
    if (name) return `an object of class ${name}`;
    return value.type === 'null' ? 'NULL' : value.type === 'symbol' ? 'a symbol' : 'a list';
}

// ----------------------------------------------------------------- columns

function number_at(vector: RNumbers, row: number): number {
    return vector.type === 'sequence' ? vector.start + row * vector.step : vector.values[row];
}

/** The number at `row`, or the cell for a missing one. */
function number_or_missing(vector: RNumbers, row: number): number | RawCell {
    const value = number_at(vector, row);
    if (vector.type === 'integer') return value === NA_INTEGER ? NA_VALUE : value;
    if (!Number.isNaN(value) || vector.type !== 'double') return value;
    if (!is_na(vector.values, row)) return NAN_VALUE;
    const tag = na_tag(vector.values, row);
    // As in a .dta file, which haven reads `.a` from.
    return tag === undefined
        ? NA_VALUE
        : { raw: `.${tag}`, rawType: 'number', comparisonKey: `stata:missing:.${tag}` };
}

function number_text(value: number): string {
    return Number.isFinite(value) ? String(value) : r_number_text(value);
}

function number_raw(vector: RNumbers): (row: number) => RawCell {
    return (row) => {
        const value = number_or_missing(vector, row);
        return typeof value === 'number' ? { raw: number_text(value), rawType: 'number' } : value;
    };
}

/** How many of a second's fraction digits, by threes, the numbers use: none, `ms` or `us`. */
function second_unit(vector: RNumbers): 's' | 'ms' | 'us' {
    if (vector.type !== 'double') return 's';
    let unit: 's' | 'ms' = 's';
    for (const value of vector.values) {
        if (!Number.isFinite(value) || Number.isInteger(value)) continue;
        // Doubles hold today's times to a quarter of a microsecond.
        const fraction = Math.round((value - Math.floor(value)) * 1e6);
        if (fraction % 1000 !== 0) return 'us';
        if (fraction !== 0 && fraction !== 1_000_000) unit = 'ms';
    }
    return unit;
}

const UNITS_PER_SECOND = { s: 1, ms: 1_000, us: 1_000_000 } as const;

/** The largest time a JavaScript Date holds, in seconds either side of 1970. */
const MAX_DATE_SECONDS = 8.64e12;

function seconds_text(value: number, column: TemporalColumn & { readonly unit: 's' | 'ms' | 'us' }, raw: string): string {
    if (!(Math.abs(value) < MAX_DATE_SECONDS)) return raw;
    const whole = Math.floor(value);
    const per_second = UNITS_PER_SECOND[column.unit];
    return temporal_text(
        BigInt(whole) * BigInt(per_second) + BigInt(Math.round((value - whole) * per_second)), column,
    );
}

/** Hours, minutes and seconds, as many hours as it takes: `-00:01:00`, `25:00:00`. */
function clock_text(value: number, unit: 's' | 'ms' | 'us', raw: string): string {
    if (!(Math.abs(value) < MAX_DATE_SECONDS)) return raw;
    const digits = { s: 0, ms: 3, us: 6 }[unit];
    const per_second = UNITS_PER_SECOND[unit];
    const count = BigInt(Math.trunc(Math.abs(value))) * BigInt(per_second)
        + BigInt(Math.round((Math.abs(value) % 1) * per_second));
    const seconds = Number(count / BigInt(per_second));
    const clock = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
        .map((part) => String(part).padStart(2, '0')).join(':');
    const fraction = digits === 0 ? '' : `.${String(count % BigInt(per_second)).padStart(digits, '0')}`;
    return `${value < 0 ? '-' : ''}${clock}${fraction}`;
}

/** `labels`, as haven attaches them: values named by what they mean. */
function value_labels(value: RVector): ReadonlyMap<string, string> | undefined {
    const attribute = value.attributes?.get('labels');
    if (attribute === undefined || !is_vector(attribute)) return undefined;
    const raw = attribute.type === 'character'
        ? (row: number) => attribute.values[row]
        : attribute.type === 'number_text' ? (row: number) => number_text_at(attribute, row)
        : attribute.type === 'integer' || attribute.type === 'double' || attribute.type === 'sequence'
            ? (row: number) => number_raw(attribute)(row).raw
            : undefined;
    if (raw === undefined) return undefined;
    const labels = new Map<string, string>();
    text_attribute(attribute, 'names').forEach((label, row) => {
        const key = raw(row);
        if (key !== null && key !== undefined && label) labels.set(key, label);
    });
    return labels.size === 0 ? undefined : labels;
}

/** How the values of a vector show, for every column made of it. */
type ColumnParts = Omit<RColumn, 'name' | 'details'> & { readonly type: string };
type UnlabelledParts = Omit<ColumnParts, 'labels'>;

function text_parts(values: readonly (string | null)[]): UnlabelledParts {
    let length = 0;
    for (const value of values) length += value?.length ?? 0;
    return {
        type: 'character',
        cell_bytes: NUMBER_BYTES + 2 * length / Math.max(1, values.length),
        raw: (row) => {
            const value = values[row];
            return value === null ? NA_TEXT : { raw: value, rawType: 'string' };
        },
    };
}

function number_parts(vector: RNumbers, value: RVector): UnlabelledParts {
    const classes = classes_of(value);
    const base = { cell_bytes: NUMBER_BYTES, raw: number_raw(vector) };
    const formatted = (type: string, format: (number: number, raw: string) => string): UnlabelledParts => ({
        ...base,
        type,
        format: (row, raw) => {
            const number = number_or_missing(vector, row);
            return typeof number === 'number' && Number.isFinite(number) ? format(number, raw) : raw;
        },
    });

    if (classes.includes('factor') && vector.type !== 'double') {
        const levels = value.attributes?.get('levels');
        // Levels left as numbers are written one by one: a factor may use few of a great many.
        const level_count = levels?.type === 'character' || levels?.type === 'number_text' ? vector_length(levels) : 0;
        const longest = levels?.type === 'character'
            ? levels.values.reduce((most, level) => Math.max(most, level?.length ?? 0), 0) : NUMBER_BYTES;
        const count = `${level_count.toLocaleString('en-US')} ${level_count === 1 ? 'level' : 'levels'}`;
        return {
            type: `${classes.includes('ordered') ? 'ordered factor' : 'factor'}, ${count}`,
            cell_bytes: NUMBER_BYTES + 2 * longest,
            raw: (row) => {
                const index = number_at(vector, row) - 1;
                if (!(index >= 0 && index < level_count)) return NA_TEXT;
                const level = levels?.type === 'character' ? levels.values[index]
                    : levels?.type === 'number_text' ? number_text_at(levels, index) : null;
                return level === null ? NA_LEVEL : { raw: level, rawType: 'string' };
            },
        };
    }
    if (classes.includes('integer64') && vector.type === 'double') {
        const { buffer, byteOffset, length } = vector.values;
        const integers = new BigInt64Array(buffer, byteOffset, length);
        return {
            type: 'integer64',
            cell_bytes: NUMBER_BYTES,
            raw: (row) => {
                const integer = integers[row];
                return integer === -(2n ** 63n) ? NA_VALUE : { raw: String(integer), rawType: 'number' };
            },
        };
    }
    if (classes.includes('Date')) {
        return formatted('Date', (days, raw) => {
            const text = temporal_text(Math.floor(days), { type: 'date', unit: 'day' });
            return text === String(Math.floor(days)) ? raw : text;
        });
    }
    if (classes.includes('POSIXct')) {
        const unit = second_unit(vector);
        const named = text_attribute(value, 'tzone')[0];
        // R shows a time with no zone of its own in the reader's.
        const timeZone = named || new Intl.DateTimeFormat().resolvedOptions().timeZone;
        return formatted(named ? `POSIXct, ${named}` : 'POSIXct', (seconds, raw) =>
            seconds_text(seconds, { type: 'timestamp', unit, timeZone }, raw));
    }
    if (classes.includes('hms') || classes.includes('ITime')) {
        const unit = second_unit(vector);
        return formatted(classes.includes('hms') ? 'hms' : 'ITime', (seconds, raw) => clock_text(seconds, unit, raw));
    }
    const kind = vector.type === 'sequence' ? vector.of : vector.type;
    if (classes.includes('difftime')) {
        return { ...base, type: `difftime, ${text_attribute(value, 'units')[0] ?? 'unknown units'}` };
    }
    return { ...base, type: VECTOR_NAMES[kind] };
}

function vector_parts(value: RVector): ColumnParts {
    const labels = value_labels(value);
    return { ...unlabelled_parts(value), ...(labels === undefined ? {} : { labels }) };
}

function unlabelled_parts(value: RVector): UnlabelledParts {
    switch (value.type) {
        case 'character':
            return text_parts(value.values);
        case 'logical':
            return {
                type: 'logical',
                cell_bytes: NUMBER_BYTES,
                raw: (row) => {
                    const logical = value.values[row];
                    return logical === NA_INTEGER ? NA_VALUE : { raw: logical === 0 ? 'FALSE' : 'TRUE', rawType: 'boolean' };
                },
            };
        case 'complex':
            return {
                type: 'complex',
                cell_bytes: 4 * NUMBER_BYTES,
                raw: (row) => {
                    const real = value.values[2 * row];
                    const imaginary = value.values[2 * row + 1];
                    if (is_na(value.values, 2 * row) || is_na(value.values, 2 * row + 1)) return NA_VALUE;
                    const sign = imaginary < 0 ? '' : '+';
                    return { raw: `${number_text(real)}${sign}${number_text(imaginary)}i`, rawType: 'string' };
                },
            };
        case 'raw':
            return {
                type: 'raw',
                cell_bytes: NUMBER_BYTES,
                raw: (row) => ({ raw: value.values[row].toString(16).padStart(2, '0'), rawType: 'string' }),
            };
        case 'number_text':
            return {
                type: 'character',
                cell_bytes: 4 * NUMBER_BYTES,
                raw: (row) => {
                    const text = number_text_at(value, row);
                    return text === null ? NA_TEXT : { raw: text, rawType: 'string' };
                },
            };
        case 'sequence':
        case 'integer':
        case 'double':
            return number_parts(value, value);
    }
}

/** The column that shows `length` values of a vector, from the one at `offset`. */
function column_of(name: string, value: RVector, parts: ColumnParts, offset = 0): RColumn {
    const { type, raw, format, cell_bytes, labels } = parts;
    const [label] = text_attribute(value, 'label');
    const text = format ?? (labels === undefined ? undefined : (_row: number, stored: string) => labels.get(stored) ?? stored);
    return {
        name,
        details: { ...(label ? { label } : {}), type: labels === undefined ? type : `${type}, labelled` },
        cell_bytes,
        raw: offset === 0 ? raw : (row) => raw(row + offset),
        ...(text === undefined ? {} : { format: offset === 0 ? text : (row: number, stored: string) => text(row + offset, stored) }),
        ...(labels === undefined ? {} : { labels }),
    };
}

// ------------------------------------------------------------------ tables

function assert_table_size(name: string, rows: number, columns: number, budget: { cells: number }): void {
    const limit = (what: string, max: number) =>
        new Error(`${name} has too many ${what} to open safely (max ${max.toLocaleString('en-US')})`);
    if (rows > MAX_R_ROWS) throw limit('rows', MAX_R_ROWS);
    if (columns > MAX_R_COLUMNS) throw limit('columns', MAX_R_COLUMNS);
    budget.cells += rows * columns;
    if (budget.cells > MAX_WORKBOOK_CELLS) {
        throw new Error(`the file has too many cells to open safely (max ${MAX_WORKBOOK_CELLS.toLocaleString('en-US')})`);
    }
}

/** The first `MAX_WARNING_NAMES` items, and how many more there are. */
function listed(items: readonly string[]): string {
    const named = items.slice(0, MAX_WARNING_NAMES);
    if (items.length > named.length) named.push(`${(items.length - named.length).toLocaleString('en-US')} more`);
    return list_text(named);
}

class TableReader {
    readonly tables: RTable[] = [];
    /** Tables past the ones shown, which are only counted. */
    more_tables = 0;
    /** Items read of a list that holds more, so that `more_tables` is not all of them. */
    read_of_list: number | undefined;
    readonly warnings: string[] = [];
    readonly left_out: string[] = [];
    private readonly names = new Set<string>();
    private readonly budget = { cells: 0 };

    /** Add the table `value` is, or each one a plain list of them holds. */
    async add(name: string, value: RValue, in_list = false): Promise<void> {
        if (this.tables.length === MAX_WORKBOOK_SHEETS && (is_data_frame(value) || is_matrix(value))) {
            this.more_tables++;
        } else if (value.type === 'list' && is_data_frame(value)) {
            this.tables.push(this.data_frame(this.unused(name), value));
        } else if (is_matrix(value)) {
            this.tables.push(this.matrix(this.unused(name), value));
        } else if (value.type === 'list' && !in_list && classes_of(value).length === 0 && dimensions_of(value).length === 0
            && value.values.some((item) => is_data_frame(item) || is_matrix(item))) {
            if (value.values.length < value.length) this.read_of_list = value.values.length;
            const names = text_attribute(value, 'names');
            for (const [index, item] of value.values.entries()) {
                const own = names[index];
                await this.add(own ? name === '' ? own : `${name}$${own}` : `${name}[[${index + 1}]]`, item, true);
            }
        } else {
            this.left_out.push(name === '' ? described(value) : `"${name}" (${described(value)})`);
        }
        await cancellation_checkpoint(() => false);
    }

    /** Sheets are told apart by name, and a list may name two items alike. */
    private unused(name: string): string {
        let unused = name;
        for (let count = 2; this.names.has(unused); count++) unused = `${name} (${count})`;
        this.names.add(unused);
        return unused;
    }

    private data_frame(name: string, frame: RList): RTable {
        const names = text_attribute(frame, 'names');
        const row_names = frame.attributes?.get('row.names');
        const rows = row_names === undefined ? this.first_length(frame) : row_names_length(row_names);
        assert_table_size(name === '' ? 'the data frame' : `"${name}"`, rows, frame.length, this.budget);
        if (frame.values.length < frame.length) throw new Error('the file holds too many objects to open safely');
        if (is_too_much_text(row_names) || is_too_much_text(frame.attributes?.get('names'))) throw too_much_text();
        const columns: RColumn[] = [];
        if (row_names !== undefined && is_named(row_names)) {
            columns.push(column_of(ROW_NAMES, row_names, { ...vector_parts(row_names), type: 'row names' }));
        }
        const left_out: string[] = [];
        frame.values.forEach((value, index) => {
            const column_name = names[index] ?? '';
            if (is_vector(value) && vector_length(value) === rows && !lacks_text(value)) {
                columns.push(column_of(column_name, value, vector_parts(value)));
            } else {
                left_out.push(`"${column_name}" (${lacks_text(value) ? 'more text than can be shown' : described(value)})`);
            }
        });
        if (left_out.length > 0) {
            const one = left_out.length === 1;
            this.warnings.push(`${one ? 'Column' : 'Columns'} ${listed(left_out)}${name === '' ? '' : ` of "${name}"`} `
                + `cannot be shown in a table and ${one ? 'is' : 'are'} left out.`);
        }
        return { name, rows, columns };
    }

    private first_length(frame: RList): number {
        const first = frame.values.find(is_vector);
        return first === undefined ? 0 : vector_length(first);
    }

    private matrix(name: string, matrix: RVector): RTable {
        const [rows, count] = dimensions_of(matrix);
        assert_table_size(name === '' ? 'the matrix' : `"${name}"`, rows, count, this.budget);
        const names = matrix.attributes?.get('dimnames');
        const [row_names, column_names] = names?.type === 'list' ? names.values : [];
        if (is_too_much_text(row_names) || is_too_much_text(column_names) || lacks_text(matrix)) throw too_much_text();
        const own_names = texts_of(column_names);
        const parts = vector_parts(matrix);
        const columns: RColumn[] = [];
        if (row_names !== undefined && is_named(row_names) && vector_length(row_names) === rows) {
            columns.push(column_of(ROW_NAMES, row_names, { ...vector_parts(row_names), type: 'row names' }));
        }
        for (let column = 0; column < count; column++) {
            columns.push(column_of(own_names[column] ?? `V${column + 1}`, matrix, parts, column * rows));
        }
        return { name, rows, columns };
    }
}

/** Whether row names are more than the numbers 1 to n that R gives rows with none. */
function is_named(names: RValue): names is RVector {
    switch (names.type) {
        case 'character':
        case 'number_text':
            return true;
        case 'sequence':
            return names.start !== 1 || names.step !== 1;
        case 'integer':
            return !(names.values.length === 2 && names.values[0] === NA_INTEGER)
                && names.values.some((number, index) => number !== index + 1);
        default:
            return false;
    }
}

/** Whether the levels or value labels of a column were not kept, without which it would show wrong. */
function lacks_text(value: RValue): boolean {
    const labels = value.attributes?.get('labels');
    return is_too_much_text(value.attributes?.get('levels'))
        || is_too_much_text(labels)
        || is_too_much_text(labels?.attributes?.get('names'));
}

function too_much_text(): Error {
    return new Error('the file holds too much text to open safely');
}

/** Rows that `row.names` counts: R writes the row numbers 1 to n as `c(NA, -n)`. */
function row_names_length(names: RValue): number {
    if (!is_vector(names)) return 0;
    if (names.type === 'integer' && names.values.length === 2 && names.values[0] === NA_INTEGER) {
        return Math.abs(names.values[1]);
    }
    return vector_length(names);
}

// ------------------------------------------------------------------ source

export class RDataSource implements DataSource {
    private readonly _meta: WorkbookMeta;

    private constructor(private readonly tables: readonly RTable[], unnamed: boolean, readonly warnings: string[]) {
        this._meta = {
            hasFormatting: true,
            sheets: tables.map(({ name, rows, columns }) => {
                const details = capped_column_details(columns.length, (column) => columns[column].details);
                return {
                    name: unnamed ? 'Sheet1' : name,
                    ...(unnamed ? { unnamedSingleSheet: true } : {}),
                    rowCount: rows,
                    sourceRowCount: rows,
                    columnCount: columns.length,
                    estimatedRowBytes: Math.ceil(columns.reduce((sum, column) => sum + column.cell_bytes, 0)),
                    // The average row says little of the longest one.
                    pagedByMeasuredText: true as const,
                    merges: [],
                    hasFormatting: true,
                    columnNames: columns.map((column) => column.name),
                    ...(details === undefined ? {} : { columnDetails: details }),
                };
            }),
        };
    }

    static async create(file: Uint8Array): Promise<RDataSource> {
        try {
            const { named, value, unknown_encoding } = await read_r_data(await decompress_r_data(file));
            const reader = new TableReader();
            if (value.type === 'pairlist' && named) {
                for (const [index, object] of value.values.entries()) await reader.add(value.tags[index] ?? '', object);
            } else if (!named) {
                await reader.add('', value);
            }
            const { tables, warnings, left_out } = reader;
            if (tables.length === 0) {
                throw new Error(left_out.length === 0
                    ? 'it holds no objects'
                    : `it has no data frame or matrix to show, only ${listed(left_out)}`);
            }
            if (left_out.length > 0) {
                warnings.unshift(`Not shown, as ${left_out.length === 1 ? 'it is not a table' : 'they are not tables'}: `
                    + `${listed(left_out)}.`);
            }
            if (reader.more_tables > 0) {
                const all = (tables.length + reader.more_tables).toLocaleString('en-US');
                warnings.unshift(`Only the first ${tables.length} of ${reader.read_of_list === undefined ? '' : 'more than '}${all} tables are shown.`);
            } else if (reader.read_of_list !== undefined) {
                warnings.unshift(`Only the first ${reader.read_of_list.toLocaleString('en-US')} items of the list were read. Tables after them are not shown.`);
            }
            if (unknown_encoding !== undefined) {
                warnings.push(`Some text may be wrong: the file says it is in ${unknown_encoding}, which Table Viewer cannot read.`);
            }
            return new RDataSource(tables, tables.length === 1 && tables[0].name === '', warnings);
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(`Could not open R data file: ${detail}`, { cause: error });
        }
    }

    meta(): WorkbookMeta {
        return this._meta;
    }

    private table(sheet_index: number): RTable {
        const table = this.tables[sheet_index];
        if (table === undefined) {
            throw new RangeError(`sheet index ${sheet_index} out of range (${this.tables.length} sheets)`);
        }
        return table;
    }

    private columns(table: RTable, column_indices: readonly number[]): RColumn[] {
        return column_indices.map((column) => {
            const found = table.columns[column];
            if (found === undefined) {
                throw new RangeError(`column index ${column} out of range (${table.columns.length} columns)`);
            }
            return found;
        });
    }

    private window<C>(
        table: RTable,
        start_row: number,
        count: number,
        columns: readonly RColumn[],
        cell: (column: RColumn, row: number) => C,
    ): { startRow: number; rows: C[][] } {
        const start = Math.max(0, Math.min(start_row, table.rows));
        const end = Math.min(start + Math.max(0, count), table.rows);
        const rows: C[][] = [];
        for (let row = start; row < end; row++) rows.push(columns.map((column) => cell(column, row)));
        return { startRow: start, rows };
    }

    read_rows(sheet_index: number, start_row: number, count: number): RowWindow {
        const table = this.table(sheet_index);
        return this.window(table, start_row, count, table.columns, rendered_cell);
    }

    read_rows_indexed(sheet_index: number, row_indices: ArrayLike<number>): IndexedRows {
        const table = this.table(sheet_index);
        const rows = Array.from(row_indices);
        for (const row of rows) {
            if (!Number.isInteger(row) || row < 0 || row >= table.rows) {
                throw new RangeError(`row index ${row} out of range (${table.rows} rows)`);
            }
        }
        return { rows: rows.map((row) => table.columns.map((column) => rendered_cell(column, row))) };
    }

    read_columns(sheet_index: number, start_row: number, count: number, column_indices: readonly number[]): ColumnWindow {
        const table = this.table(sheet_index);
        return this.window(table, start_row, count, this.columns(table, column_indices), rendered_cell);
    }

    read_raw_columns(
        sheet_index: number, start_row: number, count: number, column_indices: readonly number[],
    ): RawColumnWindow {
        const table = this.table(sheet_index);
        return this.window(table, start_row, count, this.columns(table, column_indices), (column, row) => column.raw(row));
    }

    column_filter_metadata(sheet_index: number, column_index: number): ColumnFilterMetadata | undefined {
        const [{ labels }] = this.columns(this.table(sheet_index), [column_index]);
        if (labels === undefined) return undefined;
        return {
            // Labels of missing values describe absence, not categories.
            categoricalCodes: [...labels.keys()].some((raw) => !/^\.[a-z]$/u.test(raw)),
            valueLabel: (raw) => labels.get(raw),
        };
    }

    close(): void { /* GC */ }
}

function rendered_cell(column: RColumn, row: number): RenderedCell {
    const cell = column.raw(row);
    const formatted = cell.raw === null
        ? cell === NAN_VALUE ? 'NaN' : 'NA'
        : column.format?.(row, cell.raw) ?? cell.raw;
    return { ...cell, raw: cell.raw, formatted, bold: false, italic: false };
}
