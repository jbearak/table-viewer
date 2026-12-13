// Promoted header names over HEADER_TEXTS_SHORTENED_ABOVE are cut in the
// webview's snapshot; the host keeps them whole. Both sides must still name a
// sheet's views by the same schema, and nothing under the limit is cut.
import { describe, expect, it, onTestFinished } from 'vitest';
import { build_fixture_xlsx, cell, row } from './helpers/xlsx-structure-fixture';
import { build_source_from_buffer } from '../data-source/from-buffer';
import type { SheetMeta } from '../data-source/interface';
import { compile_workbook_formula_graph } from '../formula-dependencies';
import { migrate_compatible_sheet_schema } from '../excel-header-plan';
import { ViewerPanelCore } from '../panel-core';
import { prospective_transform_schema } from '../structural-save';
import { HEADER_TEXTS_SHORTENED_ABOVE, transform_schema_for_sheet, type WorksheetStructureReceipt } from '../types';
import { normalize_workbook_snapshot_state, snapshot_meta } from '../viewer-snapshot';
import { sanitize_column_visibility_state } from '../webview/column-projection';
import { sanitize_transform_state } from '../webview/sheet-state';

function letters(column: number): string {
    let text = '';
    for (let n = column + 1; n > 0; n = Math.floor((n - 1) / 26)) text = String.fromCharCode(65 + ((n - 1) % 26)) + text;
    return text;
}

/** One sheet "S" with Header Row on: `columns` distinct names of `length` characters over two data rows. */
async function headed(columns: number, length: number) {
    return opened(Array.from({ length: columns }, (_, column) => `${'Q'.repeat(length - 3)}${String(column).padStart(3, '0')}`));
}

async function opened(names: readonly string[], formula?: string) {
    const body = `<sheetData>${row(1, names.map((name, column) => cell(`${letters(column)}1`, name)))}`
        + `${row(2, names.map((_, column) => (column === 2 && formula !== undefined
            ? cell('C2', { f: formula, v: 1 })
            : cell(`${letters(column)}2`, column + 1))))}`
        + `${row(3, names.map((_, column) => cell(`${letters(column)}3`, column + 2)))}</sheetData>`;
    const source = await build_source_from_buffer(
        build_fixture_xlsx({ sheets: [{ name: 'S', body }] }),
        'headers.xlsx',
        { excelHeaderOverrides: { S: 'on' } },
    );
    onTestFinished(() => source.close());
    return { source, host: source.meta().sheets[0], webview: snapshot_meta(source.meta()).sheets[0], names };
}

describe('header names in the webview snapshot', () => {
    it.each([[128, 1_100], [256, 1_100]])('leaves %i names of %i characters whole', async (columns, length) => {
        const { source, host, webview, names } = await headed(columns, length);
        expect(snapshot_meta(source.meta())).toBe(source.meta());
        expect(webview.columnNames).toEqual(names);
        expect(transform_schema_for_sheet(webview)).toBe(transform_schema_for_sheet(host));
    });

    it('cuts and marks names past the limit, and sends the schema the host takes from the full names', async () => {
        const { host, webview } = await headed(256, 2_100);
        expect(256 * 2_100).toBeGreaterThan(HEADER_TEXTS_SHORTENED_ABOVE);
        expect(host.columnNames?.[0]).toHaveLength(2_100);
        expect(webview).toMatchObject({ columnNamesShortened: true, columnHeaderEditTextsShortened: true });
        expect(webview.columnNames?.[0]).toHaveLength(1_024);
        const schema = transform_schema_for_sheet(host);
        expect(webview.transformSchema).toBe(schema);
        expect(transform_schema_for_sheet(webview)).toBe(schema);
        expect(schema).toMatch(/^\["S",256,"sha256:[0-9a-f]{64}"\]$/);
    });

    it('names a sheet by its full names in order, so columns trading places keep their views apart', async () => {
        const names = Array.from({ length: 256 }, (_, column) => `${'Q'.repeat(2_100)}${column}`);
        const original = (await opened(names)).host;
        const swapped_source = (await opened([names[1], names[0], ...names.slice(2)])).source;
        const swapped = swapped_source.meta().sheets[0];
        const schema = transform_schema_for_sheet(original);
        expect(transform_schema_for_sheet(swapped)).not.toBe(schema);
        const legacy = JSON.stringify([original.name, original.columnCount, original.columnNames]);
        for (const stored of [schema, legacy]) {
            const state = normalize_workbook_snapshot_state({
                transforms: [{ schema: stored, sort: [{ colIndex: 0, direction: 'asc' }], filters: [] }],
                columnVisibility: [{ schema: stored, hiddenColumns: [0] }],
            } as never, swapped_source.meta());
            expect(state.transforms?.[0]).toBeUndefined();
            expect(state.columnVisibility?.[0]).toBeUndefined();
        }
    });

    it('counts a quote or backslash in a header text as the two characters JSON writes', async () => {
        // 524,288 characters, the limit itself, but nearly twice that in JSON.
        const { webview } = await opened(Array.from({ length: 256 }, (_, column) => `${column % 2 === 0 ? '"' : '\\'}`.repeat(2_044) + String(column).padStart(4, '0')));
        expect(webview.columnNamesShortened).toBe(true);
    });

    it('counts header texts at what JSON writes them as', async () => {
        // 256 names of 2,048 control characters: 524,288 characters, but six times that in JSON.
        const { webview } = await opened(Array.from({ length: 256 }, (_, column) => `${'_x0001_'.repeat(2_044)}${String(column).padStart(4, '0')}`));
        expect(webview.columnNamesShortened).toBe(true);
        expect(JSON.stringify(webview.columnNames).length).toBeLessThan(2 * 1024 * 1024);
    });

    it('judges edit texts on their own total, and leaves them out of the schema', () => {
        const names = Array.from({ length: 4 }, (_, column) => `Name ${column}`);
        const sheet: SheetMeta = {
            name: 'S', rowCount: 2, sourceRowCount: 2, columnCount: 4, merges: [], hasFormatting: false, columnNames: names,
            columnHeaderEditTexts: names.map(() => `="${'x'.repeat(200_000)}"`),
        };
        const sent = snapshot_meta({ sheets: [sheet], hasFormatting: false }).sheets[0];
        expect(sent.columnNames).toBe(names);
        expect(sent.columnNamesShortened).toBeUndefined();
        expect(sent.columnHeaderEditTextsShortened).toBe(true);
        expect(sent.columnHeaderEditTexts?.[0]).toHaveLength(1_024);
        const { columnHeaderEditTexts: _texts, ...bare } = sheet;
        expect(transform_schema_for_sheet(sent)).toBe(transform_schema_for_sheet(bare));
    });

    it.each([[128, 1_100], [256, 2_100]])('installs a sort, a filter and a row hide asked for with the snapshot schema (%i x %i)', async (columns, length) => {
        const { source, webview } = await headed(columns, length);
        const posted: { type: string }[] = [];
        const core = new ViewerPanelCore({ webview: { postMessage: async (message: { type: string }) => { posted.push(message); return true; } } } as never, source);
        const schema = transform_schema_for_sheet(webview);
        for (const [id, choice] of [
            ['sort', { sort: [{ colIndex: 0, direction: 'desc' }], filters: [] }],
            ['filter', { sort: [], filters: [{ id: 'f', colIndex: 0, operator: 'equals', value: '1', enabled: true, caseSensitive: true }] }],
            ['hide', { sort: [], filters: [], hiddenRows: [1] }],
        ] as const) {
            await core.handle_message({
                type: 'setTransform', sheetIndex: 0, requestId: id, sourceGeneration: core.source_generation,
                generation: core.generation, intent: 'user', state: { ...choice, schema },
            } as never);
            expect(posted.at(-1)?.type).toBe('transformInstalled');
        }
    });

    it('keeps a view saved under the full names once they are shortened, rewritten to the new schema', async () => {
        const { host } = await headed(256, 2_100);
        const legacy = JSON.stringify([host.name, host.columnCount, host.columnNames]);
        const schema = transform_schema_for_sheet(host);
        expect(legacy).not.toBe(schema);
        const sort = { sort: [{ colIndex: 3, direction: 'asc' as const }], filters: [], schema: legacy };
        expect(sanitize_transform_state(sort, 256, schema)).toEqual({ ...sort, schema });
        expect(sanitize_column_visibility_state({ hiddenColumns: [2], schema: legacy }, 256, schema))
            .toMatchObject({ hiddenColumns: [2], schema });
        const state = normalize_workbook_snapshot_state(
            { transforms: [sort], columnVisibility: [{ hiddenColumns: [2], schema: legacy }] } as never,
            { sheets: [host], hasFormatting: false },
        );
        expect(state.transforms?.[0]?.schema).toBe(schema);
        expect(state.columnVisibility?.[0]?.schema).toBe(schema);
        // Another sheet's names do not match.
        const other = JSON.stringify([host.name, host.columnCount, host.columnNames!.map((name) => `!${name}`)]);
        expect(sanitize_column_visibility_state({ hiddenColumns: [2], schema: other }, 256, schema)).toBeUndefined();
        // Turning the Header Row off carries the legacy-schema view along.
        const off: SheetMeta = { ...host, columnNames: undefined, columnHeaderEditTexts: undefined };
        const migrated = migrate_compatible_sheet_schema([sort], 0, host, off);
        expect(migrated?.[0]?.schema).toBe(transform_schema_for_sheet(off));
    });

    it('gives a structural save\'s prospective schema the schema of the reopened sheet', async () => {
        const { host } = await headed(256, 2_100);
        const entry = {
            sheetIndex: 0, sheetName: 'S',
            rowRuns: [], removedRows: [], insertedRows: [],
            columnMap: Array.from({ length: 256 }, (_, column) => column),
            insertedColumns: [{ pendingColumnId: 'p', column: 256 }],
        } as unknown as WorksheetStructureReceipt;
        const prospective = prospective_transform_schema(host, entry, { pendingColumns: [{ id: 'p', header: 'New' }] } as never);
        const reopened: SheetMeta = {
            ...host,
            columnCount: 257,
            columnNames: [...host.columnNames!, 'New'],
            columnHeaderEditTexts: [...host.columnHeaderEditTexts!, 'New'],
        };
        expect(prospective).toBe(transform_schema_for_sheet(reopened));
        expect(prospective_transform_schema(host, { ...entry, columnMap: entry.columnMap, insertedColumns: [] }, undefined))
            .toBe(transform_schema_for_sheet(host));
    });

    it('keeps a structured dependency whose name normalization reorders across the cut', async () => {
        const target = `${'Q'.repeat(1_000)}a${'\u0315'.repeat(220)}\u0300`;
        const names = ['Other', target, ...Array.from({ length: 254 }, (_, column) => `${'M'.repeat(2_100)}${column}`)];
        const { source } = await opened(names, `[@${target}]`);
        const host = source.meta();
        const sent = snapshot_meta(host);
        expect(sent.sheets[0].columnNamesShortened).toBe(true);
        const edits = [{ sheetIndex: 0, row: 1, column: 1 }];
        expect(compile_workbook_formula_graph(host.sheets).invalidatedBy(edits).forSheet(0).has(1, 2)).toBe(true);
        expect(compile_workbook_formula_graph(sent.sheets).invalidatedBy(edits).forSheet(0).has(1, 2)).toBe(true);
    });

    it('keeps a formula\'s dependency on a column named past the cut', () => {
        const long = `${'L'.repeat(1_500)}`;
        const graph = compile_workbook_formula_graph([{
            formulaCells: [5, 0],
            structuredFormulaReferences: { names: [long], references: [5, 0, 0, 0, 0] },
            sourceRowCount: 6,
            // Two cut names the reference may be: it depends on both.
            columnNames: ['short', long.slice(0, 1_024), 'other', long.slice(0, 1_024)],
            columnNamesShortened: true,
            excelFirstRowHeader: { active: true, sourceRow: 0 },
        }]);
        expect(graph.invalidatedBy([{ sheetIndex: 0, row: 2, column: 1 }]).forSheet(0).has(5, 0)).toBe(true);
        expect(graph.invalidatedBy([{ sheetIndex: 0, row: 2, column: 3 }]).forSheet(0).has(5, 0)).toBe(true);
        expect(graph.invalidatedBy([{ sheetIndex: 0, row: 2, column: 0 }]).size).toBe(0);
    });
});
