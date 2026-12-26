/** Text outside Latin-1, which V8 cannot hold in one byte a character. */
const BEYOND_LATIN_1 = /[^\u0000-\u00ff]/;

/** Every i of Turkish and Azeri, with the dot above that some are written with. */
const TURKIC_I = /[Iİıi]\u0307?/g;

/**
 * How Find folds text in a window of `locale`, on the window's side and the
 * host's, whose own locale can differ.
 *
 * Only Lithuanian, Turkish and Azeri lower-case any text unlike the rest
 * (Unicode SpecialCasing), and V8's `toLocaleLowerCase()` applies their rules
 * only to text it holds in two bytes a character, which depends on where the
 * text was cut from. In a Turkish window `ISPARTA` is then `ısparta` or
 * `isparta`. Here its every i is the same letter, so either query finds it;
 * in Lithuanian the rule goes by the characters.
 */
export function text_fold(locale: string): (text: string) => string {
    const { language } = new Intl.Locale(locale);
    if (language === 'tr' || language === 'az') return (text) => text.replace(TURKIC_I, 'i').toLowerCase();
    return language === 'lt'
        ? (text) => BEYOND_LATIN_1.test(text) ? text.toLocaleLowerCase(locale) : text.toLowerCase()
        : (text) => text.toLowerCase();
}
