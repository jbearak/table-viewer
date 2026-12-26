/**
 * A quick test over a delimited file's own text, for Find: which rows cannot
 * hold a cell containing the text, without parsing them into cells.
 *
 * It may only ever rule out rows that truly cannot match, so it compares both
 * sides in a looser form than the match itself does. A cell's text is a slice
 * of its record with some `"` left out, and it is folded on its own while the
 * block is folded whole. Lower-casing depends on the neighbouring characters
 * or the locale in few places (Unicode SpecialCasing): a final Greek sigma,
 * Turkish dotted and dotless i, and the dot above that Turkish removes and
 * Lithuanian adds, there also to an i with an accent. The loose form drops
 * every `"` and dot above, and writes both sigmas, both i's, and in Lithuanian
 * an accented i, one way. That treats each character by itself, whatever the
 * locale, so a cell's loose text is always a slice of its block's.
 */

import { text_fold } from '../text-fold';

/** Rows whose text was tested together. */
export interface TextBlock {
    readonly first: number;
    readonly last: number;
    /** False only when no cell of the rows can contain the text. */
    readonly may_match: boolean;
}

/** The blocks of one sheet, each tested the first time a row of it is asked for. */
export interface TextScreen {
    block_at(row: number): TextBlock;
}

const LOOSENED: Readonly<Record<string, string>> = {
    '"': '', '\u0307': '', '\u03c2': '\u03c3', '\u0131': 'i',
    '\u00ec': 'i\u0300', '\u00ed': 'i\u0301', '\u0129': 'i\u0303',
};

/**
 * Whether a cell parsed from some whole records could contain `query`, folded
 * for `locale`. A separator or line end is part of a cell only inside quotes,
 * so records without any `"` have no cell holding one.
 */
export function text_screen_test(
    query: string,
    locale: string,
    delimiter: string,
): (text: string) => boolean {
    // Accented i's are ordinary letters in text of most languages.
    const loosened = new Intl.Locale(locale).language === 'lt'
        ? /["\u0307\u03c2\u0131\u00ec\u00ed\u0129]/
        : /["\u0307\u03c2\u0131]/;
    const every_loosened = new RegExp(loosened, 'g');
    const loosen = (folded: string): string => (
        loosened.test(folded) ? folded.replace(every_loosened, (character) => LOOSENED[character]) : folded
    );
    const needle = loosen(text_fold(locale)(query));
    const needs_quotes = [delimiter, '\n', '\r', '"'].some((character) => query.includes(character));
    return (text) => (!needs_quotes || text.includes('"')) && loosen(text.toLowerCase()).includes(needle);
}
