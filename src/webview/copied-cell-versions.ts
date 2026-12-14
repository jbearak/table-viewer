import { cell_edit_base, type EditableSourceCell, type ParsedCellEdit } from '../cell-edit-model';
import { is_cell_version, keeps_stored_text, own_cell_image, type CellImage } from '../stored-cell';
import { MAX_STORED_CELL_RECEIPT_CELLS } from '../stored-cell-receipt';
import { dirty_entry_value_dimension_present, type CsvDirtyEntry, type HostMessage, type WebviewMessage } from '../types';
import { xlsx_edit_writes_formula } from '../xlsx-cell-value';

/** This window's own clipboard record. No part of it goes into clipboard HTML. */
export interface CopiedCellVersion {
    readonly parsed: ParsedCellEdit;
    readonly cleanGeneration?: number;
    /** An unsaved edit with no stored type or format to lose. */
    readonly typed?: true;
    readonly image?: CellImage;
    readonly literal?: 'string';
}

export type CopiedVersions = ReadonlyMap<string, CopiedCellVersion> & { readonly truncated?: true };
export type CaptureRequest = Extract<WebviewMessage, { type: 'captureCellVersions' }>;
export type CaptureResult = Extract<HostMessage, { type: 'cellVersionsCaptured' }>;

interface PendingCopy {
    readonly count: number;
    readonly finish: (result?: CaptureResult) => void;
}

/** A workbook window may replace the clipboard while an earlier paste is waiting. */
export class CopiedCellVersions {
    private readonly requests = new Map<string, PendingCopy>();
    private latest = new Set<string>();

    constructor(
        private readonly send: (request: CaptureRequest) => void,
        private readonly limit = MAX_STORED_CELL_RECEIPT_CELLS,
    ) {}

    live(): Iterable<string> {
        return this.latest;
    }

    receive(result: CaptureResult): void {
        this.requests.get(result.requestId)?.finish(result);
    }

    clear(): void {
        for (const request of this.requests.values()) request.finish();
        this.latest.clear();
    }

    /**
     * Freeze the value the gesture saw before the first wait. When it is
     * already a version (another paste or an Undo), reuse it verbatim. Only
     * clean source cells need a read from the host's current revision.
     */
    capture(
        sourceGeneration: number,
        sheetIndex: number,
        coordinates: Iterable<readonly [number, number]>,
        entries: ReadonlyMap<string, CsvDirtyEntry>,
        read: (row: number, col: number) => EditableSourceCell | null | undefined,
    ): Promise<CopiedVersions> {
        const pinned = this.latest = new Set<string>();
        const cells = new Map<string, CopiedCellVersion>() as Map<string, CopiedCellVersion> & { truncated?: true };
        let available = this.limit;
        for (const request of this.requests.values()) available -= request.count;
        const requested = new Map<string, string[]>();
        for (const [row, col] of coordinates) {
            const key = `${row}:${col}`;
            const entry = entries.get(key);
            const value = entry && dirty_entry_value_dimension_present(entry) ? entry : undefined;
            const loaded = read(row, col);
            if (loaded === undefined && value === undefined) {
                // A later clipboard read can still load text for this cell.
                // It cannot reconstruct the value present at the gesture.
                cells.truncated = true;
                continue;
            }
            // Formula copy translates the expression, never its cached value.
            if (value ? xlsx_edit_writes_formula(value.value, value.valueRuns?.runs) : loaded?.formula !== undefined) continue;
            if (cells.size >= available) {
                cells.truncated = true;
                break;
            }
            const parsed = value !== undefined
                ? { text: value.value, ...(value.valueRuns === undefined ? {} : { rich: value.valueRuns }) }
                : loaded == null ? { text: '' } : cell_edit_base(loaded);
            const stored = value?.storedValue?.cell;
            const fixed = stored && (is_cell_version(stored)
                ? stored.fixed || stored.kind === 'f' || (stored.kind === 'x' && parsed.text !== '')
                : stored.f !== undefined || stored.vm !== undefined || stored.cm !== undefined || stored.ph !== undefined);
            const image = fixed ? undefined : stored;
            const literal = value ? keeps_stored_text(value)
                : loaded?.rawType === 'string' || loaded?.hyperlink !== undefined;
            cells.set(key, {
                parsed,
                ...(value === undefined ? { cleanGeneration: sourceGeneration }
                    : !stored && !value.movedFrom?.content ? { typed: true as const } : {}),
                ...(literal ? { literal: 'string' as const } : {}),
                ...(image ? { image } : {}),
            });
            if (is_cell_version(image)) pinned.add(image.version);
            if (image) continue;
            const origin = value?.movedFrom?.content;
            // An unsaved typing operation has no stored cell yet.
            if (value !== undefined && !origin) continue;
            const address = origin ? `${origin.row}:${origin.col}` : key;
            const uses = requested.get(address);
            if (uses) uses.push(key);
            else requested.set(address, [key]);
        }
        if (!requested.size) return Promise.resolve(cells);
        const keys = [...requested.keys()];
        const requestId = globalThis.crypto.randomUUID();
        return new Promise((resolve) => {
            const finish = (result?: CaptureResult) => {
                window.clearTimeout(timer);
                if (!this.requests.delete(requestId)) return;
                for (const key of keys) {
                    const image = own_cell_image(result?.cells[key]);
                    if (!is_cell_version(image) || image.kind === 'f' || image.fixed) continue;
                    for (const destination of requested.get(key)!) {
                        const cell = cells.get(destination)!;
                        // No <c> but a visible link label. Keep the label as text.
                        if (image.kind === 'x' && cell.parsed.text !== '') continue;
                        pinned.add(image.version);
                        cells.set(destination, {
                            parsed: cell.parsed, cleanGeneration: cell.cleanGeneration, image,
                            ...(image.kind === 't' ? { literal: 'string' as const } : {}),
                        });
                    }
                }
                resolve(cells);
            };
            // A disconnected host must not stall a queued Paste (or its Save).
            const timer = window.setTimeout(finish, 30_000);
            this.requests.set(requestId, { count: cells.size, finish });
            try {
                this.send({ type: 'captureCellVersions', sourceGeneration, sheetIndex, requestId, keys });
            } catch {
                finish();
            }
        });
    }
}
