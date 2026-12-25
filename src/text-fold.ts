/** Text outside Latin-1, which V8 cannot hold in one byte a character. */
const BEYOND_LATIN_1 = /[^\u0000-\u00ff]/;

/**
 * How Find folds text in a window of `locale`, on the window's side and the
 * host's, whose own locale can differ.
 *
 * It is what `toLocaleLowerCase()` does there. Only Lithuanian, Turkish and
 * Azeri lower-case any text unlike the rest (Unicode SpecialCasing), and V8
 * applies their rules only to text it holds in two bytes a character: in a
 * Turkish window `istanbul` finds `ISTANBUL`. How V8 holds a text depends on
 * where it was cut from, so the rule here goes by the characters.
 */
export function text_fold(locale: string): (text: string) => string {
    const { language } = new Intl.Locale(locale);
    return language === 'lt' || language === 'tr' || language === 'az'
        ? (text) => BEYOND_LATIN_1.test(text) ? text.toLocaleLowerCase(locale) : text.toLowerCase()
        : (text) => text.toLowerCase();
}
