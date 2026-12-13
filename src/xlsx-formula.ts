import { header_name_key, sheet_name_key } from './sheet-name-key';

/** Excel worksheet bounds used when translating relative A1 references. */
const MAX_COLUMN = 16_384;
const MAX_ROW = 1_048_576;

/** Display text when an XLSX formula has no trustworthy cached result. */
export const UNKNOWN_XLSX_FORMULA_RESULT = '??';

interface SheetNameIndex {
    readonly length: number;
    readonly byKey: ReadonlyMap<string, number>;
}

const sheet_name_indexes = new WeakMap<readonly unknown[], SheetNameIndex>();

/**
 * Index into `sheets` of the sheet whose {@link sheet_name_key} equals
 * `name`'s, or -1. The first of two colliding names wins, as `findIndex` did.
 * The key map is built once per array and cached on its identity, so a caller
 * resolving many references passes the same array each time. A sheet list is
 * never changed in place once built; a changed length rebuilds the map anyway.
 */
export function find_sheet_index_by<T>(
    sheets: readonly T[],
    name: string,
    name_of: (sheet: T) => string,
): number {
    let index = sheet_name_indexes.get(sheets);
    if (index === undefined || index.length !== sheets.length) {
        const by_key = new Map<string, number>();
        sheets.forEach((sheet, position) => {
            const key = sheet_name_key(name_of(sheet));
            if (!by_key.has(key)) by_key.set(key, position);
        });
        index = { length: sheets.length, byKey: by_key };
        sheet_name_indexes.set(sheets, index);
    }
    return index.byKey.get(sheet_name_key(name)) ?? -1;
}

/** {@link find_sheet_index_by} over a list of sheet names. */
export function find_sheet_index(sheet_names: readonly string[], name: string): number {
    return find_sheet_index_by(sheet_names, name, (sheet_name) => sheet_name);
}

/** Whether text entered into an XLSX cell denotes a formula. */
export function is_xlsx_formula_text(value: string): boolean {
    return value.startsWith('=') && value.length > 1;
}

/**
 * Whether a formula body (without its `=`) has every string, quoted sheet
 * name, and bracket closed, and every `(` and `{` closed in order. Excel
 * can't load an `<f>` that fails this: it offers to repair the file and drops
 * the formula. This is only a lexical check, so it passes text that a full
 * parser would reject (`1 +* 2`), but it never rejects a formula Excel wrote.
 */
export function formula_delimiters_balanced(body: string): boolean {
    const open: string[] = [];
    let index = 0;
    while (index < body.length) {
        const char = body[index]!;
        if (char === '"' || char === "'") {
            let end = index + 1;
            for (;;) {
                if (end >= body.length) return false;
                if (body[end] !== char) end += 1;
                else if (body[end + 1] === char) end += 2;
                else break;
            }
            index = end + 1;
            continue;
        }
        if (char === '[') {
            // Brackets nest inside structured references (`Table1[[#Data],[A]]`),
            // and `'` escapes the next bracket character inside them.
            let depth = 0;
            let end = index;
            for (;;) {
                if (end >= body.length) return false;
                const current = body[end]!;
                if (current === "'" && end + 1 < body.length && /[\[\]#'@]/.test(body[end + 1]!)) {
                    end += 2;
                    continue;
                }
                if (current === '[') depth += 1;
                else if (current === ']' && --depth === 0) break;
                end += 1;
            }
            index = end + 1;
            continue;
        }
        if (char === '(' || char === '{') open.push(char);
        else if (char === ')' && open.pop() !== '(') return false;
        else if (char === '}' && open.pop() !== '{') return false;
        else if (char === ']') return false;
        index += 1;
    }
    return open.length === 0;
}

function column_index(letters: string): number {
    let index = 0;
    for (const char of letters.toUpperCase()) {
        index = index * 26 + char.charCodeAt(0) - 64;
    }
    return index;
}

/** Letters of a 1-based A1 column number (1 → A, 27 → AA). */
export function a1_column_letters(column: number): string {
    return column_letters(column);
}

function column_letters(index: number): string {
    let out = '';
    for (let value = index; value > 0; value = Math.floor((value - 1) / 26)) {
        out = String.fromCharCode(65 + ((value - 1) % 26)) + out;
    }
    return out;
}

function translated_axis(
    absolute: string,
    value: number,
    delta: number,
    limit: number,
    render: (value: number) => string,
): string {
    const translated = absolute === '$' ? value : value + delta;
    return translated < 1 || translated > limit
        ? '#REF!'
        : `${absolute}${render(translated)}`;
}

/** A character inside a name: letters with any combining marks (a decomposed
 *  `Coût2024`), digits, `_`, `.`, and the `\` a name may start with
 *  (`\FY2024`), so a cell-like tail of a name is never read as a cell. */
function identifier_character(char: string | undefined): boolean {
    return char !== undefined && /[\p{L}\p{M}\p{N}_.\\]/u.test(char);
}

/** The whole character ending just before `index`, so a mark outside the
 *  BMP (U+1D185) is tested as one character, not a lone surrogate. */
function code_point_before(text: string, index: number): string | undefined {
    if (index <= 0) return undefined;
    const low = text.charCodeAt(index - 1);
    const start = index >= 2 && low >= 0xdc00 && low <= 0xdfff
        && text.charCodeAt(index - 2) >= 0xd800 && text.charCodeAt(index - 2) <= 0xdbff
        ? index - 2
        : index - 1;
    return text.slice(start, index);
}

/** The whole character starting at `index`. */
function code_point_at(text: string, index: number): string | undefined {
    const code_point = text.codePointAt(index);
    return code_point === undefined ? undefined : String.fromCodePoint(code_point);
}

export interface A1FormulaReference {
    /** Absent for an unqualified reference to the formula's own worksheet. */
    readonly sheetName?: string;
    readonly firstRow: number;
    readonly firstColumn: number;
    readonly lastRow: number;
    readonly lastColumn: number;
}

interface ParsedA1Cell {
    readonly row: number;
    readonly column: number;
    readonly length: number;
}

interface ParsedA1Range extends A1FormulaReference {
    readonly length: number;
}

export interface A1FormulaReferenceToken {
    readonly reference: A1FormulaReference;
    readonly length: number;
}

export interface StructuredFormulaReference {
    /** Absent for an unqualified reference to the formula's own worksheet. */
    readonly sheetName?: string;
    readonly columnName: string;
    readonly intersection: boolean;
}

export interface StructuredFormulaReferenceToken {
    readonly reference: StructuredFormulaReference;
    readonly length: number;
}

export interface StructuredFormulaColumnRename {
    readonly sheetIndex: number;
    readonly oldName: string;
    readonly newName: string;
}

interface SheetPrefix {
    readonly name: string;
    readonly length: number;
}

interface SheetPrefixAttempt {
    readonly prefix?: SheetPrefix;
    /** First character that cannot belong to this prefix attempt. */
    readonly scannedEnd: number;
}

function sheet_prefix_at(value: string, offset: number): SheetPrefixAttempt {
    if (value[offset] === "'") {
        for (let index = offset + 1; index < value.length; index++) {
            if (value[index] !== "'") {
                continue;
            }
            if (value[index + 1] === "'") {
                index += 1;
                continue;
            }
            if (value[index + 1] !== '!') return { scannedEnd: index + 1 };
            return {
                prefix: {
                    name: value.slice(offset + 1, index).replace(/''/g, "'"),
                    length: index + 2 - offset,
                },
                scannedEnd: index + 2,
            };
        }
        return { scannedEnd: value.length };
    }

    // Excel leaves a worksheet name unquoted when it starts with any letter,
    // not only an ASCII one: `売上!A3`, `Übersicht!B2`.
    const first = value.codePointAt(offset);
    if (first === undefined) return { scannedEnd: offset };
    const first_char = String.fromCodePoint(first);
    if (!/[\p{L}_\\]/u.test(first_char)) return { scannedEnd: offset };
    let end = offset + first_char.length;
    while (end < value.length) {
        const code_point = value.codePointAt(end);
        if (code_point === undefined) break;
        const char = String.fromCodePoint(code_point);
        if (char !== '\\' && !identifier_character(char)) break;
        end += char.length;
    }
    return value[end] === '!'
        ? {
            prefix: { name: value.slice(offset, end), length: end + 1 - offset },
            scannedEnd: end + 1,
        }
        : { scannedEnd: end };
}

/** Parse one Header Row column reference at an exact formula offset. */
export function structured_formula_reference_at(
    formula: string,
    offset: number,
): StructuredFormulaReferenceToken | undefined {
    if (!Number.isInteger(offset) || offset < 0 || offset >= formula.length) return undefined;
    const prefix = sheet_prefix_at(formula, offset).prefix;
    let index = offset + (prefix?.length ?? 0);
    if (formula[index] !== '[') return undefined;
    index += 1;
    const intersection = formula[index] === '@';
    if (intersection) index += 1;
    let name = '';
    while (index < formula.length) {
        const char = formula[index];
        if (char === ']') {
            if (name.length === 0) return undefined;
            index += 1;
            return {
                reference: {
                    ...(prefix ? { sheetName: prefix.name } : {}),
                    columnName: name,
                    intersection,
                },
                length: index - offset,
            };
        }
        if (char === "'" && /[\[\]#'@]/.test(formula[index + 1] ?? '')) {
            name += formula[index + 1];
            index += 2;
            continue;
        }
        if (char === '[' || char === '\r' || char === '\n') return undefined;
        name += char;
        index += 1;
    }
    return undefined;
}

/** Find Header Row column references outside formula string literals. */
export function structured_formula_references(formula: string): StructuredFormulaReference[] {
    const references: StructuredFormulaReference[] = [];
    let index = formula.startsWith('=') ? 1 : 0;
    let bracket_depth = 0;
    while (index < formula.length) {
        if (formula[index] === '"') {
            index += 1;
            while (index < formula.length) {
                if (formula[index] !== '"') {
                    index += 1;
                    continue;
                }
                if (formula[index + 1] === '"') {
                    index += 2;
                    continue;
                }
                index += 1;
                break;
            }
            continue;
        }
        if (bracket_depth > 0) {
            if (formula[index] === '[') bracket_depth += 1;
            if (formula[index] === ']') bracket_depth -= 1;
            index += 1;
            continue;
        }
        if (identifier_character(formula[index - 1]) || formula[index - 1] === ']') {
            if (formula[index] === '[') bracket_depth = 1;
            index += 1;
            continue;
        }
        const external_end = external_workbook_reference_end_at(formula, index);
        if (external_end !== undefined) {
            index = external_end;
            continue;
        }
        const parsed = structured_formula_reference_at(formula, index);
        if (!parsed) {
            if (formula[index] === '[') {
                bracket_depth = 1;
                index += 1;
                continue;
            }
            index = Math.max(index + 1, sheet_prefix_at(formula, index).scannedEnd);
            continue;
        }
        references.push(parsed.reference);
        index += parsed.length;
    }
    return references;
}

/** End of an external-book token such as `[Book.xlsx]Sheet1![Revenue]`. */
function external_workbook_reference_end_at(
    formula: string,
    offset: number,
): number | undefined {
    if (formula[offset] !== '[') return undefined;
    const book_end = formula.indexOf(']', offset + 1);
    if (book_end < 0 || book_end === offset + 1) return undefined;
    let index = book_end + 1;
    const sheet_start = index;
    while (index < formula.length && formula[index] !== '!') {
        const char = formula[index];
        if (char === '[' || char === ']' || char === '"' || /[+*/(),=<>\s]/.test(char)) {
            return undefined;
        }
        index += 1;
    }
    if (index === sheet_start || formula[index] !== '!') return undefined;
    index += 1;
    const structured = structured_formula_reference_at(formula, index);
    return structured === undefined ? index : index + structured.length;
}

function escaped_structured_column_name(name: string): string {
    return name.replace(/[\[\]#'@]/g, (char) => `'${char}`);
}

/**
 * Rewrite references to columns renamed through an active Header Row.
 *
 * With `unqualified: false`, a reference without a sheet name keeps its
 * column: in a cell inside an Excel table, Excel reads `[Amount]` as the
 * table's own column, not the Header Row's.
 */
export function retarget_renamed_structured_formula(
    formula: string,
    formula_sheet_index: number,
    sheet_names: readonly string[],
    renames: readonly StructuredFormulaColumnRename[],
    { unqualified = true }: { readonly unqualified?: boolean } = {},
): string {
    if (renames.length === 0) return formula;
    const rename_keys = renames.map((rename) => header_name_key(rename.oldName));
    let out = '';
    let index = 0;
    let bracket_depth = 0;
    while (index < formula.length) {
        if (formula[index] === '"') {
            const start = index++;
            while (index < formula.length) {
                if (formula[index] !== '"') {
                    index += 1;
                    continue;
                }
                if (formula[index + 1] === '"') {
                    index += 2;
                    continue;
                }
                index += 1;
                break;
            }
            out += formula.slice(start, index);
            continue;
        }
        if (bracket_depth > 0) {
            const char = formula[index];
            if (char === '[') bracket_depth += 1;
            if (char === ']') bracket_depth -= 1;
            out += char;
            index += 1;
            continue;
        }
        if (identifier_character(formula[index - 1]) || formula[index - 1] === ']') {
            if (formula[index] === '[') bracket_depth = 1;
            out += formula[index];
            index += 1;
            continue;
        }
        const external_end = external_workbook_reference_end_at(formula, index);
        if (external_end !== undefined) {
            out += formula.slice(index, external_end);
            index = external_end;
            continue;
        }
        const parsed = structured_formula_reference_at(formula, index);
        if (!parsed) {
            if (formula[index] === '[') {
                bracket_depth = 1;
                out += formula[index];
                index += 1;
                continue;
            }
            const end = Math.max(index + 1, sheet_prefix_at(formula, index).scannedEnd);
            out += formula.slice(index, end);
            index = end;
            continue;
        }
        const ref = parsed.reference;
        const source_sheet = ref.sheetName === undefined
            ? formula_sheet_index
            : find_sheet_index(sheet_names, ref.sheetName);
        const column_key = header_name_key(ref.columnName);
        const rename = (unqualified || ref.sheetName !== undefined)
            ? renames.find((candidate, position) => candidate.sheetIndex === source_sheet
                && rename_keys[position] === column_key)
            : undefined;
        if (!rename) {
            out += formula.slice(index, index + parsed.length);
            index += parsed.length;
            continue;
        }
        const token = formula.slice(index, index + parsed.length);
        const prefix_length = sheet_prefix_at(formula, index).prefix?.length ?? 0;
        out += token.slice(0, prefix_length + 1)
            + `${ref.intersection ? '@' : ''}${escaped_structured_column_name(rename.newName)}]`;
        index += parsed.length;
    }
    return out;
}

interface ParsedA1Axis {
    readonly value: number;
    readonly end: number;
}

function parse_a1_column_at(value: string, offset: number): ParsedA1Axis | undefined {
    let end = value[offset] === '$' ? offset + 1 : offset;
    const letters_start = end;
    let column = 0;
    while (end < value.length && end - letters_start < 3) {
        const code = value.charCodeAt(end);
        const upper = code >= 97 && code <= 122 ? code - 32 : code;
        if (upper < 65 || upper > 90) break;
        column = column * 26 + upper - 64;
        end += 1;
    }
    if (end === letters_start || column > MAX_COLUMN) return undefined;
    return { value: column, end };
}

function parse_a1_row_at(value: string, offset: number): ParsedA1Axis | undefined {
    let end = value[offset] === '$' ? offset + 1 : offset;
    if (end >= value.length) return undefined;
    if (value.charCodeAt(end) < 49 || value.charCodeAt(end) > 57) return undefined;
    let row = 0;
    while (end < value.length) {
        const code = value.charCodeAt(end);
        if (code < 48 || code > 57) break;
        row = Math.min(MAX_ROW + 1, row * 10 + code - 48);
        end += 1;
    }
    return row <= MAX_ROW ? { value: row, end } : undefined;
}

/** Whether the whole character at `offset` continues an identifier, so `A1𠀋` is a name, not `A1`. */
function identifier_continues_at(value: string, offset: number): boolean {
    const code_point = value.codePointAt(offset);
    return code_point !== undefined && identifier_character(String.fromCodePoint(code_point));
}

function parse_a1_cell_at(value: string, offset: number): ParsedA1Cell | undefined {
    const column = parse_a1_column_at(value, offset);
    if (!column) return undefined;
    const row = parse_a1_row_at(value, column.end);
    if (
        !row
        || identifier_continues_at(value, row.end)
        || value[row.end] === '('
        || value[row.end] === '$'
    ) return undefined;
    return {
        row: row.value - 1,
        column: column.value - 1,
        length: row.end - offset,
    };
}

function parse_a1_axis_range_at(value: string, offset: number): ParsedA1Range | undefined {
    const first_column = parse_a1_column_at(value, offset);
    if (first_column && value[first_column.end] === ':') {
        const last_column = parse_a1_column_at(value, first_column.end + 1);
        if (
            last_column
            && !identifier_continues_at(value, last_column.end)
            && value[last_column.end] !== '$'
        ) {
            return {
                firstRow: 0,
                firstColumn: Math.min(first_column.value, last_column.value) - 1,
                lastRow: MAX_ROW - 1,
                lastColumn: Math.max(first_column.value, last_column.value) - 1,
                length: last_column.end - offset,
            };
        }
    }
    const first_row = parse_a1_row_at(value, offset);
    if (first_row && value[first_row.end] === ':') {
        const last_row = parse_a1_row_at(value, first_row.end + 1);
        if (
            last_row
            && !identifier_continues_at(value, last_row.end)
            && value[last_row.end] !== '$'
        ) {
            return {
                firstRow: Math.min(first_row.value, last_row.value) - 1,
                firstColumn: 0,
                lastRow: Math.max(first_row.value, last_row.value) - 1,
                lastColumn: MAX_COLUMN - 1,
                length: last_row.end - offset,
            };
        }
    }
    return undefined;
}

/**
 * Parse one A1 cell/range token at an exact formula offset. Unlike
 * {@link a1_formula_references}, this does not scan ahead. Formula evaluators
 * use it as a lexer primitive so dependency discovery and calculation accept
 * the same worksheet quoting and coordinate grammar.
 */
export function a1_formula_reference_at(
    formula: string,
    offset: number,
): A1FormulaReferenceToken | undefined {
    if (!Number.isInteger(offset) || offset < 0 || offset >= formula.length) return undefined;
    return a1_with_prefix(formula, offset, sheet_prefix_at(formula, offset).prefix);
}

function a1_with_prefix(formula: string, offset: number, prefix?: SheetPrefix): A1FormulaReferenceToken | undefined {
    const cell_start = offset + (prefix?.length ?? 0);
    const axis_range = parse_a1_axis_range_at(formula, cell_start);
    if (axis_range) {
        return {
            reference: {
                ...(prefix ? { sheetName: prefix.name } : {}),
                firstRow: axis_range.firstRow,
                firstColumn: axis_range.firstColumn,
                lastRow: axis_range.lastRow,
                lastColumn: axis_range.lastColumn,
            },
            length: (prefix?.length ?? 0) + axis_range.length,
        };
    }
    const first = parse_a1_cell_at(formula, cell_start);
    if (!first) return undefined;
    let end = cell_start + first.length;
    let last = first;
    if (formula[end] === ':') {
        const range_end = parse_a1_cell_at(formula, end + 1);
        if (range_end) {
            last = range_end;
            end += 1 + range_end.length;
        }
    }
    return {
        reference: {
            ...(prefix ? { sheetName: prefix.name } : {}),
            firstRow: Math.min(first.row, last.row),
            firstColumn: Math.min(first.column, last.column),
            lastRow: Math.max(first.row, last.row),
            lastColumn: Math.max(first.column, last.column),
        },
        length: end - offset,
    };
}

/**
 * Find direct A1 references and retain an optional worksheet qualifier for
 * workbook-level resolution. Strings, structured references, external books,
 * and unsupported 3D references are ignored.
 */
export function a1_formula_references(
    formula: string,
    scan?: { needsRangeTokens?: boolean; skip?: ReadonlyMap<number, number> },
): A1FormulaReference[] {
    const references: A1FormulaReference[] = [];
    const seen = new Set<string>();
    const record = (reference: A1FormulaReference) => {
        const key = `${reference.sheetName ?? ''}:`
            + `${reference.firstRow}:${reference.firstColumn}:`
            + `${reference.lastRow}:${reference.lastColumn}`;
        if (seen.has(key)) return;
        seen.add(key);
        references.push(reference);
    };
    let index = formula.startsWith('=') ? 1 : 0;
    while (index < formula.length) {
        const skip = scan?.skip?.get(index);
        if (skip !== undefined && skip > index) {
            index = skip;
            continue;
        }
        const char = formula[index];
        if (char === '"' || char === '[') {
            const end = opaque_span_end_at(formula, index)!;
            index = char === '[' ? external_reference_end_at(formula, end) ?? end : end;
            continue;
        }
        // A compact range consumes its colon inside the token. A free
        // colon needs the richer grammar (including function operands).
        if (char === ':' && scan) scan.needsRangeTokens = true;
        if (
            identifier_character(formula[index - 1])
            || formula[index - 1] === '!'
            || formula[index - 1] === ']'
            || formula[index - 1] === ':'
        ) {
            index += 1;
            continue;
        }

        const token = a1_formula_reference_at(formula, index);
        if (!token) {
            // A failed sheet-prefix candidate may have consumed a long quoted
            // or identifier span. Nothing inside that span can begin a free A1
            // token, so skip it once instead of rescanning every apostrophe or
            // backslash as another possible prefix.
            const attempt = sheet_prefix_at(formula, index);
            if (scan && attempt.prefix?.name.includes(':')) scan.needsRangeTokens = true;
            index = Math.max(index + 1, attempt.scannedEnd);
            continue;
        }
        if (token.reference.sheetName?.includes('[')) {
            // The second corner of a spaced external range is external too.
            const external = lexed_reference_at(formula, index);
            index = external?.corners.at(-1)?.end ?? index + token.length;
            continue;
        }
        index += token.length;
        // In Q1!A2:Q1!A4 the second Q1 is not a cell. Leave the
        // rectangle to the per-corner grammar, not a spurious A2:Q1.
        if (token.reference.sheetName === undefined || formula[index] !== '!') record(token.reference);
        // A quoted span ('First:Last'!A1) or a second qualifier
        // resembling a cell (S1!A1:S1!A3) can hide a colon in a token.
        if (scan && (token.reference.sheetName?.includes(':') || formula[index] === '!' || formula[index] === '#'
            || formula[past_space(formula, index)] === '(')) scan.needsRangeTokens = true;
    }
    return references;
}

/** One axis of a reference corner, as the author wrote it. */
export interface FormulaReferenceAxis {
    /** 1-based worksheet row number, or 1-based column number (A = 1). */
    readonly value: number;
    readonly absolute: boolean;
    /** UTF-16 span of the coordinate characters, after any `$`. */
    readonly start: number;
    readonly end: number;
}

/** A worksheet qualifier such as `Sheet1!` or `'Sales Q1'!`. */
export interface FormulaReferenceSheet {
    /** Unescaped worksheet name. */
    readonly name: string;
    readonly quoted: boolean;
    /** UTF-16 span of the qualifier, including any quotes and the `!`. */
    readonly start: number;
    readonly end: number;
}

export interface FormulaReferenceCorner {
    /** UTF-16 span of the corner, including its own sheet qualifier. */
    readonly start: number;
    readonly end: number;
    readonly sheet?: FormulaReferenceSheet;
    /** Absent for whole-column references. */
    readonly row?: FormulaReferenceAxis;
    /** Absent for whole-row references. */
    readonly column?: FormulaReferenceAxis;
}

export type FormulaReferenceKind = 'cell' | 'range' | 'rows' | 'columns';

/** One direct A1 reference with each corner kept as written. */
export interface FormulaReferenceToken {
    readonly kind: FormulaReferenceKind;
    /** UTF-16 span of the whole reference, qualifiers included. */
    readonly start: number;
    readonly end: number;
    /** The qualified worksheet; absent for the formula's own worksheet. */
    readonly sheetName?: string;
    /** In the order the author wrote them; one corner for a single cell. */
    readonly corners: readonly FormulaReferenceCorner[];
}

/**
 * A construct the tokenizer will not turn into a reference token, because a
 * structural change could not adjust it without guessing:
 *
 * - `rangeOperand`: a range operator with an operand that is not a direct
 *   reference, such as `INDEX(A:A,1):B5`, or a chain such as `A1:B2:C3`;
 * - `mixedSheets`: a range whose corners name different worksheets, such as
 *   `A1:Sheet2!B2`;
 * - `threeDimensional`: a reference across worksheets, such as
 *   `Sheet1:Sheet3!A1`;
 * - `spill`: a spilled-range reference, such as `A1#`;
 * - `r1c1`: R1C1 reference text, such as `R1C1` or `R[1]C`.
 */
export type FormulaReferenceIssueKind =
    | 'rangeOperand'
    | 'mixedSheets'
    | 'threeDimensional'
    | 'spill'
    | 'r1c1';

export interface FormulaReferenceIssue {
    readonly kind: FormulaReferenceIssueKind;
    /** UTF-16 span of the construct, for messages. */
    readonly start: number;
    readonly end: number;
    /**
     * Worksheets the construct names: a qualifier's unescaped name, or
     * `undefined` for the formula's own worksheet. A 3D reference lists its
     * first and last worksheet. Empty when the construct names a worksheet
     * the tokenizer cannot identify, such as through a defined name or a
     * table; callers treat that as naming every worksheet.
     */
    readonly worksheets: readonly (string | undefined)[];
}

export interface FormulaReferenceLex {
    readonly references: readonly FormulaReferenceToken[];
    readonly issues: readonly FormulaReferenceIssue[];
}

/**
 * End of the opaque span that starts at `offset`, or `undefined` when none
 * does. An opaque span holds text that can look like a reference but is not
 * one:
 *
 * - a string literal, `"…"`, with `""` for a quote;
 * - a quoted sheet name, `'…'`, with `''` for an apostrophe;
 * - a bracketed span, nested brackets included: a structured reference,
 *   where `'` escapes the next `[`, `]`, `#`, `@`, or `'`, or an
 *   external-workbook prefix such as `[1]`. A `"` or `'` inside brackets is
 *   a literal character, so brackets are read before strings.
 *
 * An unterminated span runs to the end of the formula. Every scan in the
 * reference tokenizer, forward or backward, skips spans through this one
 * function, so none of them counts a parenthesis, bracket, or colon inside
 * a span.
 */
export function opaque_span_end_at(formula: string, offset: number): number | undefined {
    const char = formula[offset];
    if (char === '"' || char === "'") {
        let index = offset + 1;
        while (index < formula.length) {
            if (formula[index] !== char) {
                index += 1;
            } else if (formula[index + 1] === char) {
                index += 2;
            } else {
                return index + 1;
            }
        }
        return index;
    }
    if (char !== '[') return undefined;
    let depth = 0;
    let index = offset;
    while (index < formula.length) {
        const current = formula[index];
        if (current === "'" && /[\[\]#'@]/.test(formula[index + 1] ?? '')) {
            index += 2;
            continue;
        }
        if (current === '[') depth += 1;
        if (current === ']' && --depth === 0) return index + 1;
        index += 1;
    }
    return index;
}

/**
 * `#REF!` error tokens in a formula, outside string literals, quoted sheet
 * names, and bracketed spans, where the same characters are text.
 */
export function formula_ref_error_count(formula: string): number {
    let count = 0;
    let index = 0;
    while (index < formula.length) {
        const span_end = opaque_span_end_at(formula, index);
        if (span_end !== undefined) {
            index = span_end;
        } else if (formula.slice(index, index + 5).toUpperCase() === '#REF!') {
            count += 1;
            index += 5;
        } else {
            index += 1;
        }
    }
    return count;
}

/**
 * Functions whose result is never an error, whatever error their arguments
 * hold: the IS functions that return TRUE or FALSE for any value, and
 * ERROR.TYPE, which returns 4 for `#REF!`. Not IFNA, which catches only
 * `#N/A`; AGGREGATE, which skips errors only for some options; ISFORMULA,
 * which returns `#VALUE!` for an argument that isn't a reference; or ISEVEN
 * and ISODD, which return an error for one that isn't a number.
 */
const ERROR_PROOF_FUNCTIONS: ReadonlySet<string> = new Set([
    'ISBLANK', 'ISERR', 'ISERROR', 'ISLOGICAL', 'ISNA', 'ISNONTEXT', 'ISNUMBER', 'ISREF', 'ISTEXT', 'ERROR.TYPE',
]);

/** A call that could catch an error: matches whenever {@link formula_error_catching} could find one. */
const ERROR_CATCHING_CALL = /(?:IFERROR|IS[A-Z]+|ERROR\.TYPE)\(/i;

const ERROR_LITERAL = /#(?:NULL!|DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A|GETTING_DATA|SPILL!|CALC!|FIELD!|BLOCKED!|CONNECT!|BUSY!|UNKNOWN!|EXTERNAL!|PYTHON!)/iy;

// Cached errors use the exact Excel spelling, unlike tokens in formula text.
const CACHED_ERROR = new RegExp(`^${ERROR_LITERAL.source}$`);

export function is_cached_error(value: string): boolean {
    return CACHED_ERROR.test(value);
}

const NUMBER_WORD = /^(?:\d+\.?\d*|\.\d+)E?$/i;

function word_character(char: string | undefined): boolean {
    if (char === undefined) return false;
    const code = char.charCodeAt(0);
    // ASCII letters, digits, `_`, `.`, `$`, and `\` without the regex.
    if (code < 128) {
        return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57)
            || code === 95 || code === 46 || code === 36 || code === 92;
    }
    return identifier_character(char);
}

/** Whether an error in the cells a formula reads reaches its result. */
export interface FormulaErrorCatching {
    /**
     * The formula has a `#REF!` error token, and every one sits where an
     * enclosing function turns an error into a value: in IFERROR's first
     * argument, or in any argument of ISERROR, ISBLANK, ERROR.TYPE, or
     * another function that never returns an error. Such a formula shows a
     * value, not `#REF!`.
     */
    readonly catchesRefErrors: boolean;
    /**
     * The formula reads at least one cell, and every operand that might
     * (a reference, a defined name, a structured reference, a quoted sheet
     * name, a `#REF!`) sits in such a position, so no error in a cell it
     * reads reaches its result.
     */
    readonly catchesReadErrors: boolean;
}

const CATCHES_NOTHING: FormulaErrorCatching = Object.freeze({ catchesRefErrors: false, catchesReadErrors: false });

/**
 * Which errors a formula catches, by where each operand sits: inside
 * IFERROR's first argument or an argument of a function in
 * {@link ERROR_PROOF_FUNCTIONS}, at any depth. IFERROR's second argument and
 * everything outside the call are not covered, so
 * `=IFERROR(A1,0)+#REF!` shows `#REF!`. Strings, quoted sheet names, and
 * bracketed spans are read as {@link formula_ref_error_count} reads them; a
 * function name counts only when `(` follows it directly, and `_xlfn.` and
 * `_xlws.` prefixes are ignored.
 *
 * Every word that isn't a function name, a number, TRUE, or FALSE counts as
 * reading cells, defined names and LET variables included, so a formula is
 * never said to catch an error it might pass on.
 */
export function formula_error_catching(formula: string): FormulaErrorCatching {
    if (!ERROR_CATCHING_CALL.test(formula)) return CATCHES_NOTHING;
    /** One open `(` or `{`: whether it catches errors, and which argument the scan is in. */
    const frames: { catches: 'every' | 'first' | 'none'; argument: number; array: boolean }[] = [];
    const guarding = (frame: (typeof frames)[number]) =>
        frame.catches === 'every' || (frame.catches === 'first' && frame.argument === 0);
    /** Open frames that catch errors at the scan position. */
    let guards = 0;
    let ref_errors = 0;
    let reads = 0;
    // Operands outside every catching position.
    let loose_ref_errors = 0;
    let loose_reads = 0;
    const operand = (ref_error: boolean) => {
        if (ref_error) {
            ref_errors += 1;
            if (guards === 0) loose_ref_errors += 1;
        } else {
            reads += 1;
            if (guards === 0) loose_reads += 1;
        }
    };
    let index = formula.startsWith('=') ? 1 : 0;
    while (index < formula.length) {
        const char = formula[index]!;
        const span_end = opaque_span_end_at(formula, index);
        if (span_end !== undefined) {
            // A quoted sheet name or a bracketed span names cells; a string doesn't.
            if (char !== '"') operand(false);
            index = span_end;
            continue;
        }
        if (char === '#') {
            ERROR_LITERAL.lastIndex = index;
            const literal = ERROR_LITERAL.exec(formula)?.[0];
            if (literal?.toUpperCase() === '#REF!') operand(true);
            index += literal?.length ?? 1;
            continue;
        }
        if (word_character(char)) {
            let end = index + 1;
            while (end < formula.length && word_character(formula[end])) end += 1;
            const word = formula.slice(index, end);
            if (formula[end] === '(') {
                const name = word.toUpperCase().replace(/^(?:_XLFN\.|_XLWS\.)+/, '');
                const frame = {
                    catches: ERROR_PROOF_FUNCTIONS.has(name) ? 'every' as const
                        : name === 'IFERROR' ? 'first' as const : 'none' as const,
                    argument: 0,
                    array: false,
                };
                frames.push(frame);
                if (guarding(frame)) guards += 1;
                index = end + 1;
                continue;
            }
            const upper = word.toUpperCase();
            // `1:3` is a range of rows, not two numbers.
            const constant = upper === 'TRUE' || upper === 'FALSE'
                || (NUMBER_WORD.test(word) && formula[end] !== ':' && formula[index - 1] !== ':');
            if (!constant) operand(false);
            index = end;
            continue;
        }
        if (char === '(' || char === '{') {
            frames.push({ catches: 'none', argument: 0, array: char === '{' });
        } else if (char === ')' || char === '}') {
            const frame = frames.pop();
            if (frame !== undefined && guarding(frame)) guards -= 1;
        } else if (char === ',') {
            // A comma in an array constant separates its items, not arguments.
            const frame = frames[frames.length - 1];
            if (frame !== undefined && !frame.array) {
                const was = guarding(frame);
                frame.argument += 1;
                if (was && !guarding(frame)) guards -= 1;
            }
        }
        index += 1;
    }
    return Object.freeze({
        catchesRefErrors: ref_errors > 0 && loose_ref_errors === 0,
        catchesReadErrors: ref_errors + reads > 0 && loose_ref_errors + loose_reads === 0,
    });
}

/**
 * Start of each opaque span, keyed by its end, from one forward pass of
 * {@link opaque_span_end_at}. Backward scans use it to step over a span
 * whole.
 */
function opaque_span_starts_by_end(formula: string): ReadonlyMap<number, number> {
    const starts = new Map<number, number>();
    let index = 0;
    while (index < formula.length) {
        const end = opaque_span_end_at(formula, index);
        if (end === undefined) {
            index += 1;
            continue;
        }
        starts.set(end, index);
        index = end;
    }
    return starts;
}

/**
 * End of an external-workbook reference whose `[book]` prefix is the
 * bracket span ending at `span_end`: the book, its unquoted sheet qualifier,
 * and the reference or structured reference after it, which all belong to
 * the other workbook. Excel quotes a qualifier that needs quoting together
 * with its book (`'[Book.xlsx]Sales Q1'!A1`), so that form is a quoted sheet
 * name, not this one.
 */
function external_reference_end_at(formula: string, span_end: number): number | undefined {
    const sheet = sheet_qualifier_at(formula, span_end);
    if (sheet === undefined || sheet.quoted) return undefined;
    const tail = lexed_reference_at(formula, sheet.end);
    if (tail !== undefined) {
        const end = tail.corners[tail.corners.length - 1].end;
        const colon = range_colon_at(formula, end);
        if (colon !== undefined) {
            const other = past_space(formula, colon + 1);
            // Two explicit book prefixes, as in [1]Data!A1:[1]Data!A3.
            if (formula[other] === '[' && sheet_qualifier_at(formula, opaque_span_end_at(formula, other)!)) {
                return other;
            }
        }
        return end;
    }
    return formula[sheet.end] === '[' ? opaque_span_end_at(formula, sheet.end) : sheet.end;
}

function sheet_qualifier_at(formula: string, offset: number): FormulaReferenceSheet | undefined {
    const prefix = sheet_prefix_at(formula, offset).prefix;
    return prefix === undefined ? undefined : {
        name: prefix.name,
        quoted: formula[offset] === "'",
        start: offset,
        end: offset + prefix.length,
    };
}

function reference_axis_at(
    formula: string,
    offset: number,
    parse: (value: string, offset: number) => ParsedA1Axis | undefined,
): FormulaReferenceAxis | undefined {
    const parsed = parse(formula, offset);
    if (parsed === undefined) return undefined;
    const absolute = formula[offset] === '$';
    return {
        value: parsed.value,
        absolute,
        start: absolute ? offset + 1 : offset,
        end: parsed.end,
    };
}

/** A corner after a range colon, optionally with its own sheet qualifier. */
function second_corner_at(
    formula: string,
    offset: number,
    kind: 'cell' | 'rows' | 'columns',
    sheets?: readonly string[],
): FormulaReferenceCorner | undefined {
    const sheet = sheets ? chart_sheet_at(formula, offset, sheets) : sheet_qualifier_at(formula, offset);
    const start = sheet?.end ?? offset;
    if (kind === 'cell') {
        const cell = parse_a1_cell_at(formula, start);
        if (cell === undefined) return undefined;
        const column = reference_axis_at(formula, start, parse_a1_column_at)!;
        const row = reference_axis_at(formula, column.end, parse_a1_row_at)!;
        return { start: offset, end: row.end, ...(sheet ? { sheet } : {}), row, column };
    }
    const axis = reference_axis_at(
        formula,
        start,
        kind === 'rows' ? parse_a1_row_at : parse_a1_column_at,
    );
    if (
        axis === undefined
        || identifier_continues_at(formula, axis.end)
        || formula[axis.end] === '$'
    ) return undefined;
    return {
        start: offset,
        end: axis.end,
        ...(sheet ? { sheet } : {}),
        ...(kind === 'rows' ? { row: axis } : { column: axis }),
    };
}

function formula_space(char: string | undefined): boolean {
    return char === ' ' || char === '\t' || char === '\r' || char === '\n';
}

/** Offset of a range colon at or after `offset`, past any whitespace. */
function range_colon_at(formula: string, offset: number): number | undefined {
    let index = offset;
    while (formula_space(formula[index])) index += 1;
    return formula[index] === ':' ? index : undefined;
}

/** First offset at or after `offset` that is not whitespace. */
function past_space(formula: string, offset: number): number {
    let index = offset;
    while (formula_space(formula[index])) index += 1;
    return index;
}

interface LexedReference {
    readonly kind: FormulaReferenceKind;
    readonly corners: readonly FormulaReferenceCorner[];
}

/**
 * Decompose the direct reference at `offset` into corners. The grammar is
 * {@link a1_formula_reference_at}'s, extended by a sheet qualifier on the
 * second corner (`Sheet1!A1:Sheet1!B2`) and by whitespace around the range
 * colon (`A2 : A5`). Each corner keeps its own span, so rendering keeps the
 * spacing as written.
 */
function lexed_reference_at(
    formula: string, offset: number, sheets?: readonly string[], cache_only = false,
): LexedReference | undefined {
    const sheet = sheets ? chart_sheet_at(formula, offset, sheets) : sheet_qualifier_at(formula, offset);
    const start = sheet?.end ?? offset;
    const first_corner = (axes: Pick<FormulaReferenceCorner, 'row' | 'column'>, end: number) => ({
        start: offset,
        end,
        ...(sheet ? { sheet } : {}),
        ...axes,
    });
    const base = a1_with_prefix(formula, offset, sheet && { name: sheet.name, length: sheet.end - offset });
    if (base === undefined) {
        // Only a per-corner qualifier or a spaced colon can make a whole-row
        // or whole-column range unreadable to the base grammar:
        // `Sheet1!1:Sheet1!3`, `A : C`.
        for (const kind of ['columns', 'rows'] as const) {
            const axis = reference_axis_at(
                formula,
                start,
                kind === 'rows' ? parse_a1_row_at : parse_a1_column_at,
            );
            if (axis === undefined) continue;
            const colon = range_colon_at(formula, axis.end);
            if (colon === undefined) continue;
            const second = second_corner_at(formula, past_space(formula, colon + 1), kind, sheets);
            if (second === undefined) continue;
            return {
                kind,
                corners: [
                    first_corner(kind === 'rows' ? { row: axis } : { column: axis }, axis.end),
                    second,
                ],
            };
        }
        return undefined;
    }
    const end = offset + base.length;
    const axis_range = parse_a1_axis_range_at(formula, start);
    if (axis_range !== undefined && start + axis_range.length === end) {
        const first_column = reference_axis_at(formula, start, parse_a1_column_at);
        if (first_column !== undefined && formula[first_column.end] === ':') {
            const last = reference_axis_at(formula, first_column.end + 1, parse_a1_column_at);
            if (last !== undefined && last.end === end) {
                if (cache_only && sheet && formula[end] === '!') {
                    // S!A:S!C has a second qualifier shaped like a column.
                    const second = second_corner_at(formula, first_column.end + 1, 'columns');
                    if (second?.sheet) return {
                        kind: 'columns', corners: [first_corner({ column: first_column }, first_column.end), second],
                    };
                }
                return {
                    kind: 'columns',
                    corners: [
                        first_corner({ column: first_column }, first_column.end),
                        { start: first_column.end + 1, end, column: last },
                    ],
                };
            }
        }
        const first_row = reference_axis_at(formula, start, parse_a1_row_at)!;
        const last_row = reference_axis_at(formula, first_row.end + 1, parse_a1_row_at)!;
        return {
            kind: 'rows',
            corners: [
                first_corner({ row: first_row }, first_row.end),
                { start: first_row.end + 1, end, row: last_row },
            ],
        };
    }
    const column = reference_axis_at(formula, start, parse_a1_column_at)!;
    const row = reference_axis_at(formula, column.end, parse_a1_row_at)!;
    const first = first_corner({ row, column }, row.end);
    if (row.end < end && formula[end] === '!' && sheet !== undefined) {
        // `S1!A1:S1!A3`: the base grammar took the second qualifier, named
        // like a cell, for the far corner. A qualified corner reads first.
        const second = second_corner_at(formula, row.end + 1, 'cell', sheets);
        if (second?.sheet !== undefined) return { kind: 'range', corners: [first, second] };
    }
    if (row.end < end) {
        const last_column = reference_axis_at(formula, row.end + 1, parse_a1_column_at)!;
        const last_row = reference_axis_at(formula, last_column.end, parse_a1_row_at)!;
        return {
            kind: 'range',
            corners: [first, { start: row.end + 1, end, row: last_row, column: last_column }],
        };
    }
    // The base grammar reads `A1:B2` itself, so a second corner found here
    // has its own qualifier or whitespace around the colon.
    const colon = range_colon_at(formula, end);
    if (colon !== undefined) {
        const second = second_corner_at(formula, past_space(formula, colon + 1), 'cell', sheets);
        if (second !== undefined) return { kind: 'range', corners: [first, second] };
    }
    return { kind: 'cell', corners: [first] };
}

function same_sheet_name(left: string, right: string): boolean {
    return sheet_name_key(left) === sheet_name_key(right);
}

/** Start of the range-operator operand that ends just before `colon`. */
function operand_start_before(
    formula: string,
    colon: number,
    span_starts: ReadonlyMap<number, number>,
): number {
    let index = colon;
    while (index > 0 && formula_space(formula[index - 1])) index -= 1;
    if (formula[index - 1] === ')') {
        let depth = 0;
        while (index > 0) {
            const span_start = span_starts.get(index);
            if (span_start !== undefined) {
                index = span_start;
                continue;
            }
            index -= 1;
            if (formula[index] === ')') depth += 1;
            if (formula[index] === '(' && --depth === 0) break;
        }
    }
    // The function name, sheet qualifier, or table name before it.
    while (index > 0) {
        const span_start = span_starts.get(index);
        if (span_start !== undefined && formula[span_start] !== '"') {
            index = span_start;
            continue;
        }
        if (!identifier_character(formula[index - 1]) && !/[$!\\]/.test(formula[index - 1])) break;
        index -= 1;
    }
    return index;
}

/** End of the range-operator operand that starts just after `colon`. */
function operand_end_after(formula: string, colon: number): number {
    const start = past_space(formula, colon + 1);
    const reference = lexed_reference_at(formula, start);
    if (reference !== undefined) return reference.corners[reference.corners.length - 1].end;
    let index = start;
    let depth = 0;
    while (index < formula.length) {
        const span_end = opaque_span_end_at(formula, index);
        if (span_end !== undefined) {
            index = span_end;
            continue;
        }
        const char = formula[index];
        if (char === '(') {
            depth += 1;
        } else if (char === ')') {
            if (depth === 0) return index;
            if (--depth === 0) return index + 1;
        } else if (depth === 0 && !identifier_character(char) && !/[$!\\]/.test(char)) {
            return index;
        }
        index += 1;
    }
    return index;
}

/**
 * Worksheets a range-operator construct names: every sheet qualifier in it,
 * and the formula's own worksheet (`undefined`) for an unqualified reference
 * or column reference. A function operand's result lies on the sheets its own
 * references name, as in `INDEX(Data!A:A,1):B5`. External-workbook
 * references name none of this workbook's sheets. A defined name or a table
 * could lie on any sheet, so a construct with one returns `[]`: unknown.
 */
function construct_worksheets(formula: string, start: number, end: number): (string | undefined)[] {
    const sheets = new Set<string | undefined>();
    let unknown = false;
    const add = (name: string | undefined) => {
        if (name === undefined) {
            sheets.add(undefined);
        } else if (!name.includes('[')) {
            for (const part of name.split(':')) sheets.add(part);
        }
    };
    let index = start;
    while (index < end) {
        const char = formula[index];
        const span_end = opaque_span_end_at(formula, index);
        const previous = formula[index - 1];
        if (char === '[') {
            const external_end = external_reference_end_at(formula, span_end!);
            if (external_end !== undefined) {
                index = external_end;
                continue;
            }
            // `Data![Col]` adds Data with its qualifier; `[Col]` names this
            // sheet; `Table1[Col]` names a table on any sheet.
            if (identifier_character(previous)) unknown = true;
            else if (previous !== '!') sheets.add(undefined);
            index = span_end!;
            continue;
        }
        if (identifier_character(previous) || previous === '!' || previous === ']' || previous === '#') {
            index = span_end ?? index + 1;
            continue;
        }
        const lexed = lexed_reference_at(formula, index);
        if (lexed !== undefined) {
            add(lexed.corners[0].sheet?.name);
            if (lexed.corners[1]?.sheet !== undefined) add(lexed.corners[1].sheet.name);
            index = lexed.corners[lexed.corners.length - 1].end;
            continue;
        }
        const qualifier = sheet_qualifier_at(formula, index);
        if (qualifier !== undefined) {
            add(qualifier.name);
            // Not a reference, so a structured reference on that sheet, or a
            // sheet-scoped defined name, which may point at any sheet.
            if (/[\p{L}_\\]/u.test(formula[qualifier.end] ?? '')) unknown = true;
            index = qualifier.end;
            continue;
        }
        if (/[\p{L}_\\]/u.test(char)) {
            let name_end = index + 1;
            while (identifier_character(formula[name_end]) || formula[name_end] === '\\') name_end += 1;
            const name = formula.slice(index, name_end);
            // A function name or a table name is not itself a reference.
            if (formula[name_end] !== '(' && formula[name_end] !== '[' && !/^(?:TRUE|FALSE)$/i.test(name)) {
                unknown = true;
            }
            index = name_end;
            continue;
        }
        index = span_end ?? index + 1;
    }
    return unknown ? [] : [...sheets];
}

const R1C1_REFERENCE = /^(?:[Rr](?:\[-?\d+\]|\d+)?[Cc](?:\[-?\d+\]|\d+)?|[Rr]\[-?\d+\]|[Cc]\[-?\d+\])/;

/** End of R1C1 reference text at `offset`, after any sheet qualifier. */
function r1c1_reference_end_at(formula: string, offset: number): number | undefined {
    const start = sheet_qualifier_at(formula, offset)?.end ?? offset;
    const match = formula.slice(start, start + 24).match(R1C1_REFERENCE);
    if (match === null) return undefined;
    const end = start + match[0].length;
    return identifier_character(formula[end]) || formula[end] === '(' || formula[end] === '['
        ? undefined
        : end;
}

/** An unquoted 3D prefix such as `Sheet1:Sheet3!`, returned with both names. */
function unquoted_3d_prefix_at(
    formula: string,
    offset: number,
): { readonly first: string; readonly last: string; readonly end: number } | undefined {
    // Unquoted names start with any letter, as in `sheet_prefix_at`:
    // `Übersicht:Abschluss!B2`.
    const first = formula.codePointAt(offset);
    if (first === undefined || !/[\p{L}_\\]/u.test(String.fromCodePoint(first))) return undefined;
    let index = offset + String.fromCodePoint(first).length;
    while (index < formula.length) {
        const code_point = formula.codePointAt(index)!;
        const char = String.fromCodePoint(code_point);
        if (char !== '\\' && !identifier_character(char)) break;
        index += char.length;
    }
    if (formula[index] !== ':') return undefined;
    const last = sheet_qualifier_at(formula, index + 1);
    if (last === undefined || last.quoted) return undefined;
    return { first: formula.slice(offset, index), last: last.name, end: last.end };
}

/**
 * Lex every direct A1 reference with its corners as written, and report
 * every construct that a structural change could not adjust. Strings,
 * external-workbook references, and structured references are skipped, not
 * reported. Formula Anchors, the structural support scan, and the writer
 * share this one reading of a formula.
 */
export function formula_reference_tokens(
    formula: string,
    // A validation source like A1# follows the spill anchor on a cut.
    // Structural callers still need to know that the spill extent is unknown.
    options?: { readonly includeSpillAnchors?: boolean; readonly cacheOnly?: boolean },
): FormulaReferenceLex {
    const references: FormulaReferenceToken[] = [];
    const issues: FormulaReferenceIssue[] = [];
    let index = formula.startsWith('=') ? 1 : 0;
    let span_starts: ReadonlyMap<number, number> | undefined;
    const report = (
        kind: FormulaReferenceIssueKind,
        start: number,
        end: number,
        worksheets: readonly (string | undefined)[],
    ) => {
        issues.push({ kind, start, end, worksheets });
        index = Math.max(end, index + 1);
    };
    const range_operand = (colon: number, first_operand_start: number) => {
        // Cache collection only needs to know an operand is unresolved.
        // Don't walk back through nested calls for diagnostic spans.
        if (options?.cacheOnly) {
            report('rangeOperand', first_operand_start, colon + 1, []);
            return;
        }
        span_starts ??= opaque_span_starts_by_end(formula);
        const issue_start = Math.min(
            first_operand_start,
            operand_start_before(formula, colon, span_starts),
        );
        let issue_end = colon + 1;
        for (
            let next: number | undefined = colon;
            next !== undefined;
            next = range_colon_at(formula, issue_end)
        ) {
            issue_end = Math.max(next + 1, operand_end_after(formula, next));
        }
        report(
            'rangeOperand',
            issue_start,
            issue_end,
            construct_worksheets(formula, issue_start, issue_end),
        );
    };
    const tail_end = (offset: number) => {
        const tail = lexed_reference_at(formula, offset);
        return tail === undefined ? offset : tail.corners[tail.corners.length - 1].end;
    };
    while (index < formula.length) {
        const char = formula[index];
        const span_end = opaque_span_end_at(formula, index);
        if (char === '"') {
            index = span_end!;
            continue;
        }
        if (char === '[') {
            // `[1]Sheet1!A1:B2`: the reference after the book belongs to it.
            index = external_reference_end_at(formula, span_end!) ?? span_end!;
            continue;
        }
        if (char === ':') {
            // A range operator outside every reference token, such as
            // `INDEX(A:A,1):INDEX(B:B,2)` or `Total:B5`.
            range_operand(index, index);
            continue;
        }
        const previous = formula[index - 1];
        // By code point: a combining mark outside the BMP (`Cost𝆅A1`) still
        // continues the name before it.
        if (identifier_character(code_point_before(formula, index)) || previous === ']' || previous === '!') {
            index = span_end ?? index + 1;
            continue;
        }
        // A quote here opens a sheet qualifier, so it is lexed as one.
        const lexed = lexed_reference_at(formula, index, undefined, options?.cacheOnly);
        if (lexed === undefined) {
            const three_d = unquoted_3d_prefix_at(formula, index);
            if (three_d !== undefined) {
                report('threeDimensional', index, tail_end(three_d.end), [three_d.first, three_d.last]);
                continue;
            }
            const r1c1_end = r1c1_reference_end_at(formula, index);
            if (r1c1_end !== undefined) {
                report('r1c1', index, r1c1_end, [sheet_qualifier_at(formula, index)?.name]);
                continue;
            }
            index = span_end ?? index + 1;
            continue;
        }
        const start = index;
        const end = lexed.corners[lexed.corners.length - 1].end;
        const [first, second] = lexed.corners;
        const first_sheet = first.sheet?.name;
        if (first_sheet !== undefined && first_sheet.includes('[')) {
            // A quoted external-workbook reference: `'[Book.xlsx]Sheet1'!A1`.
            // Worksheet names cannot contain brackets.
            index = end;
            continue;
        }
        if (
            second?.sheet !== undefined
            && (first_sheet === undefined || !same_sheet_name(first_sheet, second.sheet.name))
        ) {
            // `S1:Sheet3!A1` may also be a 3D reference from a sheet named S1.
            const first_text = first_sheet === undefined
                ? [formula.slice(first.start, first.end)]
                : [];
            report('mixedSheets', start, end, [first_sheet, ...first_text, second.sheet.name]);
            continue;
        }
        if (first_sheet !== undefined && first_sheet.includes(':')) {
            report('threeDimensional', start, end, first_sheet.split(':'));
            continue;
        }
        if (formula[end] === '!') {
            // A cell- or column-shaped 3D prefix such as `S1:S3!A1` names its
            // bounding sheets with its corners' text. Any other shape is
            // unknown, so it names every sheet.
            const bounds = first.sheet === undefined && second !== undefined
                ? [formula.slice(first.start, first.end), formula.slice(second.start, second.end)]
                : [];
            report('threeDimensional', start, tail_end(end + 1), bounds);
            continue;
        }
        if (options?.cacheOnly && second && (formula[end] === '#' || formula[past_space(formula, end)] === '(')) {
            report('rangeOperand', start, end, []);
            continue;
        }
        if (formula[end] === '#' && !(options?.includeSpillAnchors && lexed.kind === 'cell')) {
            report('spill', start, end + 1, [first_sheet]);
            continue;
        }
        const colon = range_colon_at(formula, end);
        if (colon !== undefined) {
            // `B5:INDEX(A:A,2)` or `A1:B2:C3`.
            range_operand(colon, start);
            continue;
        }
        references.push({
            kind: lexed.kind,
            start,
            end,
            ...(first_sheet !== undefined ? { sheetName: first_sheet } : {}),
            corners: lexed.corners,
        });
        index = end;
    }
    return { references, issues };
}

// A quoted qualifier can include the current workbook index inside
// its quotes. Leave other indices intact so foreign references stay external.
function local_sheet_qualifier(name: string): string {
    return name.startsWith('[0]') ? name.slice(3) : name;
}

/** Chart operands use the formula lexer's original UTF-16 offsets. A chart
 * writer may explicitly qualify this workbook with [0], or omit quotes on
 * a sheet that isn't an identifier. Accept the latter only for a real tab. */
function chart_sheet_at(text: string, start: number, sheets: readonly string[]): FormulaReferenceSheet | undefined {
    const offset = text.startsWith('[0]', start) ? start + 3 : start;
    const sheet = sheet_qualifier_at(text, offset);
    if (sheet) return { ...sheet, start, name: local_sheet_qualifier(sheet.name) };
    // Only a quoted qualifier can cross a union delimiter. Limit this
    // fallback to one operand, allowing two UTF-16 units per sheet-name character (31 max).
    const limit = Math.min(text.length, offset + 63);
    for (let i = offset; i < limit; i++) {
        if (',()'.includes(text[i])) return;
        if (text[i] !== '!') continue;
        const name = text.slice(offset, i);
        if (find_sheet_index(sheets, name) < 0) return;
        return { name, start, end: i + 1, quoted: false };
    }
}

/** Chart sources are unions of references, names and opaque operands.
 * Read strings, escaped qualifiers, structured references and A1 corners
 * with the same primitives as formula_reference_tokens. */
export function chart_formula_tokens(
    formula: string, sheets: readonly string[], names: ReadonlySet<string>,
): FormulaReferenceLex & { invalid: boolean } {
    const references: FormulaReferenceToken[] = [], issues: FormulaReferenceIssue[] = [];
    let invalid = false, needOperand = true;
    let index = formula.startsWith('=') ? 1 : 0;
    while (index < formula.length) {
        const char = formula[index];
        if (formula_space(char) || char === '(' || char === ')') { index++; continue; }
        if (char === ',') {
            invalid ||= needOperand;
            needOperand = true;
            index++;
            continue;
        }
        invalid ||= !needOperand;
        needOperand = false;
        const start = index;
        const sheet = chart_sheet_at(formula, start, sheets);
        const body = sheet?.end ?? start;
        index = body;
        while (index < formula.length && !',()'.includes(formula[index])) {
            index = opaque_span_end_at(formula, index) ?? index + 1;
        }
        const operand = formula.slice(body, index).trimEnd();
        const end = body + operand.length;
        if (!operand) { invalid = true; continue; }
        if (sheet?.name.includes('[') || formula[start] === '[' && !sheet
            || operand === '#REF!' || formula[body] === '"' && opaque_span_end_at(formula, body) === end
            || names.has(sheet_name_key(operand))) continue;

        const lexed = lexed_reference_at(formula, start, sheets);
        const last = lexed?.corners.at(-1);
        if (lexed && last && (last.end === end || last.end + 1 === end && formula[last.end] === '#')
            && !sheet?.name.includes(':') && (!last.sheet || sheet && same_sheet_name(sheet.name, last.sheet.name))) {
            references.push({ start, end: last.end, kind: lexed.kind, corners: lexed.corners, sheetName: sheet?.name });
            continue;
        }
        // The general lexer diagnoses unsupported ranges, 3D and R1C1
        // references so callers can still test whether the cut reaches them.
        const parsed = formula_reference_tokens(formula.slice(start, end));
        if (parsed.issues.length) {
            for (const issue of parsed.issues) issues.push({ ...issue, start: start + issue.start, end: start + issue.end });
            continue;
        }
        // Unresolved ordinary names and structured references are opaque.
        let cursor = body;
        for (const ch of operand) {
            if (!identifier_character(ch) && ch !== '?') break;
            cursor += ch.length;
        }
        if (cursor !== end && !(formula[cursor] === '[' && opaque_span_end_at(formula, cursor) === end)) invalid = true;
    }
    return { references, issues, invalid: invalid || needOperand };
}

/** Backward-compatible projection used by worksheet-only callers and tests. */
export function local_a1_formula_references(
    formula: string,
    sheet_name: string,
): A1FormulaReference[] {
    return a1_formula_references(formula).flatMap((reference) => {
        if (
            reference.sheetName !== undefined
            && !same_sheet_name(reference.sheetName, sheet_name)
        ) return [];
        return [{
            firstRow: reference.firstRow,
            firstColumn: reference.firstColumn,
            lastRow: reference.lastRow,
            lastColumn: reference.lastColumn,
        }];
    });
}

export interface WorkbookA1FormulaReference {
    readonly sourceSheetIndex: number;
    readonly firstRow: number;
    readonly firstColumn: number;
    readonly lastRow: number;
    readonly lastColumn: number;
}

/** One same-worksheet cell move, in zero-based workbook coordinates. */
export interface XlsxFormulaCellMove {
    /** Moves are applied in gesture order. */
    readonly order?: number;
    readonly sheetIndex: number;
    readonly sourceRow: number;
    readonly sourceColumn: number;
    readonly destinationRow: number;
    readonly destinationColumn: number;
}

interface XlsxFormulaMoveRectangle {
    readonly sheetIndex: number;
    readonly firstRow: number;
    readonly lastRow: number;
    readonly firstColumn: number;
    readonly lastColumn: number;
    readonly rowDelta: number;
    readonly columnDelta: number;
}

function move_rectangles(moves: readonly XlsxFormulaCellMove[]): readonly XlsxFormulaMoveRectangle[] {
    const by_delta = new Map<string, XlsxFormulaCellMove[]>();
    for (const move of moves) {
        const key = `${move.sheetIndex}:${move.destinationRow - move.sourceRow}:${move.destinationColumn - move.sourceColumn}`;
        const group = by_delta.get(key) ?? [];
        group.push(move);
        by_delta.set(key, group);
    }
    const rectangles: XlsxFormulaMoveRectangle[] = [];
    for (const group of by_delta.values()) {
        let firstRow = group[0].sourceRow;
        let lastRow = firstRow;
        let firstColumn = group[0].sourceColumn;
        let lastColumn = firstColumn;
        for (const move of group) {
            firstRow = Math.min(firstRow, move.sourceRow);
            lastRow = Math.max(lastRow, move.sourceRow);
            firstColumn = Math.min(firstColumn, move.sourceColumn);
            lastColumn = Math.max(lastColumn, move.sourceColumn);
        }
        const rectangular = (lastRow - firstRow + 1) * (lastColumn - firstColumn + 1) === group.length;
        if (!rectangular) {
            for (const move of group) {
                rectangles.push({
                    sheetIndex: move.sheetIndex,
                    firstRow: move.sourceRow,
                    lastRow: move.sourceRow,
                    firstColumn: move.sourceColumn,
                    lastColumn: move.sourceColumn,
                    rowDelta: move.destinationRow - move.sourceRow,
                    columnDelta: move.destinationColumn - move.sourceColumn,
                });
            }
            continue;
        }
        const first = group[0];
        rectangles.push({
            sheetIndex: first.sheetIndex,
            firstRow,
            lastRow,
            firstColumn,
            lastColumn,
            rowDelta: first.destinationRow - first.sourceRow,
            columnDelta: first.destinationColumn - first.sourceColumn,
        });
    }
    return rectangles;
}

function moved_reference_token(
    token: string,
    reference: A1FormulaReference,
    source_sheet_index: number,
    rectangles: readonly XlsxFormulaMoveRectangle[],
): string | undefined {
    // Whole-row and whole-column references cannot be wholly contained by a
    // finite cell move, so they do not follow it.
    const prefix_length = sheet_prefix_at(token, 0).prefix?.length ?? 0;
    const coordinates = token.slice(prefix_length).match(
        /^(\$?)([A-Za-z]{1,3})(\$?)([1-9]\d*)(?::(\$?)([A-Za-z]{1,3})(\$?)([1-9]\d*))?$/,
    );
    if (!coordinates) return undefined;

    const rectangle = rectangles.find((move) => move.sheetIndex === source_sheet_index
        && reference.firstRow >= move.firstRow
        && reference.lastRow <= move.lastRow
        && reference.firstColumn >= move.firstColumn
        && reference.lastColumn <= move.lastColumn);
    if (rectangle === undefined) return undefined;
    const final_row_delta = rectangle.rowDelta;
    const final_column_delta = rectangle.columnDelta;

    const shifted = (
        column_absolute: string,
        column: string,
        row_absolute: string,
        row: string,
    ): string => `${column_absolute}${column_letters(column_index(column) + final_column_delta)}`
        + `${row_absolute}${Number(row) + final_row_delta}`;
    const first = shifted(coordinates[1], coordinates[2], coordinates[3], coordinates[4]);
    const last = coordinates[5] === undefined
        ? ''
        : `:${shifted(coordinates[5], coordinates[6], coordinates[7], coordinates[8])}`;
    return token.slice(0, prefix_length) + first + last;
}

/**
 * Retarget references whose entire referenced cell or range moved.
 *
 * Unlike copy translation, `$` markers do not pin a reference during a move:
 * Excel keeps the markers but changes the address so the reference continues
 * to identify the moved cells.
 */
/** A lexed cell or range reference's text with every corner shifted. */
function shifted_reference_text(
    formula: string,
    token: FormulaReferenceToken,
    row_delta: number,
    column_delta: number,
): string {
    let out = '';
    let written = token.start;
    for (const corner of token.corners) {
        const column = corner.column!;
        const row = corner.row!;
        out += formula.slice(written, column.start)
            + column_letters(column.value + column_delta)
            + formula.slice(column.end, row.start)
            + String(row.value + row_delta);
        written = row.end;
    }
    return out + formula.slice(written, token.end);
}

/**
 * The end of every range operand chained with `:` after a reference that
 * ends at `offset`, or `offset` when none follows.
 */
function range_operands_end(formula: string, offset: number): number {
    let end = offset;
    for (let colon = range_colon_at(formula, end); colon !== undefined; colon = range_colon_at(formula, end)) {
        const next = lexed_reference_at(formula, past_space(formula, colon + 1));
        if (next === undefined) return end;
        end = next.corners[next.corners.length - 1].end;
    }
    return end;
}

/** The end of the reference after a 3D qualifier that ends at `offset`, with its chained operands. */
function three_d_reference_end(formula: string, offset: number): number {
    const tail = lexed_reference_at(formula, offset);
    return tail === undefined ? offset : range_operands_end(formula, tail.corners[tail.corners.length - 1].end);
}

function retarget_moved_a1_formula_with_map(
    formula: string,
    formula_sheet_index: number,
    sheet_names: readonly string[],
    rectangles: readonly XlsxFormulaMoveRectangle[],
): string {
    if (rectangles.length === 0) return formula;
    const colons = formula.includes(':');
    let out = '';
    let index = 0;
    while (index < formula.length) {
        const char = formula[index];
        if (char === '"') {
            const start = index++;
            while (index < formula.length) {
                if (formula[index] !== '"') {
                    index += 1;
                    continue;
                }
                if (formula[index + 1] === '"') {
                    index += 2;
                    continue;
                }
                index += 1;
                break;
            }
            out += formula.slice(start, index);
            continue;
        }
        if (char === '[') {
            // A structured reference, copied whole, or another workbook's
            // `[1]Sheet1!A1`, whose cells a cut in this one never moves.
            const span_end = opaque_span_end_at(formula, index) ?? formula.length;
            const end = external_reference_end_at(formula, span_end) ?? span_end;
            out += formula.slice(index, end);
            index = end;
            continue;
        }
        if (
            identifier_character(code_point_before(formula, index))
            || formula[index - 1] === '!'
            || formula[index - 1] === ']'
            || formula[index - 1] === ':'
        ) {
            out += char;
            index += 1;
            continue;
        }
        if (colons) {
            // A range is one reference however it is spelled (`A1:A3`,
            // `A1 : A3`, `S!A1:S!A3`): it moves only when its whole area
            // moved, both corners together. A 3D reference (`S1:S3!A1`, whose
            // sheet names can look like cells) or one whose corners name two
            // sheets (`S1:Sheet3!A1`, maybe 3D from a sheet S1) spans
            // worksheets and never follows a cut, so it is copied whole,
            // with any range after it. One reference is lexed at a time, so
            // the scan stays linear however operands nest.
            const lexed = lexed_reference_at(formula, index);
            const three_d = lexed === undefined ? unquoted_3d_prefix_at(formula, index) : undefined;
            if (three_d !== undefined) {
                const end = three_d_reference_end(formula, three_d.end);
                out += formula.slice(index, end);
                index = end;
                continue;
            }
            if (lexed !== undefined && lexed.kind !== 'cell') {
                const corners = lexed.corners;
                const end = corners[corners.length - 1].end;
                const first_sheet = corners[0].sheet?.name;
                const second_sheet = corners[1]?.sheet?.name;
                const spans_sheets = (second_sheet !== undefined
                    && (first_sheet === undefined || !same_sheet_name(first_sheet, second_sheet)))
                    || first_sheet?.includes(':') === true;
                if (formula[end] === '!' || spans_sheets || first_sheet?.includes('[') === true) {
                    const stop = formula[end] === '!'
                        ? three_d_reference_end(formula, end + 1)
                        : range_operands_end(formula, end);
                    out += formula.slice(index, stop);
                    index = stop;
                    continue;
                }
                const sheet_index = first_sheet === undefined
                    ? formula_sheet_index
                    : find_sheet_index(sheet_names, first_sheet);
                // Whole rows and columns never follow a finite move.
                const rectangle = lexed.kind !== 'range' || sheet_index < 0
                    ? undefined
                    : rectangles.find((move) => move.sheetIndex === sheet_index
                        && corners.every((corner) => corner.row!.value - 1 >= move.firstRow
                            && corner.row!.value - 1 <= move.lastRow
                            && corner.column!.value - 1 >= move.firstColumn
                            && corner.column!.value - 1 <= move.lastColumn));
                // A cut onto itself leaves the range as written, case and all.
                out += rectangle === undefined || (rectangle.rowDelta === 0 && rectangle.columnDelta === 0)
                    ? formula.slice(index, end)
                    : shifted_reference_text(
                        formula,
                        { kind: lexed.kind, start: index, end, corners },
                        rectangle.rowDelta,
                        rectangle.columnDelta,
                    );
                index = end;
                continue;
            }
        }
        const parsed = a1_formula_reference_at(formula, index);
        if (!parsed) {
            const end = Math.max(index + 1, sheet_prefix_at(formula, index).scannedEnd);
            out += formula.slice(index, end);
            index = end;
            continue;
        }
        const source_sheet_index = parsed.reference.sheetName === undefined
            ? formula_sheet_index
            : find_sheet_index(sheet_names, parsed.reference.sheetName);
        const token = formula.slice(index, index + parsed.length);
        out += source_sheet_index < 0
            ? token
            : moved_reference_token(token, parsed.reference, source_sheet_index, rectangles) ?? token;
        index += parsed.length;
    }
    return out;
}

/** Compile a move set once for retargeting every formula in a workbook. */
export function compile_a1_formula_move_retargeter(
    sheet_names: readonly string[],
    cell_moves: readonly XlsxFormulaCellMove[],
): (
    formula: string,
    formula_sheet_index: number,
    after_order?: number,
    through_order?: number,
) => string {
    const operations = new Map<number, XlsxFormulaCellMove[]>();
    for (const move of cell_moves) {
        const order = move.order ?? 0;
        const operation = operations.get(order) ?? [];
        operation.push(move);
        operations.set(order, operation);
    }
    const ordered_with_order = [...operations.entries()]
        .sort(([left], [right]) => left - right)
        .map(([order, operation]) => ({ order, rectangles: move_rectangles(operation) }));
    return (
        formula,
        formula_sheet_index,
        after_order = Number.NEGATIVE_INFINITY,
        through_order = Number.POSITIVE_INFINITY,
    ) => ordered_with_order.reduce(
        (current, operation) => operation.order <= after_order || operation.order > through_order
            ? current : retarget_moved_a1_formula_with_map(
            current,
            formula_sheet_index,
            sheet_names,
            operation.rectangles,
        ),
        formula,
    );
}

export function retarget_moved_a1_formula(
    formula: string,
    formula_sheet_index: number,
    sheet_names: readonly string[],
    cell_moves: readonly XlsxFormulaCellMove[],
): string {
    return compile_a1_formula_move_retargeter(sheet_names, cell_moves)(
        formula,
        formula_sheet_index,
    );
}

/** Resolve supported A1 qualifiers once against the workbook's sheet slots. */
export function workbook_a1_formula_references(
    formula: string,
    formula_sheet_index: number,
    sheet_names: readonly string[],
    scan?: { needsRangeTokens?: boolean; skip?: ReadonlyMap<number, number> },
): WorkbookA1FormulaReference[] {
    return a1_formula_references(formula, scan).flatMap((reference) => {
        const source_sheet_index = reference.sheetName === undefined
            ? formula_sheet_index
            : find_sheet_index(sheet_names, reference.sheetName);
        if (source_sheet_index < 0 || source_sheet_index >= sheet_names.length) return [];
        return [{
            sourceSheetIndex: source_sheet_index,
            firstRow: reference.firstRow,
            firstColumn: reference.firstColumn,
            lastRow: reference.lastRow,
            lastColumn: reference.lastColumn,
        }];
    });
}

/** Normalize a direct reference without losing whole-row or whole-column extents. */
export function workbook_range_reference(
    token: FormulaReferenceToken, sourceSheetIndex: number,
): WorkbookA1FormulaReference {
    const [a, b = a] = token.corners;
    return {
        sourceSheetIndex,
        firstRow: a.row && b.row ? Math.min(a.row.value, b.row.value) - 1 : 0,
        lastRow: a.row && b.row ? Math.max(a.row.value, b.row.value) - 1 : MAX_ROW - 1,
        firstColumn: a.column && b.column ? Math.min(a.column.value, b.column.value) - 1 : 0,
        lastColumn: a.column && b.column ? Math.max(a.column.value, b.column.value) - 1 : MAX_COLUMN - 1,
    };
}

/**
 * SUMIF and AVERAGEIF read from the top left of the third argument over
 * the shape of the first. Match whole arguments against the existing token
 * spans. Walking all calls together avoids rescanning nested expressions.
 * An unresolved operand leaves the owner dependent on any workbook edit.
 */
export function resized_formula_references(
    formula: string, calls: readonly number[], tokens: readonly FormulaReferenceToken[],
    sheet_index: number, sheet_names: readonly string[],
): { ranges: WorkbookA1FormulaReference[]; oversized: Map<number, number> } | undefined {
    const by_start = new Map(tokens.map(token => [token.start, token]));
    const argument = (separator: number, end: number) => {
        const token = by_start.get(past_space(formula, separator + 1));
        if (!token || past_space(formula, token.end) !== end) return undefined;
        const sheet = token.sheetName === undefined ? sheet_index : find_sheet_index(sheet_names, token.sheetName);
        return sheet < 0 ? undefined : { token, area: workbook_range_reference(token, sheet) };
    };
    const ranges: WorkbookA1FormulaReference[] = [];
    const oversized = new Map<number, number>();
    // Record delimiters only at the call's own depth. Other parentheses
    // and array constants shield their commas from the enclosing call.
    const frames: (number[] | undefined)[] = [];
    let next = 0;
    for (let i = calls[0]; i < formula.length; i++) {
        const span = opaque_span_end_at(formula, i);
        if (span !== undefined) {
            i = span - 1;
            continue;
        }
        const char = formula[i];
        if (char === '(' || char === '{') {
            if (i === calls[next]) {
                frames.push([i]);
                next++;
            } else frames.push(undefined);
        } else if (char === ',' || char === ';') {
            frames.at(-1)?.push(i);
        } else if (char === ')' || char === '}') {
            const args = frames.pop();
            if (!args) continue;
            if (args.length !== 2 && args.length !== 3) return undefined;
            const criteria = argument(args[0], args[1]);
            if (!criteria) return undefined;
            if (args.length === 2) continue; // The criteria range supplies the values too.
            const values = argument(args[2], i);
            if (!values) return undefined;
            const { area, token } = values;
            const lastRow = Math.min(MAX_ROW - 1, area.firstRow + criteria.area.lastRow - criteria.area.firstRow);
            const lastColumn = Math.min(MAX_COLUMN - 1, area.firstColumn + criteria.area.lastColumn - criteria.area.firstColumn);
            ranges.push({ ...area, lastRow, lastColumn });
            if (lastRow < area.lastRow || lastColumn < area.lastColumn) oversized.set(token.start, token.end);
        }
    }
    return next === calls.length && !frames.some(Boolean) ? { ranges, oversized } : undefined;
}

/** Recognize a real sheet span without expanding it across workbook tabs. */
export function three_d_formula_issues(formula: string, lex?: FormulaReferenceLex): FormulaReferenceIssue[] {
    // Every 3D form has a `:` before a `!`; most formulas have neither.
    const colon = formula.indexOf(':');
    if (colon < 0 || formula.indexOf('!', colon) < 0) return [];
    return (lex ?? formula_reference_tokens(formula)).issues.flatMap((issue) => {
        if (issue.kind === 'threeDimensional') return [issue];
        // `S1:Orders!B2` lexes as a range from cell S1, but Excel reads it as
        // a span from the worksheet named S1.
        const [own, first, last] = issue.worksheets;
        return issue.kind === 'mixedSheets' && issue.worksheets.length === 3
            && own === undefined && first !== undefined && last !== undefined
            ? [{ ...issue, worksheets: [first, last] }]
            : [];
    });
}

/**
 * The cells a formula reads through 3D references, which
 * {@link workbook_a1_formula_references} leaves out.
 *
 * `Sales:Orders!B2` reads the same cells on every worksheet from the first
 * named to the last, in tab order, so it is listed once for each of them. A
 * span whose ends do not both name a worksheet here, or whose cells are not a
 * plain A1 reference, covers every worksheet or every cell, since what it
 * reads is unknown. Areas `workbook_a1_formula_references` already lists for
 * the formula are left out.
 */
export function workbook_3d_formula_references(
    formula: string,
    formula_sheet_index: number,
    sheet_names: readonly string[],
): WorkbookA1FormulaReference[] {
    const issues = three_d_formula_issues(formula);
    if (issues.length === 0) return [];
    const direct = workbook_a1_formula_references(formula, formula_sheet_index, sheet_names);
    return resolve_3d_references(formula, sheet_names, issues, new Set(direct.map(workbook_reference_key)));
}

export function resolve_3d_references(
    formula: string,
    sheet_names: readonly string[],
    issues: readonly FormulaReferenceIssue[],
    seen: Set<string>,
): WorkbookA1FormulaReference[] {
    const resolved: WorkbookA1FormulaReference[] = [];
    for (const issue of issues) {
        for (const reference of three_d_references(formula, issue, sheet_names)) {
            const key = workbook_reference_key(reference);
            if (seen.has(key)) continue;
            seen.add(key);
            resolved.push(reference);
        }
    }
    return resolved;
}

export function workbook_reference_key(reference: WorkbookA1FormulaReference): string {
    return `${reference.sourceSheetIndex}:${reference.firstRow}:${reference.firstColumn}:`
        + `${reference.lastRow}:${reference.lastColumn}`;
}

function three_d_references(
    formula: string,
    issue: FormulaReferenceIssue,
    sheet_names: readonly string[],
): WorkbookA1FormulaReference[] {
    if (sheet_names.length === 0) return [];
    // The cells follow the last `!` of the span: a sheet name may hold one
    // when quoted, but the A1 text after it cannot.
    const bang = formula.lastIndexOf('!', issue.end - 1);
    const cells = bang >= issue.start ? a1_formula_reference_at(formula, bang + 1) : undefined;
    // Cells the A1 token does not cover to the end of the span, such as
    // `A1 : B2`, are unknown.
    const area = cells === undefined || bang + 1 + cells.length !== issue.end
        || cells.reference.sheetName !== undefined
        ? { firstRow: 0, firstColumn: 0, lastRow: MAX_ROW - 1, lastColumn: MAX_COLUMN - 1 }
        : {
            firstRow: cells.reference.firstRow,
            firstColumn: cells.reference.firstColumn,
            lastRow: cells.reference.lastRow,
            lastColumn: cells.reference.lastColumn,
        };
    const ends = issue.worksheets.length === 2
        && issue.worksheets.every((name) => name !== undefined)
        ? issue.worksheets.map((name) => find_sheet_index(sheet_names, name!))
        : [-1];
    const [first, last] = ends.some((index) => index < 0)
        ? [0, sheet_names.length - 1]
        : [Math.min(ends[0], ends[1]), Math.max(ends[0], ends[1])];
    const references: WorkbookA1FormulaReference[] = [];
    for (let sheet = first; sheet <= last; sheet += 1) {
        references.push({ sourceSheetIndex: sheet, ...area });
    }
    return references;
}

/**
 * Translate the relative parts of A1 references as Excel does for a shared
 * formula follower. String literals, quoted sheet names, and structured or
 * external-reference brackets are left alone.
 */
export function translate_a1_formula(
    formula: string,
    row_delta: number,
    column_delta: number,
): string {
    if (row_delta === 0 && column_delta === 0) return formula;
    const has_colon = formula.includes(':');
    let out = '';
    let index = 0;

    while (index < formula.length) {
        const char = formula[index];
        // Strings, quoted sheet names and bracketed spans are copied whole.
        // Inside brackets an apostrophe escapes the next character (as in
        // `Table1[Order '#]`), so it must not open a quoted name there.
        const span_end = opaque_span_end_at(formula, index);
        if (span_end !== undefined) {
            out += formula.slice(index, span_end);
            index = span_end;
            continue;
        }
        if (identifier_character(code_point_before(formula, index))) {
            out += char;
            index += 1;
            continue;
        }

        // An unquoted worksheet name that looks like a cell (`Q1!A2`,
        // `FY2024!B3`, `Q1:Q4!B2`) names a sheet, which never moves. Right
        // after a `!` it is a cell, as in `Q1!A1:Q1!B2`.
        const sheet_end = formula[index - 1] === '!' ? undefined : unquoted_3d_prefix_at(formula, index)?.end
            ?? (() => {
                const prefix = sheet_prefix_at(formula, index).prefix;
                return prefix === undefined ? undefined : index + prefix.length;
            })();
        if (sheet_end !== undefined) {
            out += formula.slice(index, sheet_end);
            index = sheet_end;
            continue;
        }

        // Shared whole-axis ranges need both corners translated even
        // when whitespace or a second sheet qualifier separates them.
        if (has_colon) {
            const first = reference_axis_at(formula, index, parse_a1_column_at)
                ?? reference_axis_at(formula, index, parse_a1_row_at);
            const colon = first && range_colon_at(formula, first.end);
            if (first && colon !== undefined) {
                const rows = /[0-9]/.test(formula[first.start]);
                const second = second_corner_at(formula, past_space(formula, colon + 1), rows ? 'rows' : 'columns');
                const last = second?.row ?? second?.column;
                if (last && formula[last.end] !== '!' && formula[last.end] !== '(') {
                    const translate = (axis: FormulaReferenceAxis) => translated_axis(
                        axis.absolute ? '$' : '', axis.value, rows ? row_delta : column_delta,
                        rows ? MAX_ROW : MAX_COLUMN, rows ? String : column_letters,
                    );
                    out += translate(first)
                        + formula.slice(first.end, last.start - (last.absolute ? 1 : 0))
                        + translate(last);
                    index = last.end;
                    continue;
                }
            }
        }

        const match = formula.slice(index).match(/^(\$?)([A-Za-z]{1,3})(\$?)([1-9]\d*)/);
        if (!match) {
            out += char;
            index += 1;
            continue;
        }
        const next = code_point_at(formula, index + match[0].length);
        const source_column = column_index(match[2]);
        const source_row = Number(match[4]);
        if (
            source_column < 1
            || source_column > MAX_COLUMN
            || source_row > MAX_ROW
            || identifier_character(next)
            || next === '('
            || next === '$'
            || next === '!'
        ) {
            out += char;
            index += 1;
            continue;
        }

        const target_column = match[1] === '$'
            ? source_column
            : source_column + column_delta;
        const target_row = match[3] === '$'
            ? source_row
            : source_row + row_delta;
        if (target_column < 1 || target_column > MAX_COLUMN || target_row < 1 || target_row > MAX_ROW) {
            out += '#REF!';
        } else {
            out += `${match[1]}${column_letters(target_column)}${match[3]}${target_row}`;
        }
        index += match[0].length;
    }
    return out;
}

/**
 * Which references in a formula stored outside a cell follow a cut. A defined
 * name or an Excel table's calculated column is a pattern many cells share,
 * and a relative part of a reference names different cells for each of them,
 * so only references that name the same cells for every user move: fully
 * absolute ones for a name (`'absolute'`), and row-absolute ones for a
 * calculated column (`'rows-absolute'`), whose users all sit in one column.
 */
export type XlsxMetadataMoveEligibility = 'absolute' | 'rows-absolute';

interface MetadataMoveCandidate {
    readonly order: number;
    readonly rectangle: XlsxFormulaMoveRectangle;
}

/** A cut's moves, indexed once per Save for every name and table formula. */
export interface XlsxMetadataMoveIndex {
    readonly sheetNames: readonly string[];
    /**
     * Per sheet, every moved cell by `row:column`, with the gestures whose
     * rectangle covered it in ascending order. As large as the moves.
     */
    readonly bySheet: ReadonlyMap<number, ReadonlyMap<string, readonly MetadataMoveCandidate[]>>;
    /** The cell-formula retargeter over the same moves. */
    readonly retargetCellFormula: (formula: string, formula_sheet_index: number) => string;
}

let metadata_move_lookups = 0;
/** How many move candidates the metadata retargeter has examined, for tests. */
export function metadata_move_lookups_for_tests(): number {
    return metadata_move_lookups;
}

export function compile_metadata_move_index(
    sheet_names: readonly string[],
    cell_moves: readonly XlsxFormulaCellMove[],
): XlsxMetadataMoveIndex {
    const operations = new Map<number, XlsxFormulaCellMove[]>();
    for (const move of cell_moves) {
        const order = move.order ?? 0;
        const operation = operations.get(order) ?? [];
        operation.push(move);
        operations.set(order, operation);
    }
    const by_sheet = new Map<number, Map<string, MetadataMoveCandidate[]>>();
    for (const [order, operation] of [...operations.entries()].sort(([left], [right]) => left - right)) {
        for (const rectangle of move_rectangles(operation)) {
            let cells = by_sheet.get(rectangle.sheetIndex);
            if (cells === undefined) {
                cells = new Map();
                by_sheet.set(rectangle.sheetIndex, cells);
            }
            // A rectangle covers exactly the cells its gesture moved.
            for (let row = rectangle.firstRow; row <= rectangle.lastRow; row += 1) {
                for (let column = rectangle.firstColumn; column <= rectangle.lastColumn; column += 1) {
                    const key = `${row}:${column}`;
                    const list = cells.get(key) ?? [];
                    list.push({ order, rectangle });
                    cells.set(key, list);
                }
            }
        }
    }
    const retarget = compile_a1_formula_move_retargeter(sheet_names, cell_moves);
    return {
        sheetNames: sheet_names,
        bySheet: by_sheet,
        retargetCellFormula: (formula, formula_sheet_index) => retarget(formula, formula_sheet_index),
    };
}

interface MetadataBounds {
    readonly firstRow: number;
    readonly lastRow: number;
    readonly firstColumn: number;
    readonly lastColumn: number;
}

/**
 * Where a cut sends an area: the total row and column shift after every
 * gesture, in order, that moved the whole area. Undefined when none did.
 * Each step looks up only the gestures that moved the area's first cell.
 */
function metadata_area_shift(
    cells: ReadonlyMap<string, readonly MetadataMoveCandidate[]>,
    bounds: MetadataBounds,
): { readonly rowDelta: number; readonly columnDelta: number } | undefined {
    let current = bounds;
    let after = Number.NEGATIVE_INFINITY;
    for (;;) {
        let next: MetadataMoveCandidate | undefined;
        const candidates = cells.get(`${current.firstRow}:${current.firstColumn}`) ?? [];
        // The first gesture after the last one applied, by binary search:
        // cuts back and forth through one cell would otherwise rescan them all.
        let low = 0;
        for (let high = candidates.length; low < high;) {
            const middle = (low + high) >>> 1;
            if (candidates[middle].order <= after) low = middle + 1;
            else high = middle;
        }
        for (let position = low; position < candidates.length; position += 1) {
            const candidate = candidates[position];
            metadata_move_lookups += 1;
            const area = candidate.rectangle;
            if (current.lastRow <= area.lastRow && current.lastColumn <= area.lastColumn) {
                next = candidate;
                break;
            }
        }
        if (next === undefined) break;
        const { rowDelta, columnDelta } = next.rectangle;
        current = {
            firstRow: current.firstRow + rowDelta,
            lastRow: current.lastRow + rowDelta,
            firstColumn: current.firstColumn + columnDelta,
            lastColumn: current.lastColumn + columnDelta,
        };
        after = next.order;
    }
    // Cut away and back again, or onto itself, the area is where it was.
    const row_delta = current.firstRow - bounds.firstRow;
    const column_delta = current.firstColumn - bounds.firstColumn;
    return row_delta === 0 && column_delta === 0 ? undefined : { rowDelta: row_delta, columnDelta: column_delta };
}

/** Excel's limit on nested levels in one formula. */
const MAX_EXCEL_NESTING = 64;

/** Whether parentheses outside strings, quoted names and brackets nest deeper than `limit`. */
export function parenthesis_depth_exceeds(formula: string, limit = MAX_EXCEL_NESTING): boolean {
    let depth = 0;
    for (let index = 0; index < formula.length;) {
        const char = formula[index];
        // Strings, quoted names and bracketed spans, as the lexer skips them.
        if (char === '"' || char === "'" || char === '[') {
            index = opaque_span_end_at(formula, index) ?? formula.length;
            continue;
        }
        if (char === '(' && ++depth > limit) return true;
        if (char === ')' && depth > 0) depth -= 1;
        index += 1;
    }
    return false;
}

/**
 * Retarget a defined name, or an Excel table's calculated column formula,
 * after a cut, and return the very same string when nothing moved.
 *
 * The formula is lexed once, and only whole reference tokens move, by
 * changing only their coordinate characters, so `$` markers, sheet
 * qualifiers and spacing stay as written. Strings, structured references and
 * other workbooks' references are never touched. A token moves when a
 * gesture moved its whole area, and it is eligible (see
 * `XlsxMetadataMoveEligibility`).
 *
 * `on_stranded` is called when the formula reads moved cells in a way this
 * can't follow: a name's relative or mixed reference to them, or a spelling
 * the lexer reports as an issue (`A1 : A3`, `A1:Other!B2`, 3D) that a cell's
 * formula would have changed. Leaving those would point the formula at the
 * emptied cells.
 *
 * `formula_sheet_index` resolves unqualified references; -1 leaves them.
 * `pattern_rows`, for a calculated column, is how many data rows share the
 * formula, which is written for the first of them: a reference with a
 * relative row then moves only when one gesture moved every data row's copy
 * of it together, as when the whole input column was cut; otherwise each
 * cell's own formula follows its cut and the pattern stays. Were the formula
 * written for some other row, only which cuts move it would differ: a cut
 * that moves every row moves the pattern the same way, and anything else
 * leaves it as written.
 */
export function retarget_moved_metadata_formula(
    formula: string,
    formula_sheet_index: number,
    index: XlsxMetadataMoveIndex,
    eligibility: XlsxMetadataMoveEligibility,
    options: { readonly patternRows?: number; readonly onStranded?: () => void } = {},
): string {
    if (index.bySheet.size === 0) return formula;
    // Excel nests formulas at most 64 levels deep. Past that, lexing range
    // operands costs time quadratic in the depth, so such a formula is only
    // checked: refused if a cell's formula would change, as before.
    if (parenthesis_depth_exceeds(formula, MAX_EXCEL_NESTING)) {
        if (index.retargetCellFormula(formula, formula_sheet_index) !== formula) options.onStranded?.();
        return formula;
    }
    const { references, issues } = formula_reference_tokens(formula);
    // Issues can nest or overlap (`((C1):D1):D1`): their union is checked,
    // each stretch once.
    const spans: { start: number; end: number }[] = [];
    for (const issue of [...issues].sort((left, right) => left.start - right.start)) {
        const last = spans[spans.length - 1];
        if (last !== undefined && issue.start < last.end) last.end = Math.max(last.end, issue.end);
        else spans.push({ start: issue.start, end: issue.end });
    }
    for (const span of spans) {
        const text = formula.slice(span.start, span.end);
        if (index.retargetCellFormula(text, formula_sheet_index) !== text) options.onStranded?.();
    }
    let out = '';
    let written = 0;
    for (const token of references) {
        if (token.kind !== 'cell' && token.kind !== 'range') continue;
        const sheet_index = token.sheetName === undefined
            ? formula_sheet_index
            : find_sheet_index(index.sheetNames, token.sheetName);
        const cells = sheet_index < 0 ? undefined : index.bySheet.get(sheet_index);
        if (cells === undefined) continue;
        const corners = token.corners;
        if (corners.some((corner) => corner.row === undefined || corner.column === undefined)) continue;
        const rows_absolute = corners.every((corner) => corner.row!.absolute);
        const columns_absolute = corners.every((corner) => corner.column!.absolute);
        // A calculated column's relative rows name a different row for each
        // data row: the box their copies cover together must move whole.
        const pattern = eligibility === 'rows-absolute' && !rows_absolute;
        const pattern_rows = options.patternRows ?? 0;
        const columns = corners.map((corner) => corner.column!.value - 1);
        const bounds = (stretch: number): MetadataBounds => {
            const rows = corners.flatMap((corner) => corner.row!.absolute
                ? [corner.row!.value - 1]
                : [corner.row!.value - 1, corner.row!.value - 1 + stretch]);
            return {
                firstRow: Math.min(...rows),
                lastRow: Math.max(...rows),
                firstColumn: Math.min(...columns),
                lastColumn: Math.max(...columns),
            };
        };
        if (eligibility === 'absolute' && !(rows_absolute && columns_absolute)) {
            if (metadata_area_shift(cells, bounds(0)) !== undefined) options.onStranded?.();
            continue;
        }
        if (pattern && pattern_rows < 1) {
            // How many rows share the pattern is unknown: one that the cut
            // would reach can't be followed.
            if (options.patternRows === undefined && metadata_area_shift(cells, bounds(0)) !== undefined) {
                options.onStranded?.();
            }
            continue;
        }
        const shift = metadata_area_shift(cells, bounds(pattern ? pattern_rows - 1 : 0));
        if (shift === undefined) continue;
        out += formula.slice(written, token.start)
            + shifted_reference_text(formula, token, shift.rowDelta, shift.columnDelta);
        written = token.end;
    }
    return written === 0 ? formula : out + formula.slice(written);
}

export interface FormulaNameUse {
    readonly key: string;
    readonly sheet?: string;
    readonly workbook: boolean;
    readonly call?: string;
    /** Opening parenthesis ordinal, unchanged by shared A1 translation. */
    readonly site?: number;
}

interface BindingFrame {
    kind: 'LET' | 'LAMBDA';
    argument: number;
    start: number;
    pending?: string;
    bound: string[];
}

export interface FormulaNameScan {
    readonly localCalls?: number[];
    readonly unreadable?: boolean;
    readonly uses: FormulaNameUse[];
    readonly references: FormulaReferenceToken[];
    readonly unsupported: boolean;
}

/**
 * Read names in expression positions, including function arguments. In a
 * definition also retain A1 corners (the $ flags matter) and flag grammar
 * we cannot bind. In a cell the ordinary dependency scans handle those.
 */
export function formula_name_uses(
    formula: string, definition = false, structured?: (selector: string, name?: string, sheet?: string) => void,
): FormulaNameScan {
    const uses: FormulaNameUse[] = [];
    const references: FormulaReferenceToken[] = [];
    let unsupported = false;
    // MS-XLSX names allow any non-ASCII character, including symbols.
    const word = /[A-Za-z_\\\u0080-\uFFFF][A-Za-z0-9_.\\?\u0080-\uFFFF]*/y;
    const number = /(?:\d+\.?\d*|\.\d+)(?:[Ee][+-]?\d+)?/y;
    const bindings = new Map<string, number>();
    const frames: (BindingFrame | undefined)[] = [];
    const localCalls: number[] = [];
    let unreadable = false;
    let site = 0;
    let next: BindingFrame | undefined;
    let i = formula.startsWith('=') ? 1 : 0;
    while (i < formula.length) {
        const char = formula[i];
        // Grouping, arrays and nested calls shield their separators from
        // outer bindings. A LET variable enters scope after its initializer.
        if (char === '(' || char === '{') {
            if (char === '(') site++;
            frames.push(next);
            next = undefined;
            i++;
            continue;
        }
        if (char === ')' || char === '}') {
            const closing = frames.pop();
            if (closing) for (const key of closing.bound) {
                const count = bindings.get(key)!;
                if (count === 1) bindings.delete(key);
                else bindings.set(key, count - 1);
            }
            i++;
            continue;
        }
        const frame = frames.at(-1);
        if (char === ',' && frame) {
            if (frame.pending && (frame.kind === 'LAMBDA' || frame.argument % 2 === 1)) {
                const key = frame.pending;
                bindings.set(key, (bindings.get(key) ?? 0) + 1);
                frame.bound.push(key);
                frame.pending = undefined;
            }
            frame.argument++;
            frame.start = past_space(formula, ++i);
            continue;
        }
        if (char === '"') {
            i = opaque_span_end_at(formula, i)!;
            continue;
        }
        const workbook = formula.startsWith('[0]!', i);
        const currentSheet = formula.startsWith('[0]', i) && sheet_prefix_at(formula, i + 3).prefix;
        if (char === '[' && !workbook && !currentSheet) {
            // A structured reference inside a definition is opaque. A
            // positive book index qualifies a foreign name or cell.
            const end = opaque_span_end_at(formula, i)!;
            const prefix = sheet_prefix_at(formula, end).prefix;
            if (formula[end] === '!' || prefix) {
                i = end + (prefix?.length ?? 1);
                word.lastIndex = i;
                i += word.exec(formula)?.[0].length ?? 0;
            } else {
                structured?.(formula.slice(i, end));
                unsupported = true;
                i = end;
            }
            continue;
        }
        if (workbook) i += 4;
        else if (currentSheet) i += 3;
        // Excel also stores current-sheet operands as !A1 or !$A1.
        if (!workbook && char === '!') i++;
        const start = i;
        const prefix = sheet_prefix_at(formula, start).prefix;
        const ref = lexed_reference_at(formula, start, undefined, true);
        // A1€ is a single name even though the A1 scanner accepts its prefix.
        if (ref && !/[?\u0080-\uFFFF]/.test(formula[ref.corners.at(-1)!.end] ?? '')) {
            const [first, last] = ref.corners;
            const sheetName = first.sheet && local_sheet_qualifier(first.sheet.name);
            i = (last ?? first).end;
            if (sheetName?.includes('[')) continue;
            const lastSheet = last?.sheet && local_sheet_qualifier(last.sheet.name);
            if (sheetName?.includes(':') || formula[i] === '!' || (lastSheet !== undefined
                && (!sheetName || !same_sheet_name(sheetName, lastSheet)))) unsupported = true;
            if (definition) references.push({ start, end: i, ...ref, ...(sheetName ? { sheetName } : {}) });
            continue;
        }
        const span = !prefix && unquoted_3d_prefix_at(formula, start);
        if (span) {
            unsupported = true;
            i = span.end;
            continue;
        }
        if (prefix) i += prefix.length;
        // A qualified Header Row operand belongs to the named worksheet,
        // even if the formula cell itself is in an Excel table.
        if (prefix && formula[i] === '[') {
            const end = opaque_span_end_at(formula, i)!;
            structured?.(formula.slice(i, end), undefined, prefix.name);
            unsupported = true;
            i = end;
            continue;
        }
        // A qualifier can precede an error operand, e.g. IFERROR(Data!#REF!,42).
        if (formula[i] === '#') {
            ERROR_LITERAL.lastIndex = i;
            const literal = ERROR_LITERAL.exec(formula);
            if (!literal) {
                unsupported = true;
                if (prefix || workbook || char === '!') unreadable = true;
            }
            i += literal?.[0].length ?? 1;
            continue;
        }
        word.lastIndex = i;
        const name = word.exec(formula)?.[0];
        if (name) {
            i += name.length;
            const sheet = prefix && local_sheet_qualifier(prefix.name);
            if (sheet?.includes('[')) continue;
            if (formula[i] === '[') {
                if (structured) {
                    const end = opaque_span_end_at(formula, i)!;
                    structured(formula.slice(i, end), sheet_name_key(name));
                    i = end;
                }
                unsupported = true;
                continue;
            }
            const key = sheet_name_key(name);
            const after = past_space(formula, i);
            const call = formula[after] === '(' ? name.toUpperCase() : undefined;
            if (!prefix && !workbook && char !== '!') {
                // The last argument is the body, even if just a name.
                if (frame && frame.start === start && formula[after] === ','
                    && (frame.kind === 'LAMBDA' || frame.argument % 2 === 0)) {
                    frame.pending = key;
                    continue;
                }
                if (key.startsWith('_xlpm.') || bindings.has(key)) {
                    if (call) localCalls.push(site);
                    continue;
                }
                if (key === 'true' || key === 'false') continue;
                const kind = call?.replace(/^(?:_XLFN\.|_XLWS\.)+/, '');
                if (kind === 'LET' || kind === 'LAMBDA') {
                    next = { kind, argument: 0, start: past_space(formula, after + 1), bound: [] };
                }
            }
            uses.push({ key, sheet, workbook, call, site: call ? site : undefined });
            continue;
        }
        if (prefix || workbook || char === '!') {
            unreadable = unsupported = true;
            continue;
        }
        if (char === "'") {
            unreadable = unsupported = true;
            i = opaque_span_end_at(formula, i)!;
            continue;
        }
        number.lastIndex = i;
        const numeric = number.exec(formula);
        if (numeric) i += numeric[0].length;
        else {
            if (!formula_space(char) && !'+-*/^%&=<>(),;{}@'.includes(char)) {
                unsupported = true;
                if (char !== ':') unreadable = true;
            }
            i++;
        }
    }
    return { uses, references, unsupported, unreadable, localCalls };
}
