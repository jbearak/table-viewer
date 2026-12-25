import type { PackedNumbers, SheetMeta, WorkbookMeta } from './data-source/interface';

/** The fields of `Facts` that hold a packed list. */
type ListFields<Facts> = {
    [Field in keyof Facts]-?: Exclude<Facts[Field], undefined> extends PackedNumbers ? Field : never;
}[keyof Facts];

const packed_copies = new WeakMap<readonly number[], Int32Array>();

function packed(list: PackedNumbers): PackedNumbers {
    if (list instanceof Int32Array) return list;
    const known = packed_copies.get(list);
    if (known !== undefined) return known;
    const copy = Int32Array.from(list);
    // Every number is a row, a column, an index or a flag. A list that holds
    // anything else goes as it is, for its reader to refuse.
    if (copy.some((value, index) => value !== list[index])) return list;
    packed_copies.set(list, copy);
    return copy;
}

function with_packed<Facts extends object>(facts: Facts, ...fields: ListFields<Facts>[]): Facts {
    const copy = { ...facts };
    for (const field of fields) {
        const list = facts[field] as PackedNumbers | undefined;
        if (list !== undefined) copy[field] = packed(list) as Facts[typeof field];
    }
    return copy;
}

function sheet_with_packed_lists(sheet: SheetMeta): SheetMeta {
    const { structuredFormulaReferences: structured, formulaCache: cache } = sheet;
    return {
        ...with_packed(sheet, 'formulaCells', 'pendingFormulaCells', 'formulaDependencies', 'optionalFormulaDependencies'),
        ...(structured === undefined ? {} : { structuredFormulaReferences: with_packed(structured, 'references') }),
        ...(cache === undefined ? {} : {
            formulaCache: {
                ...with_packed(cache, 'onEdit', 'superseded', 'ranges', 'groupInputs'),
                ...(cache.names === undefined ? {} : {
                    names: with_packed(cache.names, 'sources', 'aliases', 'readers', 'onEdit'),
                }),
                ...(cache.layout === undefined ? {} : { layout: with_packed(cache.layout, 'readers') }),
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
    return { ...meta, sheets: meta.sheets.map(sheet_with_packed_lists) };
}
