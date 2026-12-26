import type { PackedNumbers, SheetMeta, WorkbookMeta } from './data-source/interface';

/** The fields of `Facts` that hold a packed list. */
type ListFields<Facts> = {
    [Field in keyof Facts]-?: Exclude<Facts[Field], undefined> extends PackedNumbers ? Field : never;
}[keyof Facts];

/** What to put in place of each list. */
type Convert = (list: PackedNumbers) => PackedNumbers;

/** Each list's copy, or null for one that has to stay as it is. */
const packed_copies = new WeakMap<readonly number[], Int32Array | null>();

/**
 * Pack `lists` into one buffer. VS Code sends each buffer of a message on its
 * own, and a message with more than about 250 does not arrive whole: with a
 * buffer for each list, that was a workbook of 64 worksheets with formulas.
 */
function pack(lists: readonly (readonly number[])[]): void {
    const copies = lists.map((list) => packed_copies.get(list));
    const buffers = new Set(copies.flatMap((copy) => copy ? [copy.buffer] : []));
    if (buffers.size <= 1 && !copies.includes(undefined)) return;
    const all = new Int32Array(lists.reduce((total, { length }) => total + length, 0));
    let end = 0;
    for (const list of lists) {
        const copy = all.subarray(end, end += list.length);
        copy.set(list);
        // Every number is a row, a column, an index or a flag. A list that holds
        // anything else goes as it is, for its reader to refuse.
        packed_copies.set(list, copy.some((value, index) => value !== list[index]) ? null : copy);
    }
}

function with_packed<Facts extends object>(convert: Convert, facts: Facts, ...fields: ListFields<Facts>[]): Facts {
    const copy = { ...facts };
    for (const field of fields) {
        const list = facts[field] as PackedNumbers | undefined;
        if (list !== undefined) copy[field] = convert(list) as Facts[typeof field];
    }
    return copy;
}

function sheet_with_lists(convert: Convert, sheet: SheetMeta): SheetMeta {
    const { structuredFormulaReferences: structured, formulaCache: cache } = sheet;
    return {
        ...with_packed(convert, sheet, 'formulaCells', 'pendingFormulaCells', 'formulaDependencies', 'optionalFormulaDependencies'),
        ...(structured === undefined ? {} : { structuredFormulaReferences: with_packed(convert, structured, 'references') }),
        ...(cache === undefined ? {} : {
            formulaCache: {
                ...with_packed(convert, cache, 'onEdit', 'superseded', 'ranges', 'groupInputs'),
                ...(cache.names === undefined ? {} : {
                    names: with_packed(convert, cache.names, 'sources', 'aliases', 'readers', 'onEdit'),
                }),
                ...(cache.layout === undefined ? {} : { layout: with_packed(convert, cache.layout, 'readers') }),
            },
        }),
    };
}

/**
 * A workbook's metadata with its formula lists as `Int32Array`s, converted once
 * per source. Every edit delivers a snapshot, and a workbook of 100,000 simple
 * formulas lists close to a million numbers: cloning, freezing and sending them
 * one by one held the window for half a second, where a typed array is one copy
 * of memory.
 */
export function with_packed_formula_lists(meta: WorkbookMeta): WorkbookMeta {
    const with_lists = (convert: Convert) => meta.sheets.map((sheet) => sheet_with_lists(convert, sheet));
    const lists = new Set<readonly number[]>();
    with_lists((list) => {
        if (!(list instanceof Int32Array)) lists.add(list);
        return list;
    });
    pack([...lists]);
    return {
        ...meta,
        sheets: with_lists((list) => list instanceof Int32Array ? list : packed_copies.get(list) ?? list),
    };
}
