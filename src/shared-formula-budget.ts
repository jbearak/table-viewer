/**
 * A bound on the formula text that shared-formula followers expand to.
 *
 * A follower (`<f t="shared" si="0"/>`) carries no text of its own: reader and
 * writer each translate its master's text to the follower's position. That makes
 * the cost master length × followers, from a few dozen bytes of XML per
 * follower — an 8 KB master with 50k followers, in a 257 KB file, took 35 s and
 * +419 MB to read and 22.8 s to save. Every follower sits at a distinct offset,
 * so caching translations per offset saves nothing; the product is charged up
 * front instead, before any follower is translated.
 */

import { MAX_WORKBOOK_FORMULAS, type WorkbookBudget } from './spreadsheet-safety';

/**
 * 32 Mi characters: the most formulas a workbook may hold
 * ({@link MAX_WORKBOOK_FORMULAS}) at an average of over 330 characters each.
 * Real shared formulas are a few dozen to a few hundred characters, so a real
 * workbook stays below it, while the case above (8 KB × 50k = 400 Mi) is
 * refused before any work. Reference-dense text (`$B$1+$B$1+…`) costs the
 * reader about 0.1 µs a character, so the limit itself reads in a few seconds.
 */
export const MAX_SHARED_FORMULA_EXPANSION_CHARACTERS = 32 * 1024 * 1024;

const spent = new WeakMap<WorkbookBudget, number>();

/** Charge `characters` of follower expansion against the workbook's budget. */
export function charge_shared_formula_expansion(
    budget: WorkbookBudget,
    characters: number,
): void {
    const total = (spent.get(budget) ?? 0) + characters;
    if (!Number.isFinite(total) || total > MAX_SHARED_FORMULA_EXPANSION_CHARACTERS) {
        throw new Error(
            'Workbook has shared formulas that expand to too much formula text to '
            + `calculate safely (max ${MAX_SHARED_FORMULA_EXPANSION_CHARACTERS.toLocaleString()} `
            + `characters across ${MAX_WORKBOOK_FORMULAS.toLocaleString()} formulas)`,
        );
    }
    spent.set(budget, total);
}

/**
 * Generated text is never stored in the shared follower. A one-digit row
 * can become seven digits, a column at most three letters and an invalid
 * coordinate #REF!. Thus seven times the precharged master length bounds
 * the translation, even when it exceeds the limit for a stored formula.
 */
export function assert_safe_shared_translation(formula: string, master: string): void {
    if (formula.length - 1 > 7 * master.length) {
        throw new Error('Shared formula translation exceeds its expansion bound');
    }
}

export interface SharedFormulaShape {
    readonly type: string | null;
    readonly reference: string | null;
    readonly sharedIndex: string | null;
    readonly text: string;
}

/**
 * Σ master length over followers, with the masters chosen as the translation
 * loops choose them: a shared `<f>` with a `ref`, an `si` and text, the last
 * such per `si` winning.
 */
export function shared_formula_expansion(formulas: readonly SharedFormulaShape[]): number {
    const master_length = new Map<string, number>();
    for (const formula of formulas) {
        if (
            formula.type === 'shared'
            && formula.reference !== null
            && formula.sharedIndex !== null
            && formula.text !== ''
        ) master_length.set(formula.sharedIndex, formula.text.length);
    }
    let total = 0;
    for (const formula of formulas) {
        if (formula.type !== 'shared' || formula.reference !== null || formula.sharedIndex === null) continue;
        total += master_length.get(formula.sharedIndex) ?? 0;
    }
    return total;
}
