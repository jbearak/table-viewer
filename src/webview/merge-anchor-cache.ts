import type { RenderedCell } from '../data-source/interface';
import { rendered_cell_weight } from '../data-source/row-text-weight';
import { MAX_SHEET_COLUMNS, MAX_XLSX_CELL_TEXT_CHARACTERS, MAX_XLSX_FORMULA_CHARACTERS } from '../spreadsheet-safety';
import type { CompareRowDiff } from './row-loader';

export interface MergeAnchor {
    readonly row: number;
    readonly column: number;
}

interface AnchorSample {
    readonly request_id: string;
    readonly source_row: number;
    readonly cell: RenderedCell | null;
    status?: CompareRowDiff['status'];
    base?: { raw: string; formatted: string };
}

interface AnchorSlot extends MergeAnchor {
    // undefined is outstanding, null is a completed request with no row.
    sample?: AnchorSample | null;
}

/** Two extra heavy reads per webview, including Compare work still draining
 * after a sheet switch. Waiting views keep only their current coordinates. */
export class AnchorRequests {
    private readonly active = new Set<string>();
    private readonly listeners = new Set<(id: string) => void>();

    reserve(id: string): boolean {
        if (this.active.size >= 2) return false;
        this.active.add(id);
        return true;
    }

    has(id: string): boolean {
        return this.active.has(id);
    }

    complete(id: string): void {
        if (!this.active.delete(id)) return;
        for (const listener of this.listeners) listener(id);
    }

    subscribe(listener: (id: string) => void): () => void {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }
}

function bounded_text(text: string, limit = MAX_XLSX_CELL_TEXT_CHARACTERS): string {
    if (text.length <= limit) return text;
    // A slice can keep the entire backing string alive.
    return structuredClone(text.slice(0, limit - 1) + '…');
}

function capture_cell(cell: RenderedCell | null): RenderedCell | null {
    if (!cell) return null;
    // Even a small cell may key a large cached rich layout. Detach the key.
    if ((cell.raw?.length ?? 0) <= MAX_XLSX_CELL_TEXT_CHARACTERS
        && cell.formatted.length <= MAX_XLSX_CELL_TEXT_CHARACTERS
        && (cell.formula?.length ?? 0) <= MAX_XLSX_FORMULA_CHARACTERS + 1
        && (cell.numberFormat?.code.length ?? 0) <= MAX_XLSX_CELL_TEXT_CHARACTERS
        && rendered_cell_weight(cell) <= 128 * 1024) return { ...cell };
    // Keep text and the inputs for saved/dirty scalar formatting, without
    // carrying large rich runs, links or comparison keys past eviction.
    return {
        raw: cell.raw === null ? null : bounded_text(cell.raw),
        formatted: bounded_text(cell.formatted),
        rawType: cell.rawType,
        numericRaw: cell.numericRaw,
        xlsxIsoDate: cell.xlsxIsoDate,
        numberFormat: cell.numberFormat && cell.numberFormat.code.length <= MAX_XLSX_CELL_TEXT_CHARACTERS
            ? cell.numberFormat : undefined,
        formula: cell.formula && bounded_text(cell.formula, MAX_XLSX_FORMULA_CHARACTERS + 1),
        formulaResultPending: cell.formulaResultPending,
        bold: cell.bold, italic: cell.italic, underline: cell.underline, strikethrough: cell.strikethrough,
    };
}

function set_compare(sample: AnchorSample, column: number, diff?: CompareRowDiff): void {
    sample.status = diff?.status;
    const base = diff?.bases?.get(column);
    sample.base = base && { raw: bounded_text(base.raw), formatted: bounded_text(base.formatted) };
}

/** Paint-only cells for the current view. No entry claims a resident row. */
export class MergeAnchorCache {
    private pages = new Map<number, AnchorSlot[]>();
    private wanted: readonly MergeAnchor[] = [];
    private readonly failed = new Set<number>();

    set_view(anchors: readonly MergeAnchor[], page_size: number, row_count: number): void {
        // All these disjoint merges cross the same row at the top of the view.
        if (!anchors.length && !this.wanted.length) return;
        this.failed.clear();
        this.wanted = anchors.slice(0, MAX_SHEET_COLUMNS);
        const next = new Map<number, AnchorSlot[]>();
        for (const { row, column } of this.wanted) {
            if (!Number.isInteger(row) || row < 0 || row >= row_count) continue;
            const start = Math.floor(row / page_size) * page_size;
            let slots = next.get(start);
            if (!slots) next.set(start, slots = []);
            slots.push(this.pages.get(start)?.find(s => s.row === row && s.column === column)
                ?? { row, column });
        }
        this.pages = next;
    }

    reset(page_size: number, row_count: number): void {
        this.pages.clear();
        this.set_view(this.wanted, page_size, row_count);
    }

    abandon(start: number): void {
        // A missing reply is retryable on the next view, unlike an empty row.
        if (this.pages.has(start)) this.failed.add(start);
    }

    *missing_pages(): Iterable<number> {
        for (const [start, slots] of this.pages) {
            if (!this.failed.has(start) && slots.some(slot => slot.sample === undefined)) yield start;
        }
    }

    needs(start: number): boolean {
        return this.pages.has(start);
    }

    /** The rows whose cells the view paints. */
    *rows(): Iterable<number> {
        for (const slots of this.pages.values()) for (const { row } of slots) yield row;
    }

    capture(start: number, request_id: string, source_rows: number[],
        original: (offset: number, column: number) => RenderedCell | null,
        compare?: (CompareRowDiff | undefined)[]): void {
        for (const slot of this.pages.get(start) ?? []) {
            const offset = slot.row - start;
            const source_row = source_rows[offset];
            slot.sample = source_row === undefined ? null : {
                request_id, source_row, cell: capture_cell(original(offset, slot.column)),
            };
            if (slot.sample) set_compare(slot.sample, slot.column, compare?.[offset]);
        }
    }

    accepts_compare(start: number, id: string): boolean {
        return this.pages.get(start)?.some(slot => slot.sample?.request_id === id) ?? false;
    }

    compare(start: number, id: string, records: (CompareRowDiff | undefined)[]): void {
        for (const slot of this.pages.get(start) ?? []) {
            if (slot.sample?.request_id === id) set_compare(slot.sample, slot.column, records[slot.row - start]);
        }
    }

    get(row: number, column: number, page_size: number): AnchorSample | undefined {
        return this.pages.get(Math.floor(row / page_size) * page_size)
            ?.find(slot => slot.row === row && slot.column === column)?.sample ?? undefined;
    }
}
