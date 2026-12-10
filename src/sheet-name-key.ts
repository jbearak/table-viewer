/**
 * Comparison key for worksheet and defined names. Excel matches these
 * case-insensitively, so two names are the same exactly when their keys are
 * equal. The key lowercases each code point on its own: no context-dependent
 * final sigma, no normalization, and no collation. Fullwidth letters,
 * zero-width and soft-hyphen characters, ligatures such as `ﬀ`, and `ß`
 * therefore stay significant, while `ΟΣ`/`οσ` and `ǅ`/`ǆ` share a key. A
 * locale collation would equate names Excel keeps apart and rebase a formula
 * onto the wrong sheet.
 */
export function sheet_name_key(name: string): string { let out = ''; for (const ch of name) out += ch.toLowerCase(); return out; }
