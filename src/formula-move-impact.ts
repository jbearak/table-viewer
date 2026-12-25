import {
    all_workbook_formula_cells_impact, compile_workbook_formula_graph, plan_workbook_formula_recalculation,
    workbook_impact_with_cells, type FormulaDependencySheet, type WorkbookCellAddress as Address,
    type WorkbookFormulaEdit, type WorkbookFormulaGraph, type WorkbookFormulaImpact, type WorkbookFormulaPlan,
} from './formula-dependencies';
import type { PackedNumbers } from './data-source/interface';
import type { FormulaLayoutInputs } from './formula-layout-impact';
import { output_walk_budget } from './formula-output-readers';
import { MAX_WORKBOOK_FORMULA_REFERENCES } from './spreadsheet-safety';
import { formula_targets } from './formula-targets';
import type { XlsxCellEdit } from './xlsx-cell-write';
import {
    compile_metadata_move_index, retarget_moved_metadata_formula, type XlsxFormulaCellMove,
} from './xlsx-formula';

export function formula_moves_for_edit(sheetIndex: number, edit: XlsxCellEdit): XlsxFormulaCellMove[] {
    const source = edit.movedFrom;
    if (!source) return [];
    return [
        ...(source.previous ?? []).map(move => ({
            sheetIndex, order: move.order, sourceRow: move.sourceRow, sourceColumn: move.sourceCol,
            destinationRow: move.destinationRow, destinationColumn: move.destinationCol,
        })),
        {
            sheetIndex, order: source.order ?? 0, sourceRow: source.row, sourceColumn: source.col,
            destinationRow: edit.row, destinationColumn: edit.col,
        },
    ];
}

/** The controller and preview both start with the source coordinates. Include
 * intermediate gestures even when the final writes no longer mention them. */
export function plan_formula_move(
    sheets: readonly (FormulaDependencySheet & { name: string })[],
    edits: readonly WorkbookFormulaEdit[], moves: readonly XlsxFormulaCellMove[],
    links: readonly Address[] = [], suppliedGraph?: WorkbookFormulaGraph,
): WorkbookFormulaPlan {
    const roots = moves.flatMap(move => [
        { sheetIndex: move.sheetIndex, row: move.sourceRow, column: move.sourceColumn },
        { sheetIndex: move.sheetIndex, row: move.destinationRow, column: move.destinationColumn },
    ]);
    const inputs = sheets[0]?.formulaCache?.layout;
    const changed = new Set<string>();
    if (inputs?.definitions.length) {
        const index = compile_metadata_move_index(sheets.map(s => s.name), moves);
        for (const { key, text, scope } of inputs.definitions) {
            // Save leaves the AutoFilter in place.
            if (key === '_xlnm._filterdatabase') continue;
            if (text === undefined || retarget_moved_metadata_formula(text, scope, index, 'absolute') !== text) {
                changed.add(key);
            }
        }
    }
    const graph = suppliedGraph ?? compile_workbook_formula_graph(sheets);
    const outputBudget = output_walk_budget();
    const impact = graph.invalidatedBy(edits, {
        links: links.concat(roots), followsGroupOutputs: changed.size > 0, outputBudget,
    });
    const plan = plan_workbook_formula_recalculation(sheets, edits, { impact });
    let reached = plan.impact;
    if (inputs && changed.size && !impact.clearOnly) {
        const initial = sheets.flatMap((_, sheetIndex) =>
            Array.from(plan.impact.forSheet(sheetIndex).cells(), cell => ({ sheetIndex, ...cell })));
        reached = moved_name_impact(inputs, changed, initial, sheets, graph, outputBudget);
    }
    // As in ordinary planning, only a graph built here from these sheets
    // certifies coverage. Never calculate against pre-move addresses.
    const cache = !suppliedGraph ? sheets[0]?.formulaCache : undefined;
    return {
        ...plan, targets: [], impact: reached,
        ...(cache?.groupsCovered ? { includesGroups: true } : {}),
        ...(cache?.names ? { includesDefinedNames: true } : {}),
    };
}

const MAX_ARRAY_SEED_CELLS = 1_048_576;
const MAX_ARRAY_INVALIDATION_WALK = 4 * 1_048_576;
const MAX_ARRAY_INVALIDATION_ROUNDS = 64;

/** Include removed edges as well as current bindings. Save has always
 * matched moved names by spelling across scopes, including shadowed names.
 * Keep its bounded array walk identical for previews and raw writes. */
export function moved_name_impact(
    inputs: FormulaLayoutInputs<PackedNumbers>, changed: ReadonlySet<string>, initial: readonly Address[],
    sheets: readonly FormulaDependencySheet[], graph: WorkbookFormulaGraph,
    outputBudget: { remaining: number },
): WorkbookFormulaImpact {
    const fallback = () => workbook_impact_with_cells(all_workbook_formula_cells_impact(sheets), initial);
    let remaining = MAX_WORKBOOK_FORMULA_REFERENCES - inputs.readers.length / 4;
    if (remaining < 0) return fallback();
    const reading = new Set(changed);
    const aliases = new Map<string, string[]>();
    for (const { key, text } of inputs.definitions) {
        if (text === undefined) {
            reading.add(key);
            continue;
        }
        const { identifiers } = formula_targets(text);
        remaining -= 1 + identifiers.size;
        if (remaining < 0) return fallback();
        for (const identifier of identifiers) {
            if (identifier === 'indirect') reading.add(key);
            const list = aliases.get(identifier) ?? [];
            list.push(key);
            aliases.set(identifier, list);
        }
    }
    for (const name of reading) for (const alias of aliases.get(name) ?? []) reading.add(alias);
    const { readers, definitions } = inputs;
    const found = new Map<string, Address>();
    const keyOf = (cell: Address) => `${cell.sheetIndex}:${cell.row}:${cell.column}`;
    for (const cell of initial) found.set(keyOf(cell), cell);
    for (let i = 0; i < readers.length; i += 4) {
        if (readers[i] !== -1 && !reading.has(definitions[readers[i]].key)) continue;
        const cell = { sheetIndex: readers[i + 1], row: readers[i + 2], column: readers[i + 3] };
        found.set(keyOf(cell), cell);
    }
    const outputs = sheets.map(sheet => new Map((sheet.formulaCache?.outputs ?? [])
        .filter(area => !area.unowned).map(area => [area.firstRow * 16384 + area.firstColumn, area])));
    let seeded = 0;
    let walked = 0;
    let anchors = [...found.values()];
    for (let round = 0; anchors.length; round++) {
        const batch = round === 0 ? anchors.slice() : [];
        for (const cell of anchors) {
            const area = outputs[cell.sheetIndex]?.get(cell.row * 16384 + cell.column);
            if (!area) continue;
            seeded += (area.lastRow - area.firstRow + 1) * (area.lastColumn - area.firstColumn + 1);
            if (seeded > MAX_ARRAY_SEED_CELLS) return fallback();
            for (let row = area.firstRow; row <= area.lastRow; row++) {
                for (let column = area.firstColumn; column <= area.lastColumn; column++) {
                    if (row !== cell.row || column !== cell.column) batch.push({ sheetIndex: cell.sheetIndex, row, column });
                }
            }
        }
        if (!batch.length) break;
        if (round >= MAX_ARRAY_INVALIDATION_ROUNDS) return fallback();
        const impact = graph.invalidatedBy(batch, { dependenciesOnly: true, followsGroupOutputs: true, outputBudget });
        walked += impact.size + batch.length;
        if (impact.clearOnly || walked > MAX_ARRAY_INVALIDATION_WALK) return fallback();
        anchors = [];
        for (let sheetIndex = 0; sheetIndex < sheets.length; sheetIndex++) {
            for (const cell of impact.forSheet(sheetIndex).cells()) {
                const address = { sheetIndex, ...cell };
                const key = keyOf(address);
                if (found.has(key)) continue;
                found.set(key, address);
                anchors.push(address);
            }
        }
    }
    return workbook_impact_with_cells(all_workbook_formula_cells_impact([]), found.values());
}
