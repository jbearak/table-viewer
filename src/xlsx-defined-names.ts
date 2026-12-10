/**
 * The cells a formula reads through defined names (`xl/workbook.xml`
 * `<definedNames>`), for the formula dependency graph. A formula such as
 * `=Units*2` with `Units` defined as `Data!$A$2` depends on Data!A2 just as
 * `=Data!A2*2` does; without these references an edit to A2 left the
 * formula's cached result in place, stale.
 *
 * The XLSX reader and the save path both read dependencies through
 * {@link workbook_formula_dependency_references}, so they cannot disagree.
 * A missing dependency leaves a stale cache; an extra one only drops a cache
 * the calculator cannot recompute. Where a definition's meaning is uncertain,
 * this module therefore errs towards more references.
 */
import { decode_xml, find_element_section, get_attr, iter_elements_markup } from './ooxml-xml';
import { sheet_name_key } from './sheet-name-key';
import {
    MAX_WORKBOOK_FORMULA_RANGES,
    MAX_WORKBOOK_FORMULA_REFERENCES,
    MAX_XLSX_FORMULA_CHARACTERS,
} from './spreadsheet-safety';
import {
    a1_formula_references,
    find_sheet_index,
    formula_defined_name_tokens,
    formula_reference_tokens,
    workbook_a1_formula_references,
    type FormulaDefinedNameToken,
    type WorkbookA1FormulaReference,
} from './xlsx-formula';

const MAX_ROW = 1_048_576;
const MAX_COLUMN = 16_384;

/** One `<definedName>` as written: its scope is a position in `<sheets>`. */
export interface WorkbookDefinedName {
    readonly name: string;
    /** Index into the workbook's `<sheets>` list; absent for a workbook-scoped name. */
    readonly localSheetId?: number;
    readonly text: string;
}

/** Resolves the defined names a formula uses to the cells they read. */
export interface DefinedNameResolver {
    /** References the formula reaches through defined names, deduplicated. */
    references(formula: string, formula_sheet_index: number): WorkbookA1FormulaReference[];
}

export const NO_DEFINED_NAMES: DefinedNameResolver = Object.freeze({
    references: () => [],
});

/** The live `<definedNames>` section's names, definition text XML-decoded. */
export function parse_workbook_defined_names(workbook_xml: string): WorkbookDefinedName[] {
    const section = find_element_section(workbook_xml, 'definedNames');
    if (section === null) return [];
    const names: WorkbookDefinedName[] = [];
    iter_elements_markup(section.inner, 'definedName', (open_tag, inner) => {
        const name = get_attr(open_tag, 'name');
        if (name === null || name === '') return;
        const local = get_attr(open_tag, 'localSheetId');
        names.push({
            name,
            ...(local !== null && /^\d+$/.test(local) ? { localSheetId: Number(local) } : {}),
            text: decode_xml(inner),
        });
    });
    return names;
}

function reference_key(reference: WorkbookA1FormulaReference): string {
    return `${reference.sourceSheetIndex}:${reference.firstRow}:${reference.firstColumn}:`
        + `${reference.lastRow}:${reference.lastColumn}`;
}


/** A reference in a definition before its unqualified sheet is known. */
interface DefinitionReference {
    readonly sheetName?: string;
    readonly firstRow: number;
    readonly firstColumn: number;
    readonly lastRow: number;
    readonly lastColumn: number;
}

/**
 * Direct references in a definition. A relative axis (`A1` rather than
 * `$A$1`) moves with the cell that uses the name; it is read as the whole
 * row or column axis, which holds whatever cell the name lands on.
 */
function definition_references(text: string): DefinitionReference[] {
    const formula = `=${text}`;
    const out: DefinitionReference[] = [];
    const lexed_keys = new Set<string>();
    for (const token of formula_reference_tokens(formula).references) {
        const rows = token.corners.map((corner) => corner.row);
        const columns = token.corners.map((corner) => corner.column);
        const raw_rows = rows.every((axis) => axis !== undefined)
            ? rows.map((axis) => axis!.value - 1) : [0, MAX_ROW - 1];
        const raw_columns = columns.every((axis) => axis !== undefined)
            ? columns.map((axis) => axis!.value - 1) : [0, MAX_COLUMN - 1];
        const raw = {
            firstRow: Math.min(...raw_rows),
            lastRow: Math.max(...raw_rows),
            firstColumn: Math.min(...raw_columns),
            lastColumn: Math.max(...raw_columns),
        };
        lexed_keys.add(`${sheet_name_key(token.sheetName ?? '')}:${raw.firstRow}:${raw.firstColumn}:`
            + `${raw.lastRow}:${raw.lastColumn}`);
        const relative_rows = rows.some((axis) => axis !== undefined && !axis.absolute);
        const relative_columns = columns.some((axis) => axis !== undefined && !axis.absolute);
        out.push({
            ...(token.sheetName === undefined ? {} : { sheetName: token.sheetName }),
            firstRow: relative_rows ? 0 : raw.firstRow,
            lastRow: relative_rows ? MAX_ROW - 1 : raw.lastRow,
            firstColumn: relative_columns ? 0 : raw.firstColumn,
            lastColumn: relative_columns ? MAX_COLUMN - 1 : raw.lastColumn,
        });
    }
    // The tokenizer declines constructs a structural edit could not adjust,
    // such as `A1:B2:C3`; the dependency scan still reads their cells.
    for (const reference of a1_formula_references(formula)) {
        const key = `${sheet_name_key(reference.sheetName ?? '')}:${reference.firstRow}:`
            + `${reference.firstColumn}:${reference.lastRow}:${reference.lastColumn}`;
        if (!lexed_keys.has(key)) out.push(reference);
    }
    return out;
}

/**
 * Compile a workbook's defined names once. `workbook_sheet_names` is every
 * `<sheets>` entry in order, which `localSheetId` indexes; `sheet_names` is
 * the worksheet list formulas and references are resolved against.
 *
 * Each name's references are resolved once per scope it is used from and
 * reused for every formula that names it. A name that refers to other names
 * reads all of their cells; cycles stop at names already visited.
 */
export function compile_defined_name_resolver(
    names: readonly WorkbookDefinedName[],
    workbook_sheet_names: readonly string[],
    sheet_names: readonly string[],
): DefinedNameResolver {
    const entries: { readonly scope: number; readonly text: string }[] = [];
    const global = new Map<string, number>();
    const local = new Map<string, number>();
    for (const name of names) {
        let scope = -1;
        if (name.localSheetId !== undefined) {
            const sheet_name = workbook_sheet_names[name.localSheetId];
            scope = sheet_name === undefined ? -1 : find_sheet_index(sheet_names, sheet_name);
            // A name scoped to a missing sheet or a chart sheet is unreachable
            // from any worksheet formula.
            if (scope < 0) continue;
        }
        const key = sheet_name_key(name.name);
        const map = scope < 0 ? global : local;
        const map_key = scope < 0 ? key : `${scope}\u0000${key}`;
        if (map.has(map_key)) continue;
        map.set(map_key, entries.length);
        entries.push({ scope, text: name.text });
    }
    if (entries.length === 0) return NO_DEFINED_NAMES;

    const sheet_count = Math.max(1, sheet_names.length);
    const lookup = (token: FormulaDefinedNameToken, context_sheet: number): number | undefined => {
        const key = sheet_name_key(token.name);
        const sheet = token.sheetName === undefined
            ? context_sheet
            : find_sheet_index(sheet_names, token.sheetName);
        if (sheet < 0) return undefined;
        const entry = local.get(`${sheet}\u0000${key}`) ?? global.get(key);
        if (entry === undefined) return undefined;
        // A workbook-scoped name is read in the scope it is used from; a
        // sheet-scoped one in its own sheet's.
        const scope = entries[entry].scope < 0 ? context_sheet : entries[entry].scope;
        return entry * sheet_count + scope;
    };

    // Per (name, scope): direct references and the names the definition uses.
    const direct = new Map<number, {
        readonly references: readonly WorkbookA1FormulaReference[];
        readonly children: readonly number[];
    }>();
    const direct_of = (node: number) => {
        const cached = direct.get(node);
        if (cached !== undefined) return cached;
        const entry = entries[Math.floor(node / sheet_count)];
        const scope = node % sheet_count;
        let parsed: { references: WorkbookA1FormulaReference[]; children: number[] };
        // A definition longer than Excel allows is read as reaching nothing,
        // like a constant, rather than refusing a workbook that opened before
        // names were followed.
        if (entry.text === '' || entry.text.length > MAX_XLSX_FORMULA_CHARACTERS) {
            parsed = { references: [], children: [] };
        } else {
            parsed = {
                references: definition_references(entry.text).flatMap((reference) => {
                    const sheet = reference.sheetName === undefined
                        ? scope
                        : find_sheet_index(sheet_names, reference.sheetName);
                    if (sheet < 0 || sheet >= sheet_names.length) return [];
                    return [{
                        sourceSheetIndex: sheet,
                        firstRow: reference.firstRow,
                        firstColumn: reference.firstColumn,
                        lastRow: reference.lastRow,
                        lastColumn: reference.lastColumn,
                    }];
                }),
                children: formula_defined_name_tokens(`=${entry.text}`).flatMap((token) => {
                    const child = lookup(token, scope);
                    return child === undefined ? [] : [child];
                }),
            };
        }
        direct.set(node, parsed);
        return parsed;
    };

    // Names have their own allowance, apart from the workbook's formula
    // reference budget, so following them never refuses a workbook that
    // opened before they were followed. Every visit and every reference
    // collected or charged to a formula counts against it. Once it runs out,
    // later formulas get no name references: their caches can go stale, as
    // all such caches did before names were followed. Formulas are read in
    // the same order on open and on save, so both stop at the same formula.
    let work = 0;
    let references_charged = 0;
    let ranges_charged = 0;
    let exhausted = false;
    const closure = new Map<number, readonly WorkbookA1FormulaReference[]>();
    const closure_of = (start: number): readonly WorkbookA1FormulaReference[] => {
        const cached = closure.get(start);
        if (cached !== undefined) return cached;
        const visited = new Set<number>([start]);
        const stack = [start];
        const seen = new Set<string>();
        const references: WorkbookA1FormulaReference[] = [];
        while (stack.length > 0) {
            const node = stack.pop()!;
            const { references: own, children } = direct_of(node);
            work += 1 + own.length;
            if (work > MAX_WORKBOOK_FORMULA_REFERENCES) {
                exhausted = true;
                return [];
            }
            for (const reference of own) {
                const key = reference_key(reference);
                if (seen.has(key)) continue;
                seen.add(key);
                references.push(reference);
            }
            for (const child of children) {
                if (visited.has(child)) continue;
                visited.add(child);
                stack.push(child);
            }
        }
        closure.set(start, references);
        return references;
    };

    return {
        references(formula, formula_sheet_index) {
            const out: WorkbookA1FormulaReference[] = [];
            if (exhausted) return out;
            const nodes = new Set<number>();
            for (const token of formula_defined_name_tokens(formula)) {
                const node = lookup(token, formula_sheet_index);
                if (node !== undefined) nodes.add(node);
            }
            if (nodes.size === 0) return out;
            const seen = new Set<string>();
            for (const node of nodes) {
                for (const reference of closure_of(node)) {
                    const key = reference_key(reference);
                    if (seen.has(key)) continue;
                    seen.add(key);
                    out.push(reference);
                }
                if (exhausted) return [];
            }
            let ranges = 0;
            for (const reference of out) {
                if (reference.firstRow !== reference.lastRow || reference.firstColumn !== reference.lastColumn) ranges += 1;
            }
            if (
                references_charged + out.length > MAX_WORKBOOK_FORMULA_REFERENCES
                || ranges_charged + ranges > MAX_WORKBOOK_FORMULA_RANGES
            ) {
                exhausted = true;
                return [];
            }
            references_charged += out.length;
            ranges_charged += ranges;
            return out;
        },
    };
}

/**
 * Every reference a formula's cached result depends on: its direct A1
 * references, then those it reaches through defined names that it does not
 * already name directly. Only the first `direct` entries count against the
 * workbook's formula budgets; the resolver charges the rest to its own.
 */
export function workbook_formula_dependency_references(
    formula: string,
    formula_sheet_index: number,
    sheet_names: readonly string[],
    defined_names: DefinedNameResolver,
): { readonly references: WorkbookA1FormulaReference[]; readonly direct: number } {
    const references = workbook_a1_formula_references(formula, formula_sheet_index, sheet_names);
    const direct = references.length;
    const named = defined_names.references(formula, formula_sheet_index);
    if (named.length === 0) return { references, direct };
    const seen = new Set(references.map(reference_key));
    for (const reference of named) {
        if (!seen.has(reference_key(reference))) references.push(reference);
    }
    return { references, direct };
}
