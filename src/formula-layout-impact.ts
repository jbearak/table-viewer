import { formula_targets } from './formula-targets';
import { sheet_name_key } from './sheet-name-key';

// A structural edit invalidates whole worksheets. Use the same rules
// while reading the workbook for preview and when writing the final XML.
// Nodes are worksheet indices followed by defined names (all scopes of
// one spelling share a node). -1 denotes any layout change.
export class LayoutFormulaGraph {
    private readonly sheets = new Map<string, number>();
    private readonly names = new Map<string, number>();
    private readonly readers = new Map<number, Set<number>>();
    private readonly definitions: { id: number; text: string }[] = [];

    constructor(private readonly sheetNames: readonly string[]) {
        sheetNames.forEach((name, index) => this.sheets.set(sheet_name_key(name), index));
    }

    define(name: string, text: string | undefined): void {
        const key = sheet_name_key(name);
        const id = this.names.get(key) ?? this.sheetNames.length + this.names.size;
        this.names.set(key, id);
        if (text === undefined) this.link(-1, id);
        else this.definitions.push({ id, text });
    }

    private link(source: number | undefined, reader: number): void {
        if (source === undefined || source === reader) return;
        const readers = this.readers.get(source);
        if (readers) readers.add(reader);
        else this.readers.set(source, new Set([reader]));
    }

    formula(reader: number, text: string): void {
        if (!text || (!this.names.size && !text.includes('!') && !/indirect/i.test(text))) return;
        const targets = formula_targets(text);
        if (targets.everySheet || targets.identifiers.has('indirect')
            || (reader >= this.sheetNames.length && targets.unqualified)) {
            this.link(-1, reader);
            return;
        }
        for (const sheet of targets.sheets) this.link(this.sheets.get(sheet), reader);
        for (const key of targets.identifiers) this.link(this.names.get(key), reader);
    }

    edges(): number[] {
        // All names are registered before resolving forward references.
        for (const { id, text } of this.definitions) this.formula(id, text);
        const packed: number[] = [];
        for (const [source, readers] of this.readers) for (const reader of readers) packed.push(source, reader);
        return packed;
    }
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
