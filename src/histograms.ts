import { Buffer } from 'node:buffer';
import {
    read_source_filter_metadata,
    type ColumnFilterMetadata,
    type DataSource,
} from './data-source/interface';
import {
    acquire_column_analysis,
    type ColumnAnalysisCache,
    type ColumnAnalysisDistinct,
} from './column-analysis';
import type { FilterColumnKind, FilterValueOption, HistogramBin } from './types';
import { FILTER_DISTINCT_VALUE_BYTE_LIMIT } from './types';
import { in_runs, throw_if_cancelled } from './work-slices';

const BIN_COUNT = 50;
const ROW_BATCH_SIZE = 1_000;
/** A value outside every bin: a Stata missing value. */
const NO_BIN = 255;

export interface ColumnHistogram {
    bins: HistogramBin[];
    columnKind: FilterColumnKind;
    /** Semantic source metadata may prefer the categorical checklist even when
     *  storage is numeric. This is independent of the Formatting toggle. */
    defaultCategorical: boolean;
    /** Exact canonical identities in first-seen source order, paired with
     * display-only raw previews and labels. Empty when either distinct cap is hit. */
    distinctValues: FilterValueOption[];
    distinctValuesExceeded: boolean;
}

function utf8_bytes(value: string): number {
    return Buffer.byteLength(value, 'utf8');
}

/**
 * Build a bounded, uniform-width histogram for one source column.
 *
 * Source values are acquired once through the shared column analysis. Numeric
 * bins iterate its normalized row values in memory, and retained analyses are
 * bounded by the caller-owned cache rather than by this request.
 */
export async function compute_column_histogram(
    source: DataSource,
    sheet_index: number,
    column_index: number,
    is_cancelled: () => boolean,
    analysis_cache?: ColumnAnalysisCache,
): Promise<ColumnHistogram> {
    const sheet = source.meta().sheets[sheet_index];
    if (!sheet || column_index < 0 || column_index >= sheet.columnCount) {
        throw new RangeError('Histogram column is out of range.');
    }
    const analysis = await acquire_column_analysis(
        source,
        sheet_index,
        column_index,
        sheet.rowCount,
        'texts',
        analysis_cache,
        is_cancelled,
    );
    throw_if_cancelled(is_cancelled);

    const summary = analysis.numericSummary;
    if (analysis.columnKind !== 'numeric' || summary === undefined) {
        return build_result(
            [],
            analysis.columnKind,
            analysis.distinct,
            source,
            sheet_index,
            column_index,
            is_cancelled,
        );
    }
    if (summary.min === summary.max) {
        return build_result(
            [{ lo: summary.min, hi: summary.max, count: summary.count }],
            analysis.columnKind,
            analysis.distinct,
            source,
            sheet_index,
            column_index,
            is_cancelled,
        );
    }

    const span = summary.max - summary.min;
    const boundary = (index: number) => {
        const fraction = index / BIN_COUNT;
        return Number.isFinite(span)
            ? summary.min + span * fraction
            : summary.min * (1 - fraction) + summary.max * fraction;
    };
    const bins = Array.from({ length: BIN_COUNT }, (_, index): HistogramBin => ({
        lo: boundary(index),
        hi: index === BIN_COUNT - 1 ? summary.max : boundary(index + 1),
        count: 0,
    }));
    const bin_of = (value: number): number => {
        const fraction = Number.isFinite(span)
            ? (value - summary.min) / span
            : (value / 2 - summary.min / 2)
                / (summary.max / 2 - summary.min / 2);
        return Math.max(
            0,
            Math.min(BIN_COUNT - 1, Math.floor(fraction * BIN_COUNT)),
        );
    };
    // Row code -> its value's bin plus 1; 0 until a row asks for it.
    const bins_by_code = new Uint8Array(analysis.valueKinds.length + 1);
    await in_runs(analysis.codes.length, ROW_BATCH_SIZE, is_cancelled, (start, end) => {
        for (let row = start; row < end; row += 1) {
            const code = analysis.codes[row];
            if (code === 0) continue;
            if (bins_by_code[code] === 0) {
                const value = Number(analysis.texts!.at(code - 1));
                bins_by_code[code] = Number.isFinite(value) ? bin_of(value) + 1 : NO_BIN;
            }
            if (bins_by_code[code] !== NO_BIN) bins[bins_by_code[code] - 1].count += 1;
        }
    });
    throw_if_cancelled(is_cancelled);
    return build_result(
        bins,
        analysis.columnKind,
        analysis.distinct,
        source,
        sheet_index,
        column_index,
        is_cancelled,
    );
}

async function build_result(
    bins: HistogramBin[],
    columnKind: FilterColumnKind,
    distinct: ColumnAnalysisDistinct,
    source: DataSource,
    sheet_index: number,
    column_index: number,
    is_cancelled: () => boolean,
): Promise<ColumnHistogram> {
    const metadata: ColumnFilterMetadata | undefined = distinct.exceeded
        ? undefined
        : await read_source_filter_metadata(
            source,
            sheet_index,
            column_index,
            is_cancelled,
        );
    throw_if_cancelled(is_cancelled);

    let options: FilterValueOption[] = [];
    let exceeded = distinct.exceeded;
    if (!distinct.exceeded) {
        let serialized_bytes = distinct.serializedByteCount;
        for (const entry of distinct.entries) {
            const { value, rawValue } = entry;
            if (value === null) {
                options.push({ value });
                continue;
            }
            const option: FilterValueOption = { value };
            if (rawValue !== value && rawValue !== null) option.rawValue = rawValue;
            const label = rawValue === null
                ? undefined
                : metadata?.valueLabel?.(rawValue);
            if (label !== undefined) {
                serialized_bytes += utf8_bytes(label);
                option.label = label;
            }
            if (serialized_bytes > FILTER_DISTINCT_VALUE_BYTE_LIMIT) {
                options = [];
                exceeded = true;
                break;
            }
            options.push(option);
        }
    }
    return {
        bins,
        columnKind,
        defaultCategorical: metadata?.categoricalCodes === true,
        distinctValues: options,
        distinctValuesExceeded: exceeded,
    };
}
