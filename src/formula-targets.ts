import { a1_formula_reference_at } from './xlsx-formula';
import { sheet_name_key } from './sheet-name-key';

// ---------------------------------------------------------------------------
// Formula targets: which worksheets a formula may reference
// ---------------------------------------------------------------------------

export interface FormulaTargets {
    /** Lower-cased worksheet names named in sheet qualifiers. */
    readonly sheets: ReadonlySet<string>;
    /** A 3D qualifier such as `Sheet1:Sheet3!`, which may span any worksheet. */
    readonly everySheet: boolean;
    /** Any A1 reference without a sheet qualifier. */
    readonly unqualified: boolean;
    /** Lower-cased identifiers that might be defined names. */
    readonly identifiers: ReadonlySet<string>;
}

const IDENTIFIER_START = /[\p{L}_\\]/u;
const IDENTIFIER_PART = /[\p{L}\p{M}\p{N}_.\\]/u;

/** The whole character at `offset`, so a letter outside the BMP reads as a letter. */
function code_point_text_at(formula: string, offset: number): string {
    const code_point = formula.codePointAt(offset);
    return code_point === undefined ? '' : String.fromCodePoint(code_point);
}

/** End of a run of `IDENTIFIER_PART` characters starting at `offset`. */
function identifier_part_end(formula: string, offset: number): number {
    let end = offset;
    while (end < formula.length) {
        const char = code_point_text_at(formula, end);
        if (!IDENTIFIER_PART.test(char)) break;
        end += char.length;
    }
    return end;
}

function identifier_end(formula: string, offset: number): number {
    if (!IDENTIFIER_START.test(code_point_text_at(formula, offset))) return offset;
    return identifier_part_end(formula, offset);
}

/**
 * End of an unquoted worksheet name. The worksheet-reference grammar is not
 * the defined-name grammar: a sheet name may begin with a digit (`2024!A1`),
 * so this accepts any identifier character in the first position too.
 */
function sheet_name_end(formula: string, offset: number): number {
    return identifier_part_end(formula, offset);
}

interface Qualifier {
    readonly names: readonly string[];
    readonly length: number;
}

/** A sheet qualifier (`Sheet1!`, `'My Sheet'!`, `Sheet1:Sheet3!`) at an exact offset. */
function qualifier_at(formula: string, offset: number): Qualifier | undefined {
    if (formula[offset] === "'") {
        for (let index = offset + 1; index < formula.length; index += 1) {
            if (formula[index] !== "'") continue;
            if (formula[index + 1] === "'") { index += 1; continue; }
            if (formula[index + 1] !== '!') return undefined;
            const text = formula.slice(offset + 1, index).replace(/''/g, "'");
            // Excel forbids `:` in sheet names, so inside quotes it is a 3D span.
            return { names: text.split(':'), length: index + 2 - offset };
        }
        return undefined;
    }
    const first_end = sheet_name_end(formula, offset);
    if (first_end === offset) return undefined;
    if (formula[first_end] === '!') {
        return { names: [formula.slice(offset, first_end)], length: first_end + 1 - offset };
    }
    if (formula[first_end] === ':') {
        const second_end = sheet_name_end(formula, first_end + 1);
        if (second_end > first_end + 1 && formula[second_end] === '!') {
            return {
                names: [formula.slice(offset, first_end), formula.slice(first_end + 1, second_end)],
                length: second_end + 1 - offset,
            };
        }
    }
    return undefined;
}

function skip_string(formula: string, offset: number): number {
    let index = offset + 1;
    while (index < formula.length) {
        if (formula[index] !== '"') { index += 1; continue; }
        if (formula[index + 1] === '"') { index += 2; continue; }
        return index + 1;
    }
    return index;
}

function skip_brackets(formula: string, offset: number): number {
    let depth = 0;
    for (let index = offset; index < formula.length; index += 1) {
        const char = formula[index];
        if (char === "'" && depth > 0) { index += 1; continue; } // structured-reference escape
        if (char === '[') depth += 1;
        else if (char === ']' && --depth === 0) return index + 1;
    }
    return formula.length;
}

/**
 * Conservatively list what a formula may refer to. Strings are skipped;
 * external-workbook references (`[1]Sheet1!A1`) are not this workbook's.
 * Everything else that could be a sheet qualifier or a defined name is kept.
 */
export function formula_targets(formula: string): FormulaTargets {
    const sheets = new Set<string>();
    const identifiers = new Set<string>();
    let every_sheet = false;
    let unqualified = false;
    let qualified_next = false;
    let index = formula.startsWith('=') ? 1 : 0;
    while (index < formula.length) {
        const char = formula[index];
        if (char === '"') { index = skip_string(formula, index); qualified_next = false; continue; }
        if (char === '[') {
            const after = skip_brackets(formula, index);
            const previous = formula[index - 1];
            const external = previous === undefined || !IDENTIFIER_PART.test(previous) && previous !== ']';
            index = after;
            if (external) {
                // `[1]Sheet1!A1` or `[Book.xlsx]Sheet1!A1`: another workbook.
                const qualifier = qualifier_at(formula, index);
                if (qualifier !== undefined) {
                    index += qualifier.length;
                    const skipped = a1_formula_reference_at(formula, index);
                    if (skipped !== undefined) index += skipped.length;
                    else index = Math.max(index, identifier_end(formula, index));
                }
            }
            qualified_next = false;
            continue;
        }
        const previous = formula[index - 1];
        if (previous !== undefined && IDENTIFIER_PART.test(previous) && char !== "'") {
            index += 1;
            continue;
        }
        const qualifier = qualifier_at(formula, index);
        if (qualifier !== undefined) {
            if (qualifier.names.length > 1) every_sheet = true;
            for (const name of qualifier.names) sheets.add(sheet_name_key(name));
            index += qualifier.length;
            qualified_next = true;
            continue;
        }
        if (char === "'") { // a quoted name that is not a qualifier
            const close = formula.indexOf("'", index + 1);
            index = close === -1 ? formula.length : close + 1;
            qualified_next = false;
            continue;
        }
        const reference = a1_formula_reference_at(formula, index);
        if (reference !== undefined) {
            if (!qualified_next && reference.reference.sheetName === undefined) unqualified = true;
            index += reference.length;
            qualified_next = false;
            continue;
        }
        const end = identifier_end(formula, index);
        if (end > index) {
            identifiers.add(sheet_name_key(formula.slice(index, end)));
            index = end;
            qualified_next = false;
            continue;
        }
        if (char !== '$') qualified_next = false;
        index += 1;
    }
    return { sheets, everySheet: every_sheet, unqualified, identifiers };
}
