import { header_name_key, sheet_name_key } from './sheet-name-key';

/** Display spelling stored in a Header Row cell and used in rewritten formulas. */
export function committed_column_name(value: string): string {
    return value.trim().replace(/\s+/gu, ' ');
}

/**
 * Case-insensitive spelling used to reject blank and duplicate column names.
 * Built on {@link header_name_key}, so any two names the formula engine
 * matches as one are duplicates here too; NFKC then also folds fullwidth and
 * other compatibility forms. Whole-string, locale lowercasing kept `ΟΣ` (final
 * sigma) apart from `οσ`, which a structured reference treats as one name.
 */
export function normalized_column_name(value: string): string {
    return sheet_name_key(header_name_key(committed_column_name(value)).normalize('NFKC'));
}

/**
 * Whether committing `new_name` over `old_name` in a Header Row rewrites the
 * structured references (`[@Old]`) that name it. Names compare by
 * {@link header_name_key}, the key the formula engine matches them by, so the
 * webview and the host agree with calculation: not when the new name is
 * blank or the same name respelled, nor when more than one column holds the
 * old name.
 */
export function renames_structured_references(
    column_names: readonly string[],
    old_name: string,
    new_name: string,
): boolean {
    if (new_name === '') return false;
    const old_key = header_name_key(old_name);
    if (header_name_key(new_name) === old_key) return false;
    let holders = 0;
    for (const name of column_names) if (header_name_key(name) === old_key) holders++;
    return holders === 1;
}

/**
 * Why a column may not take a name another column held before an unsaved
 * rename. Save rewrites structured references (`[@Cost]`) in the formulas it
 * writes from each renamed column's saved name to its new one, so a formula
 * typed after the renames that names the reused spelling would be sent to the
 * column that gave it up.
 */
export function vacated_column_name_message(name: string): string {
    return `Another column on this sheet was named ${name} until an unsaved rename. Save first, or choose another name.`;
}

/** Save's refusal of a new formula that names such a reused column name. */
export function reused_column_name_formula_message(name: string): string {
    return `A new formula names the column ${name}, but one column gave up that name and another took it in these unsaved renames, so it could mean either. Save the renames first, then enter the formula.`;
}

/**
 * The saved names that unsaved renames have given up: for each column whose
 * name differs from its saved one, the saved name, unless `except` is that
 * column (a column may take its own name back).
 */
export function vacated_column_names(
    saved_names: readonly string[],
    current_names: readonly (string | undefined)[],
    except?: number,
): string[] {
    const vacated: string[] = [];
    saved_names.forEach((saved, column) => {
        if (column === except) return;
        const current = current_names[column];
        if (current === undefined) return;
        const saved_key = normalized_column_name(saved);
        if (saved_key === '' || saved_key === normalized_column_name(current)) return;
        vacated.push(saved);
    });
    return vacated;
}
