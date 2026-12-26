/** Every i of Turkish and Azeri, with the dot above that some are written with. */
const TURKIC_I = /[Iİıi]\u0307?/g;
/** An i with an accent, and a dot above that Lithuanian keeps under one. */
const ACCENTED_I = /[ìíĩ]/g;
const DOT_ABOVE = /([ijį])\u0307+/g;

/**
 * How Find folds text in a window of `locale`, on the window's side and the
 * host's, whose own locale can differ.
 *
 * Only Lithuanian, Turkish and Azeri lower-case any text unlike the rest
 * (Unicode SpecialCasing), and V8's `toLocaleLowerCase()` applies their rules
 * only to text it holds in two bytes a character, which depends on where the
 * text was cut from. In a Turkish window `ISPARTA` is then `ısparta` or
 * `isparta`, and in a Lithuanian one `Í` is `í` or an i with a dot and an
 * accent. Here the two are one, so whatever finds either finds the text.
 */
export function text_fold(locale: string): (text: string) => string {
    const { language } = new Intl.Locale(locale);
    if (language === 'tr' || language === 'az') return (text) => text.replace(TURKIC_I, 'i').toLowerCase();
    if (language !== 'lt') return (text) => text.toLowerCase();
    return (text) => text.toLowerCase()
        .replace(ACCENTED_I, (character) => character.normalize('NFD'))
        .replace(DOT_ABOVE, '$1');
}
