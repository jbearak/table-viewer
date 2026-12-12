import { index_of_bytes } from './ooxml-worksheet-scan';
import { get_attr } from './ooxml-xml';
import { sheet_name_key } from './sheet-name-key';
import { MAX_WORKBOOK_FORMULA_REFERENCES } from './spreadsheet-safety';
import { formula_name_uses, type A1FormulaReference } from './xlsx-formula';
import type { FormulaCacheDependencies } from './xlsx-formula-cache';
import { read_worksheet_excel_tables, type ExcelTableRectangle } from './xlsx-table-parts';
import type { ZipPackage } from './zip-package';

interface Table {
    sheet: number;
    box: A1FormulaReference;
    body: A1FormulaReference;
    columns: Map<string, number>;
}

interface Operand {
    cache: FormulaCacheDependencies;
    row: number;
    column: number;
    sheet: number;
    name?: string;
    selector?: string;
    unresolved?: boolean;
    readers?: import('./formula-dependencies').WorkbookCellAddress[];
}

/** Avoid tokenizing ordinary formulas, even on sheets preceding a
 * table. A name can be any non-ASCII word, but a function call or
 * a short A1 reference cannot be a bare table name. */
function may_name_table(text: string): boolean {
    const words = /[a-z_\\\u0080-\uffff][\w.\\?\u0080-\uffff]*/ig;
    for (let match; (match = words.exec(text));) {
        if (text[words.lastIndex] === '(' || text[words.lastIndex] === '!' || text[words.lastIndex] === '$') continue;
        if (!/^[a-z]{1,2}[1-9]\d{0,4}$/i.test(match[0])) return true;
    }
    return false;
}

/** Resolve forward references after the last sheet. Keep the small operand
 * records only during collection, never worksheet XML or caller formula text. */
export class TableDependencies {
    private readonly byName = new Map<string, Table | null>();
    private readonly bySheet = new Map<number, Map<number, Table[]>>();
    private readonly pending: Operand[] = [];
    private readonly shared = new Map<string, Pick<Operand, 'selector' | 'name'>[]>();
    private unknown = false;
    private remaining = MAX_WORKBOOK_FORMULA_REFERENCES;

    constructor(
        private readonly zip: ZipPackage,
        private readonly parts: readonly { path: string }[],
        private readonly checked?: ReadonlyMap<number, ExcelTableRectangle[]>,
    ) {}

    register(sheet: number, xml: Uint8Array, cache: FormulaCacheDependencies): void {
        if (!this.zip.canReadOptionalParts && !this.checked?.has(sheet)) {
            if (index_of_bytes(xml, 'tablePart') >= 0) this.unknown = cache.tablesUnknown = true;
            return;
        }
        try {
            const tables = this.checked?.get(sheet) ?? read_worksheet_excel_tables(this.zip, this.parts[sheet].path, xml,
                () => { throw new Error('Unreadable table'); });
            if (!tables.length) return;
            const byColumn = new Map<number, Table[]>();
            this.bySheet.set(sheet, byColumn);
            for (const t of tables) {
                const { first_row: firstRow, first_col: firstColumn, last_row: lastRow, last_col: lastColumn } = t;
                const box = { firstRow, firstColumn, lastRow, lastColumn };
                if (t.written_first_row !== firstRow || firstRow < 0 || firstColumn < 0 || lastRow >= 1048576 || lastColumn >= 16384
                    || t.totals_rows === null || t.header_rows + t.totals_rows > lastRow - firstRow + 1
                    || t.columns.length !== lastColumn - firstColumn + 1) throw new Error('Invalid table rectangle');
                (cache.tables ??= []).push(box);
                const body = { ...box, firstRow: firstRow + t.header_rows, lastRow: lastRow - t.totals_rows };
                const table: Table = { sheet, box, body, columns: new Map() };
                if (!get_attr(t.open, 'name') && !get_attr(t.open, 'displayName')) throw new Error('Unnamed table');
                for (const attr of ['name', 'displayName']) {
                    const key = sheet_name_key(get_attr(t.open, attr) ?? '');
                    if (key) this.byName.set(key, this.byName.has(key) && this.byName.get(key) !== table ? null : table);
                }
                t.columns.forEach((label, i) => {
                    const column = firstColumn + i;
                    const key = sheet_name_key(label);
                    if (!key || table.columns.has(key)) throw new Error('Invalid table column');
                    table.columns.set(key, column);
                    const list = byColumn.get(column) ?? [];
                    list.push(table);
                    byColumn.set(column, list);
                });
            }
            for (const list of byColumn.values()) {
                list.sort((a, b) => a.box.firstRow - b.box.firstRow);
                if (list.some((t, i) => i && t.box.firstRow <= list[i - 1].box.lastRow)) throw new Error('Overlapping tables');
            }
        } catch {
            this.unknown = cache.tablesUnknown = true;
        }
    }

    // A bare name may resolve to a table on a later sheet. Keep the
    // name collector's edit seed unless that binding succeeds.
    unresolved(cache: FormulaCacheDependencies, sheet: number, row: number, column: number, name: string,
        readers?: import('./formula-dependencies').WorkbookCellAddress[]): void {
        if (--this.remaining >= 0) this.pending.push({ cache, sheet, row, column, name, unresolved: true, readers });
        else {
            this.opaque(cache, row, column);
            readers?.push({ sheetIndex: sheet, row, column });
        }
    }

    collect(cache: FormulaCacheDependencies, sheet: number, row: number, column: number, formula: string,
        hasNames: boolean, master?: string): void {
        const text = master ?? formula;
        if (!text.includes('[') && !may_name_table(text)) return;
        try {
            let operands = master === undefined ? undefined : this.shared.get(master);
            if (!operands) {
                const tokens: Pick<Operand, 'selector' | 'name'>[] = [];
                const scan = formula_name_uses(text, false, (selector, name, qualifier) => {
                    // structured_formula_references already records qualified
                    // Header Row reads, with their actual source worksheet.
                    if (qualifier === undefined) tokens.push({ selector, name });
                });
                if (!hasNames) {
                    for (const use of scan.uses) {
                        if (!use.call && !use.sheet && !use.workbook) tokens.push({ name: use.key });
                    }
                }
                operands = tokens;
                if (master !== undefined) this.shared.set(master, operands);
            }
            for (const { name, selector } of operands) {
                if (--this.remaining < 0) {
                    this.opaque(cache, row, column);
                    break;
                }
                this.pending.push({ cache, sheet, row, column, name, selector });
            }
        } catch {
            this.opaque(cache, row, column);
        }
    }

    private opaque(cache: FormulaCacheDependencies, row: number, column: number): void {
        (cache.tableOwners ??= {})[row * 16384 + column] = true;
        if (cache.onEdit.at(-2) !== row || cache.onEdit.at(-1) !== column) cache.onEdit.push(row, column);
    }

    private containing({ sheet, row, column }: Operand): Table | undefined {
        const list = this.bySheet.get(sheet)?.get(column);
        if (!list) return;
        let low = 0, high = list.length;
        while (low < high) {
            const mid = (low + high) >>> 1;
            if (list[mid].box.lastRow < row) low = mid + 1;
            else high = mid;
        }
        if (list[low]?.box.firstRow <= row) return list[low];
    }

    finish(): void {
        for (const operand of this.pending) {
            const { cache, sheet, row, column, name, selector } = operand;
            const table = name ? this.byName.get(name) : this.containing(operand);
            if (!name && !table && !cache.tablesUnknown) continue; // Header Row
            if (name && table === undefined && !selector && !this.unknown) {
                if (operand.unresolved) {
                    cache.onEdit.push(row, column);
                    operand.readers?.push({ sheetIndex: sheet, row, column });
                }
                continue;
            }
            if (!table || (name ? this.unknown : cache.tablesUnknown)) {
                this.opaque(cache, row, column);
                continue;
            }
            (cache.tableOwners ??= {})[row * 16384 + column] = true;
            const area = table_area(table, row, selector);
            (cache.groupInputs ??= []).push(row, column, table.sheet,
                area.firstRow, area.firstColumn, area.lastRow, area.lastColumn);
        }
    }
}

/** Narrow simple column selectors. A span, escaped label we cannot bind,
 * headers, totals and mixed selectors conservatively read the entire table. */
function table_area({ box, body, columns }: Table, row: number, selector?: string): A1FormulaReference {
    if (!selector || body.firstRow > body.lastRow) return box;
    // Item specifiers precede literal labels. An escaped apostrophe
    // before the hash instead denotes a column with that literal name.
    if (/^\[#(?:All|Headers|Totals|Data|This Row)\]$/i.test(selector)) return box;
    const current = /^\[(?:@|\[#This Row\],)/i.test(selector);
    let label = selector.slice(1, -1).replace(/^(?:@|\[#(?:This Row|Data)\],)/i, '');
    if (label.startsWith('[') && label.endsWith(']')) label = label.slice(1, -1);
    // Unescaped inner brackets separate selectors, e.g. [Qty]:[Price].
    // Only an escaped bracket can be part of a single column's name.
    if (/[\[\]]/.test(label.replace(/'[@#'\[\]]/g, ''))) return box;
    const column = columns.get(sheet_name_key(label.replace(/'([@#'\[\]])/g, '$1')));
    if (column === undefined || (current && (row < body.firstRow || row > body.lastRow))) return box;
    return { firstRow: current ? row : body.firstRow, lastRow: current ? row : body.lastRow,
        firstColumn: column, lastColumn: column };
}
