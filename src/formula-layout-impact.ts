import type { PackedNumbers } from './data-source/interface';
import { formula_targets } from './formula-targets';
import { MAX_WORKBOOK_FORMULA_REFERENCES } from './spreadsheet-safety';
import { sheet_name_key } from './sheet-name-key';

/** Only name definitions and packed coordinates cross the snapshot boundary.
 * A name's ID is the index of its first definition, across all scopes. */
export interface FormulaLayoutInputs<List extends PackedNumbers = number[]> {
    definitions: { key: string; text?: string; scope: number }[];
    /** Direct worksheet edges. -1 denotes any layout change. */
    sheets: number[];
    /** Name ID, sheet, row, column. -1 denotes INDIRECT. */
    readers: List;
}

/** Collect only direct facts on open. Resolving definitions and following
 * their aliases waits until a layout or cut actually needs them. */
export class LayoutFormulaGraph {
    private readonly sheets = new Map<string, number>();
    private readonly names = new Map<string, number>();
    private readonly direct = new Map<number, Set<number>>();
    private single?: string;
    readonly inputs: FormulaLayoutInputs = { definitions: [], sheets: [], readers: [] };

    constructor(sheetNames: readonly string[]) {
        sheetNames.forEach((name, index) => this.sheets.set(sheet_name_key(name), index));
    }

    define(name: string, text: string | undefined, scope = -1): void {
        const key = sheet_name_key(name);
        if (!this.names.has(key)) this.names.set(key, this.inputs.definitions.length);
        this.single = this.names.size === 1 ? key : undefined;
        this.inputs.definitions.push({ key, text, scope });
    }

    /** A print area alone should not force a second parse of SUM(A1:B1).
     * The reader can supply the identifiers it already scanned for names.
     * Let the structural lexer decide ambiguous spellings and local bindings. */
    private possible_name(text: string, uses?: readonly { key: string }[]): boolean {
        if (!this.names.size) return false;
        if (uses) return uses.some(use => this.names.has(use.key));
        if (this.single && !/[^\x00-\x7f]/.test(text)) return text.toLowerCase().includes(this.single);
        return true;
    }

    formula(reader: number, text: string, row = 0, column = 0, uses?: readonly { key: string }[]): void {
        if (!text || (!text.includes('!') && !/indirect/i.test(text) && !this.possible_name(text, uses))) return;
        const targets = formula_targets(text);
        const link = (source: number | undefined) => {
            if (source === undefined || source === reader) return;
            let readers = this.direct.get(source);
            if (readers?.has(reader)) return;
            if (!readers) this.direct.set(source, readers = new Set());
            readers.add(reader);
            this.inputs.sheets.push(source, reader);
        };
        if (targets.everySheet || targets.identifiers.has('indirect')) link(-1);
        else for (const sheet of targets.sheets) link(this.sheets.get(sheet));
        if (!this.names.size) return;
        for (const key of targets.identifiers) {
            const id = key === 'indirect' ? -1 : this.names.get(key);
            if (id !== undefined) this.inputs.readers.push(id, reader, row, column);
        }
    }

    edges(): number[] {
        return layout_edges(this.inputs, this.sheets);
    }
}

const compiled = new WeakMap<FormulaLayoutInputs<PackedNumbers>, number[]>();

/** The structural writer and preview use the same sheet/name closure. */
export function layout_edges(inputs: FormulaLayoutInputs<PackedNumbers>, sheets: ReadonlyMap<string, number>): number[] {
    if (!inputs.definitions.length) return inputs.sheets;
    const cached = compiled.get(inputs);
    if (cached) return cached;
    // A name may mention every other name. Once the reference budget
    // runs out, invalidate all sheets on a layout change instead of
    // retaining a partial graph that could miss a reader.
    let remaining = MAX_WORKBOOK_FORMULA_REFERENCES - inputs.readers.length / 4;
    const fallback = () => {
        const all = [...sheets.values()].flatMap(sheet => [-1, sheet]);
        compiled.set(inputs, all);
        return all;
    };
    if (remaining < 0) return fallback();
    const edges = inputs.sheets.slice();
    const names = new Map<string, number>();
    const node = (id: number) => id === -1 ? -1 : sheets.size + id;
    inputs.definitions.forEach(({ key }, i) => {
        if (!names.has(key)) names.set(key, node(i));
    });
    for (const { key, text } of inputs.definitions) {
        const id = names.get(key)!;
        const targets = text === undefined ? undefined : formula_targets(text);
        remaining -= 1 + (targets ? targets.sheets.size + targets.identifiers.size : 0);
        if (remaining < 0) return fallback();
        if (!targets || targets.everySheet || targets.unqualified || targets.identifiers.has('indirect')) {
            edges.push(-1, id);
            continue;
        }
        for (const sheet of targets.sheets) {
            const source = sheets.get(sheet);
            if (source !== undefined) edges.push(source, id);
        }
        for (const identifier of targets.identifiers) {
            const source = names.get(identifier);
            if (source !== undefined) edges.push(source, id);
        }
    }
    const readers = inputs.readers;
    for (let i = 0; i < readers.length; i += 4) edges.push(node(readers[i]), readers[i + 1]);
    compiled.set(inputs, edges);
    return edges;
}

export function layout_affected_sheets(changed: readonly number[], edges: readonly number[]): Set<number> {
    const affected = new Set(changed);
    if (!affected.size) return affected;
    const readers = new Map<number, number[]>();
    for (let i = 0; i < edges.length; i += 2) {
        const source = edges[i], reader = edges[i + 1];
        if (source === -1) affected.add(reader);
        else {
            const list = readers.get(source);
            if (list) list.push(reader);
            else readers.set(source, [reader]);
        }
    }
    for (const source of affected) for (const reader of readers.get(source) ?? []) affected.add(reader);
    return affected;
}
