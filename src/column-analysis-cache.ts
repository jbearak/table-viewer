import {
    column_analysis_bytes,
    column_text_bytes,
    without_texts,
    type ColumnAnalysis,
    type ColumnAnalysisCache,
} from './column-analysis';

/** What one viewer's columns may hold. */
const MAX_VIEWER_BYTES = 64 * 1024 * 1024;
/** What every open viewer's columns may hold together. */
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;

interface KeptColumn {
    readonly cache: ColumnAnalysisLruCache;
    readonly sheet_index: number;
    readonly key: string;
    analysis: ColumnAnalysis;
    bytes: number;
}

/** The columns every viewer keeps, least recently used first. */
const kept_columns = new Set<KeptColumn>();

/**
 * The columns one viewer keeps between sorts and filters. A viewer must clear
 * its cache when it closes: until then its columns count towards the total.
 */
export class ColumnAnalysisLruCache implements ColumnAnalysisCache {
    private readonly columns = new Map<string, KeptColumn>();

    constructor(
        private readonly max_bytes = MAX_VIEWER_BYTES,
        private readonly max_total_bytes = MAX_TOTAL_BYTES,
    ) {}

    get(sheet_index: number, column_index: number): ColumnAnalysis | undefined {
        const kept = this.columns.get(`${sheet_index}:${column_index}`);
        if (kept === undefined) return undefined;
        kept_columns.delete(kept);
        kept_columns.add(kept);
        return kept.analysis;
    }

    set(sheet_index: number, column_index: number, analysis: ColumnAnalysis): void {
        const key = `${sheet_index}:${column_index}`;
        const previous = this.columns.get(key);
        if (previous !== undefined) {
            // Ranks a sort made while this scan ran.
            if (previous.analysis.rowProjection === analysis.rowProjection) {
                analysis = {
                    ...analysis,
                    ranks: { ...previous.analysis.ranks, ...analysis.ranks },
                };
            }
        }
        // What does not fit by itself must not push out what others keep: not
        // this column's text, and not the column. That counts the order a sort
        // is about to add. A column that fits only without it gets only room
        // that nothing else uses.
        const limit = Math.min(this.max_bytes, this.max_total_bytes);
        const smallest = text_is_worth_dropping(analysis) ? without_texts(analysis) : analysis;
        const bytes = column_analysis_bytes(smallest);
        const order_bytes = analysis.ranks.number === undefined && analysis.ranks.text === undefined
            ? analysis.valueKinds.length * Uint32Array.BYTES_PER_ELEMENT
            : 0;
        if (bytes + order_bytes > limit && bytes > this.unused_bytes(previous)) return;
        if (column_analysis_bytes(analysis) + order_bytes > limit) analysis = smallest;
        if (previous !== undefined) this.remove(previous);
        const kept: KeptColumn = {
            cache: this, sheet_index, key, analysis, bytes: column_analysis_bytes(analysis),
        };
        this.columns.set(key, kept);
        kept_columns.add(kept);
        trim([...kept_columns].filter((column) => column.cache === this), this.max_bytes);
        trim([...kept_columns], this.max_total_bytes);
    }

    clear_sheet(sheet_index: number): void {
        for (const kept of [...this.columns.values()]) {
            if (kept.sheet_index === sheet_index) this.remove(kept);
        }
    }

    clear(): void {
        for (const kept of [...this.columns.values()]) this.remove(kept);
    }

    /** What this viewer can still keep once `replaced` is gone. */
    private unused_bytes(replaced: KeptColumn | undefined): number {
        let own = 0;
        let total = 0;
        for (const kept of kept_columns) {
            if (kept === replaced) continue;
            total += kept.bytes;
            if (kept.cache === this) own += kept.bytes;
        }
        return Math.min(this.max_bytes - own, this.max_total_bytes - total);
    }

    remove(kept: KeptColumn): void {
        this.columns.delete(kept.key);
        kept_columns.delete(kept);
    }
}

/** Text smaller than the row codes frees too little to be read again for. */
function text_is_worth_dropping(analysis: ColumnAnalysis): boolean {
    return column_text_bytes(analysis) > analysis.codes.byteLength;
}

/**
 * Bring `columns`, least recently used first, within `max_bytes`. Text goes
 * first: a filter reads it back in one scan, where ranks cost a whole sort.
 */
function trim(columns: readonly KeptColumn[], max_bytes: number): void {
    let excess = columns.reduce((total, { bytes }) => total + bytes, 0) - max_bytes;
    for (const kept of columns) {
        if (excess <= 0) return;
        if (!text_is_worth_dropping(kept.analysis)) continue;
        kept.analysis = without_texts(kept.analysis);
        excess -= kept.bytes;
        kept.bytes = column_analysis_bytes(kept.analysis);
        excess += kept.bytes;
    }
    for (const kept of columns) {
        if (excess <= 0) return;
        kept.cache.remove(kept);
        excess -= kept.bytes;
    }
}
