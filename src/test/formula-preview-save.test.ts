import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { XlsxDataSource } from '../data-source/xlsx-source';
import type { SheetMeta } from '../data-source/interface';
import {
    compile_workbook_formula_graph, plan_workbook_cache_reset, plan_workbook_formula_recalculation,
    workbook_impact_with_cells, type WorkbookFormulaImpact,
} from '../formula-dependencies';
import { plan_formula_move } from '../formula-move-impact';
import { EMPTY_PENDING_STRUCTURAL_CHANGES } from '../pending-changes';
import type { CsvDirtyEntry, WorksheetPendingEdits } from '../types';
import { simulate_process_restart_for_tests } from '../viewer-controller';
import { layout_affected_formula_cells, webview_anchor_inputs, webview_formula_workbook } from '../webview/formula-anchor-model';
import { grid_formula_impact } from '../webview/formula-grid-impact';
import { source_column_layout } from '../worksheet-layout';
import { write_xlsx_workbook_cell_edits } from '../xlsx-package';
import { open_xlsx, part_text } from './helpers/xlsx-viewer';
import * as vscode from './mocks/vscode';

afterEach(() => {
    for (const panel of vscode.__getPanels()) panel.dispose();
    vi.restoreAllMocks();
    vscode.__reset();
    simulate_process_restart_for_tests();
});

const raw = readFileSync('src/test/fixtures/cache-groups/preview-matrix.xlsx');

// All outputs are cached on disk and lie above the deleted rows. Check
// every anchor and follower, including a completely independent sheet.
function compare(sheets: readonly SheetMeta[], impact: WorkbookFormulaImpact, bytes: Uint8Array) {
    const cells = [
        ['F1', 'F2', 'F3'],
        ['A1', 'B1', 'C1', 'D1', 'E1'],
        ['A1', 'B1'],
        ['C1', 'D1', 'E1', 'H1', 'H2', 'H3'],
    ];
    sheets.forEach((sheet, index) => {
        const mask = grid_formula_impact(impact.forSheet(index), sheet.formulaCache);
        const xml = part_text(bytes, 'xl/worksheets/sheet' + (index + 1) + '.xml')!;
        for (const ref of cells[index]) {
            const body = new RegExp('<c r="' + ref + '"[^>]*?(?:/>|>(.*?)</c>)').exec(xml)?.[1] ?? '';
            const masked = mask.has(Number(ref[1]) - 1, ref.charCodeAt(0) - 65);
            // The calculator may replace a formula with a fresh value.
            // A follower has no independent formula to recalculate.
            if (!body.includes('<v>') || !body.includes('<f')) {
                expect(masked, sheet.name + '!' + ref).toBe(!body.includes('<v>'));
            }
        }
    });
}

it.each(['edit', 'two edits', 'cut', 'edit + cut', 'append', 'edit + append'])(
    'matches controller Save for %s', async operation => {
        const sheets = (await XlsxDataSource.create(raw)).meta().sheets;
        const viewer = await open_xlsx(raw);
        const cells: Record<string, CsvDirtyEntry> = {};
        if (operation.includes('edit')) cells['1:0'] = { value: '28', base: '2' };
        if (operation === 'two edits') cells['0:1'] = { value: '70', base: '7' };
        const cut = operation.includes('cut');
        if (cut) {
            cells['2:0'] = { value: '', base: '3', valueEditOrder: 1 };
            cells['4:1'] = { value: '3', base: '11', valueEditOrder: 1,
                movedFrom: { row: 2, col: 0, order: 1, content: { row: 2, col: 0 } } };
        }
        let structural: Partial<WorksheetPendingEdits> | undefined;
        if (operation.includes('append')) {
            const a = await viewer.append('append', 1);
            expect(a.granted).toBe(true);
            structural = { appendBasis: a.appendBasis, formatTemplates: [a.formatTemplate!],
                appendedRows: [{ id: a.rowIds![0], cells: { 0: { value: '10' } }, formatTemplateId: a.formatTemplate!.id, createdOrder: 1 }] };
            await viewer.settle('append', true);
            expect(await viewer.publish(0, structural)).toBe(true);
        }
        const edits = Object.entries(cells).map(([key, entry]) => {
            const [row, column] = key.split(':').map(Number);
            return { sheetIndex: 0, row, column, value: entry.value, writesFormula: false };
        });
        const counts = sheets.map((sheet, i) => sheet.sourceRowCount + (structural && i === 0 ? 1 : 0));
        const preview = plan_workbook_cache_reset(sheets, counts, [], false)
            ?? (cut ? plan_formula_move(sheets, edits, [
                { sheetIndex: 0, order: 1, sourceRow: 2, sourceColumn: 0, destinationRow: 4, destinationColumn: 1 },
            ]) : plan_workbook_formula_recalculation(sheets, edits));
        expect(await viewer.save([{ sheetIndex: 0, cells, structural }])).toMatchObject({ success: true });
        compare(sheets, preview.impact, viewer.file.bytes);
    },
);

it.each([3, 4, 5])('matches the structural writer after deleting source row %i', async row => {
    const sheets = (await XlsxDataSource.create(raw)).meta().sheets;
    const rowLayout = {
        runs: [{ kind: 'source' as const, start: 0, count: row },
            ...(row === 5 ? [] : [{ kind: 'source' as const, start: row + 1, count: 5 - row }])],
        removedSourceRows: [{ start: row, count: 1 }], discardedPendingRows: [],
    };
    const changes = (i: number) => i === 0 ? { ...EMPTY_PENDING_STRUCTURAL_CHANGES, rowLayout } : undefined;
    const roots = layout_affected_formula_cells(webview_formula_workbook(true, sheets, changes), sheets);
    const graph = compile_workbook_formula_graph(sheets);
    const impact = workbook_impact_with_cells(graph.invalidatedBy(roots, { contentChanged: true }), roots);
    const bytes = write_xlsx_workbook_cell_edits(raw, [], { structure: {
        anchors: webview_anchor_inputs(sheets, changes),
        worksheets: [{
            sheetIndex: 0, layout: { bodyStart: 0, rowLayout, columnLayout: source_column_layout(sheets[0].columnCount) },
            insertedRowFormats: new Map(), appendedRowFormats: [], insertedColumnFormats: new Map(),
        }],
    } });
    compare(sheets, impact, bytes);
});
