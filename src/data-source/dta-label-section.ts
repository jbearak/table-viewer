import type { Info, Variable } from '@jbearak/dta-parser';

/**
 * Largest value-label section a .dta file may have. The parser decodes every
 * label set the first time any one is asked for, used or not, at roughly 25
 * bytes of heap per byte of section; the decoded-label budget
 * (`assert_value_label_limits`) only runs afterwards. Every file within that
 * budget (16 MiB of UTF-16 text, 65,536 entries) has a section well under
 * this, even with all its text three bytes per character in UTF-8.
 */
export const MAX_DTA_VALUE_LABEL_SECTION_BYTES = 32 * 1024 * 1024;

/** Reads `length` bytes at `offset`, fewer at end of file. */
export type ReadBytes = (offset: number, length: number) => Uint8Array;

const MAP_TAG = new TextEncoder().encode('<map>');
// The <map> holds 14 offsets; value labels start at entry 11.
const MAP_VALUE_LABELS = 11;

function tag_at(bytes: Uint8Array, offset: number, tag: Uint8Array): boolean {
    if (offset < 0 || offset + tag.length > bytes.length) return false;
    for (let i = 0; i < tag.length; i++) if (bytes[offset + i] !== tag[i]) return false;
    return true;
}

/**
 * Offset of the <map> tag, found by walking the header's fields rather than
 * searching for the tag, which the length-prefixed data label could contain.
 */
function map_offset(read: ReadBytes, release: number, little: boolean): number | undefined {
    const ascii = (text: string) => new TextEncoder().encode(text);
    const k_bytes = release === 119 || release === 121 ? 4 : 2;
    const n_bytes = release === 117 ? 4 : 8;
    const label_len_bytes = release === 117 ? 1 : 2;
    let at = '<stata_dta><header><release>'.length + 3 + '</release><byteorder>'.length + 3
        + '</byteorder><K>'.length + k_bytes + '</K><N>'.length + n_bytes;
    const label_tag = ascii('</N><label>');
    const head = read(0, at + label_tag.length + label_len_bytes);
    if (!tag_at(head, at, label_tag)) return undefined;
    at += label_tag.length;
    const length_view = new DataView(head.buffer, head.byteOffset + at, label_len_bytes);
    const label_length = label_len_bytes === 1 ? length_view.getUint8(0) : length_view.getUint16(0, little);
    at += label_len_bytes + label_length;
    const timestamp_tag = ascii('</label><timestamp>');
    const middle = read(at, timestamp_tag.length + 1);
    if (!tag_at(middle, 0, timestamp_tag) || middle.length < timestamp_tag.length + 1) return undefined;
    at += timestamp_tag.length + 1 + middle[timestamp_tag.length];
    const tail_tag = ascii('</timestamp></header>');
    const tail = read(at, tail_tag.length + MAP_TAG.length);
    if (!tag_at(tail, 0, tail_tag) || !tag_at(tail, tail_tag.length, MAP_TAG)) return undefined;
    return at + tail_tag.length;
}

function read_u64(bytes: Uint8Array, offset: number, little: boolean): number {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return Number(view.getBigUint64(offset, little));
}

/** Bytes per observation of the fixed-width data in releases before 117. */
function legacy_row_width(variables: readonly Variable[]): number {
    let width = 0;
    for (const variable of variables) {
        switch (variable.type) {
            case 'byte': width += 1; break;
            case 'int': width += 2; break;
            case 'long':
            case 'float': width += 4; break;
            case 'double': width += 8; break;
            default: {
                const match = /^str(\d+)$/.exec(variable.type);
                width += match ? Number(match[1]) : 0;
            }
        }
    }
    return width;
}

/**
 * Upper bound on the value-label section's size: the bytes from where the
 * file's <map> says the labels start to the end of the file in release 117
 * and later, and what follows the fixed-width data in earlier releases, where
 * the labels are also the file's last section.
 */
export function dta_value_label_section_bytes(
    read: ReadBytes,
    file_size: number,
    info: Pick<Info, 'release' | 'byteOrder' | 'nobs'>,
    variables: readonly Variable[],
): number {
    if (info.release >= 117) {
        const little = info.byteOrder === 'little';
        const at = map_offset(read, info.release, little);
        const entries = at === undefined ? undefined : read(at + MAP_TAG.length, 14 * 8);
        if (!entries || entries.length < 14 * 8) return file_size;
        // Everything from the labels' start to the end of the file, so a map
        // whose later entries understate the section cannot hide it.
        const start = read_u64(entries, MAP_VALUE_LABELS * 8, little);
        return start <= file_size ? file_size - start : file_size;
    }
    return Math.max(0, file_size - info.nobs * legacy_row_width(variables));
}

/** Refuse a .dta file whose value-label section is too large to decode. */
export function assert_dta_value_label_section(
    read: ReadBytes,
    file_size: number,
    info: Pick<Info, 'release' | 'byteOrder' | 'nobs'>,
    variables: readonly Variable[],
): void {
    if (dta_value_label_section_bytes(read, file_size, info, variables) > MAX_DTA_VALUE_LABEL_SECTION_BYTES) {
        throw new Error('Stata value-label data exceeds the memory safety limit');
    }
}
