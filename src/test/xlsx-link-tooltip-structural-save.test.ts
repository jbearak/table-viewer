// A tooltip-only link edit saved together with a row deletion keeps the link
// pointing at the cell the deletion moved its target to.
import { describe, expect, it } from 'vitest';
import { profile_for } from '../viewer-controller';
import { build_source_from_buffer } from '../data-source/from-buffer';
import { current_structural_basis } from '../structural-editing-capability';
import { observe_xlsx_structure } from '../xlsx-structural-observation';
import { EMPTY_PENDING_STRUCTURAL_CHANGES } from '../pending-changes';
import { content_digest } from '../content-digest';
import type { CellHyperlink } from '../cell-content';
import { build_fixture_xlsx, cell, row } from './helpers/xlsx-structure-fixture';
import { part_text } from './helpers/xlsx-viewer';

const FILE = 'links.xlsx';

function workbook(location: string, link_sheet = 0): Uint8Array {
    const links = `<hyperlinks><hyperlink ref="A1" location="${location}" tooltip="Old"/></hyperlinks>`;
    return build_fixture_xlsx({
        sheets: [
            {
                name: 'Data',
                body: '<sheetData>'
                    + row(1, [cell('A1', 'Landing')])
                    + row(2, [cell('A2', 'Discard')])
                    + row(3, [cell('A3', 'Destination')])
                    + row(4, [cell('A4', 'Other')])
                    + '</sheetData>'
                    + (link_sheet === 0 ? links : ''),
            },
            {
                name: 'Other',
                body: '<sheetData>' + row(1, [cell('A1', 'x')]) + '</sheetData>'
                    + (link_sheet === 1 ? links : ''),
            },
        ],
    });
}

async function save_tooltip_with_row_delete(
    bytes: Uint8Array,
    link: (existing: CellHyperlink) => CellHyperlink,
    link_sheet = 0,
): Promise<string> {
    const source = await build_source_from_buffer(bytes, FILE);
    try {
        const basis = current_structural_basis(
            'xlsx',
            { digest: content_digest(bytes), xlsxStructure: observe_xlsx_structure(bytes) },
            source.meta().sheets[0]!,
            0,
        );
        const existing = source.read_rows(link_sheet, 0, 1).rows[0]![0]!;
        const dirty_edits = {
            '0:0': {
                value: existing.raw as string,
                base: existing.raw as string,
                link: link(existing.hyperlink!),
                baseLink: existing.hyperlink!,
            },
        };
        const link_edit = {
            edits: {},
            wanted_bases: new Set(Object.keys(dirty_edits)),
            dirty_edits,
        };
        const no_link_edit = { edits: {}, wanted_bases: new Set<string>(), dirty_edits: {} };
        const plan = profile_for(FILE).plan_save!({
            source,
            file_path: FILE,
            worksheets: [{
                sheet_index: 0,
                ...(link_sheet === 0 ? link_edit : no_link_edit),
                structural_changes: {
                    ...EMPTY_PENDING_STRUCTURAL_CHANGES,
                    structuralBasis: basis,
                    rowLayout: {
                        runs: [{ kind: 'source', start: 0, count: 4 }],
                        removedSourceRows: [{ start: 1, count: 1 }],
                        discardedPendingRows: [],
                    },
                },
            }, ...(link_sheet === 1 ? [{ sheet_index: 1, ...link_edit }] : [])],
        } as never);
        const saved = await plan.produce(bytes);
        return part_text(saved, `xl/worksheets/sheet${link_sheet + 1}.xml`)!;
    } finally {
        source.close();
    }
}

describe('link edits saved with a row deletion', () => {
    it('keeps the adjusted location when only the tooltip changed', async () => {
        const xml = await save_tooltip_with_row_delete(
            workbook('Data!A3'),
            (existing) => ({ ...existing, tooltip: 'New' }),
        );
        expect(xml).toContain('<hyperlink ref="A1" location="Data!A2" tooltip="New"/>');
    });

    it('keeps the adjusted location of a link on another sheet', async () => {
        const xml = await save_tooltip_with_row_delete(
            workbook('Data!A3', 1),
            (existing) => ({ ...existing, tooltip: 'New' }),
            1,
        );
        expect(xml).toContain('<hyperlink ref="A1" location="Data!A2" tooltip="New"/>');
    });

    it('writes a location the user changed as given', async () => {
        const xml = await save_tooltip_with_row_delete(
            workbook('Data!A3'),
            () => ({ kind: 'internal', location: 'Other!A1', tooltip: 'New' }),
        );
        expect(xml).toContain('<hyperlink ref="A1" location="Other!A1" tooltip="New"/>');
    });
});
