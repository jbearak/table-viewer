import { header_name_key } from './sheet-name-key';

/** Display spelling stored in a Header Row cell and used in rewritten formulas. */
export function committed_column_name(value: string): string {
    return value.trim().replace(/\s+/gu, ' ');
}

/** Case-insensitive spelling used to reject blank and duplicate column names. */
export function normalized_column_name(value: string): string {
    return committed_column_name(value).normalize('NFKC').toLocaleLowerCase();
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
