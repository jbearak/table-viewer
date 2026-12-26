import { readFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import CFB from 'cfb';
import { describe, expect, it, vi } from 'vitest';
import { parse_xlsx, worksheet_part_paths } from '../parse-xlsx';
import { write_xlsx_cell_edits } from '../xlsx-package';
import { ZipPackage } from '../zip-package';

function u16(bytes: Uint8Array, offset: number): number {
    return bytes[offset] | (bytes[offset + 1] << 8);
}

function u32(bytes: Uint8Array, offset: number): number {
    return (bytes[offset]
        | (bytes[offset + 1] << 8)
        | (bytes[offset + 2] << 16)
        | (bytes[offset + 3] << 24)) >>> 0;
}

interface ZipMemberLocation {
    readonly central: number;
    readonly local: number;
    readonly data: number;
    readonly compressed_size: number;
    readonly name_length: number;
}

function zip_member(bytes: Uint8Array, wanted: string): ZipMemberLocation {
    let eocd = bytes.length - 22;
    while (eocd >= 0
        && !(u32(bytes, eocd) === 0x06054b50
            && eocd + 22 + u16(bytes, eocd + 20) === bytes.length)) eocd -= 1;
    if (eocd < 0) throw new Error('test ZIP has no EOCD');
    let central = u32(bytes, eocd + 16);
    const entries = u16(bytes, eocd + 10);
    for (let index = 0; index < entries; index += 1) {
        if (u32(bytes, central) !== 0x02014b50) throw new Error('bad test central directory');
        const name_length = u16(bytes, central + 28);
        const extra_length = u16(bytes, central + 30);
        const comment_length = u16(bytes, central + 32);
        const name = Buffer.from(bytes.subarray(central + 46, central + 46 + name_length))
            .toString('utf8');
        if (name === wanted) {
            const compressed_size = u32(bytes, central + 20);
            const local = u32(bytes, central + 42);
            const data = local + 30 + u16(bytes, local + 26) + u16(bytes, local + 28);
            return { central, local, data, compressed_size, name_length };
        }
        central += 46 + name_length + extra_length + comment_length;
    }
    throw new Error(`test ZIP has no ${wanted}`);
}

function compressed_member(bytes: Uint8Array, wanted: string): Uint8Array {
    const { data, compressed_size } = zip_member(bytes, wanted);
    return bytes.subarray(data, data + compressed_size);
}

function put_u32(bytes: Uint8Array, offset: number, value: number): void {
    bytes[offset] = value & 0xff;
    bytes[offset + 1] = (value >>> 8) & 0xff;
    bytes[offset + 2] = (value >>> 16) & 0xff;
    bytes[offset + 3] = (value >>> 24) & 0xff;
}

function put_u16(bytes: Uint8Array, offset: number, value: number): void {
    bytes[offset] = value & 0xff;
    bytes[offset + 1] = (value >>> 8) & 0xff;
}

function test_crc32(bytes: Uint8Array): number {
    let value = 0xffffffff;
    for (const byte of bytes) {
        value ^= byte;
        for (let bit = 0; bit < 8; bit += 1) {
            value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
        }
    }
    return (value ^ 0xffffffff) >>> 0;
}

function single_member_zip(options: {
    readonly content: Uint8Array;
    readonly descriptor?: 'signed' | 'unsigned';
    readonly invalid_crc?: boolean;
    readonly trailing_compressed_byte?: boolean;
}): Buffer {
    const name = Buffer.from('xl/member.bin');
    const method = options.trailing_compressed_byte ? 8 : 0;
    const deflated = method === 8 ? deflateRawSync(options.content) : Buffer.from(options.content);
    const compressed = options.trailing_compressed_byte
        ? Buffer.concat([deflated, Buffer.from([0xff])])
        : deflated;
    const crc = (test_crc32(options.content) ^ (options.invalid_crc ? 1 : 0)) >>> 0;
    const descriptor_length = options.descriptor === 'signed'
        ? 16
        : options.descriptor === 'unsigned' ? 12 : 0;
    const local_length = 30 + name.length + compressed.length + descriptor_length;
    const central_length = 46 + name.length;
    const out = Buffer.alloc(local_length + central_length + 22);
    put_u32(out, 0, 0x04034b50);
    put_u16(out, 4, 20);
    put_u16(out, 6, options.descriptor ? 0x0008 : 0);
    put_u16(out, 8, method);
    if (!options.descriptor) {
        put_u32(out, 14, crc);
        put_u32(out, 18, compressed.length);
        put_u32(out, 22, options.content.length);
    }
    put_u16(out, 26, name.length);
    out.set(name, 30);
    const data = 30 + name.length;
    out.set(compressed, data);
    let descriptor = data + compressed.length;
    if (options.descriptor === 'signed') {
        put_u32(out, descriptor, 0x08074b50);
        descriptor += 4;
    }
    if (options.descriptor) {
        put_u32(out, descriptor, crc);
        put_u32(out, descriptor + 4, compressed.length);
        put_u32(out, descriptor + 8, options.content.length);
    }
    const central = local_length;
    put_u32(out, central, 0x02014b50);
    put_u16(out, central + 4, 0x031e);
    put_u16(out, central + 6, 20);
    put_u16(out, central + 8, options.descriptor ? 0x0008 : 0);
    put_u16(out, central + 10, method);
    put_u32(out, central + 16, crc);
    put_u32(out, central + 20, compressed.length);
    put_u32(out, central + 24, options.content.length);
    put_u16(out, central + 28, name.length);
    out.set(name, central + 46);
    const eocd = central + central_length;
    put_u32(out, eocd, 0x06054b50);
    put_u16(out, eocd + 8, 1);
    put_u16(out, eocd + 10, 1);
    put_u32(out, eocd + 12, central_length);
    put_u32(out, eocd + 16, central);
    return out;
}

describe('lazy XLSX ZIP packages', () => {
    it('never inflates or recompresses an unrelated member', async () => {
        const file = CFB.read(readFileSync('src/test/fixtures/basic.xlsx'), { type: 'buffer' });
        CFB.utils.cfb_add(file, '/xl/media/opaque.bin', Buffer.alloc(32 * 1024, 0x61));
        const generated = Buffer.from(CFB.write(file, {
            type: 'buffer',
            fileType: 'zip',
            compression: true,
        }));

        // Deliberately make the opaque member impossible to inflate. The workbook
        // must still open and save because nothing in the model asks for it.
        const corrupt = Buffer.from(generated);
        const opaque = compressed_member(corrupt, 'xl/media/opaque.bin');
        opaque[Math.floor(opaque.length / 2)] ^= 0xff;
        const before = Buffer.from(compressed_member(corrupt, 'xl/media/opaque.bin'));

        const parsed = await parse_xlsx(corrupt);
        expect(parsed.data.sheets.length).toBeGreaterThan(0);
        expect(() => ZipPackage.open(corrupt).read('/xl/media/opaque.bin')).toThrow();
        const saved = write_xlsx_cell_edits(corrupt, 0, [
            { row: 0, col: 0, value: 'zip streaming' },
        ]);

        expect(Buffer.from(compressed_member(saved, 'xl/media/opaque.bin'))).toEqual(before);
    });

    it('rejects a local header that disagrees with the central directory', async () => {
        const corrupt = Buffer.from(readFileSync('src/test/fixtures/basic.xlsx'));
        const { local } = zip_member(corrupt, 'xl/workbook.xml');
        corrupt[local + 14] ^= 0xff;
        expect(() => ZipPackage.open(corrupt)).toThrow('ZIP local and central sizes disagree');
        await expect(parse_xlsx(corrupt)).rejects.toThrow('Not a valid .xlsx file');
        expect(() => write_xlsx_cell_edits(corrupt, 0, [
            { row: 0, col: 0, value: 'rejected' },
        ])).toThrow('Not a valid .xlsx file');
    });

    it('normalizes invalid packages in the worksheet-path helper', () => {
        expect(() => worksheet_part_paths(Buffer.from('not a ZIP')))
            .toThrow('Not a valid .xlsx file');
    });

    it('inflates a part into one buffer its own size, whatever its ratio', () => {
        const varied = Buffer.alloc(3 * 1024 * 1024);
        for (let at = 0; at < varied.length; at += 4) varied.writeUInt32LE(Math.imul(at, 2_654_435_761) >>> 0, at);
        // Zeros deflate about a thousandfold, past what is taken on trust.
        for (const content of [varied, Buffer.alloc(3 * 1024 * 1024), Buffer.from('x')]) {
            const file = CFB.utils.cfb_new();
            CFB.utils.cfb_add(file, '/part.bin', content);
            const written = CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true }) as Buffer;
            const read = ZipPackage.open(new Uint8Array(written)).read('/part.bin')!;
            expect(Buffer.compare(read, content)).toBe(0);
            if (content.length > 1) expect(read.buffer.byteLength - content.length).toBeLessThanOrEqual(1);
        }
    });

    it('uses the inflater actual length rather than trusting a declared size', () => {
        const corrupt = Buffer.from(readFileSync('src/test/fixtures/basic.xlsx'));
        const { central, local } = zip_member(corrupt, 'xl/workbook.xml');
        const declared = u32(corrupt, central + 24) + 64;
        put_u32(corrupt, central + 24, declared);
        put_u32(corrupt, local + 22, declared);
        const zip = ZipPackage.open(corrupt);
        expect(() => zip.read('/xl/workbook.xml')).toThrow('Invalid ZIP entry size');
    });

    it('rejects duplicate normalized package names', () => {
        const file = CFB.read(readFileSync('src/test/fixtures/basic.xlsx'), { type: 'buffer' });
        CFB.utils.cfb_add(file, '/xl/media/a.bin', Buffer.from('a'));
        CFB.utils.cfb_add(file, '/xl/media/b.bin', Buffer.from('b'));
        const corrupt = Buffer.from(CFB.write(file, { type: 'buffer', fileType: 'zip' }));
        const { central, local, name_length } = zip_member(corrupt, 'xl/media/b.bin');
        const central_name = corrupt.subarray(central + 46, central + 46 + name_length);
        const local_name = corrupt.subarray(local + 30, local + 30 + name_length);
        central_name[central_name.length - 5] = 'a'.charCodeAt(0);
        local_name[local_name.length - 5] = 'a'.charCodeAt(0);
        expect(() => ZipPackage.open(corrupt)).toThrow('Duplicate ZIP entry name');
    });

    it('rejects package names that differ only in case', () => {
        // OPC part names compare case-insensitively, so `a.bin` and `A.bin` are one
        // part spelled twice. Which of the two a lookup lands on would decide what
        // is shown and what is edited.
        const file = CFB.read(readFileSync('src/test/fixtures/basic.xlsx'), { type: 'buffer' });
        CFB.utils.cfb_add(file, '/xl/media/a.bin', Buffer.from('a'));
        CFB.utils.cfb_add(file, '/xl/media/b.bin', Buffer.from('b'));
        const corrupt = Buffer.from(CFB.write(file, { type: 'buffer', fileType: 'zip' }));
        const { central, local, name_length } = zip_member(corrupt, 'xl/media/b.bin');
        const central_name = corrupt.subarray(central + 46, central + 46 + name_length);
        const local_name = corrupt.subarray(local + 30, local + 30 + name_length);
        central_name[central_name.length - 5] = 'A'.charCodeAt(0);
        local_name[local_name.length - 5] = 'A'.charCodeAt(0);
        expect(() => ZipPackage.open(corrupt)).toThrow('differ only in case');
    });

    it('refuses to add a part whose name differs from an existing one only in case', () => {
        const zip = ZipPackage.open(readFileSync('src/test/fixtures/basic.xlsx'));
        expect(() => zip.add('/XL/Workbook.xml', Buffer.from('x'))).toThrow('differ only in case');
    });

    it('refuses to revive a removed part while a case variant of it is present', () => {
        const zip = ZipPackage.open(readFileSync('src/test/fixtures/basic.xlsx'));
        zip.remove('/xl/workbook.xml');
        zip.add('/XL/Workbook.xml', Buffer.from('variant'));
        expect(() => zip.add('/xl/workbook.xml', Buffer.from('revived'))).toThrow('differ only in case');
        // What it writes, its own reader still opens.
        const reopened = ZipPackage.open(zip.write());
        expect(Buffer.from(reopened.read('/xl/workbook.xml')!).toString()).toBe('variant');
        // Once the variant is gone, the original name can come back, and the
        // folded lookup finds it.
        zip.remove('/XL/Workbook.xml');
        zip.add('/xl/workbook.xml', Buffer.from('revived'));
        expect(zip.find_part_name('/XL/WORKBOOK.XML')).toBe('xl/workbook.xml');
        expect(Buffer.from(ZipPackage.open(zip.write()).read('/xl/workbook.xml')!).toString()).toBe('revived');
    });

    it('folds only ASCII case when comparing part names, as OPC does', () => {
        // ECMA-376 Part 2 compares part names case-insensitively over ASCII
        // A-Z only, so `É.png` and `é.png` are two parts, while `A.xml` and
        // `a.xml` are one.
        const built = ZipPackage.open(readFileSync('src/test/fixtures/basic.xlsx'));
        built.add('/xl/media/\u00c9.png', Buffer.from('upper'));
        built.add('/xl/media/\u00e9.png', Buffer.from('lower'));
        const accented = ZipPackage.open(built.write());
        expect(Buffer.from(accented.read('/xl/media/\u00c9.png')!).toString()).toBe('upper');
        expect(Buffer.from(accented.read('/xl/media/\u00e9.png')!).toString()).toBe('lower');
        const zip = ZipPackage.open(readFileSync('src/test/fixtures/basic.xlsx'));
        zip.add('/xl/A.xml', Buffer.from('x'));
        expect(() => zip.add('/xl/a.xml', Buffer.from('y'))).toThrow('differ only in case');
    });

    it('rejects a new member name that cannot fit a classic ZIP header', () => {
        const zip = ZipPackage.open(readFileSync('src/test/fixtures/basic.xlsx'));
        expect(() => zip.add(`/${'a'.repeat(0x10000)}`, Buffer.from('x')))
            .toThrow('ZIP entry name exceeds classic ZIP limits');
    });

    it('gives a newly added member a valid DOS epoch date', () => {
        const zip = ZipPackage.open(readFileSync('src/test/fixtures/basic.xlsx'));
        zip.add('/xl/new-part.xml', Buffer.from('<new/>'));
        const saved = zip.write();
        const { central, local } = zip_member(saved, 'xl/new-part.xml');
        expect(u16(saved, central + 14)).toBe(0x0021);
        expect(u16(saved, local + 12)).toBe(0x0021);
        expect(Buffer.from(ZipPackage.open(saved).read('/xl/new-part.xml')!))
            .toEqual(Buffer.from('<new/>'));
    });

    it('writes an added member with the standard CRC-32 in both headers', () => {
        const content = Buffer.alloc(1000);
        for (let index = 0; index < content.length; index += 1) {
            content[index] = (index * 131 + 7) & 0xff;
        }
        const zip = ZipPackage.open(readFileSync('src/test/fixtures/basic.xlsx'));
        zip.add('/xl/new-part.bin', content);
        const saved = zip.write();
        const { central, local } = zip_member(saved, 'xl/new-part.bin');
        const expected = test_crc32(content);
        expect(u32(saved, central + 16)).toBe(expected);
        expect(u32(saved, local + 14)).toBe(expected);
    });

    it.each(['signed', 'unsigned'] as const)(
        'accepts and preserves a valid %s data descriptor',
        (descriptor) => {
            const content = Buffer.from('descriptor data longer than sixteen bytes');
            const raw = single_member_zip({ content, descriptor });
            const zip = ZipPackage.open(raw);
            expect(Buffer.from(zip.read('/xl/member.bin')!)).toEqual(content);
            expect(Buffer.from(zip.write())).toEqual(raw);
        },
    );

    it('deflates changed members of 4 MiB or more at level 3 and smaller ones at level 5', () => {
        const rows: string[] = [];
        for (let row = 1; rows.length < 100_000; row += 1) {
            rows.push(`<row r="${row}"><c r="A${row}"><v>${(row * 7919) % 100_003}</v></c></row>`);
        }
        const xml = Buffer.from(rows.join(''));
        const threshold = 4 * 1024 * 1024;
        const large = xml.subarray(0, threshold);
        const small = xml.subarray(0, threshold - 1);
        const raw = readFileSync('src/test/fixtures/basic.xlsx');
        const untouched = (bytes: Uint8Array) => {
            const { local, data, compressed_size } = zip_member(bytes, 'xl/styles.xml');
            return Buffer.from(bytes.subarray(local, data + compressed_size));
        };
        const zip = ZipPackage.open(raw);
        zip.replace('/xl/worksheets/sheet1.xml', large);
        zip.replace('/xl/worksheets/sheet2.xml', small);
        const saved = zip.write();

        // Boolean checks: a failing toEqual on megabyte buffers builds a huge diff.
        const stored = (name: string) => Buffer.from(compressed_member(saved, name));
        const large_level_3 = deflateRawSync(large, { level: 3 });
        expect(large_level_3.equals(deflateRawSync(large, { level: 5 }))).toBe(false);
        expect(stored('xl/worksheets/sheet1.xml').equals(large_level_3)).toBe(true);
        expect(stored('xl/worksheets/sheet2.xml').equals(deflateRawSync(small, { level: 5 }))).toBe(true);
        const reopened = ZipPackage.open(saved);
        expect(large.equals(reopened.read('/xl/worksheets/sheet1.xml')!)).toBe(true);
        expect(small.equals(reopened.read('/xl/worksheets/sheet2.xml')!)).toBe(true);
        expect(untouched(saved)).toEqual(untouched(raw));
    });

    it('rejects a malformed data descriptor', () => {
        const raw = single_member_zip({
            content: Buffer.from('malformed descriptor'),
            descriptor: 'signed',
        });
        const { data, compressed_size } = zip_member(raw, 'xl/member.bin');
        raw[data + compressed_size + 4] ^= 0xff;
        expect(() => ZipPackage.open(raw)).toThrow('Invalid ZIP data descriptor');
    });

    it('rejects a stored member whose bytes do not match its CRC', () => {
        const raw = single_member_zip({
            content: Buffer.from('stored CRC check longer than sixteen bytes'),
            invalid_crc: true,
        });
        const zip = ZipPackage.open(raw);
        expect(() => zip.read('/xl/member.bin')).toThrow('Invalid ZIP entry checksum');
    });

    it('rejects inconsistent stored-entry sizes before copying the payload', () => {
        const raw = single_member_zip({
            content: Buffer.from('stored size check longer than sixteen bytes'),
        });
        const { central, local } = zip_member(raw, 'xl/member.bin');
        const declared = u32(raw, central + 24) - 1;
        put_u32(raw, central + 24, declared);
        put_u32(raw, local + 22, declared);
        expect(() => ZipPackage.open(raw)).toThrow('Invalid stored ZIP entry size');
    });

    it('preserves an unread encrypted stored member verbatim', () => {
        const raw = single_member_zip({
            content: Buffer.from('encrypted framing plus stored content'),
        });
        const { central, local } = zip_member(raw, 'xl/member.bin');
        put_u16(raw, central + 8, 0x0001);
        put_u16(raw, local + 6, 0x0001);
        // Traditional ZIP encryption adds a 12-byte header to the stored payload.
        const declared = u32(raw, central + 24) - 12;
        put_u32(raw, central + 24, declared);
        put_u32(raw, local + 22, declared);
        const zip = ZipPackage.open(raw);
        expect(Buffer.from(zip.write())).toEqual(raw);
        expect(() => zip.read('/xl/member.bin'))
            .toThrow('Encrypted ZIP entries are not supported');
    });

    it('rejects trailing bytes after a complete DEFLATE stream', () => {
        const raw = single_member_zip({
            content: Buffer.from('compressed content'),
            trailing_compressed_byte: true,
        });
        const zip = ZipPackage.open(raw);
        expect(() => zip.read('/xl/member.bin')).toThrow('ZIP entry has trailing compressed data');
    });

    it('rejects a member payload that overlaps the next local header', () => {
        const file = CFB.read(readFileSync('src/test/fixtures/basic.xlsx'), { type: 'buffer' });
        CFB.utils.cfb_add(file, '/xl/media/a.bin', Buffer.from('a'));
        CFB.utils.cfb_add(file, '/xl/media/b.bin', Buffer.from('b'));
        const corrupt = Buffer.from(CFB.write(file, { type: 'buffer', fileType: 'zip' }));
        const locations = [
            zip_member(corrupt, 'xl/media/a.bin'),
            zip_member(corrupt, 'xl/media/b.bin'),
        ].sort((left, right) => left.local - right.local);
        const first = locations[0];
        const overlapping_size = locations[1].local - first.data + 1;
        put_u32(corrupt, first.central + 20, overlapping_size);
        put_u32(corrupt, first.central + 24, overlapping_size);
        put_u32(corrupt, first.local + 18, overlapping_size);
        put_u32(corrupt, first.local + 22, overlapping_size);
        expect(() => ZipPackage.open(corrupt)).toThrow('Overlapping ZIP entries');
    });
});

describe('ZipPackage.open on overlapping local headers', () => {
    it('rejects them before copying any local extra field', () => {
        // Every local header claims a 65 000-byte extra field running over the
        // headers after it. Copied one by one, the fields would cost
        // entries × 65 000 bytes before the overlap check ran.
        const entries = 200;
        const stride = 40;
        const extra = 65_000;
        const locals_size = entries * stride + extra;
        const central_entry_size = 46 + 5;
        const raw = new Uint8Array(locals_size + entries * central_entry_size + 22);
        const view = new DataView(raw.buffer);
        let central = locals_size;
        for (let index = 0; index < entries; index += 1) {
            const name = Buffer.from(`e${String(index).padStart(4, '0')}`);
            const local = index * stride;
            view.setUint32(local, 0x04034b50, true);
            view.setUint16(local + 26, name.length, true);
            view.setUint16(local + 28, extra, true);
            raw.set(name, local + 30);
            view.setUint32(central, 0x02014b50, true);
            view.setUint16(central + 28, name.length, true);
            view.setUint32(central + 42, local, true);
            raw.set(name, central + 46);
            central += central_entry_size;
        }
        view.setUint32(central, 0x06054b50, true);
        view.setUint16(central + 8, entries, true);
        view.setUint16(central + 10, entries, true);
        view.setUint32(central + 12, entries * central_entry_size, true);
        view.setUint32(central + 16, locals_size, true);

        const from = vi.spyOn(Uint8Array, 'from');
        try {
            expect(() => ZipPackage.open(raw)).toThrow('Overlapping ZIP entries');
            const copied = from.mock.calls
                .reduce((total, [source]) => total + ((source as unknown as ArrayLike<number>).length ?? 0), 0);
            expect(copied).toBeLessThan(raw.length);
        } finally {
            from.mockRestore();
        }
    });
});

describe('ZipPackage.writes_within_read_limits', () => {
    it('is false once a changed part could not be read back', () => {
        const zip = ZipPackage.open(single_member_zip({ content: Buffer.from('part') }));
        expect(zip.writes_within_read_limits()).toBe(true);
        // Only its length matters here, and that much memory is a lot for a test.
        zip.replace('xl/member.bin', { length: 256 * 1024 * 1024 + 1 } as Uint8Array);
        expect(zip.writes_within_read_limits()).toBe(false);
        zip.remove('xl/member.bin');
        expect(zip.writes_within_read_limits()).toBe(true);
    });

    it('is false for a package that was over the limit, though what it writes is not', () => {
        // Its optional parts were not read, and a fresh open would read them.
        const raw = single_member_zip({ content: Buffer.from('part'), trailing_compressed_byte: true });
        const { central, local } = zip_member(raw, 'xl/member.bin');
        put_u32(raw, central + 24, 512 * 1024 * 1024 + 1);
        put_u32(raw, local + 22, 512 * 1024 * 1024 + 1);
        const zip = ZipPackage.open(raw);
        zip.replace('xl/member.bin', Buffer.from('part'));
        expect(zip.writes_within_read_limits()).toBe(false);
    });
});
