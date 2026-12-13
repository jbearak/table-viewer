/**
 * Pure column auto-fit model. Replaces the former DOM-walking column measurer:
 * the Glide grid has no `<td>`s to measure, so widths are computed from sampled
 * loaded-row text via an injected `measure` (an offscreen canvas `measureText`
 * in the grid shell). Keeping `measure` a parameter lets the fitting rule be
 * unit-tested without a canvas.
 */
import type { RenderedCell } from '../data-source/interface';
import type { RichTextRun } from '../cell-content';
import { font_shorthand } from './cell-renderer';
import {
    MAX_AUTO_FIT_COLUMN_WIDTH_PX,
    MIN_COLUMN_WIDTH_PX,
} from './grid-model';
import { split_lines } from './line-breaks';
import { rich_lines_max_width, rich_text_lines } from './rich-text-layout';

/** Smallest width a fitted column may take. Aliases the grid's clamp floor
 *  ({@link MIN_COLUMN_WIDTH_PX}) so the fit rule and manual-resize clamp share
 *  one minimum. */
export const MIN_COLUMN_WIDTH = MIN_COLUMN_WIDTH_PX;
/** Slack added to the widest measured text so glyphs don't touch the border. */
export const COLUMN_PADDING = 16;

/** The displayed text of a cell plus the font flags that change its width. */
export interface MeasurableCell {
    text: string;
    bold: boolean;
    italic: boolean;
    /** Styled runs, when the cell renders rich: each segment is measured with
     *  its own bold/italic font instead of the whole-cell flags. */
    runs?: readonly RichTextRun[];
}

/**
 * Build a CSS `font` shorthand for a canvas 2D context, matching how the grid
 * renders cells (see {@link font_shorthand} in cell-renderer): optional `italic`,
 * optional `600` weight, then `<size>px <family>`. Order matters — the canvas
 * parser expects style before weight before size.
 */
export function canvas_font(
    bold: boolean,
    italic: boolean,
    family: string,
    size = 13,
): string {
    return `${font_shorthand(bold, italic, size)} ${family}`;
}

/** Characters of a line measured first; see {@link measure_up_to}. */
const MEASURED_PREFIX_CHARS = 256;

/**
 * `measure`, except that a long text is measured a start at a time (256
 * characters, then four times as many, and so on) and the first start that
 * is at least `limit` wide is answered: the rest of the text cannot make it
 * narrower, and the fit is capped there. Canvas `measureText` shapes every
 * character it is given, and a sampled cell can hold megabytes of one line.
 * A start never ends between the two halves of a surrogate pair.
 */
function measure_up_to(
    measure: (cell: MeasurableCell) => number,
    limit: number,
): (cell: MeasurableCell) => number {
    return (cell) => {
        const { text } = cell;
        for (let length = MEASURED_PREFIX_CHARS; length < text.length; length *= 4) {
            const code = text.charCodeAt(length - 1);
            const end = code >= 0xd800 && code <= 0xdbff ? length + 1 : length;
            const width = measure({ ...cell, text: text.slice(0, end) });
            if (width >= limit) return width;
        }
        return measure(cell);
    };
}

/**
 * Fitted width for one column: the widest measured visual line plus padding,
 * bounded by the grid's shared minimum and auto-fit maximum widths. Measuring
 * lines independently mirrors Glide's column-border auto-size rule for wrapped
 * text; passing a whole multiline string to canvas `measureText` would instead
 * size the column as if its lines were laid out side by side. An empty column
 * collapses to the minimum.
 */
export function fit_column_width(
    cells: readonly MeasurableCell[],
    measure: (cell: MeasurableCell) => number,
    min_width: number = MIN_COLUMN_WIDTH,
    padding: number = COLUMN_PADDING,
    max_width: number = MAX_AUTO_FIT_COLUMN_WIDTH_PX,
): number {
    const effective_max = Math.max(min_width, max_width);
    // Any line this wide fits the column at its maximum.
    const widest = effective_max - padding;
    if (widest > 0) measure = measure_up_to(measure, widest);
    let max = 0;
    for (const cell of cells) {
        if (cell.runs) {
            // Rich cells: the renderer's width rule (per-segment styles summed
            // per visual line), fed by this fitter's measurer.
            const w = rich_lines_max_width(
                rich_text_lines(cell.runs),
                (text, style) => measure({
                    text,
                    bold: style?.bold ?? false,
                    italic: style?.italic ?? false,
                }),
            );
            if (w > max) max = w;
            continue;
        }
        // XLSX text commonly uses CRLF while edits made in the webview use LF.
        // Treat either (and a standalone CR) as the same hard visual break —
        // the canonical rule every layout model shares (see line-breaks.ts).
        for (const line of split_lines(cell.text)) {
            const w = measure({ ...cell, text: line });
            if (w > max) max = w;
        }
    }
    const fitted = max === 0 ? min_width : Math.max(min_width, max + padding);
    return Math.min(effective_max, fitted);
}

/**
 * Fit an ordered set of source columns against source-shaped loaded rows.
 * Output remains keyed by source column so callers can merge the visible-width
 * patch without disturbing widths for hidden columns.
 */
export function fit_column_widths(
    sample: readonly Readonly<Partial<Record<number, MeasurableCell | null>>>[],
    source_columns: readonly number[],
    measure: (cell: MeasurableCell) => number,
    min_width: number = MIN_COLUMN_WIDTH,
    padding: number = COLUMN_PADDING,
    max_width: number = MAX_AUTO_FIT_COLUMN_WIDTH_PX,
): Record<number, number> {
    const widths: Record<number, number> = {};
    for (const source_column of source_columns) {
        const cells: MeasurableCell[] = [];
        for (const row of sample) {
            const cell = row[source_column];
            if (cell) cells.push(cell);
        }
        widths[source_column] = fit_column_width(
            cells,
            measure,
            min_width,
            padding,
            max_width,
        );
    }
    return widths;
}

/**
 * Adapt a loaded {@link RenderedCell} to a {@link MeasurableCell}, choosing the
 * text the grid actually displays (`formatted` when formatting is on, else the
 * raw value) and dropping the bold/italic flags when formatting is off.
 */
export function measurable_from_rendered(
    cell: RenderedCell | null,
    show_formatting: boolean,
): MeasurableCell | null {
    if (!cell) return null;
    const text = show_formatting ? cell.formatted : cell.raw ?? '';
    return {
        text: text ?? '',
        bold: show_formatting && cell.bold,
        italic: show_formatting && cell.italic,
        // With formatting on, a rich cell draws per-run fonts; hand the runs
        // over so the fitter measures what will actually paint.
        ...(show_formatting && cell.richText
            ? { runs: cell.richText.runs }
            : {}),
    };
}
