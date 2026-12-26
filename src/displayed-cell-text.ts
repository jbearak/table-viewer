import type { RenderedCell } from './data-source/interface';
import { UNKNOWN_XLSX_FORMULA_RESULT } from './xlsx-formula';

/**
 * The text a cell shows with no unsaved work over it. The grid paints it and
 * the host's Find reads it (see find-cells.ts), so the two cannot disagree
 * about what a cell says.
 */
export function persisted_displayed_text(
    c: RenderedCell | null | undefined,
    show_formatting: boolean,
): string {
    if (c?.formulaResultPending) return UNKNOWN_XLSX_FORMULA_RESULT;
    return show_formatting ? c?.formatted ?? '' : c?.raw ?? '';
}
