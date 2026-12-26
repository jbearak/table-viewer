import type { PackedNumbers } from './data-source/interface';
import { EXCEL_FUNCTIONS } from './excel-functions';
import { workbook_defined_name_elements } from './ooxml-spreadsheetml';
import { opening_tag_text, xml_character_data, type Span } from './ooxml-worksheet-scan';
import { get_attr } from './ooxml-xml';
import { sheet_name_key } from './sheet-name-key';
import {
    MAX_WORKBOOK_FORMULA_RANGES, MAX_WORKBOOK_FORMULA_REFERENCES, MAX_XLSX_FORMULA_XML_BYTES,
} from './spreadsheet-safety';
import {
    find_sheet_index, formula_delimiters_balanced, formula_name_uses, workbook_range_reference,
    type FormulaNameScan, type FormulaNameUse,
} from './xlsx-formula';
import { recalculates_on_edit } from './xlsx-formula-cache';

/** Workbook-wide reverse edges. Only numeric IDs and coordinates cross the worker boundary. */
export interface DefinedNameGraph<List extends PackedNumbers = number[]> {
    count: number;
    /** node, source sheet, first row/column, last row/column */
    sources: List;
    /** referenced node, dependent node */
    aliases: List;
    /** node, formula sheet, row, column */
    readers: List;
    onEdit: List;
}

interface Definition {
    scope: number;
    element: Span;
    ambiguous: boolean;
    contextual: boolean;
    parsed?: FormulaNameScan;
    nodes?: Map<number, number>;
}

function builtin(use: FormulaNameUse): boolean {
    return !!use.call && !use.sheet && !use.workbook
        && EXCEL_FUNCTIONS.has(use.call.replace(/^(?:_XLFN\.|_XLWS\.)+/, ''));
}

const opaque: FormulaNameScan = { unsupported: true, uses: [], references: [] };

/** No additional open/Save checks. Incomplete optional coverage seeds the reader instead. */
export function defined_name_collector(
    raw: Uint8Array, tabs: readonly string[], sheets: readonly string[],
    layout?: import('./formula-layout-impact').LayoutFormulaGraph,
): DefinedNameCollector {
    const collector = new DefinedNameCollector(raw, sheets, layout);
    try {
        // An empty or unreadable section leaves bare names unresolved.
        const entries = workbook_defined_name_elements(raw, MAX_WORKBOOK_FORMULA_REFERENCES);
        for (const { element } of entries) {
            const open = opening_tag_text(raw, element);
            let name: string | null;
            try { name = get_attr(open, 'name'); } catch { continue; }
            if (!name) continue;
            let id: string | null;
            try { id = get_attr(open, 'localSheetId'); } catch { id = ''; }
            const local = id !== null && /^\d+$/.test(id) ? tabs[Number(id)] : undefined;
            const scope = local === undefined ? -1 : find_sheet_index(sheets, local);
            if (layout) {
                // An unreadable definition may depend on any worksheet.
                let text: string | undefined;
                if (element.inner_end - element.inner_start <= MAX_XLSX_FORMULA_XML_BYTES) {
                    try { text = xml_character_data(raw, element.inner_start, element.inner_end); }
                    catch { /* retain unknown coverage for this name */ }
                }
                layout.define(name, text, scope);
            }
            if (id !== null && (!/^\d+$/.test(id) || tabs[Number(id)] === undefined)) {
                // An unreadable scope may shadow a valid binding of this
                // spelling. Other names and ordinary formulas are unaffected.
                collector.invalidScopes.add(sheet_name_key(name));
                continue;
            }
            // localSheetId counts chart sheets and unresolved relationships, too.
            if (id !== null && scope < 0) continue;
            if (!collector.add(sheet_name_key(name), scope, element)) break;
        }
    } catch {
        collector.incomplete = true;
    }
    return collector;
}

export class DefinedNameCollector {
    readonly graph: DefinedNameGraph = { count: 0, sources: [], aliases: [], readers: [], onEdit: [] };
    /** Collected only while checking an older plan without name coverage. */
    unresolvedReaders?: import('./formula-dependencies').WorkbookCellAddress[];
    incomplete = false;
    readonly invalidScopes = new Set<string>();
    private readonly global = new Map<string, Definition>();
    private readonly local = new Map<string, Map<number, Definition>>();
    private readonly shared = new Map<string, FormulaNameScan>();
    private readonly pending: { def: Definition; context: number; id: number }[] = [];
    private remaining = MAX_WORKBOOK_FORMULA_REFERENCES;
    private ranges = MAX_WORKBOOK_FORMULA_RANGES;

    constructor(private readonly raw: Uint8Array, private readonly sheets: readonly string[],
        private readonly layout?: import('./formula-layout-impact').LayoutFormulaGraph) {}

    add(key: string, scope: number, element: Span): boolean {
        if (--this.remaining < 0) {
            this.incomplete = true;
            return false;
        }
        const existing = scope < 0 ? this.global.get(key) : this.local.get(key)?.get(scope);
        if (existing) existing.ambiguous = true;
        else {
            const def = { scope, element, ambiguous: false, contextual: false };
            if (scope < 0) this.global.set(key, def);
            else {
                const scopes = this.local.get(key) ?? new Map();
                scopes.set(scope, def);
                this.local.set(key, scopes);
            }
        }
        return true;
    }

    private parse(def: Definition): FormulaNameScan {
        const { inner_start, inner_end } = def.element;
        if (def.ambiguous || inner_end - inner_start > MAX_XLSX_FORMULA_XML_BYTES) return opaque;
        try {
            const text = xml_character_data(this.raw, inner_start, inner_end);
            if (!text.trim() || !formula_delimiters_balanced(text)) return opaque;
            const scan = formula_name_uses(text, true);
            this.remaining -= scan.uses.length + scan.references.length;
            if (this.remaining < 0) return opaque;
            const calls = new Set(scan.localCalls);
            for (const use of scan.uses) if (use.site !== undefined && !builtin(use)) calls.add(use.site);
            const policy: { boundCalls: Set<number>; resizeCalls?: number[] } = { boundCalls: calls };
            // A conditional read inside a definition may extend beyond its
            // third argument, including after relative-axis translation.
            if (scan.unsupported || recalculates_on_edit(text, policy) || policy.resizeCalls) return opaque;
            return scan;
        } catch {
            return opaque;
        }
    }

    // Propagate context sensitivity back through newly discovered global
    // aliases once, including cycles. A chain ending at Data!$A$1 can then
    // share a single set of nodes across all its calling worksheets.
    private discover(start: Definition): void {
        if (start.parsed) return;
        const stack = [start];
        const parents = new Map<Definition, Definition[]>();
        const contextual: Definition[] = [];
        while (stack.length) {
            const def = stack.pop()!;
            if (def.parsed) continue;
            const parsed = def.parsed = this.parse(def);
            if (def.scope >= 0) continue;
            def.contextual = parsed.references.some(ref => ref.sheetName === undefined);
            for (const use of parsed.uses) {
                if (builtin(use) || use.sheet !== undefined) continue;
                if (!use.workbook && this.local.has(use.key)) def.contextual = true;
                const child = this.global.get(use.key);
                if (!child) continue;
                if (child.contextual) def.contextual = true;
                const list = parents.get(child) ?? [];
                list.push(def);
                parents.set(child, list);
                if (!child.parsed) stack.push(child);
            }
            if (def.contextual) contextual.push(def);
        }
        while (contextual.length) {
            for (const parent of parents.get(contextual.pop()!) ?? []) {
                if (parent.contextual) continue;
                parent.contextual = true;
                contextual.push(parent);
            }
        }
    }

    private resolve(use: FormulaNameUse, sheet: number): number | undefined {
        if (this.incomplete || this.invalidScopes.has(use.key)) return undefined;
        const context = use.sheet === undefined ? sheet : find_sheet_index(this.sheets, use.sheet);
        if (context < 0) return undefined;
        const def = (!use.workbook ? this.local.get(use.key)?.get(context) : undefined) ?? this.global.get(use.key);
        if (!def || this.remaining <= 0) return undefined;
        this.discover(def);
        const scope = def.scope >= 0 ? def.scope : def.contextual ? context : 0;
        const nodes = def.nodes ??= new Map();
        let id = nodes.get(scope);
        if (id === undefined) {
            this.remaining--;
            id = this.graph.count++;
            nodes.set(scope, id);
            this.pending.push({ def, context: scope, id });
        }
        return id;
    }

    private expand(): void {
        while (this.pending.length) {
            const { def, context, id } = this.pending.pop()!;
            const parsed = def.parsed!;
            let dirty = parsed.unsupported;
            for (const use of parsed.uses) {
                if (builtin(use)) continue;
                const child = this.resolve(use, context);
                if (child === undefined || --this.remaining < 0) { dirty = true; break; }
                this.graph.aliases.push(child, id);
            }
            for (const ref of parsed.references) {
                const sheet = ref.sheetName === undefined ? context : find_sheet_index(this.sheets, ref.sheetName);
                if (sheet < 0 || --this.remaining < 0) { dirty = true; break; }
                const area = workbook_range_reference(ref, sheet);
                // Unanchored axes depend on the calling cell and may wrap.
                const rows = ref.corners.every(c => c.row?.absolute);
                const cols = ref.corners.every(c => c.column?.absolute);
                if ((!rows || !cols || area.firstRow !== area.lastRow || area.firstColumn !== area.lastColumn)
                    && --this.ranges < 0) { dirty = true; break; }
                this.graph.sources.push(id, sheet, rows ? area.firstRow : 0, cols ? area.firstColumn : 0,
                    rows ? area.lastRow : 1048575, cols ? area.lastColumn : 16383);
            }
            if (dirty) this.graph.onEdit.push(id);
        }
    }

    /** Return true if this cell must be seeded independently of the graph. */
    collect(
        formula: string, sheet: number, row: number, column: number,
        policy: { boundCalls?: Set<number> }, master?: string,
        table?: (key: string) => void,
    ): boolean {
        try {
            let parsed = master === undefined ? undefined : this.shared.get(master);
            if (!parsed) {
                const text = master ?? formula;
                // Numeric and short direct-A1 expressions cannot contain a name.
                const skip = !/[^0-9=+\-*/^%&.(),;{}<>\t\r\n ]/.test(text)
                    || /^=?\$?[A-Za-z]{1,2}\$?[1-9]\d{0,4}(?:[-+*/:]\$?[A-Za-z]{1,2}\$?[1-9]\d{0,4})*$/.test(text);
                parsed = skip ? { uses: [], references: [], unsupported: false } : formula_name_uses(text);
                if (master !== undefined) this.shared.set(master, parsed);
            }
            if (this.layout) {
                const text = master ?? formula;
                const ambiguous = parsed.unsupported || /(?:LET|LAMBDA)\s*\(/i.test(text);
                this.layout.formula(sheet, text, row, column, ambiguous ? undefined : parsed.uses);
            }
            if (parsed.unreadable) return true;
            if (parsed.localCalls?.length) policy.boundCalls = new Set(parsed.localCalls);
            for (const use of parsed.uses) {
                if (builtin(use)) continue;
                const id = this.resolve(use, sheet);
                if (id === undefined && table && !use.sheet && !use.workbook && !use.call) {
                    table(use.key);
                    continue;
                }
                if (id === undefined || --this.remaining < 0) return true;
                if (use.site !== undefined) (policy.boundCalls ??= new Set()).add(use.site);
                this.graph.readers.push(id, sheet, row, column);
                this.expand();
            }
            return false;
        } catch {
            return true;
        }
    }
}
