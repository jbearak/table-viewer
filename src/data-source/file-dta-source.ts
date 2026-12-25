import type { DtaReader, Variable } from '@jbearak/dta-parser';
import { openDtaFile } from '@jbearak/dta-parser/node';
import * as fs from 'fs';
import { assert_dta_value_label_section } from './dta-label-section';
import { stata_observation_bytes, stata_table_shape } from './dta-source';
import { open_file_source, type ObservedFileSource, SourceFile } from './source-file';
import { TableReaderSource, assert_value_label_limits } from './table-reader-source';

/**
 * A wide DTA remains cheap to address because rows stay on disk, but every row
 * still crosses the host/webview boundary as one array. Keep a corruption guard
 * without applying the buffer-backed source's 50-million-materialized-cell
 * budget to a source that never materializes the full table.
 */
export const MAX_FILE_BACKED_DTA_COLUMNS = 10_000;
// Paging avoids retaining every cell, but transforms and variable row heights
// still keep or visit row-count-sized structures. Two million admits the DHS
// dataset that motivated this source while bounding each typed row-index array
// to 8 MiB and keeping those whole-sheet passes finite.
export const MAX_FILE_BACKED_DTA_ROWS = 2_000_000;
const MAX_FILE_BACKED_DTA_OBSERVATION_BYTES = 1024 * 1024;

export type ObservedFileDtaSource = ObservedFileSource<FileDtaDataSource>;

export function assert_file_backed_dta_row_size(variables: readonly Variable[]): void {
    if (stata_observation_bytes(variables) > MAX_FILE_BACKED_DTA_OBSERVATION_BYTES) {
        throw new Error(
            `Stata observations exceed the `
            + `${MAX_FILE_BACKED_DTA_OBSERVATION_BYTES / 1024 / 1024} MiB per-row safety limit`,
        );
    }
}

/**
 * Node-backed Stata source for files that cannot be represented by one host
 * `readFile()` result. The reader keeps this source's descriptor and reads
 * the byte ranges it needs on demand.
 */
export class FileDtaDataSource extends TableReaderSource<DtaReader> {
    private constructor(
        reader: DtaReader,
        private readonly file: SourceFile | null,
    ) {
        if (reader.info.nobs > MAX_FILE_BACKED_DTA_ROWS) {
            throw new Error(
                `Stata dataset has too many observations to open safely `
                + `(max ${MAX_FILE_BACKED_DTA_ROWS.toLocaleString('en-US')})`,
            );
        }
        if (reader.variables.length > MAX_FILE_BACKED_DTA_COLUMNS) {
            throw new Error(
                `Stata dataset has too many variables to open safely `
                + `(max ${MAX_FILE_BACKED_DTA_COLUMNS.toLocaleString('en-US')})`,
            );
        }
        super(reader, stata_table_shape(reader));
    }

    static async open(file_path: string): Promise<FileDtaDataSource> {
        return (await FileDtaDataSource.open_observed(file_path, false)).source;
    }

    static open_observed(
        file_path: string,
        include_digest = true,
        is_cancelled: () => boolean = () => false,
    ): Promise<ObservedFileDtaSource> {
        return open_file_source(file_path, 'Stata', include_digest, is_cancelled, (file) => {
            const reader = openDtaFile(file.descriptor);
            try {
                assert_file_backed_dta_row_size(reader.variables);
                const fd = file.descriptor;
                assert_dta_value_label_section(
                    (offset, length) => {
                        const bytes = Buffer.alloc(length);
                        return bytes.subarray(0, fs.readSync(fd, bytes, 0, length, offset));
                    },
                    fs.fstatSync(fd).size,
                    reader.info,
                    reader.variables,
                );
                assert_value_label_limits(reader, reader.variables);
                return new FileDtaDataSource(reader, file);
            } catch (error) {
                reader.close();
                throw error;
            }
        });
    }

    protected override assert_source_current(): void {
        this.file?.assert_unchanged();
    }

    protected override file_change_found(): boolean {
        return this.file?.changed === true;
    }

    override file_changed(): boolean {
        return this.file?.check_changed() === true;
    }

    close(): void {
        super.close();
        this.file?.close();
    }

    async read_digest(is_cancelled: () => boolean): Promise<string> {
        if (this.file === null) throw new Error('Stata source is closed');
        return this.file.read_digest(is_cancelled);
    }

    async physical_content_matches(
        expected_digest: string,
        is_cancelled: () => boolean,
    ): Promise<boolean> {
        // Closed or latched throws (a caller takes that as not matching);
        // otherwise a file changed since it opened answers false below,
        // where `open_reader` would throw instead.
        this.held_reader();
        if (this.file === null) throw new Error('Stata source is closed');
        return this.file.physical_content_matches(expected_digest, is_cancelled);
    }
}
