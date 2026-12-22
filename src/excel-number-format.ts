// What Excel in English (United States) shows of a number in a number format,
// in a column wide enough. Pure, and linear in the format.
//
// Copied from Manuscript Markdown (same owner, also GPL-3.0),
// https://github.com/jbearak/manuscript-markdown, src/excel-number-format.ts at
// 732f42f2, with this repo's naming. Left out: text sections, and digits and
// marks other than the format's own. Added: is_elapsed, no date for a section
// with an @, a + on a condition's number, times past 9999 from 1904,
// General beside a date, and a fixed denominator's half rounded on its digits. A
// fix to one likely belongs in the other.
//
// The rules are ECMA-376 Part 1 §18.8.30's (numFmt) and MS-OI29500 §2.1.712's.
// excel-number-format.test.ts checks them against SheetJS's formatter, and
// lists where that is wrong.
//
// Two rules hold for each kind of number. It's rounded on its decimal digits,
// of which Excel keeps 15, and a half away from zero, so 1.005 in 0.00 is 1.01.
// And a section is picked by the value before it's rounded, so -0.004 in
// 0.00;(0.00) is (0.00).

/** A number format's token: a literal (quoted, escaped, or a character with
 *  no meaning) with its text, a digit's place (0, # or ?), the decimal
 *  point, a comma, a percent sign, an exponent (E+), General, the place of
 *  a cell's text (@), a run of a date's letters, elapsed time ([h]), AM/PM,
 *  a blank as wide as a character (_x), or a bracket or fill (*x), which
 *  show nothing */
interface FormatToken {
    type: 'literal' | 'place' | 'point' | 'comma' | 'percent' | 'exponent' | 'general' | 'text'
        | 'date' | 'elapsed' | 'ampm' | 'blank' | 'none';
    /** As it's written */
    text: string;
    /** What it shows, of one that shows the same of any value */
    value: string;
}

type Compare = '<' | '<=' | '>' | '>=' | '=' | '<>';

export interface FormatSection {
    /** As it's written */
    code: string;
    tokens: readonly FormatToken[];
    condition?: { is: Compare; limit: number };
    /** Whether it shows a number as a date or a time, elapsed or not */
    is_date: boolean;
    /** Whether it shows an elapsed time, as [h]:mm */
    is_elapsed: boolean;
}

const literal = (text: string, value = text): FormatToken => ({ type: 'literal', text, value });
const place = (text: string): FormatToken => ({ type: 'place', text, value: '' });

/** The token of `code` at `at`, `placed` where its section has a digit's
 *  place before it, without which e- is an era's year and a dash */
function token_at(code: string, at: number, placed: boolean): FormatToken {
    const c = code[at];
    switch (c) {
        case '"': {
            const close = code.indexOf('"', at + 1);
            const end = close < 0 ? code.length : close;
            return literal(code.slice(at, end + 1), code.slice(at + 1, end));
        }
        case '\\': return literal(code.slice(at, at + 2), code[at + 1] ?? '');
        case '_': return { type: 'blank', text: code.slice(at, at + 2), value: ' ' };
        case '*': return { type: 'none', text: code.slice(at, at + 2), value: '' };
        case '[': {
            const close = code.indexOf(']', at);
            const text = code.slice(at, close < 0 ? code.length : close + 1);
            if (/^\[(?:h+|m+|s+)\]$/i.test(text)) return { type: 'elapsed', text, value: '' };
            // A currency's symbol, before its locale's number, as [$€-407]
            const symbol = text[1] === '$' ? text.slice(2).replace(/\]$/, '').replace(/-[^-]*$/, '') : '';
            return { type: 'none', text, value: symbol };
        }
        case '0': case '#': case '?': return place(c);
        case '.': return { type: 'point', text: c, value: c };
        case ',': return { type: 'comma', text: c, value: c };
        case '%': return { type: 'percent', text: c, value: c };
        case '@': return { type: 'text', text: c, value: '' };
    }
    const word = /^(?:general|am\/pm|a\/p|上午\/下午|e[+-]|b[12])/i.exec(code.slice(at, at + 7))?.[0];
    if (word && (placed || !/^e/i.test(word))) {
        // B1 and B2 say which calendar a date is of, of which this has one
        const type = /^g/i.test(word) ? 'general' : /^e/i.test(word) ? 'exponent' : /^b/i.test(word) ? 'none' : 'ampm';
        return { type, text: word, value: '' };
    }
    if (/[ymdhsebg]/i.test(c)) {
        let end = at + 1;
        while (end < code.length && code[end].toLowerCase() === c.toLowerCase()) end++;
        return { type: 'date', text: code.slice(at, end), value: '' };
    }
    return literal(c);
}

const CONDITION_RE = /^\[(<=|>=|<>|=|<|>)([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\]$/i;

const has_text = (tokens: readonly FormatToken[]) => tokens.some(({ type }) => type === 'text');

function compile_section(code: string, tokens: readonly FormatToken[]): FormatSection {
    // An e, g or b, an era's or its years', is a date's only beside another's
    // letter or with no digit's place, as the g of an unquoted kg isn't. A
    // section with an @ shows a number as General does, so it's no date's
    const has = (test: (token: FormatToken) => boolean) => tokens.some(test);
    const is_elapsed = !has_text(tokens) && has(({ type }) => type === 'elapsed');
    const is_date = is_elapsed || !has_text(tokens) && (
        has(({ type, text }) => type === 'ampm' || type === 'date' && /^[ymdhs]/i.test(text))
        || has(({ type }) => type === 'date') && !has(({ type }) => type === 'place')
    );
    let condition: FormatSection['condition'];
    for (const { type, text } of tokens) {
        const found = type === 'none' ? CONDITION_RE.exec(text) : null;
        if (found) condition ??= { is: found[1] as Compare, limit: Number(found[2]) };
    }
    if (!is_date) tokens = tokens.map(token => (token.type === 'date' ? literal(token.text) : token));
    return { code, tokens, is_date, is_elapsed, ...(condition ? { condition } : {}) };
}

/** Formats read before, as a sheet's cells share a few */
const known = new Map<string, FormatSection[]>();
/** More than the formats of nearly any workbook, so each is read once */
const MAX_KNOWN = 1000;

/** A format's sections, split at its semicolons */
export function format_sections(format: string): FormatSection[] {
    let sections = known.get(format);
    if (!sections) {
        sections = read_sections(format.trim() ? format : 'General');
        if (known.size >= MAX_KNOWN) known.clear();
        known.set(format, sections);
    }
    return sections;
}

function read_sections(code: string): FormatSection[] {
    const sections: FormatSection[] = [];
    let tokens: FormatToken[] = [];
    let start = 0, placed = false;
    for (let at = 0; at < code.length;) {
        if (code[at] === ';') {
            sections.push(compile_section(code.slice(start, at), tokens));
            tokens = [];
            start = ++at;
            placed = false;
            continue;
        }
        const token = token_at(code, at, placed);
        placed ||= token.type === 'place';
        tokens.push(token);
        at += token.text.length;
    }
    sections.push(compile_section(code.slice(start), tokens));
    return sections;
}

const GENERAL = read_sections('General')[0];

/** How many of the sections are for numbers: the last of up to four is for
 *  text where it has an @, unless it's the only one */
function number_sections(sections: readonly FormatSection[]): number {
    const { length } = sections;
    if (length > 3) return 3;
    return length > 1 && has_text(sections[length - 1].tokens) ? length - 1 : length;
}

function holds({ is, limit }: NonNullable<FormatSection['condition']>, value: number): boolean {
    switch (is) {
        case '<': return value < limit;
        case '<=': return value <= limit;
        case '>': return value > limit;
        case '>=': return value >= limit;
        case '=': return value === limit;
        case '<>': return value !== limit;
    }
}

/** The section that shows a number: the first whose condition holds, as
 *  [<5], or else the first with none; or, where none has one, the first for
 *  a positive number, the second for a negative one and the third for zero,
 *  where there are */
export function section_index(sections: readonly FormatSection[], value: number): number {
    const numbers = sections.slice(0, number_sections(sections));
    if (!numbers.some(({ condition }) => condition)) {
        if (value < 0 && numbers.length > 1) return 1;
        return value === 0 && numbers.length > 2 ? 2 : 0;
    }
    const picked = numbers.findIndex(({ condition }) => condition && holds(condition, value));
    return picked < 0 ? Math.max(0, numbers.findIndex(({ condition }) => !condition)) : picked;
}

/** A positive number's 15 significant digits, without zeros after them,
 *  '' of zero, and how many come before its point, below 0 where zeros
 *  come after the point first */
interface Decimal { digits: string; point: number }

function decimal_of(value: number): Decimal {
    if (value === 0) return { digits: '', point: 0 };
    const text = value.toExponential(14);
    const e = text.indexOf('e');
    let digits = text[0] + text.slice(2, e);
    let end = digits.length;
    while (digits.charCodeAt(end - 1) === 48) end--;
    digits = digits.slice(0, end);
    return { digits, point: Number(text.slice(e + 1)) + 1 };
}

/** A decimal's digits before its point, '' for none, and `places` after
 *  it, a half rounded up */
function rounded({ digits, point }: Decimal, places: number): { integer: string; fraction: string } {
    const keep = point + places;
    let kept = keep < 0 ? '' : digits.slice(0, keep).padEnd(Math.max(0, keep), '0');
    if (keep >= 0 && digits.charCodeAt(keep) >= 53) {
        let at = kept.length - 1;
        while (at >= 0 && kept.charCodeAt(at) === 57) at--;
        const carried = at < 0 ? '1' : kept.slice(0, at) + String.fromCharCode(kept.charCodeAt(at) + 1);
        kept = carried + '0'.repeat(kept.length - 1 - at);
    }
    // At least as many digits as there are places
    kept = kept.padStart(places, '0');
    const point_at = kept.length - places;
    return { integer: kept.slice(0, point_at).replace(/^0+/, ''), fraction: kept.slice(point_at) };
}

/** A number as `rounded` gives it. Below ten digits in all, and not near a
 *  half, whose decimal digits say which way it goes, a double's own rounding
 *  is the same, and faster */
function rounded_number(value: number, places: number): { integer: string; fraction: string } {
    const scaled = places < 10 ? value * 10 ** places : Infinity;
    const whole = Math.floor(scaled);
    if (!(scaled < 1e10 && Math.abs(scaled - whole - 0.5) > 1e-4)) return rounded(decimal_of(value), places);
    const digits = String(Math.round(scaled));
    const point = digits.length - places;
    if (point <= 0) return { integer: '', fraction: digits.padStart(places, '0') };
    return { integer: digits === '0' ? '' : digits.slice(0, point), fraction: digits.slice(point) };
}

/** A fraction's digits without the zeros they end with */
function without_zeros(fraction: string): string {
    let end = fraction.length;
    while (end > 0 && fraction.charCodeAt(end - 1) === 48) end--;
    return fraction.slice(0, end);
}

/** A number as General shows it, in up to 11 characters: up to ten digits,
 *  or eleven before the point, or, past those, or below 0.0001 where they
 *  don't hold its digits, a mantissa and an exponent */
function general(value: number): string {
    if (value < 1e10 && Number.isInteger(value)) return String(value);
    if (value >= 1e-4 && value < 1e9) {
        // Nine digits after the point, or as many as ten in all leave, as
        // rounded_number rounds them, but with no text to make but the number's
        const power = 10 ** (value < 10 ? 9 : 9 - Math.floor(Math.log10(value)));
        const scaled = value * power;
        if (Math.abs(scaled - Math.floor(scaled) - 0.5) > 1e-4) return String(Math.round(scaled) / power);
    }
    const decimal = decimal_of(value);
    const { point } = decimal;
    const text = (integer: string, fraction: string) => (integer || '0') + (fraction && '.' + fraction);
    if (point > -9 && point < 12) {
        const small = point < -3;
        const { integer, fraction } = rounded(decimal, small ? 12 : Math.min(9, Math.max(0, 10 - point)));
        const shown = without_zeros(fraction);
        if (integer.length < 12 && !(small && shown.length > 9)) return text(integer, shown);
    }
    let exponent = point - 1;
    const mantissa = () => {
        const places = Math.abs(exponent) < 100 ? 5 : 4;
        return rounded({ digits: decimal.digits, point: decimal.point - exponent }, places);
    };
    let { integer, fraction } = mantissa();
    if (integer.length > 1) {
        exponent++;
        ({ integer, fraction } = mantissa());
    }
    return text(integer, without_zeros(fraction))
        + 'E' + (exponent < 0 ? '-' : '+') + String(Math.abs(exponent)).padStart(2, '0');
}

/** A whole number's digits, of which it has 15, and zeros */
const whole_digits = (value: number) => (value < 1e15 ? String(value) : rounded(decimal_of(value), 0).integer);

/** Digits in groups of three, joined by `mark` */
function grouped(integer: string, mark: string): string {
    if (!mark || integer.length < 4) return integer;
    const head = integer.length % 3 || 3;
    const groups = [integer.slice(0, head)];
    for (let at = head; at < integer.length; at += 3) groups.push(integer.slice(at, at + 3));
    return groups.join(mark);
}

/** What a place shows with no digit of the number for it */
const EMPTY: Record<string, string> = { 0: '0', '?': ' ', '#': '' };

/** Writes a whole number to the places `at` of `out`, from the right, the
 *  first given what's left of it, in groups joined by `group` */
function write_integer(out: string[], tokens: readonly FormatToken[], at: number[], digits: string, group = ''): void {
    let left = digits.length, written = 0;
    for (let i = at.length - 1; i >= 0; i--) {
        let text = '';
        do {
            const digit = left > 0 ? digits[--left] : EMPTY[tokens[at[i]].text];
            // A group's mark is as blank as the digit before it
            const mark = group && digit && written && written % 3 === 0 ? (digit === ' ' ? ' ' : group) : '';
            text = digit + mark + text;
            if (digit) written++;
        } while (i === 0 && left > 0);
        out[at[i]] = text;
    }
}

/** Writes the digits after a point to the places `at` of `out` */
function write_fraction(out: string[], tokens: readonly FormatToken[], at: number[], digits: string): void {
    const shown = without_zeros(digits).length;
    at.forEach((k, i) => { out[k] = i < shown ? digits[i] : EMPTY[tokens[k].text]; });
}

/** Where a fraction's parts are among a section's tokens, as # ??/16 */
interface FractionPlaces { whole: number[]; numerator: number[]; slash: number; denominator: number[]; fixed?: number }

function fraction_of({ tokens, is_date }: FormatSection): FractionPlaces | undefined {
    if (is_date) return undefined;
    const slash = tokens.findIndex(token => token.type === 'literal' && token.text === '/');
    if (slash < 0) return undefined;
    const blank = (k: number) => tokens[k]?.text === ' ';
    const is_place = (k: number) => tokens[k]?.type === 'place';
    let from = slash - 1;
    while (blank(from)) from--;
    const numerator: number[] = [];
    for (; is_place(from); from--) numerator.unshift(from);
    let to = slash + 1;
    while (blank(to)) to++;
    const denominator: number[] = [];
    const digits = /^[1-9]$/.test(tokens[to]?.text ?? '');
    for (; is_place(to) || digits && /^[1-9]$/.test(tokens[to]?.text ?? ''); to++) denominator.push(to);
    if (!numerator.length || !denominator.length) return undefined;
    const whole = tokens.flatMap((_, k) => (k <= from && is_place(k) ? [k] : []));
    // One of hundreds of digits, more than Excel's formats hold, is finite too
    const fixed = digits
        ? Math.min(Number.MAX_VALUE, Number(denominator.map(k => tokens[k].text).join('').replace(/[#?]/g, '')))
        : undefined;
    return { whole, numerator, slash, denominator, fixed };
}

/** The fraction nearest a number, from 0, by its continued fraction, whose
 *  denominator is at most `most` */
function nearest_fraction(value: number, most: number): [numerator: number, denominator: number] {
    let [n0, d0, n1, d1] = [0, 1, 1, 0];
    for (let rest = value; ;) {
        const whole = Math.floor(rest);
        const n = whole * n1 + n0, d = whole * d1 + d0;
        if (d > most) return [n1, d1];
        [n0, d0, n1, d1] = [n1, d1, n, d];
        if (rest - whole < 5e-8) return [n1, d1];
        rest = 1 / (rest - whole);
    }
}

/** How many `fixed`ths a number has past its whole `units`, a half rounded up
 *  on the number's decimal digits, as 1.15 has 2 tenths past 1 */
function fixed_numerator(value: number, units: number, fixed: number): number {
    // As many eighths of 1e308 in ?/8 are past the most a number can be
    if (value >= 1e15) return Math.round(Math.min(Number.MAX_VALUE, (value - units) * fixed));
    // Multiplied exactly, so it's rounded once
    const { digits, point } = decimal_of(value);
    const unit = 10n ** BigInt(Math.max(0, digits.length - point));
    const scaled = BigInt(digits) * 10n ** BigInt(Math.max(0, point - digits.length)) * BigInt(fixed);
    const past = (2n * scaled + unit) / (2n * unit) - BigInt(units) * BigInt(fixed);
    return Math.min(Number.MAX_VALUE, Number(past));
}

function write_fraction_of(out: string[], tokens: readonly FormatToken[], places: FractionPlaces, value: number): boolean {
    const { whole, numerator, slash, denominator, fixed } = places;
    const mixed = whole.length > 0;
    let units = mixed ? Math.floor(value) : 0;
    const [n, d] = fixed
        ? [fixed_numerator(value, units, fixed), fixed]
        : nearest_fraction(value - units, 10 ** Math.min(denominator.length, 7) - 1);
    const none = mixed && (n === 0 || n === d);
    if (none && n) units++;
    if (mixed) write_integer(out, tokens, whole, units || none ? whole_digits(units) : '');
    if (none) {
        // A whole number shows blanks as wide as its fraction
        for (let k = numerator[0]; k <= denominator[denominator.length - 1]; k++) out[k] = ' ';
        return units !== 0;
    }
    out[slash] = '/';
    write_integer(out, tokens, numerator, whole_digits(n));
    const digits = String(d);
    if (fixed || tokens[denominator[0]].text === '0') {
        write_integer(out, tokens, fixed ? denominator.slice(0, 1) : denominator, digits);
    }
    // Its blanks after it
    else denominator.forEach((k, i) => { out[k] = i < digits.length ? digits[i] : tokens[k].text === '?' ? ' ' : ''; });
    if (fixed) denominator.slice(1).forEach(k => { out[k] = ''; });
    return n !== 0 || units !== 0;
}

/** Writes a number to a section's digit places; whether it shows a digit
 *  but 0, without which it has no minus */
function write_number(out: string[], section: FormatSection, value: number): boolean {
    const { tokens } = section;
    const point = tokens.findIndex(({ type }) => type === 'point');
    const exponent_at = tokens.findIndex(({ type }) => type === 'exponent');
    const integer_at: number[] = [], fraction_at: number[] = [], exponent_places: number[] = [];
    tokens.forEach(({ type }, k) => {
        if (type !== 'place') return;
        if (exponent_at >= 0 && k > exponent_at) exponent_places.push(k);
        else if (point >= 0 && k > point) fraction_at.push(k);
        else integer_at.push(k);
    });
    const last_integer = integer_at.at(-1) ?? -1, last = fraction_at.at(-1) ?? last_integer;
    // A comma past the last digit's place, or a point's, shows thousands;
    // one between two before the point groups them
    let shift = 0, groups = false;
    tokens.forEach(({ type }, k) => {
        if (type === 'percent') shift += 2;
        if (type !== 'comma') return;
        out[k] = '';
        if (k > last || k > last_integer && k < point) shift -= 3;
        else if (integer_at.length && k > integer_at[0] && k < last_integer) groups = true;
    });
    /** The number as a % or its commas scale it, by its digits, exactly */
    const scaled = () => {
        const { digits, point } = decimal_of(value);
        return { digits, point: digits ? point + shift : 0 };
    };
    let shown: ReturnType<typeof rounded>;
    if (exponent_at >= 0) {
        const decimal = scaled();
        // The exponent is a multiple of how many places there are before the
        // point, as 12.3E+3 in ##0.0E+0, and 01.2E+4 in 00.0E+0
        const count = Math.max(1, integer_at.length);
        let exponent = decimal.digits ? Math.floor((decimal.point - 1) / count) * count : 0;
        const mantissa = () => rounded({ digits: decimal.digits, point: decimal.point - exponent }, fraction_at.length);
        shown = mantissa();
        if (shown.integer.length > count) {
            exponent += count;
            shown = mantissa();
        }
        if (!decimal.digits) shown.integer = '0';
        out[exponent_at] = 'E' + (exponent < 0 ? '-' : tokens[exponent_at].text[1] === '+' ? '+' : '');
        write_integer(out, tokens, exponent_places, String(Math.abs(exponent)));
    } else shown = shift ? rounded(scaled(), fraction_at.length) : rounded_number(value, fraction_at.length);
    const { integer, fraction } = shown;
    const group = groups ? ',' : '';
    if (integer_at.length) write_integer(out, tokens, integer_at, integer, group);
    write_fraction(out, tokens, fraction_at, fraction);
    if (point >= 0) out[point] = (integer_at.length ? '' : grouped(integer, group)) + '.';
    return integer !== '' || /[1-9]/.test(fraction);
}

const MONTHS = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
/** The day past the last Excel shows, December 31, 9999, counted from 1900,
 *  and the day of 1904's first */
const PAST_LAST_DAY = 2958466, DAYS_TO_1904 = 1462;

/** A day's year, month and date, by its number from 1900, whose day 0 is
 *  January 0, and day 60 February 29, which 1900 hadn't */
function date_of(day: number): [year: number, month: number, date: number] {
    if (day === 0) return [1900, 1, 0];
    if (day === 60) return [1900, 2, 29];
    const date = new Date(Date.UTC(1899, 11, day < 60 ? 31 : 30) + day * 86400000);
    return [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()];
}

/** Writes a date and time to a section's tokens; false of one Excel shows
 *  none of, before 1900, or past 9999 */
function write_date(out: string[], { tokens }: FormatSection, value: number, date1904: boolean): boolean {
    if (!(value >= 0)) return false;
    // The digits after a second's point, to which the time is rounded, up to
    // the next day; and what each m is of, a minute after an hour, or before a
    // second
    let places = 0, timed = false, twelve = false;
    const seconds: number[] = [];
    const minute_at = new Set<number>();
    let previous = '', month_at = -1;
    tokens.forEach(({ type, text }, k) => {
        if (type === 'ampm') timed = twelve = true;
        if (type !== 'date' && type !== 'elapsed') return;
        const letter = text[type === 'elapsed' ? 1 : 0].toLowerCase();
        if (letter === 'm' && type === 'date') {
            if (previous === 'h') minute_at.add(k);
            else month_at = k;
        } else if (letter === 's') {
            if (previous === 'm' && month_at >= 0) minute_at.add(month_at);
            if (tokens[k + 1]?.type === 'point' && tokens[k + 2]?.text === '0') {
                seconds.push(k + 1);
                let end = k + 2;
                while (tokens[end]?.text === '0') end++;
                places = Math.max(places, end - k - 2);
            }
        }
        if (letter !== 'm' || type === 'elapsed') month_at = -1;
        previous = letter;
        timed ||= letter === 'h' || letter === 's' || type === 'elapsed';
    });
    // Excel shows no more than thousandths
    const unit = 10 ** Math.min(places, 3);
    const per_day = 86400 * unit;
    // A date alone is its day, within a ten-thousandth of a second
    let day = Math.floor(timed ? value : value + 1e-9);
    let time = timed ? Math.floor(Number(((value - day) * per_day).toPrecision(12)) + 0.5) : 0;
    if (time >= per_day) {
        time -= per_day;
        day++;
    }
    const elapsed = day * 86400 + Math.floor(time / unit);
    if (day >= PAST_LAST_DAY) return false;
    // A time is the same from either year; only a year, month or day passes 9999
    if (date1904) day += DAYS_TO_1904;
    const shows_day = () => tokens.some(({ type, text }, k) =>
        type === 'date' && !/^[hs]/i.test(text) && !minute_at.has(k));
    if (day >= PAST_LAST_DAY && shows_day()) return false;
    const [year, month, date] = date_of(day);
    const second = Math.floor(time / unit), hour = Math.floor(second / 3600);
    const two = (n: number, text: string) => String(n).padStart(Math.min(text.length, 2), '0');
    const named = (name: string, length: number) =>
        (length === 3 ? name.slice(0, 3) : length === 5 ? name[0] : name);
    tokens.forEach(({ type, text }, k) => {
        if (type === 'ampm') {
            const half = text.split('/')[hour < 12 ? 0 : 1];
            out[k] = half.length > 1 ? half.toUpperCase() : half;
        } else if (type === 'elapsed') {
            const letter = text[1].toLowerCase();
            const unit_seconds = letter === 'h' ? 3600 : letter === 'm' ? 60 : 1;
            out[k] = String(Math.floor(elapsed / unit_seconds)).padStart(text.length - 2, '0');
        } else if (type === 'date') {
            switch (text[0].toLowerCase()) {
                case 'y': out[k] = text.length > 2 ? String(year) : String(year % 100).padStart(2, '0'); break;
                // The year too, where a locale has no era, and Thailand's
                case 'e': out[k] = String(year); break;
                case 'b':
                    out[k] = text.length > 2 ? String(year + 543) : String((year + 543) % 100).padStart(2, '0');
                    break;
                case 'm':
                    if (minute_at.has(k)) out[k] = two(Math.floor(second / 60) % 60, text);
                    else out[k] = text.length < 3 ? two(month, text) : named(MONTHS[month - 1], text.length);
                    break;
                case 'd':
                    out[k] = text.length < 3 ? two(date, text) : named(DAYS[(day + 6) % 7], Math.min(text.length, 4));
                    break;
                case 'h': out[k] = two(twelve ? hour % 12 || 12 : hour, text); break;
                case 's': out[k] = two(second % 60, text); break;
            }
        } else if (type === 'place') out[k] ||= text === '0' ? '0' : '';
    });
    for (const k of seconds) {
        const digits = String(time % unit).padStart(Math.min(places, 3), '0');
        for (let i = 0; tokens[k + 1 + i]?.text === '0'; i++) out[k + 1 + i] = digits[i] ?? '0';
    }
    return true;
}

/** A number as a fraction's format scales it: 100 times for a %, and a
 *  thousandth for a comma past its last place, which isn't shown */
function scaled_fraction(out: string[], tokens: readonly FormatToken[], { denominator }: FractionPlaces, value: number): number {
    let shift = 0;
    tokens.forEach(({ type }, k) => {
        if (type === 'percent') shift += 2;
        if (type !== 'comma' || k < denominator[denominator.length - 1]) return;
        shift -= 3;
        out[k] = '';
    });
    if (!shift) return value;
    const { digits, point } = decimal_of(value);
    // No more than the most a number can be, as 1e307 of a % would
    return Math.min(Number.MAX_VALUE, Number('0.' + (digits || '0') + 'e' + (point + shift)));
}

/** Whether a second section, where conditions pick them, is for negative
 *  numbers alone: by its own, as in [>0]"▲"0;[<0]"▼"0;0, or by the
 *  first's, as in [>=0]0;0 */
function for_negatives([first, second]: readonly FormatSection[]): boolean {
    if (second.condition) {
        const { is, limit } = second.condition;
        return is === '<' ? limit <= 0 : (is === '<=' || is === '=') && limit < 0;
    }
    return !!first.condition && /^>=?$/.test(first.condition.is) && first.condition.limit <= 0;
}

/** Whether a negative number shows in the section without its minus, which
 *  the section writes as it wants, as (2.50): the second, for negative
 *  ones, or, where conditions pick them, one with a - or ( of its own
 *  before the number. In any other its minus shows, as Apache POI's tests
 *  and numfmt have Excel show -5 in [>=1000]#,##0;0.0, where SheetJS and
 *  LibreOffice show 5.0, another number */
function writes_own_minus(sections: readonly FormatSection[], index: number): boolean {
    if (!sections.some(({ condition }) => condition)) return index === 1;
    if (index === 1 && for_negatives(sections)) return true;
    for (const { type, value } of sections[index].tokens) {
        if (type === 'place' || type === 'general') return false;
        if (type === 'literal' && /[-(]/.test(value)) return sections.length > 1;
    }
    return false;
}

/**
 * A number as the format's sections show it. A date past those Excel shows is
 * ''. A number that isn't finite, which only a damaged file holds, is as
 * JavaScript writes it.
 */
export function format_number(sections: readonly FormatSection[], value: number, date1904 = false): string {
    if (!Number.isFinite(value)) return String(value);
    // As most numbers are, with nothing made but its text
    if (sections.length === 1 && sections[0].tokens.length === 1 && sections[0].tokens[0].type === 'general') {
        return value < 0 ? '-' + general(-value) : general(value);
    }
    const index = section_index(sections, value);
    let section = sections[index];
    // A format for text alone, as "n="@, shows a number as General does
    if (has_text(section.tokens)) section = GENERAL;
    const fraction = fraction_of(section);
    const { tokens } = section;
    const out = tokens.map(token => token.value);
    if (section.is_date) {
        if (!write_date(out, section, value, date1904)) return '';
        tokens.forEach(({ type }, k) => { if (type === 'general') out[k] = general(value); });
        return out.join('');
    }
    const size = Math.abs(value);
    const minus = value < 0 && !writes_own_minus(sections, index);
    let shows = false;
    if (fraction) shows = write_fraction_of(out, tokens, fraction, scaled_fraction(out, tokens, fraction, size));
    else if (tokens.some(({ type }) => type === 'place')) shows = write_number(out, section, size);
    tokens.forEach(({ type }, k) => { if (type === 'general') out[k] = (minus ? '-' : '') + general(size); });
    return (minus && shows ? '-' : '') + out.join('');
}
