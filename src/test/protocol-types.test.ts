import { readdirSync, readFileSync } from 'node:fs';
import { pack_row_page } from '../row-page-codec';
import { page_cells } from './helpers/row-page';
import { join, relative } from 'node:path';
import { describe, it, expect } from 'vitest';
import { excel_header_target_request_valid, type HostMessage, type WebviewMessage } from '../types';
import type { WorkbookMeta, RenderedCell } from '../data-source/interface';
import type { ExcelHeaderSnapshotResult, RetainedSnapshotCommandResult } from '../viewer-snapshot';

function protocol_sources(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
            if (entry.name === 'test') return [];
            return protocol_sources(path);
        }
        return /\.tsx?$/.test(entry.name) ? [path] : [];
    });
}

type AssertNever<T extends never> = T;

describe('paginated protocol message shapes', () => {
    const meta: WorkbookMeta = {
        hasFormatting: false,
        sheets: [{ name: 'Sheet1', rowCount: 3, sourceRowCount: 3, columnCount: 2, merges: [], hasFormatting: false }],
    };

    it('fences lazy histogram requests and results by full source coordinates', () => {
        const request: WebviewMessage = {
            type: 'requestFilterHistogram',
            sheetIndex: 2,
            columnIndex: 4,
            requestId: 'histogram:1',
            generation: 7,
            sourceGeneration: 5,
        };
        const result: HostMessage = {
            type: 'filterHistogram',
            sheetIndex: 2,
            columnIndex: 4,
            requestId: 'histogram:1',
            generation: 7,
            sourceGeneration: 5,
            bins: [{ lo: 0, hi: 1, count: 3 }],
            columnKind: 'numeric',
            defaultCategorical: true,
            distinctValues: [
                { value: '1', label: 'First' },
                { value: '2', label: 'Second' },
                { value: null },
            ],
            distinctValuesExceeded: false,
        };
        const cancel: WebviewMessage = {
            type: 'cancelFilterHistogram',
            requestId: request.requestId,
        };
        expect(result).toMatchObject({
            sheetIndex: request.sheetIndex,
            columnIndex: request.columnIndex,
            requestId: request.requestId,
            generation: request.generation,
            sourceGeneration: request.sourceGeneration,
        });
        expect(cancel.requestId).toBe(request.requestId);
    });

    it('rejects removed metadata discriminants at compile time', () => {
        type RemovedSheetMessage = `sheet${'Meta'}`;
        type RemovedReloadMessage = `meta${'Reload'}`;
        type RemovedRecoveryMessage = `meta${'Reload'}${'Recovery'}`;
        type RemovedHeaderErrorMessage = `excelFirstRowHeader${'Error'}`;
        const proof: readonly [
            AssertNever<Extract<HostMessage, { type: RemovedSheetMessage }>>,
            AssertNever<Extract<HostMessage, { type: RemovedReloadMessage }>>,
            AssertNever<Extract<HostMessage, { type: RemovedRecoveryMessage }>>,
            AssertNever<Extract<HostMessage, { type: RemovedHeaderErrorMessage }>>,
        ] | null = null;

        expect(proof).toBeNull();
    });

    it('has no removed metadata discriminants in protocol source', () => {
        const source_root = join(__dirname, '..');
        const forbidden = [
            `sheet${'Meta'}`,
            `meta${'Reload'}`,
            `meta${'Reload'}${'Recovery'}`,
            `excelFirstRowHeader${'Error'}`,
        ];
        const matches = protocol_sources(source_root).flatMap((path) => {
            const contents = readFileSync(path, 'utf8');
            return forbidden
                .filter((message_type) => contents.includes(message_type))
                .map((message_type) => `${relative(source_root, path)}: ${message_type}`);
        });
        expect(matches).toEqual([]);
    });

    it('carries a complete workbookSnapshot authority envelope', () => {
        const msg: HostMessage = {
            type: 'workbookSnapshot',
            snapshot: {
                identity: {
                    deliveryId: 12,
                    authority: { fileId: 'file:people.xlsx', revision: 9 },
                    stateRevision: 44,
                    sourceBasis: {
                        physicalRevision: 7,
                        projectionRevision: 2,
                    },
                },
                generation: 5,
                sourceGeneration: 4,
                presentation: 'refresh',
                reason: 'excelHeader',
                meta,
                hiddenEditedCellKeys: [[]],
                rowHeightProjection: [undefined],
                // One entry per sheet, and here below the delivery's own generation: the
                // shape a webview overlay tagged with generation 5 is allowed to survive.
                mappingGenerations: [3],
                // No `rowHeights`: `NormalizedPerFileState` omits it, so the durable
                // source-keyed map has no place on the wire and `rowHeightProjection`
                // above is the only height fact a delivery carries.
                state: {
                    columnWidths: [],
                    scrollPosition: [],
                    activeSheetIndex: 0,
                    tabOrientation: null,
                    transforms: [],
                    columnVisibility: [],
                    cellHighlights: undefined,
                },
                configuration: {
                    defaultTabOrientation: 'horizontal',
                    previewMode: false,
                    diffOnByDefault: false,
                },
                capabilities: {
                    csvEditable: false,
                    csvEditingSupported: false,
                    csvSaveLifecycle: { revision: 0, state: 'idle' },
                },
                truncationMessage: null,
                commandResult: {
                    type: 'excelFirstRowHeader',
                    requestId: 'header:1',
                    outcome: 'applied',
                },
            },
        };
        expect(msg.snapshot.identity.stateRevision).toBe(44);
        expect(msg.snapshot.commandResult?.requestId).toBe('header:1');
    });

    it('types every retained Excel header terminal outcome', () => {
        const results: RetainedSnapshotCommandResult[] = [
            {
                type: 'excelFirstRowHeader',
                requestId: 'applied',
                outcome: 'applied',
            },
            {
                type: 'excelFirstRowHeader',
                requestId: 'recovered',
                outcome: 'recovered',
                error: 'Recovered after an ambiguous finalization.',
            },
            {
                type: 'excelFirstRowHeader',
                requestId: 'rejected',
                outcome: 'rejected',
                error: 'The worksheet changed.',
            },
        ];

        expect(results.map(({ outcome }) => outcome)).toEqual([
            'applied',
            'recovered',
            'rejected',
        ]);
    });

    it('HostMessage carries a rowData variant addressed by sheet/start/requestId', () => {
        const cell: RenderedCell = { raw: 'a', formatted: 'a', bold: false, italic: false };
        const msg: HostMessage = {
            type: 'rowData',
            sheetIndex: 0,
            startRow: 100,
            rows: pack_row_page([[cell, null]]),
            sourceRows: [147],
            requestId: 'req-1',
            generation: 3,
        };
        expect(msg.type).toBe('rowData');
        if (msg.type === 'rowData') {
            expect(msg.startRow).toBe(100);
            expect(page_cells(msg.rows)).toEqual([[cell, null]]);
            expect(msg.sourceRows).toEqual([147]);
            expect(msg.requestId).toBe('req-1');
        }
    });

    it('carries raw and formatted compare bases separately', () => {
        const msg: HostMessage = {
            type: 'compareDiff',
            sheetIndex: 0,
            startRow: 10,
            rowStatus: ['same'],
            changedCells: [{
                row: 10,
                col: 2,
                base: '1',
                formattedBase: 'Yes',
            }],
            requestId: 'compare:1',
            generation: 3,
        };
        expect(msg.changedCells[0]).toEqual({
            row: 10,
            col: 2,
            base: '1',
            formattedBase: 'Yes',
        });
    });

    it('echoes exact snapshot identity and disposition in snapshotApplied', () => {
        const msg: WebviewMessage = {
            type: 'snapshotApplied',
            identity: {
                deliveryId: 12,
                authority: { fileId: 'file:people.xlsx', revision: 9 },
                stateRevision: 44,
                sourceBasis: {
                    physicalRevision: 7,
                    projectionRevision: 2,
                },
            },
            disposition: 'stale',
        };
        expect(msg.identity.deliveryId).toBe(12);
        expect(msg.disposition).toBe('stale');
    });

    it('WebviewMessage fences state snapshots by source generation', () => {
        const msg: WebviewMessage = {
            type: 'stateChanged',
            sourceGeneration: 3,
            snapshotIdentity: {
                deliveryId: 12,
                authority: { fileId: 'file:people.xlsx', revision: 9 },
                stateRevision: 44,
                sourceBasis: {
                    physicalRevision: 7,
                    projectionRevision: 2,
                },
            },
            state: {
                rowHeights: [{ 0: 44 }],
                scrollPosition: [{ top: 100, left: 20 }],
            },
        };
        expect(msg.sourceGeneration).toBe(3);
        expect(msg.snapshotIdentity.deliveryId).toBe(12);
    });

    it('rejects stateChanged without a snapshot identity at compile time', () => {
        type StateChanged = Extract<WebviewMessage, { type: 'stateChanged' }>;
        type IdentitylessStateChanged = Omit<StateChanged, 'snapshotIdentity'>;
        type MissingIdentityIsAccepted = IdentitylessStateChanged extends StateChanged
            ? true
            : false;
        const proof: MissingIdentityIsAccepted = false;
        expect(proof).toBe(false);
    });

    it('carries sequenced full-map edits and correlated durability barriers', () => {
        const changed: WebviewMessage = {
            type: 'pendingEditsChanged',
            editSessionId: 'edit:1',
            sequence: 7,
            edits: { '0:0': { value: 'next', base: 'old' } },
            // The worksheet the map belongs to; optional so a webview from
            // before worksheet editing still type-checks (its posts mean
            // sheet 0, the only sheet a single-sheet source has).
            sheetIndex: 1,
            sheetName: 'People',
        };
        const acknowledged: HostMessage = {
            type: 'pendingEditsAcknowledged',
            editSessionId: changed.editSessionId,
            sequence: changed.sequence,
        };
        const request: HostMessage = {
            type: 'requestPendingEditsFlush',
            requestId: 'close:1',
        };
        const response: WebviewMessage = {
            type: 'pendingEditsFlush',
            requestId: request.requestId,
            editSessionId: changed.editSessionId,
            highestProducedSequence: changed.sequence,
        };
        const failure: WebviewMessage = {
            type: 'pendingEditsFlushFailed',
            requestId: request.requestId,
        };
        expect(acknowledged).toMatchObject({
            editSessionId: changed.editSessionId,
            sequence: changed.sequence,
        });
        expect(response).toMatchObject({
            requestId: request.requestId,
            highestProducedSequence: changed.sequence,
        });
        expect(failure).toEqual({
            type: 'pendingEditsFlushFailed',
            requestId: request.requestId,
        });
    });

    it('accepts both workbook and legacy one-worksheet save requests', () => {
        const workbook: WebviewMessage = {
            type: 'saveCsv',
            operation: {
                editSessionId: 'edit:1',
                saveRequestId: 'save:1',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    edits: { '0:0': 'next' },
                    dirtyEdits: { '0:0': { value: 'next', base: 'old' } },
                }],
            },
        };
        const legacy: WebviewMessage = {
            type: 'saveCsv',
            operation: {
                editSessionId: 'edit:1',
                saveRequestId: 'save:legacy',
                edits: { '0:0': 'next' },
                dirtyEdits: { '0:0': { value: 'next', base: 'old' } },
            },
        };
        expect(workbook.type).toBe('saveCsv');
        expect(legacy.type).toBe('saveCsv');
    });

    it('addresses save rejections by worksheet operation ordinal', () => {
        const msg: HostMessage = {
            type: 'saveResult',
            success: false,
            lifecycle: {
                revision: 2,
                state: 'failed',
                operation: {
                    editSessionId: 'edit:1',
                    saveRequestId: 'save:1',
                    worksheets: [{
                        sheetIndex: 0,
                        edits: { '0:0': 'next' },
                        dirtyEdits: { '0:0': { value: 'next', base: 'old' } },
                    }],
                },
            },
            rejection: {
                reason: 'baseMismatch',
                worksheetOperationIndex: 0,
                keys: ['0:0'],
            },
        };
        expect(msg.rejection?.worksheetOperationIndex).toBe(0);
    });

    it('WebviewMessage carries a showWarning variant with a message', () => {
        const msg: WebviewMessage = {
            type: 'showWarning',
            message: 'Copied data was clipped.',
        };
        expect(msg.type).toBe('showWarning');
        if (msg.type === 'showWarning') {
            expect(msg.message).toBe('Copied data was clipped.');
        }
    });

    it('retains header and column visibility request shapes', () => {
        const request: WebviewMessage = {
            type: 'setExcelFirstRowHeader',
            sheetIndex: 1,
            sheetName: 'People',
            enabled: true,
            headerRow: 4,
            requestId: 'header:1',
            generation: 2,
            sourceGeneration: 3,
        };
        const visibility: WebviewMessage = {
            type: 'setColumnVisibility',
            sheetIndex: 1,
            sheetName: 'People',
            state: undefined,
            sourceGeneration: 3,
            snapshotIdentity: {
                deliveryId: 12,
                authority: { fileId: 'file:people.xlsx', revision: 9 },
                stateRevision: 44,
                sourceBasis: {
                    physicalRevision: 7,
                    projectionRevision: 2,
                },
            },
        };
        expect(request.type).toBe('setExcelFirstRowHeader');
        expect(request.headerRow).toBe(4);
        expect(visibility.type).toBe('setColumnVisibility');
        expect(visibility.snapshotIdentity.deliveryId).toBe(12);
    });

    it("carries a header step's replay as a target by source row, and the write's change back", () => {
        const request: WebviewMessage = {
            type: 'setExcelFirstRowHeader',
            sheetIndex: 1,
            sheetName: 'People',
            enabled: true,
            target: { mode: 'on', headerSourceRow: 3, hideRows: [0, 1, 2], showRows: [] },
            requestId: 'header:2',
            generation: 2,
            sourceGeneration: 3,
        };
        expect(request.target?.headerSourceRow).toBe(3);
        const valid = (partial: Record<string, unknown>) => excel_header_target_request_valid({
            enabled: true,
            target: { mode: 'on', headerSourceRow: 3 },
            ...partial,
        } as Parameters<typeof excel_header_target_request_valid>[0]);
        expect(valid({})).toBe(true);
        expect(valid({ target: { mode: 'on', headerSourceRow: null, hideRows: [0, 0, 1] } })).toBe(true);
        expect(valid({ enabled: false, target: { mode: 'auto', hideRows: [], showRows: [2] } })).toBe(true);
        expect(valid({ enabled: false, target: { mode: 'off' } })).toBe(true);
        // A target replaces the gesture's fields, and `enabled` restates its mode.
        expect(valid({ unhideAll: true })).toBe(false);
        expect(valid({ headerRow: 2 })).toBe(false);
        expect(valid({ enabled: false })).toBe(false);
        expect(valid({ enabled: true, target: { mode: 'off' } })).toBe(false);
        expect(valid({ target: { mode: 'sometimes', headerSourceRow: 0 } })).toBe(false);
        // A source row goes with 'on', and only with it.
        expect(valid({ target: { mode: 'on' } })).toBe(false);
        expect(valid({ target: { mode: 'on', headerSourceRow: -1 } })).toBe(false);
        expect(valid({ target: { mode: 'on', headerSourceRow: 1.5 } })).toBe(false);
        expect(valid({ enabled: false, target: { mode: 'off', headerSourceRow: 0 } })).toBe(false);
        expect(valid({ enabled: false, target: { mode: 'auto', headerSourceRow: null } })).toBe(false);
        // Rows: non-negative integers, and no row in both lists.
        expect(valid({ target: { mode: 'on', headerSourceRow: 3, hideRows: [1, -2] } })).toBe(false);
        expect(valid({ target: { mode: 'on', headerSourceRow: 3, hideRows: 'all' } })).toBe(false);
        expect(valid({ target: { mode: 'on', headerSourceRow: 3, hideRows: [1], showRows: [1] } }))
            .toBe(false);
        expect(valid({ target: null })).toBe(false);

        const result: ExcelHeaderSnapshotResult = {
            type: 'excelFirstRowHeader',
            requestId: 'header:2',
            outcome: 'applied',
            change: {
                before: { mode: 'auto', row: 0 },
                after: { mode: 'on', row: 3 },
                hidden: [0, 1, 2],
                shown: [],
            },
        };
        expect(result.change?.after.row).toBe(3);
    });

    it('rejects setColumnVisibility without a snapshot identity at compile time', () => {
        type Visibility = Extract<WebviewMessage, { type: 'setColumnVisibility' }>;
        type IdentitylessVisibility = Omit<Visibility, 'snapshotIdentity'>;
        type MissingIdentityIsAccepted = IdentitylessVisibility extends Visibility
            ? true
            : false;
        const proof: MissingIdentityIsAccepted = false;
        expect(proof).toBe(false);
    });

    it('uses compact cell highlight commands and authoritative change responses', () => {
        const command: WebviewMessage = {
            type: 'applyCellHighlights',
            sheetIndex: 0,
            sheetName: 'Sheet1',
            selection: {
                displayRows: [{ start: 2, end: 8 }, { start: 11, end: 11 }],
                sourceColumns: [0, 2],
            },
            mutation: { type: 'set', color: 'pink' },
            requestId: 'highlight:1',
            generation: 5,
            sourceGeneration: 4,
            snapshotIdentity: {
                deliveryId: 12,
                authority: { fileId: 'file:people.xlsx', revision: 9 },
                stateRevision: 44,
                sourceBasis: { physicalRevision: 7, projectionRevision: 2 },
            },
        };
        const response: HostMessage = {
            type: 'cellHighlightsChanged',
            sheetIndex: 0,
            requestId: 'highlight:1',
            stateRevision: 45,
            physicalRevision: 7,
            state: undefined,
            sourceGeneration: 4,
        };
        const clear_all: WebviewMessage = {
            type: 'clearAllCellHighlights',
            requestId: 'highlight:all',
            generation: 5,
            sourceGeneration: 4,
            snapshotIdentity: command.snapshotIdentity,
        };
        const clear_all_response: HostMessage = {
            type: 'cellHighlightsChanged',
            requestId: 'highlight:all',
            stateRevision: 46,
            physicalRevision: 7,
            state: undefined,
            sourceGeneration: 4,
        };
        expect(command.selection.displayRows).toHaveLength(2);
        expect(response.requestId).toBe(command.requestId);
        expect(clear_all.type).toBe('clearAllCellHighlights');
        expect(clear_all_response.sheetIndex).toBeUndefined();
    });

    it('WebviewMessage carries a requestRows variant', () => {
        const msg: WebviewMessage = {
            type: 'requestRows',
            sheetIndex: 0,
            startRow: 100,
            count: 50,
            requestId: 'req-1',
            generation: 3,
        };
        expect(msg.type).toBe('requestRows');
        if (msg.type === 'requestRows') {
            expect(msg.count).toBe(50);
            expect(msg.generation).toBe(3);
        }
    });
});
