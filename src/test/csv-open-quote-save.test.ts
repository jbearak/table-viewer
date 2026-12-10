// A CSV/TSV whose text ends inside a quoted field that never closes (the
// whole file is `id,"note`, say) opens, but saving it cannot round-trip: the
// header line and untouched rows are copied through with the open quote, so
// an appended row lands inside the open field and vanishes on the next read.
// The save is refused instead, whatever the edit, and the file left unchanged.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { build_csv_source, plan_csv_save, type SavePlanInput } from '../viewer-controller';
import type { PendingStructuralChanges } from '../pending-changes';
import { build_line_index } from '../data-source/line-index';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function append_basis(columns: number, names: string[], rows: number) {
    return {
        sourceRowCount: rows,
        columnCount: columns,
        schemaFingerprint: `sha256:${createHash('sha256').update(JSON.stringify({
            columnCount: columns,
            columnNames: names,
        })).digest('hex')}`,
    };
}

function appended(values: Record<number, string>, basis: ReturnType<typeof append_basis>): PendingStructuralChanges {
    return {
        formatTemplates: [{ id: 'plain', format: { kind: 'none' } }],
        appendedRows: [{
            id: 'row-1',
            cells: Object.fromEntries(Object.entries(values).map(([column, value]) => [
                column,
                { value, valueEditOrder: 1 },
            ])),
            formatTemplateId: 'plain',
            createdOrder: 1,
        }],
        tailRemovals: [],
        conflicts: [],
        appendBasis: basis,
    };
}

/** Plan a save; report what it would write, or the refusal. */
async function attempt(
    text: string,
    file_path: string,
    edits: Record<string, string>,
    structural?: PendingStructuralChanges,
): Promise<{ written: string } | { refused: string }> {
    const bytes = encoder.encode(text);
    const source = await build_csv_source(bytes, file_path);
    const input: SavePlanInput = {
        source,
        file_path,
        worksheets: [{
            sheet_index: 0,
            edits,
            wanted_bases: new Set(Object.keys(edits)),
            structural_changes: structural,
        }],
    };
    try {
        const plan = plan_csv_save(input);
        return { written: decoder.decode(plan.produce(bytes) as Uint8Array) };
    } catch (error) {
        return { refused: (error as Error).message };
    }
}

const REFUSED = { refused: expect.stringContaining('quoted field that is never closed') };

describe('saving a delimited file that ends inside an open quoted field', () => {
    for (const [format, d, path] of [['CSV', ',', '/tmp/q.csv'], ['TSV', '\t', '/tmp/q.tsv']] as const) {
        it(`${format}: refuses an appended row when the header's last field never closes`, async () => {
            expect(await attempt(
                `id${d}"note`,
                path,
                {},
                appended({ 0: '7', 1: 'new order' }, append_basis(2, ['id', 'note'], 0)),
            )).toEqual(REFUSED);
        });

        it(`${format}: refuses an appended row when the last data row's field never closes`, async () => {
            expect(await attempt(
                `id${d}note\n1${d}"open`,
                path,
                {},
                appended({ 0: '7', 1: 'new order' }, append_basis(2, ['id', 'note'], 1)),
            )).toEqual(REFUSED);
        });

        it(`${format}: refuses an edit to the row holding the open field`, async () => {
            expect(await attempt(`id${d}note\n1${d}"open\nmore`, path, { '0:0': '2' })).toEqual(REFUSED);
        });

        it(`${format}: refuses an edit to a row before the open field`, async () => {
            // The untouched last record would be rewritten without its open
            // quote (`2,open`), so this is refused too rather than repaired.
            expect(await attempt(`id${d}note\n1${d}a\n2${d}"open`, path, { '0:1': 'b' })).toEqual(REFUSED);
        });

        it(`${format}: still saves a file whose quoted fields all close`, async () => {
            expect(await attempt(`id${d}note\n1${d}"a ""b"" c"\n`, path, { '0:0': '2' }))
                .toEqual({ written: `id${d}note\n2${d}"a ""b"" c"\n` });
        });

        it(`${format}: still saves a stray quote inside an unquoted field`, async () => {
            // A `"` mid-field is a literal byte, not the start of a quoted field.
            expect(await attempt(`id${d}note\n1${d}5"`, path, { '0:0': '2' }))
                .toEqual({ written: `id${d}note\n2${d}"5"""\n` });
        });
    }
});

describe('build_line_index', () => {
    it('reports whether the text ends inside an open quoted field', () => {
        const comma = ','.charCodeAt(0);
        expect(build_line_index(encoder.encode('id,"note'), comma).endsInsideQuotedField).toBe(true);
        expect(build_line_index(encoder.encode('a\n"x\ny\n'), comma).endsInsideQuotedField).toBe(true);
        expect(build_line_index(encoder.encode('a\n"x"""'), comma).endsInsideQuotedField).toBe(false);
        expect(build_line_index(encoder.encode('a\nb"'), comma).endsInsideQuotedField).toBe(false);
        expect(build_line_index(encoder.encode(''), comma).endsInsideQuotedField).toBe(false);
    });

    it('still sees the open quote past the retained rows', () => {
        const comma = ','.charCodeAt(0);
        expect(build_line_index(encoder.encode('a\nb\nc\n"d'), comma, 1).endsInsideQuotedField).toBe(true);
    });
});
