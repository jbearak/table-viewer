import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type {
    DataSource,
    RenderedCell,
    RowWindow,
    WorkbookMeta,
} from '../data-source/interface';
import { CsvDataSource } from '../data-source/csv-source';
import { serialize_csv } from '../serialize-csv';
import { build_csv_source, plan_csv_save, type SavePlanInput } from '../viewer-controller';

function cell(raw: string): RenderedCell {
    return { raw, formatted: raw, bold: false, italic: false, rawType: 'string' };
}

class RecordingSource implements DataSource {
    readonly lineEnding: '\r\n' | '\r' | '\n';
    readonly reads: Array<{ start: number; count: number }> = [];

    constructor(
        private readonly row_count: number,
        private readonly events: string[],
        readonly headerLine?: string,
        line_ending: '\r\n' | '\r' | '\n' = '\n',
        private readonly column_count = 1,
        private readonly max_rows_per_read = Number.POSITIVE_INFINITY,
        private readonly value_for_row: (row: number) => string = (row) => `row ${row}`,
    ) {
        this.lineEnding = line_ending;
    }

    meta(): WorkbookMeta {
        return {
            hasFormatting: false,
            sheets: [{
                name: 'Sheet1',
                rowCount: this.row_count,
                sourceRowCount: this.row_count,
                columnCount: this.row_count === 0 ? 0 : this.column_count,
                merges: [],
                hasFormatting: false,
            }],
        };
    }

    read_rows(_sheet_index: number, start: number, count: number): RowWindow {
        this.reads.push({ start, count });
        this.events.push(`read:${start}:${count}`);
        const end = Math.min(
            start + count,
            start + this.max_rows_per_read,
            this.row_count,
        );
        return {
            startRow: start,
            rows: Array.from(
                { length: Math.max(0, end - start) },
                (_, offset) => [cell(this.value_for_row(start + offset))],
            ),
        };
    }

    close(): void {}
}

class RecordingEncoder {
    readonly texts: string[] = [];
    private readonly native = new TextEncoder();

    constructor(private readonly events: string[]) {}

    encode(text: string) {
        this.events.push(`encode:${this.texts.length}`);
        this.texts.push(text);
        return this.native.encode(text);
    }
}

function save_input(
    source: DataSource,
    edits: Readonly<Record<string, string>> = {},
    wanted_bases: ReadonlySet<string> = new Set(),
): SavePlanInput {
    return {
        source,
        file_path: '/tmp/windowed.csv',
        worksheets: [{
            sheet_index: 0,
            edits,
            wanted_bases,
        }],
    };
}

describe('plan_csv_save window encoding', () => {
    it('accepts only an unchanged saved append suffix for removal', () => {
        const source = new RecordingSource(1, []);
        const sheet = source.meta().sheets[0]!;
        const appended = {
            id: 'pending-row',
            cells: { 0: { value: 'row 1', valueEditOrder: 1 } },
            formatTemplateId: 'plain',
            createdOrder: 1,
        };
        const first = plan_csv_save({
            source,
            file_path: '/tmp/windowed.csv',
            worksheets: [{
                sheet_index: 0,
                edits: {},
                wanted_bases: new Set(),
                structural_changes: {
                    formatTemplates: [{ id: 'plain', format: { kind: 'none' } }],
                    appendedRows: [appended],
                    tailRemovals: [],
                    appendBasis: {
                        sourceRowCount: sheet.sourceRowCount,
                        columnCount: sheet.columnCount,
                        schemaFingerprint: `sha256:${createHash('sha256').update(JSON.stringify({
                            columnCount: sheet.columnCount,
                            columnNames: sheet.columnNames ?? null,
                        })).digest('hex')}`,
                    },
                    conflicts: [],
                },
            }],
        });
        const assignment = first.receipt?.appendedRows[0];
        expect(assignment).toBeDefined();
        const removal = {
            appendHistoryId: 'pending-row',
            sourceRow: 1,
            savedFingerprint: assignment!.savedFingerprint,
            savedRow: { cells: appended.cells, format: { kind: 'none' as const } },
        };
        const remove_input = (source: DataSource): SavePlanInput => ({
            source,
            file_path: '/tmp/windowed.csv',
            worksheets: [{
                sheet_index: 0,
                edits: {},
                wanted_bases: new Set(),
                structural_changes: {
                    formatTemplates: [],
                    appendedRows: [],
                    tailRemovals: [removal],
                    conflicts: [],
                },
            }],
        });

        expect(() => plan_csv_save(remove_input(new RecordingSource(2, []))))
            .not.toThrow();
        expect(() => plan_csv_save(remove_input(new RecordingSource(
            2,
            [],
            undefined,
            '\n',
            1,
            Number.POSITIVE_INFINITY,
            (row) => row === 1 ? 'changed' : `row ${row}`,
        )))).toThrow('changed after it was saved');
    });

    it('encodes each 10,000-row window before reading the next', () => {
        const events: string[] = [];
        const source = new RecordingSource(10_001, events, 'Name', '\r\n', 3);
        const encoder = new RecordingEncoder(events);
        const edits = {
            '0:0': 'FIRST',
            '9999:0': 'café, "quoted"',
            '10000:0': '😀',
            '10000:2': 'tail\r\nvalue',
        };
        const plan = plan_csv_save(
            save_input(source, edits, new Set(['9999:0', '10000:0'])),
            encoder,
        );

        expect(source.reads).toEqual([
            { start: 0, count: 10_000 },
            { start: 10_000, count: 10_000 },
        ]);
        expect(events).toEqual([
            'read:0:10000',
            'encode:0',
            'read:10000:10000',
            'encode:1',
        ]);
        expect(encoder.texts).toHaveLength(2);
        expect(encoder.texts[0].startsWith('Name\r\nFIRST\r\n')).toBe(true);
        expect(encoder.texts[1]).toBe('😀,,"tail\r\nvalue"\r\n');
        expect(plan.observed_bases[0].get('9999:0')).toBe('row 9999');
        expect(plan.observed_bases[0].get('10000:0')).toBe('row 10000');

        function* expected_rows() {
            for (let row = 0; row < 10_001; row += 1) {
                yield [cell(`row ${row}`)];
            }
        }
        const expected = new TextEncoder().encode(serialize_csv(
            expected_rows(),
            ',',
            edits,
            undefined,
            source.lineEnding,
            source.headerLine,
        ));
        const produced = plan.produce(new Uint8Array([0xff]));

        expect(produced).toEqual(expected);
        expect(plan.produce(new Uint8Array())).toBe(produced);
        expect(encoder.texts).toHaveLength(2);
    });

    it('continues from partial source windows without skipping rows', () => {
        const events: string[] = [];
        const source = new RecordingSource(
            10_001,
            events,
            undefined,
            '\n',
            1,
            4_000,
        );
        const encoder = new RecordingEncoder(events);
        const plan = plan_csv_save(save_input(source), encoder);

        expect(source.reads).toEqual([
            { start: 0, count: 10_000 },
            { start: 4_000, count: 10_000 },
            { start: 8_000, count: 10_000 },
        ]);
        expect(events).toEqual([
            'read:0:10000',
            'encode:0',
            'read:4000:10000',
            'encode:1',
            'read:8000:10000',
            'encode:2',
        ]);

        function* expected_rows() {
            for (let row = 0; row < 10_001; row += 1) {
                yield [cell(`row ${row}`)];
            }
        }
        expect(plan.produce(new Uint8Array())).toEqual(
            new TextEncoder().encode(serialize_csv(expected_rows(), ',')),
        );
    });

    it('rejects malformed or out-of-sheet edit coordinates before reading rows', () => {
        for (const key of ['01:0', '0:9007199254740991']) {
            const events: string[] = [];
            const source = new RecordingSource(1, events);
            const encoder = new RecordingEncoder(events);

            expect(() => plan_csv_save(
                save_input(source, { [key]: 'forged' }, new Set([key])),
                encoder,
            )).toThrow();
            expect(events).toEqual([]);
        }
    });

    it('does not encode a completely empty file', () => {
        const events: string[] = [];
        const encoder = new RecordingEncoder(events);
        const plan = plan_csv_save(
            save_input(new RecordingSource(0, events)),
            encoder,
        );

        expect(events).toEqual([]);
        expect(plan.produce(new Uint8Array())).toEqual(new Uint8Array());
    });

    it('encodes a blank header even when there are no data rows', () => {
        const events: string[] = [];
        const encoder = new RecordingEncoder(events);
        const plan = plan_csv_save(
            save_input(new RecordingSource(0, events, '', '\r')),
            encoder,
        );

        expect(events).toEqual(['encode:0']);
        expect(encoder.texts).toEqual(['\r']);
        expect(new TextDecoder().decode(plan.produce(new Uint8Array()) as Uint8Array)).toBe('\r');
    });
});

describe('plan_csv_save records of one empty field', () => {
    async function save(text: string, edits: Record<string, string>, file = 'names.csv'): Promise<string> {
        const bytes = Buffer.from(text, 'utf8');
        const source = await build_csv_source(bytes, file);
        try {
            const output = await plan_csv_save({
                source,
                file_path: file,
                worksheets: [{ sheet_index: 0, edits, wanted_bases: new Set(Object.keys(edits)) }],
            } as unknown as SavePlanInput).produce(bytes);
            return Buffer.from(output).toString('utf8');
        } finally {
            source.close();
        }
    }

    it('keeps an untouched quoted empty record quoted', async () => {
        expect(await save('name\n""\nAlice\n', { '1:0': 'Bob' })).toBe('name\n""\nBob\n');
    });

    it('keeps an untouched empty line empty', async () => {
        expect(await save('name\nA\n\nB\n', { '0:0': 'C' })).toBe('name\nC\n\nB\n');
    });

    it('keeps a record of only spaces quoted, so pandas still reads it', async () => {
        expect(await save('name\n"   "\nA\n', { '1:0': 'B' })).toBe('name\n"   "\nB\n');
        expect(await save('name\n"   "\nA\n', { '1:0': 'B' }, 'names.tsv')).toBe('name\n"   "\nB\n');
        expect(await save('name\nA\nB\n', { '0:0': ' ' })).toBe('name\n" "\nB\n');
    });

    it('keeps a bare line of spaces bare, and spaces in a wider record', async () => {
        expect(await save('name\n   \nA\n', { '1:0': 'B' })).toBe('name\n   \nB\n');
        expect(await save('name\r\n \t\r\nA', { '1:0': 'B' })).toBe('name\r\n \t\r\nB\r\n');
        expect(await save('a,b\n   \n1,2\n', { '1:0': '3' })).toBe('a,b\n   \n3,2\n');
        expect(await save('a,b\n  ,  \n1,2\n', { '1:0': '3' })).toBe('a,b\n  ,  \n3,2\n');
    });

    it('reads a TSV line of tabs as empty fields, not one blank field', async () => {
        const bytes = Buffer.from('a\tb\n\t\nx\ty\n', 'utf8');
        const source = await build_csv_source(bytes, 'names.tsv');
        try {
            expect(source.record_is_blank_line!(0)).toBe(false);
        } finally {
            source.close();
        }
        const csv = await build_csv_source(Buffer.from('a\n \t\nx\n', 'utf8'), 'names.csv');
        try {
            expect(csv.record_is_blank_line!(0)).toBe(true);
        } finally {
            csv.close();
        }
    });

    it('quotes a value the user emptied', async () => {
        expect(await save('name\nA\nB\n', { '0:0': '' })).toBe('name\n""\nB\n');
    });

    it('reads the spelling past CRLF terminators and an unterminated last record', async () => {
        expect(await save('name\r\nA\r\n\r\n""', { '0:0': 'Z' })).toBe('name\r\nZ\r\n\r\n""\r\n');
        expect(await save('name\tx\n""\t\n""\n', { '0:1': 'y' }, 'names.tsv')).toBe('name\tx\n\ty\n""\n');
    });
});

describe('plan_csv_save copies windows no edit touches', () => {
    const ROWS = 25_000;
    const lines = (row: (index: number) => string, line_ending: string): string =>
        `id,note${line_ending}${Array.from({ length: ROWS }, (_, index) => row(index) + line_ending).join('')}`;
    const plan = async (text: string, edits: Record<string, string> = {}, wanted: string[] = []) => {
        const bytes = Buffer.from(text, 'utf8');
        const source = await build_csv_source(bytes, 'big.csv');
        const encoder = new RecordingEncoder([]);
        const result = plan_csv_save(
            { ...save_input(source, edits, new Set(wanted)), file_path: 'big.csv' },
            encoder,
        );
        return { written: Buffer.from(await result.produce(new Uint8Array())), encoder, result, bytes };
    };

    for (const line_ending of ['\n', '\r\n', '\r']) {
        it(`serializes only the edited window (${JSON.stringify(line_ending)})`, async () => {
            const text = lines((index) => `${index},é ${index}`, line_ending);
            const { written, encoder, result } = await plan(text, { '12345:1': 'x,y' }, ['12345:1']);
            expect(written.toString('utf8')).toBe(text.replace(`12345,é 12345${line_ending}`, `12345,"x,y"${line_ending}`));
            expect(result.observed_bases[0].get('12345:1')).toBe('é 12345');
            // The header, and rows 10,000 to 19,999.
            expect(encoder.texts).toHaveLength(2);
        });
    }

    it('serializes a window that quoting or a stray terminator would change', async () => {
        const quoted = lines((index) => index === 15_000 ? '15000,"plain"' : `${index},n`, '\n');
        expect((await plan(quoted)).written.toString('utf8')).toBe(quoted.replace('"plain"', 'plain'));

        const mixed = lines((index) => `${index},n`, '\r\n').replace('21000,n\r\n', '21000,n\n');
        expect((await plan(mixed)).written.toString('utf8')).toBe(lines((index) => `${index},n`, '\r\n'));

        const unterminated = lines((index) => `${index},n`, '\n').slice(0, -1);
        expect((await plan(unterminated)).written.toString('utf8')).toBe(`${unterminated}\n`);
    });

    it('never hands back the source\'s own bytes', async () => {
        // Without a header the output is that one window.
        for (const headed of [true, false]) {
            const bytes = Buffer.from('a,b\n1,2\n', 'utf8');
            const source = headed ? await build_csv_source(bytes, 'small.csv') : new CsvDataSource(bytes, ',', 10);
            const written = await plan_csv_save({ ...save_input(source), file_path: 'small.csv' }).produce(new Uint8Array());
            bytes.fill(0x7a);
            expect(Buffer.from(written).toString('utf8')).toBe('a,b\n1,2\n');
        }
    });
});
