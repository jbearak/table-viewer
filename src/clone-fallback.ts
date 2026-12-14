/**
 * A paste of the app's own copy that no longer clones the copied cell: the
 * file changed since the copy was taken, or the paste was too large to keep
 * as clones. It is then the text the clipboard held, pasted as text from
 * another program is (Markdown read as runs, a leading `=` as a formula), in
 * the cell's own style; the copy of a string cell stays that string. The grid shows, Save writes, and history records the
 * same entry.
 */
import { committed_value_runs, literal_cell_edit, parse_cell_edit } from './cell-edit-model';
import { assert_safe_xlsx_formula_text } from './spreadsheet-safety';
import { xlsx_edit_writes_formula } from './xlsx-cell-value';
import { formula_delimiters_balanced } from './xlsx-formula';
import type { CsvDirtyEntry } from './types';

/**
 * Whether clipboard text that reads as a formula is kept as the text it is:
 * one no formula can be (`=(`), which Save could not write as one. Pasted
 * from another program it would be refused; from the app's own copy of a
 * string it is that string.
 */
export function clone_clipboard_text_literal(text: string): boolean {
    if (!xlsx_edit_writes_formula(text, undefined)) return false;
    try {
        assert_safe_xlsx_formula_text(text);
    } catch {
        return true;
    }
    return !formula_delimiters_balanced(text.slice(1));
}

/** The text a paste from another program would read for this pasted clone. */
export function clone_clipboard_text(entry: Pick<CsvDirtyEntry, 'value' | 'clonedFrom'>): string | undefined {
    const clip = entry.clonedFrom?.clip;
    return clip === null ? undefined : clip ?? entry.value;
}

/**
 * The entry a pasted clone stands for where it no longer clones: its clipboard
 * text pasted from another program, or, once written over, its own value. In
 * the cell's own style either way.
 */
export function clone_fallback_entry(entry: CsvDirtyEntry): CsvDirtyEntry {
    const { clonedFrom: _cloned, valueKind, valueRuns, ...rest } = entry;
    const text = clone_clipboard_text(entry);
    if (text === undefined) {
        return {
            ...rest,
            ...(valueKind === undefined ? {} : { valueKind }),
            ...(valueRuns === undefined ? {} : { valueRuns }),
        };
    }
    // The app's own copy of a string is that string; other text reads as a
    // paste from another program does.
    const string = entry.clonedFrom!.string === true;
    const parsed = string || clone_clipboard_text_literal(text)
        ? literal_cell_edit(text, 'markdown')
        : parse_cell_edit(text, 'markdown');
    // A formula's anchors and references were the pasted formula's.
    const { formulaAnchors: _anchors, formulaReferenceBases: _bases, ...plain } = rest;
    // Plain text over a cell styled by its font alone keeps that font, as a
    // paste does (one run, the whole text: the cell's font restated); over
    // rich text it replaces the runs' styles.
    const base_runs = entry.baseRuns?.runs;
    const font_only = base_runs !== undefined && base_runs.length === 1 && base_runs[0].text === entry.base;
    const runs = font_only && parsed.rich === undefined && !xlsx_edit_writes_formula(parsed.text, undefined)
        ? undefined
        : committed_value_runs(parsed, { text: entry.base, ...(entry.baseRuns === undefined ? {} : { rich: entry.baseRuns }) });
    return {
        ...plain,
        value: parsed.text,
        ...(runs === undefined ? {} : { valueRuns: runs }),
        ...(string && parsed.text !== '' ? { valueKind: 't' as const } : {}),
    };
}
