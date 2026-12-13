// Save moves a cut cell's hyperlink, verbatim, the way Excel's cut-paste does.
import { describe, expect, it } from 'vitest';
import CFB from 'cfb';
import { build_fixture_xlsx, cell, row, type FixtureRelationship } from './helpers/xlsx-structure-fixture';
import { write_xlsx_workbook_cell_edits, type XlsxWorksheetCellEdits } from '../xlsx-package';
import { build_source_from_buffer } from '../data-source/from-buffer';
import { capture_cut_links, replay_grid_links } from '../webview/cut-links';
import { parse_xlsx } from '../parse-xlsx';
import type { XlsxCellEdit } from '../xlsx-cell-write';
import type { XlsxHyperlinkEdit } from '../xlsx-hyperlink-write';

function part(bytes: Uint8Array, path: string): string | null {
    const entry = CFB.find(CFB.read(bytes, { type: 'buffer' }), path);
    return entry?.content ? Buffer.from(entry.content as Uint8Array).toString('utf8') : null;
}

const SHEET = '/xl/worksheets/sheet1.xml';
const RELS = '/xl/worksheets/_rels/sheet1.xml.rels';

function at(ref: string): { row: number; col: number } {
    const match = /^([A-Z]+)(\d+)$/.exec(ref)!;
    let col = 0;
    for (const letter of match[1]) col = col * 26 + letter.charCodeAt(0) - 64;
    return { row: Number(match[2]) - 1, col: col - 1 };
}

/** A one-sheet workbook "S" of inline strings named by cell, plus its `<hyperlinks>` children. */
function workbook(
    values: Record<string, string>,
    links: string,
    relationships?: readonly FixtureRelationship[],
    after = '',
): Uint8Array {
    const rows = new Map<number, string[]>();
    for (const [ref, value] of Object.entries(values)) {
        const { row: index } = at(ref);
        rows.set(index, [...(rows.get(index) ?? []), cell(ref, value)]);
    }
    const sheet_data = [...rows].sort(([left], [right]) => left - right)
        .map(([index, cells]) => row(index + 1, cells)).join('');
    return build_fixture_xlsx({
        sheets: [
            {
                name: 'S',
                body: `<sheetData>${sheet_data}</sheetData>${links === '' ? '' : `<hyperlinks>${links}</hyperlinks>`}${after}`,
                ...(relationships === undefined ? {} : { relationships }),
            },
            { name: 'Sheet2', body: '<sheetData/>' },
        ],
    });
}

interface Cut {
    readonly from: string;
    readonly to: string;
    readonly order: number;
}

/**
 * The cell edits a session of cuts leaves, as the grid stores them: each
 * destination holds its moved value with the move that put it there (and the
 * one before, for a cell cut twice), each emptied source holds ''.
 */
function cut_edits(values: Record<string, string>, cuts: readonly Cut[]): XlsxCellEdit[] {
    const value = new Map(Object.entries(values));
    const origin = new Map<string, string>();
    const edits = new Map<string, XlsxCellEdit>();
    const orders = [...new Set(cuts.map((cut) => cut.order))].sort((a, b) => a - b);
    for (const order of orders) {
        const gesture = cuts.filter((cut) => cut.order === order);
        const moved = gesture.map((cut) => ({
            cut,
            text: value.get(cut.from) ?? '',
            content: origin.get(cut.from) ?? cut.from,
            before: edits.get(cut.to)?.movedFrom,
        }));
        for (const { cut } of moved) {
            if (gesture.some((other) => other.to === cut.from)) continue;
            const source = at(cut.from);
            const before = edits.get(cut.from);
            value.set(cut.from, '');
            edits.set(cut.from, {
                row: source.row,
                col: source.col,
                value: '',
                valueEditOrder: order,
                ...(before?.movedFrom === undefined ? {} : { movedFrom: { ...before.movedFrom, content: null } }),
            });
        }
        for (const { cut, text, content, before } of moved) {
            const source = at(cut.from);
            const destination = at(cut.to);
            value.set(cut.to, text);
            origin.set(cut.to, content);
            edits.set(cut.to, {
                row: destination.row,
                col: destination.col,
                value: text,
                valueEditOrder: order,
                movedFrom: {
                    row: source.row,
                    col: source.col,
                    order,
                    content: at(content),
                    ...(before === undefined ? {} : { previous: [...before.previous ?? [], {
                        sourceRow: before.row, sourceCol: before.col,
                        destinationRow: destination.row, destinationCol: destination.col,
                        order: before.order ?? 0,
                    }] }),
                },
            });
        }
    }
    return [...edits.values()];
}

function save(
    bytes: Uint8Array,
    edits: readonly XlsxCellEdit[],
    link_edits?: readonly XlsxHyperlinkEdit[],
    extra?: Partial<XlsxWorksheetCellEdits>,
): Uint8Array {
    return write_xlsx_workbook_cell_edits(bytes, [{
        sheetIndex: 0,
        edits,
        ...(link_edits === undefined ? {} : { link_edits }),
        ...extra,
    }]);
}

/** The worksheet's `<hyperlink>` elements, verbatim. */
function hyperlinks(bytes: Uint8Array): string[] {
    return part(bytes, SHEET)!.match(/<(?:\w+:)?hyperlink\b[^>]*?(?:\/>|>[^<]*<\/(?:\w+:)?hyperlink>)/g) ?? [];
}

/** The reopened cells' text and link, by cell. */
async function reopened(bytes: Uint8Array): Promise<Record<string, { text: string; link?: unknown }>> {
    const parsed = await parse_xlsx(bytes);
    const out: Record<string, { text: string; link?: unknown }> = {};
    parsed.data.sheets[0].rows.forEach((cells, row_index) => cells.forEach((cell, col) => {
        if (cell === null || cell === undefined) return;
        if ((cell.formatted ?? '') === '' && cell.hyperlink === undefined) return;
        let letters = '';
        for (let n = col + 1; n > 0; n = Math.floor((n - 1) / 26)) {
            letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
        }
        out[`${letters}${row_index + 1}`] = {
            text: cell.formatted ?? '',
            ...(cell.hyperlink === undefined ? {} : { link: cell.hyperlink }),
        };
    }));
    return out;
}

const external = (id: string, target: string): FixtureRelationship => ({ id, type: 'hyperlink', target, external: true });

describe('a cut moves its cell\'s hyperlink at Save', () => {
    it.each([
        ['mailto:a@b.c', ''],
        ['file:///C:/x.xlsx', ''],
        ['https://x.test/p?q', ' location="frag" tooltip="Tip &amp; more"'],
    ])('moves the external link %s verbatim', async (target, attributes) => {
        const bytes = workbook(
            { B2: 'linked', C5: 'other' },
            `<hyperlink ref="B2" r:id="rId7"${attributes}/>`,
            [external('rId7', target)],
        );
        const saved = save(bytes, cut_edits({ B2: 'linked' }, [{ from: 'B2', to: 'D4', order: 1 }]));
        expect(hyperlinks(saved)).toEqual([`<hyperlink ref="D4" r:id="rId7"${attributes}/>`]);
        // The relationship is the source's own, byte for byte.
        expect(part(saved, RELS)).toBe(part(bytes, RELS));
        const cells = await reopened(saved);
        expect(cells.D4.text).toBe('linked');
        expect(cells.D4.link).toEqual({
            kind: 'external',
            target: attributes.includes('frag') ? `${target}#frag` : target,
            ...(attributes.includes('tooltip') ? { tooltip: 'Tip & more' } : {}),
        });
        expect(cells.B2?.link).toBeUndefined();
    });

    it('moves an internal link with its location unchanged', async () => {
        const bytes = workbook({ B2: 'linked' }, '<hyperlink ref="B2" location="Sheet2!A1" display="linked"/>');
        const saved = save(bytes, cut_edits({ B2: 'linked' }, [{ from: 'B2', to: 'D4', order: 1 }]));
        expect(hyperlinks(saved)).toEqual(['<hyperlink ref="D4" location="Sheet2!A1" display="linked"/>']);
        expect((await reopened(saved)).D4).toEqual({ text: 'linked', link: { kind: 'internal', location: 'Sheet2!A1' } });
    });

    it('moves a display-only link, whose cell has no value of its own, with its text', async () => {
        const bytes = workbook({ A1: 'head' }, '<hyperlink ref="B2" location="Sheet2!A1" display="Shown"/>');
        expect((await reopened(bytes)).B2).toEqual({ text: 'Shown', link: { kind: 'internal', location: 'Sheet2!A1' } });
        const saved = save(bytes, cut_edits({ B2: 'Shown' }, [{ from: 'B2', to: 'D4', order: 1 }]));
        expect(hyperlinks(saved)).toEqual(['<hyperlink ref="D4" location="Sheet2!A1" display="Shown"/>']);
        const cells = await reopened(saved);
        expect(cells.D4).toEqual({ text: 'Shown', link: { kind: 'internal', location: 'Sheet2!A1' } });
        expect(cells.B2).toBeUndefined();
    });

    it('moves the link of a blank cell that holds only a link', async () => {
        const bytes = workbook({ A1: 'head' }, '<hyperlink ref="B2" r:id="rId1"/>', [external('rId1', 'https://x.test/')]);
        const saved = save(bytes, cut_edits({}, [{ from: 'B2', to: 'C3', order: 1 }]));
        expect(hyperlinks(saved)).toEqual(['<hyperlink ref="C3" r:id="rId1"/>']);
        expect((await reopened(saved)).C3).toEqual({ text: '', link: { kind: 'external', target: 'https://x.test/' } });
    });

    it.each(['$A$2', 'A$2', '$a2'])('moves the absolute link %s', async ref => {
        const bytes = workbook({ A2: 'a' }, `<hyperlink ref="${ref}" location="Sheet2!A1"/>`);
        const saved = save(bytes, cut_edits({ A2: 'a' }, [{ from: 'A2', to: 'B2', order: 1 }]));
        expect(hyperlinks(saved)).toEqual(['<hyperlink ref="B2" location="Sheet2!A1"/>']);
        expect((await reopened(bytes)).A2.link).toEqual((await reopened(saved)).B2.link);
    });

    it('moves a prefixed Strict link whose ref is lowercase', async () => {
        const strict = 'http://purl.oclc.org/ooxml/spreadsheetml/main';
        const base = build_fixture_xlsx({ sheets: [{ name: 'S', body: '<sheetData/>' }] });
        const file = CFB.read(base, { type: 'buffer' });
        const entry = CFB.find(file, SHEET)!;
        const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
            + `<x:worksheet xmlns:x="${strict}"><x:sheetData><x:row r="2"><x:c r="B2" t="inlineStr"><x:is><x:t>v</x:t></x:is></x:c></x:row></x:sheetData>`
            + '<x:hyperlinks><x:hyperlink ref=\'b2\' location="S!A1"/></x:hyperlinks></x:worksheet>';
        entry.content = Buffer.from(xml, 'utf8');
        entry.size = (entry.content as Buffer).length;
        const written = CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true });
        const bytes = new Uint8Array(written as Uint8Array);
        const saved = save(bytes, cut_edits({ B2: 'v' }, [{ from: 'B2', to: 'C3', order: 1 }]));
        expect(hyperlinks(saved)).toEqual(['<x:hyperlink ref=\'C3\' location="S!A1"/>']);
    });

    it.each([true, false])('uses the last covering link for preview and Save (range last: %s)', async rangeLast => {
        const single = '<hyperlink ref="A1" location="Sheet2!B1"/>';
        const range = '<hyperlink ref="A1:A2" location="Sheet2!A2"/>';
        const bytes = workbook({ A1: 'site', A2: 'other' }, rangeLast ? single + range : range + single);
        const source = await build_source_from_buffer(bytes, 'links.xlsx', { excelHeaderOverrides: { S: 'off' } });
        const read = () => source.read_rows(0, 0, 1).rows[0][0];
        const preview = replay_grid_links({}, [{ sheetIndex: 0, sourceRow: 0, sourceColumn: 0,
            destinationRow: 0, destinationColumn: 1 }], 0, 2, read, source.meta().sheets[0].hyperlinkRanges);
        const saved = save(bytes, cut_edits({ A1: 'site' }, [{ from: 'A1', to: 'B1', order: 1 }]));
        const expected = { kind: 'internal', location: rangeLast ? 'Sheet2!A2' : 'Sheet2!B1' };
        expect((await reopened(saved)).B1.link).toEqual(expected);
        expect(preview.get('0:1')).toEqual(expected);
    });

    it('projects a ranged link onto the cut destination before Save without expanding it', async () => {
        const bytes = workbook({ A1: 'Label', A2: 'site', B2: 'other' },
            '<hyperlink ref="$A$1:$A$1048576" r:id="rId1" tooltip="Visit"/>',
            [external('rId1', 'https://example.org/')]);
        const source = await build_source_from_buffer(bytes, 'links.xlsx', { excelHeaderOverrides: { S: 'on' } });
        const sheet = source.meta().sheets[0];
        expect(sheet.sourceRowCount).toBe(2);
        expect(sheet.hyperlinkRanges).toHaveLength(1);
        const store = {};
        const read = () => source.read_rows(0, 0, 1).rows[0][0];
        capture_cut_links(store, 1, [{ row: 1, col: 0 }], new Map(), 2, read, sheet.hyperlinkRanges);
        const moves = [{ sheetIndex: 0, order: 1, sourceRow: 1, sourceColumn: 0,
            destinationRow: 1, destinationColumn: 1 }];
        const preview = replay_grid_links(store, moves, 0, 2, () => undefined);
        expect(preview.get('1:1')).toEqual({ kind: 'external', target: 'https://example.org/', tooltip: 'Visit' });
        expect(preview.get('1:0')).toBeNull();
        const saved = save(bytes, cut_edits({ A2: 'site' }, [{ from: 'A2', to: 'B2', order: 1 }]));
        expect((await reopened(saved)).B2.link).toEqual(preview.get('1:1'));
    });

    it('splits a ranged link around an interior cut, keeping its relationship', () => {
        const bytes = workbook(
            { A1: 'a', A2: 'b', A3: 'c', A4: 'd', A5: 'e' },
            '<hyperlink ref="A1:A5" r:id="rId3" tooltip="t"/>',
            [external('rId3', 'https://x.test/')],
        );
        const saved = save(bytes, cut_edits({ A3: 'c' }, [{ from: 'A3', to: 'C3', order: 1 }]));
        expect(hyperlinks(saved)).toEqual([
            '<hyperlink ref="A1:A2" r:id="rId3" tooltip="t"/>',
            '<hyperlink ref="A4:A5" r:id="rId3" tooltip="t"/>',
            '<hyperlink ref="C3" r:id="rId3" tooltip="t"/>',
        ]);
        expect(part(saved, RELS)).toBe(part(bytes, RELS));
    });

    it('takes a cell out of a ranged link when a cut overwrites it', () => {
        const bytes = workbook(
            { A1: 'a', A2: 'b', A3: 'c', C1: 'moved' },
            '<hyperlink ref="A1:A3" location="Sheet2!A1"/>',
        );
        const saved = save(bytes, cut_edits({ C1: 'moved' }, [{ from: 'C1', to: 'A2', order: 1 }]));
        expect(hyperlinks(saved)).toEqual([
            '<hyperlink ref="A1" location="Sheet2!A1"/>',
            '<hyperlink ref="A3" location="Sheet2!A1"/>',
        ]);
    });

    it('splits a block link into four around a cell overwritten in its middle', () => {
        const bytes = workbook({ B2: 'b', E5: 'moved' }, '<hyperlink ref="A1:C3" location="Sheet2!A1"/>');
        const saved = save(bytes, cut_edits({ E5: 'moved' }, [{ from: 'E5', to: 'B2', order: 1 }]));
        expect(hyperlinks(saved)).toEqual([
            '<hyperlink ref="A1:C1" location="Sheet2!A1"/>',
            '<hyperlink ref="A2" location="Sheet2!A1"/>',
            '<hyperlink ref="C2" location="Sheet2!A1"/>',
            '<hyperlink ref="A3:C3" location="Sheet2!A1"/>',
        ]);
    });

    it('leaves a ranged link whole when its cell is pasted back where it was cut', () => {
        const bytes = workbook({ A3: 'c' }, '<hyperlink ref="A1:A5" location="Sheet2!A1"/>');
        const saved = save(bytes, [{ row: 2, col: 0, value: 'c', movedFrom: { row: 2, col: 0, order: 1, content: { row: 2, col: 0 } } }]);
        expect(part(saved, SHEET)).toBe(part(bytes, SHEET));
    });

    it('follows a chain of cuts', () => {
        const bytes = workbook({ A1: 'x' }, '<hyperlink ref="A1" location="Sheet2!A1"/>');
        const saved = save(bytes, cut_edits({ A1: 'x' }, [
            { from: 'A1', to: 'C3', order: 1 },
            { from: 'C3', to: 'E5', order: 2 },
        ]));
        expect(hyperlinks(saved)).toEqual(['<hyperlink ref="E5" location="Sheet2!A1"/>']);
    });

    it('ends a round trip with the link back on its cell', () => {
        const bytes = workbook({ A1: 'x' }, '<hyperlink ref="A1" location="Sheet2!A1"/>');
        const saved = save(bytes, cut_edits({ A1: 'x' }, [
            { from: 'A1', to: 'C3', order: 1 },
            { from: 'C3', to: 'A1', order: 2 },
        ]));
        expect(hyperlinks(saved)).toEqual(['<hyperlink ref="A1" location="Sheet2!A1"/>']);
    });

    it('moves each link of a block cut onto its own rows one row down', () => {
        const bytes = workbook(
            { A1: 'a', A2: 'b', A3: 'c' },
            '<hyperlink ref="A1" location="Sheet2!A1"/><hyperlink ref="A2" location="Sheet2!A2"/>'
            + '<hyperlink ref="A3" location="Sheet2!A3"/>',
        );
        const saved = save(bytes, cut_edits({ A1: 'a', A2: 'b', A3: 'c' }, [
            { from: 'A1', to: 'A2', order: 1 },
            { from: 'A2', to: 'A3', order: 1 },
            { from: 'A3', to: 'A4', order: 1 },
        ]));
        expect(hyperlinks(saved)).toEqual([
            '<hyperlink ref="A2" location="Sheet2!A1"/>',
            '<hyperlink ref="A3" location="Sheet2!A2"/>',
            '<hyperlink ref="A4" location="Sheet2!A3"/>',
        ]);
    });

    it('moves the links of a chain whose middle cell was overwritten', () => {
        // A1→C3, C3→E5, then B2→C3: E5 has A1's link, C3 B2's.
        const bytes = workbook(
            { A1: 'a', B2: 'b' },
            '<hyperlink ref="A1" location="Sheet2!A1"/><hyperlink ref="B2" location="Sheet2!B2"/>',
        );
        const saved = save(bytes, cut_edits({ A1: 'a', B2: 'b' }, [
            { from: 'A1', to: 'C3', order: 1 },
            { from: 'C3', to: 'E5', order: 2 },
            { from: 'B2', to: 'C3', order: 3 },
        ]));
        expect(hyperlinks(saved).sort()).toEqual([
            '<hyperlink ref="C3" location="Sheet2!B2"/>',
            '<hyperlink ref="E5" location="Sheet2!A1"/>',
        ]);
    });

    it('saves a draft from before cuts moved links, with a chain, with its links moved', () => {
        // Moves recorded before `content` existed, the chain in the
        // destination's `previous`.
        const bytes = workbook({ A1: 'x' }, '<hyperlink ref="A1" location="Sheet2!A1"/>');
        const saved = save(bytes, [
            { row: 0, col: 0, value: '' },
            { row: 2, col: 2, value: '' },
            {
                row: 4,
                col: 4,
                value: 'x',
                movedFrom: {
                    row: 2,
                    col: 2,
                    order: 2,
                    previous: [{ sourceRow: 0, sourceCol: 0, destinationRow: 2, destinationCol: 2, order: 1 }],
                },
            },
        ]);
        expect(hyperlinks(saved)).toEqual(['<hyperlink ref="E5" location="Sheet2!A1"/>']);
    });

    it('applies an old draft\'s pending link change on the source after moving the file\'s link', async () => {
        // An old grid left a pending change on the source when it cut: the
        // file's link moves, then the change applies where it was made.
        const bytes = workbook({ A1: 'x' }, '<hyperlink ref="A1" location="Sheet2!A1"/>');
        const replaced = save(
            bytes,
            cut_edits({ A1: 'x' }, [{ from: 'A1', to: 'C3', order: 1 }]),
            [{ row: 0, col: 0, link: { kind: 'internal', location: 'Sheet2!B9' } }],
        );
        expect((await reopened(replaced)).C3.link).toEqual({ kind: 'internal', location: 'Sheet2!A1' });
        expect((await reopened(replaced)).A1.link).toEqual({ kind: 'internal', location: 'Sheet2!B9' });
        // A pending clear on the source: the old grid left the destination
        // unlinked, and now the file's link moves there.
        const cleared = save(
            bytes,
            cut_edits({ A1: 'x' }, [{ from: 'A1', to: 'C3', order: 1 }]),
            [{ row: 0, col: 0, link: null }],
        );
        expect(hyperlinks(cleared)).toEqual(['<hyperlink ref="C3" location="Sheet2!A1"/>']);
    });

    it('applies a link edit after the moves, as the cell\'s final link', () => {
        const bytes = workbook({ A1: 'x', B1: 'y' }, '<hyperlink ref="A1" location="Sheet2!A1"/><hyperlink ref="B1" location="Sheet2!B1"/>');
        // A cleared moved link stays cleared on its destination.
        const cleared = save(bytes, cut_edits({ A1: 'x' }, [{ from: 'A1', to: 'B1', order: 1 }]), [{ row: 0, col: 1, link: null }]);
        expect(hyperlinks(cleared)).toEqual([]);
        // B1's own link chosen again where the move would put A1's: kept.
        const own = save(
            bytes,
            cut_edits({ A1: 'x' }, [{ from: 'A1', to: 'B1', order: 1 }]),
            [{ row: 0, col: 1, link: { kind: 'internal', location: 'Sheet2!B1' } }],
        );
        expect(hyperlinks(own)).toEqual(['<hyperlink ref="B1" location="Sheet2!B1"/>']);
        // A pending link moved round A1→C3→A1 ends on A1.
        const round = save(
            bytes,
            cut_edits({ A1: 'x' }, [{ from: 'A1', to: 'C3', order: 1 }, { from: 'C3', to: 'A1', order: 2 }]),
            [{ row: 0, col: 0, link: { kind: 'internal', location: 'Sheet2!Z9' } }],
        );
        expect(hyperlinks(round)).toEqual([
            '<hyperlink ref="B1" location="Sheet2!B1"/>',
            '<hyperlink ref="A1" location="Sheet2!Z9"/>',
        ]);
    });

    it('keeps the moved location under a tooltip-only edit, and a chosen location otherwise', () => {
        const bytes = workbook({ A1: 'x' }, '<hyperlink ref="A1" location="Sheet2!A1"/>');
        const kept = save(
            bytes,
            cut_edits({ A1: 'x' }, [{ from: 'A1', to: 'C3', order: 1 }]),
            [{ row: 2, col: 2, link: { kind: 'internal', location: 'Sheet2!Q1', tooltip: 'T' }, keepLocation: true }],
        );
        expect(hyperlinks(kept)).toEqual(['<hyperlink ref="C3" location="Sheet2!A1" tooltip="T"/>']);
        const chosen = save(
            bytes,
            cut_edits({ A1: 'x' }, [{ from: 'A1', to: 'C3', order: 1 }]),
            [{ row: 2, col: 2, link: { kind: 'internal', location: 'Sheet2!Q1', tooltip: 'T' } }],
        );
        expect(hyperlinks(chosen)).toEqual(['<hyperlink ref="C3" location="Sheet2!Q1" tooltip="T"/>']);
    });

    it('removes the relationship of an external link a cut overwrites, with no link edit', () => {
        const bytes = workbook(
            { A1: 'x', B1: 'y' },
            '<hyperlink ref="A1" location="Sheet2!A1"/><hyperlink ref="B1" r:id="rId9"/>',
            [external('rId9', 'https://gone.test/'), { id: 'rId2', type: 'printerSettings', target: '../printerSettings/p.bin' }],
        );
        const saved = save(bytes, cut_edits({ A1: 'x' }, [{ from: 'A1', to: 'B1', order: 1 }]));
        expect(hyperlinks(saved)).toEqual(['<hyperlink ref="B1" location="Sheet2!A1"/>']);
        const rels = part(saved, RELS)!;
        expect(rels).not.toContain('rId9');
        expect(rels).toContain('Id="rId2"');
    });

    it('removes the section when a cut leaves no link', () => {
        const bytes = workbook({ A1: 'x', B1: 'y' }, '<hyperlink ref="B1" location="Sheet2!A1"/>');
        const saved = save(bytes, cut_edits({ A1: 'x' }, [{ from: 'A1', to: 'B1', order: 1 }]));
        expect(part(saved, SHEET)).not.toContain('hyperlinks');
    });

    it('leaves the links of a sheet whose cuts touch none byte for byte', () => {
        const links = '<hyperlink ref="C1"  location="Sheet2!A1" />\n<hyperlink ref="D1:D4" r:id="rId1"></hyperlink>';
        const bytes = workbook({ A1: 'x', C1: 'c' }, links, [external('rId1', 'https://x.test/')]);
        const saved = save(bytes, cut_edits({ A1: 'x' }, [{ from: 'A1', to: 'B5', order: 1 }]));
        expect(part(saved, SHEET)).toContain(`<hyperlinks>${links}</hyperlinks>`);
        expect(part(saved, RELS)).toBe(part(bytes, RELS));
    });

    it('leaves a link whose ref it cannot read untouched', () => {
        const bytes = workbook({ A1: 'x' }, '<hyperlink ref="A1:junk" location="Sheet2!A1"/><hyperlink ref="A1" location="Sheet2!B1"/>');
        const saved = save(bytes, cut_edits({ A1: 'x' }, [{ from: 'A1', to: 'B2', order: 1 }]));
        expect(hyperlinks(saved)).toEqual([
            '<hyperlink ref="A1:junk" location="Sheet2!A1"/>',
            '<hyperlink ref="B2" location="Sheet2!B1"/>',
        ]);
    });

    it('refuses a cut on a sheet with more than one list of links, writing nothing', () => {
        const bytes = workbook(
            { A1: 'x' },
            '<hyperlink ref="A1" location="Sheet2!A1"/>',
            undefined,
            '<hyperlinks><hyperlink ref="B1" location="Sheet2!B1"/></hyperlinks>',
        );
        expect(() => save(bytes, cut_edits({ A1: 'x' }, [{ from: 'A1', to: 'C3', order: 1 }])))
            .toThrow(/more than one list of links/);
    });

    it('refuses a cut whose split would pass the link limit', () => {
        // Each of these covers A1:A3; cutting A2 splits every one in two.
        const ranged = '<hyperlink ref="A1:A3" location="Sheet2!A1"/>';
        const under = workbook({ A2: 'x' }, ranged.repeat(32_764));
        expect(() => save(under, cut_edits({ A2: 'x' }, [{ from: 'A2', to: 'B2', order: 1 }]))).not.toThrow();
        const over = workbook({ A2: 'x' }, ranged.repeat(32_765));
        expect(() => save(over, cut_edits({ A2: 'x' }, [{ from: 'A2', to: 'B2', order: 1 }])))
            .toThrow('Can\'t save: this worksheet would have more than 65,530 links.');
    });

    it('rejects duplicate link sections before removing a row even without cuts', () => {
        const bytes = workbook(
            { A1: 'head', A2: 'gone' },
            '<hyperlink ref="A1" location="Sheet2!A1"/>',
            undefined,
            '<hyperlinks><hyperlink ref="A2" location="Sheet2!A2"/></hyperlinks>',
        );
        expect(() => save(bytes, [], undefined, {
            row_changes: { sourceRowCount: 2, removeRows: [1], appendRows: [] },
        })).toThrow(/more than one list of links/);
    });

    it('takes removed tail rows\' one-cell links and leaves ranged links whole', () => {
        const bytes = workbook(
            { A1: 'h', A2: 'a', A3: 'b', A4: 'c' },
            '<hyperlink ref="B2:B4" location="Sheet2!A1"/><hyperlink ref="A4" location="Sheet2!A4"/>'
            + '<hyperlink ref="$C$1:$C$1048576" location="Sheet2!C1"/><hyperlink ref="D4:E4" location="Sheet2!D4"/>',
        );
        const saved = save(bytes, [], undefined, {
            row_changes: { sourceRowCount: 4, removeRows: [3], appendRows: [] },
        });
        expect(hyperlinks(saved)).toEqual([
            '<hyperlink ref="B2:B4" location="Sheet2!A1"/>',
            '<hyperlink ref="$C$1:$C$1048576" location="Sheet2!C1"/>',
            '<hyperlink ref="D4:E4" location="Sheet2!D4"/>',
        ]);
    });

    it('moves a link into a Pending Row that reuses a removed tail row, and out of one', async () => {
        const bytes = workbook(
            { A1: 'h', A2: 'a', A3: 'gone' },
            '<hyperlink ref="A2" location="Sheet2!A2"/><hyperlink ref="A3" location="Sheet2!A3"/>',
        );
        const shell = { row: 2, cellStyleIndexes: [0] };
        // A2's link cut into the Pending Row at row 3, where the removed row's link was.
        const into = save(bytes, [
            { row: 1, col: 0, value: '' },
            { row: 2, col: 0, value: 'a', movedFrom: { row: 1, col: 0, order: 1, content: { row: 1, col: 0 } } },
        ], undefined, {
            row_changes: { sourceRowCount: 3, removeRows: [2], appendRows: [shell] },
        });
        expect(hyperlinks(into)).toEqual(['<hyperlink ref="A3" location="Sheet2!A2"/>']);
        // The Pending Row's value cut onto A2: the removed row's link doesn't
        // come back to A2, and A2 loses its own.
        const out = save(bytes, [
            { row: 2, col: 0, value: '' },
            { row: 1, col: 0, value: 'new', movedFrom: { row: 2, col: 0, order: 1, content: null } },
        ], undefined, {
            row_changes: { sourceRowCount: 3, removeRows: [2], appendRows: [shell] },
        });
        expect(hyperlinks(out)).toEqual([]);
        expect((await reopened(out)).A2).toEqual({ text: 'new' });
    });
});
