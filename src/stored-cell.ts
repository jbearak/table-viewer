import { sanitized_moved_cell_format, type MovedCellFormat } from './moved-cell-format';
import type { StoredCellKind } from './types';

/**
 * A stored XLSX cell exactly as a Save read or wrote it, for its receipt.
 *
 * The grid shows a cell as text, and text cannot say how the file stored it:
 * the number 1234567890123456 and the text "1234567890123456" read alike, the
 * number 9007199254740993 reads as 9007199254740992, and the error #DIV/0!
 * reads like the text "#DIV/0!". So a Save reports, for every cell it wrote,
 * the stored cell it found there and the one it left (a
 * {@link StoredCellWrite}), and history keeps the found one with the value an
 * Undo brings back. The next Save writes that stored cell again, exactly, in
 * place of the text (a {@link StoredCellRestore}).
 *
 * The shape is structured, never raw XML: the host writes it by re-encoding
 * every field (`xlsx-cell-write.ts`'s `stored_cell_xml`), so nothing that
 * crosses from the webview can write markup of its own. Each side of the wire
 * checks it with {@link own_stored_cell}.
 *
 * Pure and dependency-free: the host and the webview both import it.
 */

/** The `t` attribute of a stored `<c>`, as written. */
export type StoredCellType = 'n' | 's' | 'str' | 'b' | 'e' | 'inlineStr' | 'd';

/**
 * One element of a string item (`<is>` or a shared `<si>`): its local name
 * (written in the worksheet's own SpreadsheetML prefix), its attributes in
 * order, and its children. Text appears only inside `t`.
 */
export interface StoredXmlElement {
    readonly n: string;
    readonly a?: readonly (readonly [string, string])[];
    readonly c?: readonly StoredXmlContent[];
}

export type StoredXmlContent = StoredXmlElement | string;

export interface StoredCell {
    /** `t`, when the cell has one. */
    readonly t?: StoredCellType;
    /** `s`, the style index, when the cell has one. */
    readonly s?: number;
    /** `cm`, `vm` and `ph` as written, when present. */
    readonly cm?: string;
    readonly vm?: string;
    readonly ph?: string;
    /** The text of a plain `<f>` (one with no attributes). */
    readonly f?: string;
    /** The exact text of `<v>`, decoded. */
    readonly v?: string;
    /** The children of `<is>`, for an inline string. */
    readonly is?: readonly StoredXmlContent[];
    /**
     * For a shared string (`t="s"`), the children of the shared `<si>` its
     * `<v>` named when the receipt was read. A Save writes the cell as that
     * index again only while the table still holds this item there, and
     * otherwise writes the same content inline.
     */
    readonly si?: readonly StoredXmlContent[];
}

/**
 * The renderer holds an identity and a preview, never the backing workbook
 * record. The host resolves the identity in this document before writing.
 * A legacy draft can still hold the previously shipped inline StoredCell.
 */
export interface CellVersion {
    readonly version: string;
    /** A formula's identity without the recalculable result. */
    readonly formulaVersion?: string;
    /** Metadata tied to this address may be restored, but never transplanted. */
    readonly fixed?: true;
    readonly kind: StoredCellKind;
    readonly format?: MovedCellFormat;
}

export type CellImage = StoredCell | CellVersion;

export function is_cell_version(cell: CellImage | null | undefined): cell is CellVersion {
    return cell != null && 'version' in cell;
}

export function is_cell_version_id(id: unknown): id is string {
    return typeof id === 'string' && /^[A-Za-z0-9_-]{43}$/.test(id);
}

const VERSION_KEYS = new Set(['version', 'kind', 'format', 'formulaVersion', 'fixed']);

export function own_cell_image(value: unknown): CellImage | undefined {
    if (!is_plain_object(value) || !('version' in value)) return own_stored_cell(value);
    const { version, kind, formulaVersion } = value;
    if (!is_cell_version_id(version) || typeof kind !== 'string' || !/^[ftbeinx]$/.test(kind)
        || (formulaVersion !== undefined && (kind !== 'f' || !is_cell_version_id(formulaVersion)))
        || (value.fixed !== undefined && value.fixed !== true)
        || !has_only(value, VERSION_KEYS)) return undefined;
    const format = sanitized_moved_cell_format(value.format);
    if (format?.numberFormat) Object.freeze(format.numberFormat);
    return Object.freeze({
        version, kind: kind as StoredCellKind,
        ...(value.fixed === true ? { fixed: true as const } : {}),
        ...(formulaVersion === undefined ? {} : { formulaVersion }),
        ...(format === undefined ? {} : { format: Object.freeze(format) }),
    });
}

/**
 * What a Save found and left in one cell it wrote (zero-based source
 * coordinates). `null` is no `<c>` at all; absent is a cell this format can't
 * describe exactly (a shared or array formula, unknown attributes or markup).
 */
export interface StoredCellWrite<Image = StoredCell> {
    readonly sourceRow: number;
    readonly sourceColumn: number;
    readonly before?: Image | null;
    readonly after?: Image | null;
}

/**
 * The stored cell a pending value puts back, carried by the dirty entry and by
 * history's value (see `CsvDirtyEntry.storedValue`).
 *
 * `value` is the text the entry restores: an entry whose value is any other
 * text was edited since, and writes its text. `over` is the stored cell the
 * file must still hold for the restore to be written (the receipt's "after"
 * of the Save that wrote over it); any other stored cell there is a conflict.
 * Absent once the person has seen that conflict and saves again.
 */
export interface StoredCellRestore {
    readonly value: string;
    readonly cell: CellImage;
    readonly over?: CellImage;
}

/**
 * A versioned Undo can carry a string without a valueKind. Its spelling
 * must survive both the edit preview and the wait for the saved page.
 */
export function keeps_stored_text(entry: {
    readonly value: string; readonly valueKind?: 't'; readonly storedValue?: StoredCellRestore;
}): boolean {
    if (entry.valueKind === 't') return true;
    const restore = entry.storedValue;
    if (!restore || restore.value !== entry.value) return false;
    const cell = restore.cell;
    // A restored link label lives on the hyperlink, with no stored <c>.
    return is_cell_version(cell) ? cell.kind === 't' || (cell.kind === 'x' && entry.value !== '')
        : cell.f === undefined && (cell.t === 's' || cell.t === 'inlineStr' || cell.t === 'str');
}

/** Longest string one field may hold: well past Excel's 32,767-character cell. */
const MAX_STORED_STRING = 1 << 20;
/** Most elements and text nodes in one string item. */
const MAX_STORED_NODES = 100_000;
const MAX_STORED_DEPTH = 4;
const MAX_STORED_ATTRIBUTES = 32;
/**
 * Most characters one stored cell may hold in all, text, attributes, formula
 * and value together: a bound on what a webview can hand the host, far past
 * any cell a spreadsheet program writes. A string over Excel's 32,767
 * characters is still the file's own content, so it is kept whole, never cut.
 */
const MAX_STORED_CELL_CHARACTERS = 4 << 20;

const CELL_TYPES: ReadonlySet<string> = new Set(['n', 's', 'str', 'b', 'e', 'inlineStr', 'd']);

/** Elements a string item may hold, by parent (`''` for the item itself). */
const ALLOWED_CHILDREN: Readonly<Record<string, ReadonlySet<string>>> = {
    '': new Set(['t', 'r', 'rPh', 'phoneticPr']),
    r: new Set(['rPr', 't']),
    rPh: new Set(['t']),
    rPr: new Set([
        'b', 'i', 'strike', 'condense', 'extend', 'outline', 'shadow', 'u',
        'vertAlign', 'sz', 'color', 'rFont', 'family', 'charset', 'scheme',
    ]),
};

/** The attributes each string-item element may carry, as SpreadsheetML defines them. */
const ALLOWED_ATTRIBUTES: Readonly<Record<string, ReadonlySet<string>>> = (() => {
    const val = new Set(['val']);
    return {
        t: new Set(['xml:space']),
        rPh: new Set(['sb', 'eb']),
        phoneticPr: new Set(['fontId', 'type', 'alignment']),
        b: val, i: val, strike: val, condense: val, extend: val, outline: val, shadow: val,
        u: val, vertAlign: val, sz: val, rFont: val, family: val, charset: val, scheme: val,
        color: new Set(['auto', 'indexed', 'rgb', 'theme', 'tint']),
    };
})();
const NUMBER_TEXT = /^\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s*$/;
const DIGITS = /^\d{1,10}$/;
/** A 1-based record index (`cm`, `vm`). */
const RECORD_INDEX = /^[1-9]\d{0,9}$/;
const ERROR_LITERALS: ReadonlySet<string> = new Set([
    '#NULL!', '#DIV/0!', '#VALUE!', '#REF!', '#NAME?', '#NUM!', '#N/A', '#GETTING_DATA',
    '#SPILL!', '#CALC!', '#FIELD!', '#BLOCKED!', '#CONNECT!', '#BUSY!', '#UNKNOWN!', '#PYTHON!',
]);
const ISO_DATE = /^[0-9T:.+\-Z ]{1,64}$/;

function is_plain_object(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function has_only(value: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
    return Object.keys(value).every((key) => keys.has(key));
}

function is_stored_string(value: unknown): value is string {
    return typeof value === 'string' && value.length <= MAX_STORED_STRING;
}

/** Characters left in one stored cell's budget (`MAX_STORED_CELL_CHARACTERS`). */
interface StoredBudget { characters: number }

// A shared string can serve thousands of cells. Reuse only our own
// recursively frozen result, charging its characters to each cell.
const owned_xml_costs = new WeakMap<readonly StoredXmlContent[], number>();

/** An owned, frozen copy of a string item's children, or undefined when invalid. */
function own_stored_xml(value: unknown, budget: StoredBudget): readonly StoredXmlContent[] | undefined {
    const initial = budget.characters;
    if (Array.isArray(value)) {
        const cost = owned_xml_costs.get(value);
        if (cost !== undefined) return (budget.characters -= cost) >= 0 ? value : undefined;
    }
    let nodes = 0;
    const spend = (text: string): boolean => (budget.characters -= text.length) >= 0;
    const walk = (children: unknown, parent: string, depth: number): StoredXmlContent[] | undefined => {
        if (!Array.isArray(children) || depth > MAX_STORED_DEPTH) return undefined;
        const out: StoredXmlContent[] = [];
        for (const child of children as unknown[]) {
            if (++nodes > MAX_STORED_NODES) return undefined;
            if (typeof child === 'string') {
                if (!is_stored_string(child) || !spend(child)) return undefined;
                // Only `t` holds text; elsewhere only the whitespace between tags.
                if (parent !== 't' && child.trim() !== '') return undefined;
                out.push(child);
                continue;
            }
            if (!is_plain_object(child) || !has_only(child, ELEMENT_KEYS) || typeof child.n !== 'string') {
                return undefined;
            }
            if (parent === 't' || !(ALLOWED_CHILDREN[parent]?.has(child.n) ?? false)) return undefined;
            let attributes: (readonly [string, string])[] | undefined;
            if (child.a !== undefined) {
                if (!Array.isArray(child.a) || child.a.length > MAX_STORED_ATTRIBUTES) return undefined;
                attributes = [];
                const seen = new Set<string>();
                for (const pair of child.a as unknown[]) {
                    if (!Array.isArray(pair) || pair.length !== 2) return undefined;
                    const [name, text] = pair as unknown[];
                    if (typeof name !== 'string' || seen.has(name)) return undefined;
                    // Never a namespace declaration or any name the element doesn't define.
                    if (!(ALLOWED_ATTRIBUTES[child.n]?.has(name) ?? false)) return undefined;
                    if (!is_stored_string(text) || !spend(text)) return undefined;
                    seen.add(name);
                    attributes.push(Object.freeze([name, text] as const));
                }
            }
            let content: StoredXmlContent[] | undefined;
            if (child.c !== undefined) {
                content = walk(child.c, child.n, depth + 1);
                if (content === undefined) return undefined;
            }
            out.push(Object.freeze({
                n: child.n,
                ...(attributes === undefined ? {} : { a: Object.freeze(attributes) }),
                ...(content === undefined ? {} : { c: Object.freeze(content) }),
            }));
        }
        return out;
    };
    const owned = walk(value, '', 1);
    if (owned === undefined) return undefined;
    owned_xml_costs.set(owned, initial - budget.characters);
    return Object.freeze(owned);
}

const ELEMENT_KEYS: ReadonlySet<string> = new Set(['n', 'a', 'c']);
const CELL_KEYS: ReadonlySet<string> = new Set(['t', 's', 'cm', 'vm', 'ph', 'f', 'v', 'is', 'si']);

/**
 * An owned, frozen {@link StoredCell}, or undefined when `value` is not one
 * the writer could put back faithfully: an unknown type, a `<v>` that is not
 * that type's text (a number for a plain cell, a known error literal for
 * `e`, `0` or `1` for `b`, an index for `s`), or a string item the wrong
 * cell type carries.
 */
export function own_stored_cell(value: unknown): StoredCell | undefined {
    if (!is_plain_object(value) || !has_only(value, CELL_KEYS)) return undefined;
    const { t, s, cm, vm, ph, f, v } = value;
    if (t !== undefined && (typeof t !== 'string' || !CELL_TYPES.has(t))) return undefined;
    if (s !== undefined && (typeof s !== 'number' || !Number.isSafeInteger(s) || s < 0 || s > 0xffff_ffff)) {
        return undefined;
    }
    for (const index of [cm, vm]) {
        if (index !== undefined && (typeof index !== 'string' || !RECORD_INDEX.test(index))) return undefined;
    }
    if (ph !== undefined && ph !== '0' && ph !== '1' && ph !== 'true' && ph !== 'false') return undefined;
    if (f !== undefined && !is_stored_string(f)) return undefined;
    if (v !== undefined && !is_stored_string(v)) return undefined;
    const budget: StoredBudget = {
        characters: MAX_STORED_CELL_CHARACTERS - ((f as string | undefined)?.length ?? 0) - ((v as string | undefined)?.length ?? 0),
    };
    if (budget.characters < 0) return undefined;
    const type = (t ?? 'n') as StoredCellType;
    const is = value.is === undefined ? undefined : own_stored_xml(value.is, budget);
    const si = value.si === undefined ? undefined : own_stored_xml(value.si, budget);
    if ((value.is !== undefined && is === undefined) || (value.si !== undefined && si === undefined)) return undefined;
    if (is !== undefined && type !== 'inlineStr') return undefined;
    if (si !== undefined && (type !== 's' || f !== undefined)) return undefined;
    if (v !== undefined) {
        // A formula's cached result is checked like a value of its type.
        const valid = type === 'n' ? NUMBER_TEXT.test(v)
            : type === 'b' ? v === '0' || v === '1'
                : type === 'e' ? ERROR_LITERALS.has(v.trim())
                    : type === 's' ? DIGITS.test(v.trim())
                        : type === 'd' ? ISO_DATE.test(v)
                            : type === 'str';
        if (!valid) return undefined;
    }
    if (type === 's' && (v === undefined || si === undefined)) return undefined;
    if (type === 'inlineStr' && (v !== undefined || f !== undefined)) return undefined;
    return Object.freeze({
        ...(t === undefined ? {} : { t: type }),
        ...(s === undefined ? {} : { s: s as number }),
        ...(cm === undefined ? {} : { cm: cm as string }),
        ...(vm === undefined ? {} : { vm: vm as string }),
        ...(ph === undefined ? {} : { ph: ph as string }),
        ...(f === undefined ? {} : { f: f as string }),
        ...(v === undefined ? {} : { v: v as string }),
        ...(is === undefined ? {} : { is }),
        ...(si === undefined ? {} : { si }),
    });
}

const RESTORE_KEYS: ReadonlySet<string> = new Set(['value', 'cell', 'over']);

/** An owned, frozen {@link StoredCellRestore}, or undefined when invalid. */
export function own_stored_cell_restore(value: unknown): StoredCellRestore | undefined {
    if (!is_plain_object(value) || !has_only(value, RESTORE_KEYS) || typeof value.value !== 'string') {
        return undefined;
    }
    const cell = own_cell_image(value.cell);
    if (cell === undefined) return undefined;
    const over = value.over === undefined ? undefined : own_cell_image(value.over);
    if (value.over !== undefined && over === undefined) return undefined;
    return Object.freeze({ value: value.value, cell, ...(over === undefined ? {} : { over }) });
}

export function stored_xml_equal(
    left: readonly StoredXmlContent[] | undefined,
    right: readonly StoredXmlContent[] | undefined,
): boolean {
    if (left === undefined || right === undefined) return left === right;
    if (left.length !== right.length) return false;
    return left.every((node, index) => {
        const other = right[index];
        if (typeof node === 'string' || typeof other === 'string') return node === other;
        const a = node.a ?? [];
        const b = other.a ?? [];
        return node.n === other.n
            && a.length === b.length
            && a.every(([name, text], at) => name === b[at]![0] && text === b[at]![1])
            && stored_xml_equal(node.c ?? [], other.c ?? []);
    });
}

/**
 * Whether two stored cells are the same. With `formula_cache`, two formula
 * cells compare by formula, style and attributes alone: a Save that wrote one
 * of its inputs drops or replaces its cached result, which doesn't make it
 * another cell.
 */
export function stored_cells_equal(
    left: CellImage,
    right: CellImage,
    options: { readonly ignore_formula_cache?: boolean } = {},
): boolean {
    if (is_cell_version(left) || is_cell_version(right)) {
        return is_cell_version(left) && is_cell_version(right)
            && (left.version === right.version || (options.ignore_formula_cache === true
                && left.formulaVersion !== undefined && left.formulaVersion === right.formulaVersion));
    }
    const cache_free = options.ignore_formula_cache === true && left.f !== undefined && right.f !== undefined;
    return (cache_free || (left.t === right.t && left.v === right.v))
        && left.s === right.s
        && left.cm === right.cm
        && left.vm === right.vm
        && left.ph === right.ph
        && left.f === right.f
        && stored_xml_equal(left.is, right.is)
        && stored_xml_equal(left.si, right.si);
}

/** The text a string item reads as: its `<t>`, or its runs' `<t>`s, without phonetic readings. */
function string_item_text(nodes: readonly StoredXmlContent[] | undefined): string {
    let text = '';
    const own_text = (node: StoredXmlElement): string =>
        (node.c ?? []).map((child) => typeof child === 'string' ? child : '').join('');
    for (const node of nodes ?? []) {
        if (typeof node === 'string') continue;
        if (node.n === 't') text += own_text(node);
        else if (node.n === 'r') {
            for (const child of node.c ?? []) if (typeof child !== 'string' && child.n === 't') text += own_text(child);
        }
    }
    return text;
}

const lines = (text: string): string => text.replace(/\r\n?/g, '\n');

/** How the reader shows a stored number under a style: its text, and whether that is a date. */
export interface StoredNumberReader {
    readonly shown_number: (style: number, number: number) => { readonly text: string; readonly date: boolean };
}

/**
 * Whether a stored cell reads as `value`, the text its restore puts back:
 * the number it stores (the double a reader shows for 9007199254740993 or a
 * 16-digit number), `TRUE`/`FALSE`, its error, or its string's text. A
 * styled number may show as anything with its digits (a date, a percentage),
 * so with a style any text with a digit is taken. A formula is matched by
 * the caller, by its text. A restore that reads as something else is not
 * the content it claims, and is written as typed text.
 */
export function stored_cell_reads_as(cell: StoredCell, value: string, reader?: StoredNumberReader): boolean {
    if (cell.f !== undefined) return true;
    switch (cell.t ?? 'n') {
        case 'n': {
            if (cell.v === undefined) return value === '';
            const number = Number(cell.v);
            if (reader !== undefined) {
                // As the reader shows it under the workbook's own format and
                // date system: a date as its ISO text, anything else as the number.
                const shown = reader.shown_number(cell.s ?? 0, number);
                if (value === shown.text) return true;
                return !shown.date && NUMBER_TEXT.test(value) && Number(value) === number;
            }
            if (NUMBER_TEXT.test(value) && Number(value) === number) return true;
            // Without the workbook's formats, a styled number may show as a
            // date: decided again where the workbook is read
            // (`xlsx_restores_not_writable`).
            return cell.s !== undefined && cell.s !== 0 && /\d/.test(value);
        }
        case 'b':
            return value.trim().toUpperCase() === (cell.v?.trim() === '1' ? 'TRUE' : 'FALSE');
        case 'e':
            return cell.v !== undefined && value.trim() === cell.v.trim();
        case 's':
            return lines(string_item_text(cell.si)) === lines(value);
        case 'inlineStr':
            return lines(string_item_text(cell.is)) === lines(value);
        case 'str':
            return lines(cell.v ?? '') === lines(value);
        case 'd':
            return /\d/.test(value);
    }
}

/**
 * Whether two stored cells are the same cell as far as a restore is
 * concerned: equal but for a formula's cached result, which a Save that wrote
 * one of its inputs drops or replaces without making it another cell. The one
 * comparison history's rebase and the host's guard both use.
 */
export function stored_cells_match(left: CellImage, right: CellImage): boolean {
    return stored_cells_equal(left, right, { ignore_formula_cache: true });
}

export function stored_cell_restores_equal(
    left: StoredCellRestore | undefined,
    right: StoredCellRestore | undefined,
): boolean {
    if (left === undefined || right === undefined) return left === right;
    return left.value === right.value
        && stored_cells_equal(left.cell, right.cell)
        && (left.over === undefined || right.over === undefined
            ? left.over === right.over
            : stored_cells_equal(left.over, right.over));
}

/** UTF-16 code units of a string item, roughly as a retained copy costs. */
function stored_xml_units(nodes: readonly StoredXmlContent[] | undefined): number {
    let units = 0;
    for (const node of nodes ?? []) {
        if (typeof node === 'string') {
            units += node.length + 8;
            continue;
        }
        units += node.n.length + 16;
        for (const [name, text] of node.a ?? []) units += name.length + text.length + 8;
        units += stored_xml_units(node.c);
    }
    return units;
}

/** Estimated bytes a retained stored cell costs. */
export function stored_cell_bytes(cell: CellImage | null | undefined): number {
    if (cell === null || cell === undefined) return 8;
    if (is_cell_version(cell)) return 144 + 2 * (cell.format?.numberFormat?.code.length ?? 0);
    return 2 * (64 + (cell.f?.length ?? 0) + (cell.v?.length ?? 0)
        + stored_xml_units(cell.is) + stored_xml_units(cell.si));
}

export function stored_cell_restore_bytes(restore: StoredCellRestore | undefined): number {
    if (restore === undefined) return 0;
    return 2 * restore.value.length + stored_cell_bytes(restore.cell) + stored_cell_bytes(restore.over);
}
