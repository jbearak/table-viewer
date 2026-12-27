// Reads what R's serialize() writes: the contents of .rds files, and of .rda
// files after their first line. The layout follows R's src/main/serialize.c.
//
// What a table can show comes back: the vectors of data frames and matrices,
// two lists deep at most, and their attributes. The rest is read past without
// being kept, since a small file can hold a great many objects.
import { Buffer, isAscii, isUtf8 } from 'node:buffer';
import { cancellation_checkpoint } from '../work-slices';

export type RAttributes = ReadonlyMap<string, RValue>;

interface Attributed {
    readonly attributes?: RAttributes;
}

export type RValue = Attributed & (
    | { readonly type: 'null' }
    | { readonly type: 'symbol'; readonly name: string }
    | { readonly type: 'logical'; readonly values: Int32Array }
    | { readonly type: 'integer'; readonly values: Int32Array }
    | { readonly type: 'double'; readonly values: Float64Array }
    /** Real and imaginary parts in turn. */
    | { readonly type: 'complex'; readonly values: Float64Array }
    | { readonly type: 'character'; readonly values: readonly (string | null)[] }
    | { readonly type: 'raw'; readonly values: Uint8Array }
    /** `values` is empty when no table could come of them, and `length` counts them all the same. */
    | { readonly type: 'list'; readonly length: number; readonly values: readonly RValue[] }
    | { readonly type: 'pairlist'; readonly tags: readonly (string | undefined)[]; readonly values: readonly RValue[] }
    /** `1:n` and the like, which R stores as three numbers however long it is. */
    | {
        readonly type: 'sequence';
        readonly of: 'integer' | 'double';
        readonly length: number;
        readonly start: number;
        readonly step: number;
    }
    /** `as.character(1:n)` and the like, which R leaves as numbers to be written out. */
    | {
        readonly type: 'number_text';
        readonly numbers: RNumbers;
        /** R's options of those names when the text was made. */
        readonly scipen: number;
        readonly decimal_mark: string;
    }
    /** `what` names it, as in "a function". */
    | { readonly type: 'other'; readonly what: string }
);

export type RNumbers = Extract<RValue, { type: 'integer' | 'double' | 'sequence' }>;

/** R's `NA` in a logical or integer vector. */
export const NA_INTEGER = -0x80000000;

/** Items inside items: far past anything R itself can make sense of. */
const MAX_DEPTH = 100_000;
/** Items this far inside one another go on from an empty stack. */
const DEPTH_PER_STACK = 200;
const VALUES_PER_CHECKPOINT = 1 << 20;
/** For values that each take work of their own: strings, objects, and numbers written as text. */
const ITEMS_PER_CHECKPOINT = 1 << 13;
/** Items of one list that are kept: far more than the columns or the tables that can be shown. */
const MAX_LIST_ITEMS = 100_000;
/** Each object kept costs hundreds of bytes, however few the file holds for it. Past this, no more are. */
const MAX_KEPT_OBJECTS = 2_000_000;
/**
 * The most strings kept of cells, which is also the most cells shown, and the
 * most of attributes. Past either, no more are: see `is_too_much_text`.
 */
const MAX_KEPT_STRINGS = 50_000_000;
/** A class or the names of columns, which are kept whatever the rest of the file holds. */
const FEW_STRINGS = 10_000;
/** Distinct strings kept to be shared by the cells that repeat them. */
const MAX_SHARED_STRINGS = 100_000;

const LEVELS_SHIFT = 12;
const HAS_ATTRIBUTES = 1 << 9;
const HAS_TAG = 1 << 10;
const LATIN1 = 1 << 2;
const UTF8 = 1 << 3;
const S4_OBJECT = 1 << 4;
const ASCII = 1 << 6;

/**
 * What a value could be shown as, which decides what of it is kept: an object
 * of the file, an item of a list that is one, a column (of a data frame), an
 * attribute, or a part of an attribute that is a list. `named` and `links` are
 * the linked lists of an .rda file's objects and of attributes; `info` names
 * a class of ALTREP and `wrapped` is a list whose attributes are on its
 * wrapper; `skip` is nothing that is kept.
 */
type Role = 'named' | 'object' | 'item' | 'column' | 'links' | 'attribute' | 'part' | 'info' | 'wrapped' | 'skip';
const ROLE_INSIDE: Readonly<Record<Role, Role>> = {
    named: 'object', object: 'item', item: 'column', column: 'skip',
    links: 'attribute', attribute: 'part', part: 'skip', skip: 'skip',
    info: 'attribute', wrapped: 'item',
};
/** The attributes a table's cells, names or header details come from. */
const KEPT_ATTRIBUTES: ReadonlySet<string | undefined> = new Set([
    'class', 'dim', 'dimnames', 'label', 'labels', 'levels', 'names', 'OutDec', 'row.names', 'tzone', 'units',
]);

/** Encodings `TextDecoder` knows by another name than R's. */
const ENCODING_NAMES: ReadonlyMap<string, string> = new Map([
    ['ISO-8859-1', 'windows-1252'],
    ['CP932', 'shift_jis'],
    ['CP936', 'gbk'],
    ['CP949', 'euc-kr'],
    ['CP950', 'big5'],
]);

const NULL: RValue = { type: 'null' };
const other = (what: string): RValue => ({ type: 'other', what });
const FUNCTION = other('a function');
const ENVIRONMENT = other('an environment');
const EXPRESSION = other('an expression');
const OBJECT = other('an object');
const TOO_MUCH_TEXT_NAME = 'more text than can be shown';
const TOO_MUCH_TEXT = other(TOO_MUCH_TEXT_NAME);

/** Whether a value stands for strings that were not kept, so that what it says is unknown. */
export function is_too_much_text(value: RValue | undefined): boolean {
    return value?.type === 'other' && value.what === TOO_MUCH_TEXT_NAME;
}

const never = () => false;

function ends_early(): Error {
    return new Error('the file is damaged or incomplete');
}

/**
 * `write(digits)`, a number written with that many digits after the point, but
 * with a last digit rounded from exactly a half made even, as C rounds and
 * JavaScript, which rounds up, does not.
 */
function half_to_even(write: (digits: number) => string, digits: number): string {
    const [rounded, exponent = ''] = write(digits).split('e');
    if (Number(rounded.at(-1)) % 2 === 0) return write(digits);
    // A double as near to a half as this many digits is one.
    const more = write(Math.min(100, digits + 30)).split('e')[0];
    const point = more.indexOf('.');
    if (!/^50*$/u.test(more.slice(point + 1 + digits))) return write(digits);
    return more.slice(0, digits === 0 ? point : point + 1 + digits) + (exponent === '' ? '' : `e${exponent}`);
}

/** R's `as.character()` of a number: up to 15 significant digits, and an exponent when that is shorter. */
export function r_number_text(value: number, scipen = 0): string {
    if (Number.isNaN(value)) return 'NaN';
    if (!Number.isFinite(value)) return value > 0 ? 'Inf' : '-Inf';
    const [digits, exponent_text] = half_to_even((count) => value.toExponential(count), 14).split('e');
    const mantissa = digits.replace(/\.?0+$/u, '');
    const exponent = Number(exponent_text);
    const size = String(Math.abs(exponent)).padStart(2, '0');
    const scientific = `${mantissa}e${exponent < 0 ? '-' : '+'}${size}`;
    const significant = mantissa.replace(/[-.]/gu, '');
    const decimals = Math.max(0, significant.length - 1 - exponent);
    // toFixed() writes an exponent from 1e21, and at most 100 decimals, of which a number needing more has only zeros first.
    const fixed = Math.abs(value) >= 1e21 ? String(BigInt(value))
        : decimals > 100 ? `${value < 0 ? '-' : ''}0.${significant.padStart(decimals, '0')}`
            : half_to_even((count) => value.toFixed(count), decimals);
    return fixed.length <= scientific.length + scipen ? fixed : scientific;
}

class Unserializer {
    private at: number;
    private readonly ascii: boolean;
    private encoding: TextDecoder | undefined;
    private readonly latin1 = new TextDecoder('windows-1252');
    private readonly references: RValue[] = [];
    private readonly shared = new Map<string, string>();
    private kept_objects = 0;
    private kept_strings = 0;
    private kept_attribute_strings = 0;
    /** The last long vector of strings kept for an attribute, by length: split() repeats a factor's levels in every part. */
    private readonly long_attributes = new Map<number, readonly (string | null)[]>();
    /** The file's encoding, when it is unknown and some of its text needed it. */
    unknown_encoding: string | undefined;
    private unknown_name: string | undefined;

    constructor(private readonly bytes: Buffer, start: number) {
        const format = bytes.toString('latin1', start, start + 2);
        if (format !== 'X\n' && format !== 'A\n') {
            throw new Error(format === 'B\n'
                ? 'it was written by serialize(xdr = FALSE), which Table Viewer does not read'
                : 'it is not a file saveRDS() or save() wrote');
        }
        this.ascii = format === 'A\n';
        this.at = start + 2;
    }

    async read(named: boolean): Promise<RValue> {
        const version = this.integer();
        this.integer();
        this.integer();
        if (version !== 2 && version !== 3) {
            throw new Error(`it is written in version ${version} of R's format, which Table Viewer does not read`);
        }
        if (version === 3) {
            const name = this.characters(this.integer()).toString('latin1');
            if (name !== 'UTF-8') {
                try {
                    this.encoding = new TextDecoder(ENCODING_NAMES.get(name) ?? name.replace(/^ISO8859-/u, 'ISO-8859-'));
                } catch {
                    // Decided string by string, as for version 2, which names no encoding.
                    this.unknown_name = name;
                }
            }
        }
        return this.item(0, named ? 'named' : 'object');
    }

    // ------------------------------------------------------------- numbers

    private need(count: number): void {
        if (!(count >= 0) || this.at + count > this.bytes.length) throw ends_early();
    }

    private word(): string {
        const { bytes } = this;
        while (bytes[this.at] <= 0x20) this.at++;
        const start = this.at;
        while (bytes[this.at] > 0x20) this.at++;
        if (this.at === start) throw ends_early();
        return bytes.toString('latin1', start, this.at);
    }

    private integer(): number {
        if (this.ascii) {
            const word = this.word();
            const value = word === 'NA' ? NA_INTEGER : Number(word);
            if (!Number.isInteger(value)) throw ends_early();
            return value;
        }
        this.need(4);
        const value = this.bytes.readInt32BE(this.at);
        this.at += 4;
        return value;
    }

    private double_word(into: Float64Array, index: number): void {
        const word = this.word();
        if (word === 'NA') {
            new DataView(into.buffer, into.byteOffset).setBigUint64(index * 8, NA_DOUBLE_BITS, true);
            return;
        }
        // saveRDS(ascii = NA) writes 1.5 as 0x1.8p+0.
        const hex = /^(-?)0x([0-9a-f]+)(?:\.([0-9a-f]+))?p([+-]\d+)$/iu.exec(word);
        let value: number;
        if (hex !== null) {
            const fraction = hex[3] ?? '';
            value = parseInt(hex[2] + fraction, 16) * 2 ** (-4 * fraction.length) * 2 ** Number(hex[4]);
            if (hex[1] === '-') value = -value;
        } else {
            value = word === 'NaN' ? Number.NaN
                : word === 'Inf' ? Number.POSITIVE_INFINITY
                    : word === '-Inf' ? Number.NEGATIVE_INFINITY : Number(word);
            if (Number.isNaN(value) && word !== 'NaN') throw ends_early();
        }
        into[index] = value;
    }

    /** A vector's length, checked against the bytes its values take at least. */
    private vector_length(bytes_each: number): number {
        let length = this.integer();
        if (length === -1) {
            const high = this.integer() >>> 0;
            length = high * 2 ** 32 + (this.integer() >>> 0);
        }
        this.need(length * (this.ascii ? 1 : bytes_each));
        return length;
    }

    private get per_checkpoint(): number {
        return this.ascii ? ITEMS_PER_CHECKPOINT : VALUES_PER_CHECKPOINT;
    }

    private async integers(): Promise<Int32Array> {
        const values = new Int32Array(this.vector_length(4));
        for (let start = 0; start < values.length; start += this.per_checkpoint) {
            const part = values.subarray(start, start + this.per_checkpoint);
            if (this.ascii) for (let index = 0; index < part.length; index++) part[index] = this.integer();
            else this.copy_values(part).swap32();
            await cancellation_checkpoint(never);
        }
        return values;
    }

    private async doubles(per_value: 1 | 2): Promise<Float64Array> {
        const values = new Float64Array(this.vector_length(8 * per_value) * per_value);
        for (let start = 0; start < values.length; start += this.per_checkpoint) {
            const part = values.subarray(start, start + this.per_checkpoint);
            if (this.ascii) for (let index = 0; index < part.length; index++) this.double_word(part, index);
            else this.copy_values(part).swap64();
            await cancellation_checkpoint(never);
        }
        return values;
    }

    /** The next bytes, copied over `values` as they are: big-endian, and so to be swapped. */
    private copy_values(values: Int32Array | Float64Array): Buffer {
        const into = Buffer.from(values.buffer as ArrayBuffer, values.byteOffset, values.byteLength);
        this.need(into.length);
        this.bytes.copy(into, 0, this.at, this.at + into.length);
        this.at += into.length;
        return into;
    }

    private async raw_bytes(): Promise<Uint8Array> {
        const length = this.vector_length(1);
        if (!this.ascii) return Uint8Array.from(this.characters(length));
        const values = new Uint8Array(length);
        for (let index = 0; index < length; index++) {
            values[index] = parseInt(this.word(), 16);
            if ((index + 1) % ITEMS_PER_CHECKPOINT === 0) await cancellation_checkpoint(never);
        }
        return values;
    }

    /** Go past a vector of `count` numbers of `bytes_each`, or of one word each in an ASCII file. */
    private async skip_numbers(bytes_each: number, words_each = 1): Promise<void> {
        const length = this.vector_length(bytes_each);
        if (!this.ascii) {
            this.at += length * bytes_each;
            return;
        }
        for (let index = 0; index < length * words_each; index++) {
            this.word();
            if ((index + 1) % ITEMS_PER_CHECKPOINT === 0) await cancellation_checkpoint(never);
        }
    }

    // ------------------------------------------------------------- strings

    /** `length` bytes of text, with the escapes of an ASCII file undone. */
    private characters(length: number): Buffer {
        if (!this.ascii) {
            this.need(length);
            const text = this.bytes.subarray(this.at, this.at + length);
            this.at += length;
            return text;
        }
        this.need(length);
        const { bytes } = this;
        const text = Buffer.alloc(length);
        if (length > 0) while (bytes[this.at] <= 0x20) this.at++;
        for (let index = 0; index < length; index++) {
            this.need(1);
            const byte = bytes[this.at++];
            if (byte !== 0x5c) {
                text[index] = byte;
                continue;
            }
            const octal = /^[0-7]{1,3}/u.exec(bytes.toString('latin1', this.at, this.at + 3));
            if (octal !== null) {
                text[index] = parseInt(octal[0], 8);
                this.at += octal[0].length;
                continue;
            }
            this.need(1);
            const escaped = bytes[this.at++];
            text[index] = ESCAPES.get(escaped) ?? escaped;
        }
        return text;
    }

    /** A string whose flags were read; null for `NA`. */
    private string(flags: number): string | null {
        const length = this.integer();
        if (length === -1) return null;
        const bytes = this.characters(length);
        const levels = flags >> LEVELS_SHIFT;
        let text: string;
        if ((levels & ASCII) !== 0) text = bytes.toString('latin1');
        else if ((levels & UTF8) !== 0) text = bytes.toString('utf8');
        else if ((levels & LATIN1) !== 0) text = this.latin1.decode(bytes);
        else if (isAscii(bytes)) text = bytes.toString('latin1');
        else if (this.encoding !== undefined) text = this.encoding.decode(bytes);
        else {
            text = isUtf8(bytes) ? bytes.toString('utf8') : this.latin1.decode(bytes);
            this.unknown_encoding = this.unknown_name;
        }
        const known = this.shared.get(text);
        if (known !== undefined) return known;
        if (this.shared.size < MAX_SHARED_STRINGS) this.shared.set(text, text);
        return text;
    }

    /** Undefined for strings that are not kept, as when there are too many. */
    private async strings(role: Role): Promise<readonly (string | null)[] | undefined> {
        const length = this.vector_length(8);
        const in_attribute = role === 'attribute' || role === 'part';
        const kept = in_attribute ? this.kept_attribute_strings : this.kept_strings;
        // The same strings as last time take no more room, so they are read to find out.
        let same = in_attribute && length > FEW_STRINGS ? this.long_attributes.get(length) : undefined;
        let keep = role !== 'skip' && (same !== undefined || length <= FEW_STRINGS || kept + length <= MAX_KEPT_STRINGS);
        let values: (string | null)[] = [];
        for (let index = 0; index < length; index++) {
            const flags = this.integer();
            if ((flags & 0xff) !== 9) throw ends_early();
            if (keep) {
                const text = this.string(flags);
                if (same !== undefined && same[index] !== text) {
                    keep = kept + length <= MAX_KEPT_STRINGS;
                    if (keep) values = same.slice(0, index);
                    same = undefined;
                }
                if (keep && same === undefined) values.push(text);
            } else {
                const bytes = this.integer();
                if (bytes !== -1) this.characters(bytes);
            }
            if ((index + 1) % ITEMS_PER_CHECKPOINT === 0) await cancellation_checkpoint(never);
        }
        if (!keep || same !== undefined) return same;
        if (in_attribute) {
            this.kept_attribute_strings += length;
            if (length > FEW_STRINGS) this.long_attributes.set(length, values);
        } else {
            this.kept_strings += length;
        }
        return values;
    }

    /** Give back the room of attributes kept since `before`, which nothing now holds. */
    private forget_attributes(before: number): void {
        if (this.kept_attribute_strings === before) return;
        this.kept_attribute_strings = before;
        this.long_attributes.clear();
    }

    // --------------------------------------------------------------- items

    private refer(value: RValue): RValue {
        this.references.push(value);
        return value;
    }

    /** The attributes of a value kept as `role`. */
    private async attributes(depth: number, role: Role): Promise<RAttributes | undefined> {
        const list = await this.item(depth, role === 'skip' ? 'skip' : 'links');
        if (list.type === 'null' || role === 'skip') return undefined;
        if (list.type !== 'pairlist') throw ends_early();
        const attributes = new Map<string, RValue>();
        list.values.forEach((value, index) => {
            const tag = list.tags[index];
            if (tag !== undefined) attributes.set(tag, value);
        });
        return attributes;
    }

    private async item(depth: number, role: Role): Promise<RValue> {
        if (depth % DEPTH_PER_STACK === 0) {
            if (depth > MAX_DEPTH) throw new Error('its objects are nested too deeply');
            await undefined;
        }
        const skip = role === 'skip';
        const flags = this.integer();
        const type = flags & 0xff;
        const inner = depth + 1;
        switch (type) {
            case 254: // NULL
            case 251: // missing argument
            case 252: // unbound value
                return NULL;
            case 253: // global environment
            case 250: // base namespace
            case 242: // empty environment
            case 241: // base environment
                return ENVIRONMENT;
            case 255: {
                const value = this.references[(flags >> 8 || this.integer()) - 1];
                if (value === undefined) throw ends_early();
                return value;
            }
            case 1: {
                const name_flags = this.integer();
                if ((name_flags & 0xff) !== 9) throw ends_early();
                return this.refer({ type: 'symbol', name: this.string(name_flags) ?? 'NA' });
            }
            case 247: // persistent name
            case 248: // package
            case 249: // namespace
                this.integer();
                await this.strings('skip');
                return this.refer(ENVIRONMENT);
            case 4:
                this.integer();
                this.refer(ENVIRONMENT);
                for (let part = 0; part < 4; part++) await this.item(inner, 'skip');
                return ENVIRONMENT;
            case 2: // pairlist
            case 3: // function
            case 5: // promise
            case 6: // call
            case 17: // ...
                return this.pairs(flags, inner, type === 2 ? role : 'skip');
            case 238:
                return this.compact(inner, role);
        }

        if (!skip) this.kept_objects++;
        const objects_before = this.kept_objects;
        const strings_before = this.kept_strings;
        const attribute_strings_before = this.kept_attribute_strings;
        let value: RValue;
        switch (type) {
            case 22: // external pointer
                this.refer(OBJECT);
                await this.item(inner, 'skip');
                await this.item(inner, 'skip');
                value = OBJECT;
                break;
            case 23: // weak reference
                value = this.refer(OBJECT);
                break;
            case 7:
            case 8: // built-in function
                this.characters(this.integer());
                value = FUNCTION;
                break;
            case 9: // a string on its own
                value = { type: 'character', values: [this.string(flags)] };
                break;
            case 10:
                if (skip) await this.skip_numbers(4);
                value = skip ? NULL : { type: 'logical', values: await this.integers() };
                break;
            case 13:
                if (skip) await this.skip_numbers(4);
                value = skip ? NULL : { type: 'integer', values: await this.integers() };
                break;
            case 14:
                if (skip) await this.skip_numbers(8);
                value = skip ? NULL : { type: 'double', values: await this.doubles(1) };
                break;
            case 15:
                if (skip) await this.skip_numbers(16, 2);
                value = skip ? NULL : { type: 'complex', values: await this.doubles(2) };
                break;
            case 16: {
                const values = await this.strings(role);
                value = values === undefined ? TOO_MUCH_TEXT : { type: 'character', values };
                break;
            }
            case 19:
            case 20: {
                const length = this.vector_length(4);
                const values: RValue[] = [];
                const item_role = type === 20 ? 'skip' : ROLE_INSIDE[role];
                for (let index = 0; index < length; index++) {
                    const keep = item_role !== 'skip' && index < MAX_LIST_ITEMS && this.kept_objects < MAX_KEPT_OBJECTS;
                    const item = await this.item(inner, keep ? item_role : 'skip');
                    if (keep) values.push(item);
                    if ((index + 1) % ITEMS_PER_CHECKPOINT === 0) await cancellation_checkpoint(never);
                }
                value = type === 19 ? { type: 'list', length, values } : EXPRESSION;
                break;
            }
            case 21:
                this.integer();
                await this.bytecode(inner);
                value = FUNCTION;
                break;
            case 24:
                if (skip) await this.skip_numbers(1);
                value = skip ? NULL : { type: 'raw', values: await this.raw_bytes() };
                break;
            case 25:
                value = OBJECT;
                break;
            default:
                throw new Error(`it holds an object Table Viewer does not know (type ${type})`);
        }
        let attributes = (flags & HAS_ATTRIBUTES) === 0 ? undefined : await this.attributes(inner, role);
        if (skip) return NULL;
        if (!can_be_shown(value, role, attributes)) {
            this.kept_objects = objects_before;
            this.kept_strings = strings_before;
            this.forget_attributes(attribute_strings_before);
            value = without_values(value);
            attributes = describing(attributes);
        }
        // An S4 object's slots are attributes. One built on a list or a vector
        // keeps its type, but only its own class knows what it means.
        if ((flags >> LEVELS_SHIFT & S4_OBJECT) !== 0 && type !== 25 && type !== 19) {
            return attributes === undefined ? OBJECT : { ...OBJECT, attributes };
        }
        return attributes === undefined ? value : { ...value, attributes };
    }

    /** A linked list, read along its links rather than into them. */
    private async pairs(first_flags: number, depth: number, role: Role): Promise<RValue> {
        const tags: (string | undefined)[] = [];
        const values: RValue[] = [];
        const first_type = first_flags & 0xff;
        for (let flags = first_flags, links = 1; ; links++) {
            if ((flags & HAS_ATTRIBUTES) !== 0) await this.attributes(depth, 'skip');
            const tag = (flags & HAS_TAG) !== 0 ? await this.item(depth, 'skip') : undefined;
            const name = tag?.type === 'symbol' ? tag.name : undefined;
            const keep = role === 'links' ? KEPT_ATTRIBUTES.has(name)
                : role === 'info' || (role === 'named' && this.kept_objects < MAX_KEPT_OBJECTS);
            const value = await this.item(depth, keep ? ROLE_INSIDE[role] : 'skip');
            if (keep) {
                tags.push(name);
                values.push(value);
            }
            // The rest: another link, or whatever ends the list.
            const next = this.peek() & 0xff;
            if (![2, 3, 5, 6, 17].includes(next)) {
                await this.item(depth, 'skip');
                break;
            }
            flags = this.integer();
            if (links % ITEMS_PER_CHECKPOINT === 0) await cancellation_checkpoint(never);
        }
        if (first_type === 3) return FUNCTION;
        if (first_type !== 2) return EXPRESSION;
        return { type: 'pairlist', tags, values };
    }

    /** The flags of the next item, which stays to be read. */
    private peek(): number {
        const at = this.at;
        const flags = this.integer();
        this.at = at;
        return flags;
    }

    /** A vector R stored in a form of its own (ALTREP). */
    private async compact(depth: number, role: Role): Promise<RValue> {
        const skip = role === 'skip';
        const objects_before = this.kept_objects;
        const strings_before = this.kept_strings;
        const attribute_strings_before = this.kept_attribute_strings;
        const info = await this.item(depth, skip ? 'skip' : 'info');
        // What a vector is kept for depends on the class its wrapper has.
        const state = await this.state(depth, role === 'item' || role === 'object' ? 'wrapped' : role);
        const attributes = await this.attributes(depth, role);
        if (skip) return NULL;
        const [name, , type] = info.type === 'pairlist' ? info.values : [];
        const value = compact_value(
            name?.type === 'symbol' ? name.name : '',
            type?.type === 'integer' ? type.values[0] : undefined,
            state,
        );
        if (!can_be_shown(value, role, attributes)) {
            this.kept_objects = objects_before;
            this.kept_strings = strings_before;
            this.forget_attributes(attribute_strings_before);
            return { ...without_values(value), attributes: describing(attributes) };
        }
        // The wrapper's, and not those of the vector it wraps.
        return { ...value, attributes };
    }

    /** What stands for the vector: itself, or a list or a pair with it first and what R notes of it second. */
    private async state(depth: number, role: Role): Promise<readonly RValue[]> {
        const flags = this.peek();
        const type = flags & 0xff;
        if (type !== 2 && type !== 19) return [await this.item(depth, role)];
        this.integer();
        const values: RValue[] = [];
        if (type === 19) {
            const length = this.vector_length(4);
            for (let index = 0; index < length; index++) {
                const value = await this.item(depth, index === 0 ? role : 'skip');
                if (index === 0) values.push(value, NULL);
            }
            if ((flags & HAS_ATTRIBUTES) !== 0) await this.attributes(depth, 'skip');
            return values;
        }
        if ((flags & HAS_ATTRIBUTES) !== 0) await this.attributes(depth, 'skip');
        if ((flags & HAS_TAG) !== 0) await this.item(depth, 'skip');
        return [await this.item(depth, role), await this.item(depth, role === 'skip' ? 'skip' : 'attribute')];
    }

    private async bytecode(depth: number): Promise<void> {
        await this.item(depth, 'skip');
        for (let count = this.integer(); count > 0; count--) {
            const type = this.integer();
            if (type === 21) await this.bytecode(depth + 1);
            else await this.bytecode_constant(type, depth + 1);
        }
    }

    private async bytecode_constant(first_type: number, depth: number): Promise<void> {
        if (depth % DEPTH_PER_STACK === 0) {
            if (depth > MAX_DEPTH) throw new Error('its objects are nested too deeply');
            await undefined;
        }
        for (let type = first_type; ; type = this.integer()) {
            if (type === 243) {
                this.integer();
                return;
            }
            if (type === 244) {
                this.integer();
                type = this.integer();
            }
            if (![2, 6, 239, 240].includes(type)) {
                await this.item(depth, 'skip');
                return;
            }
            if (type >= 239) await this.item(depth, 'skip');
            await this.item(depth, 'skip');
            await this.bytecode_constant(this.integer(), depth + 1);
        }
    }
}

/** R's `NA` among doubles: a NaN whose lower half is 1954. */
const NA_DOUBLE_BITS = 0x7ff00000000007a2n;

const ESCAPES: ReadonlyMap<number, number> = new Map(
    ([['n', '\n'], ['t', '\t'], ['v', '\v'], ['b', '\b'], ['r', '\r'], ['f', '\f'], ['a', '\x07']] as const)
        .map(([name, character]) => [name.charCodeAt(0), character.charCodeAt(0)]),
);

function has_class(attributes: RAttributes | undefined, name?: string): boolean {
    const classes = attributes?.get('class');
    return classes?.type === 'character' && (name === undefined || classes.values.includes(name));
}

/**
 * Whether a value read as `role` has values a table could come of, now that
 * its attributes are known: only a data frame has columns, only a list of the
 * file's own has tables, and a vector is one only with dimensions.
 */
function can_be_shown(value: RValue, role: Role, attributes: RAttributes | undefined): boolean {
    if (role !== 'object' && role !== 'item') return true;
    if (value.type === 'list') {
        if (has_class(attributes, 'data.frame')) return true;
        return role === 'object' && !has_class(attributes) && value.values.some((item) =>
            has_class(item.attributes, 'data.frame') || item.attributes?.has('dim') === true);
    }
    // An item may yet be a column of a data frame.
    return role === 'item' || attributes?.has('dim') === true;
}

/** The attributes that say what a value that is not shown is. */
function describing(attributes: RAttributes | undefined): RAttributes | undefined {
    return attributes && new Map([...attributes].filter(([name]) => name === 'class' || name === 'dim'));
}

function without_values(value: RValue): RValue {
    switch (value.type) {
        case 'logical':
        case 'integer':
            return { ...value, values: new Int32Array() };
        case 'double':
        case 'complex':
            return { ...value, values: new Float64Array() };
        case 'raw':
            return { ...value, values: new Uint8Array() };
        case 'character':
        case 'list':
            return { ...value, values: [] };
        default:
            return value;
    }
}

/** R's own numbers for the types of vector. */
const TYPE_NUMBERS: Readonly<Partial<Record<RValue['type'], number>>> = {
    logical: 10, integer: 13, double: 14, complex: 15, character: 16, list: 19, raw: 24,
};

/** The vector a class of ALTREP makes of its state. */
function compact_value(name: string, type: number | undefined, [state, info]: readonly RValue[]): RValue {
    const unknown = other(`a vector stored as ${name === '' ? 'an unknown kind' : name}`);
    if (name === 'compact_intseq' || name === 'compact_realseq') {
        if (state?.type !== 'double' && state?.type !== 'integer') return unknown;
        const [length, start, step] = state.values;
        if (!Number.isSafeInteger(length) || length < 0 || !Number.isFinite(start) || !Number.isFinite(step)) {
            throw ends_early();
        }
        return { type: 'sequence', of: name === 'compact_intseq' ? 'integer' : 'double', length, start, step };
    }
    if (state === undefined) return unknown;
    if (name === 'deferred_string') {
        if (state.type !== 'integer' && state.type !== 'double' && state.type !== 'sequence') return unknown;
        const mark = info?.attributes?.get('OutDec');
        return {
            type: 'number_text',
            numbers: state,
            scipen: info?.type === 'integer' ? info.values[0] ?? 0 : 0,
            decimal_mark: mark?.type === 'character' ? mark.values[0] ?? '.' : '.',
        };
    }
    // R's own wrappers pair the vector with notes on it. A package's class, as
    // arrow's, can only be taken at its word when it wrote the vector itself.
    if (name.startsWith('wrap_')) return state;
    return info === undefined && type !== undefined && TYPE_NUMBERS[state.type] === type ? state : unknown;
}

/** The low half of a double's bits, where R marks `NA` with 1954. */
function low_bits(values: Float64Array, index: number): number {
    return new DataView(values.buffer, values.byteOffset + index * 8, 8).getUint32(0, true);
}

/** Whether `values[index]` is `NA`, as opposed to `NaN`; either is missing. */
export function is_na(values: Float64Array, index: number): boolean {
    return Number.isNaN(values[index]) && low_bits(values, index) === 1954;
}

/** The letter of a tagged `NA` (haven's `tagged_na("a")`, Stata's `.a`). */
export function na_tag(values: Float64Array, index: number): string | undefined {
    if (!is_na(values, index)) return undefined;
    const tag = values.byteOffset + index * 8 + 4;
    const letter = new Uint8Array(values.buffer, tag, 1)[0];
    return letter >= 0x61 && letter <= 0x7a ? String.fromCharCode(letter) : undefined;
}

const RDA_HEADER = /^RD([XAB])([123])\n/u;

export interface RDataFile {
    /** Whether the file holds named objects, as save() writes, rather than one object. */
    readonly named: boolean;
    readonly value: RValue;
    /** The encoding of text that could not be read for certain. */
    readonly unknown_encoding?: string;
}

/** Read the decompressed bytes of an .rds or .rda file, told apart by what they hold. */
export async function read_r_data(bytes: Buffer): Promise<RDataFile> {
    const header = RDA_HEADER.exec(bytes.toString('latin1', 0, 5));
    if (header !== null && (header[1] === 'B' || header[2] === '1')) {
        throw new Error('it was saved by a version of R too old to read');
    }
    const reader = new Unserializer(bytes, header === null ? 0 : 5);
    const value = await reader.read(header !== null);
    if (header !== null && value.type !== 'pairlist' && value.type !== 'null') throw ends_early();
    return { named: header !== null, value, unknown_encoding: reader.unknown_encoding };
}
