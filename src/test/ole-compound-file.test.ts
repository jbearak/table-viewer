import CFB from 'cfb';
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { read_compound_file_stream } from '../ole-compound-file';
import { parse_xls } from '../parse-xls';

const FIXTURES = path.join(__dirname, 'fixtures');

function cfb_workbook(buf: Buffer): Buffer {
    const file = CFB.read(buf, { type: 'buffer' });
    const entry = CFB.find(file, '/Workbook') ?? CFB.find(file, '/Book');
    return Buffer.from(entry!.content as Uint8Array);
}

function container(streams: Record<string, Buffer>): Buffer {
    const file = CFB.utils.cfb_new();
    for (const [name, content] of Object.entries(streams)) CFB.utils.cfb_add(file, name, content);
    return Buffer.from(CFB.write(file, { type: 'buffer' }) as Uint8Array);
}

function patterned(length: number, seed: number): Buffer {
    const out = Buffer.alloc(length);
    for (let i = 0; i < length; i++) out[i] = (i * 31 + seed) & 0xff;
    return out;
}

const ENDOFCHAIN = -2;
const FREESECT = -1;
const FATSECT = -3;

/**
 * A version-3 container: FAT sectors first, then the directory, then
 * `data_sectors` data sectors. `fat` maps a data sector (counted from 0) to
 * the next data sector or a negative marker; `streams` are root children with
 * a start data sector and declared size.
 */
function hand_built(
    data_sectors: number,
    fat: Record<number, number>,
    streams: { name: string; start: number; size: number }[],
): Buffer {
    const directory_sectors = Math.ceil((streams.length + 1) / 4);
    let fat_sectors = 1;
    while (fat_sectors * 128 < fat_sectors + directory_sectors + data_sectors) fat_sectors++;
    const total_sectors = fat_sectors + directory_sectors + data_sectors;
    const buf = Buffer.alloc(512 * (1 + total_sectors));
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(buf);
    buf.writeUInt16LE(0x3e, 24);
    buf.writeUInt16LE(3, 26);
    buf.writeUInt16LE(0xfffe, 28);
    buf.writeUInt16LE(9, 30);
    buf.writeUInt16LE(6, 32);
    buf.writeInt32LE(fat_sectors, 44);
    buf.writeInt32LE(fat_sectors, 48);
    buf.writeUInt32LE(4096, 56);
    buf.writeInt32LE(ENDOFCHAIN, 60);
    buf.writeInt32LE(ENDOFCHAIN, 68);
    for (let i = 0; i < 109; i++) buf.writeInt32LE(i < fat_sectors ? i : FREESECT, 76 + i * 4);
    const set_fat = (sector: number, next: number) => buf.writeInt32LE(next, 512 + sector * 4);
    for (let i = 0; i < fat_sectors * 128; i++) set_fat(i, i < fat_sectors ? FATSECT : FREESECT);
    for (let d = 0; d < directory_sectors; d++) {
        set_fat(fat_sectors + d, d + 1 < directory_sectors ? fat_sectors + d + 1 : ENDOFCHAIN);
    }
    const first_data = fat_sectors + directory_sectors;
    for (const [sector, next] of Object.entries(fat)) {
        set_fat(first_data + Number(sector), next < 0 ? next : first_data + next);
    }
    const directory = 512 * (1 + fat_sectors);
    const write_entry = (slot: number, name: string, type: number, start: number, size: number, right: number) => {
        const offset = directory + slot * 128;
        Buffer.from(`${name}\0`, 'utf16le').copy(buf, offset);
        buf.writeUInt16LE((name.length + 1) * 2, offset + 64);
        buf[offset + 66] = type;
        buf.writeInt32LE(-1, offset + 68);
        buf.writeInt32LE(right, offset + 72);
        buf.writeInt32LE(-1, offset + 76);
        buf.writeInt32LE(start, offset + 116);
        buf.writeInt32LE(size, offset + 120);
    };
    write_entry(0, 'Root Entry', 5, ENDOFCHAIN, 0, -1);
    buf.writeInt32LE(streams.length > 0 ? 1 : -1, directory + 76);
    streams.forEach((stream, i) => {
        const start = stream.start < 0 ? stream.start : first_data + stream.start;
        write_entry(1 + i, stream.name, 2, start, stream.size, i + 1 < streams.length ? i + 2 : -1);
    });
    return buf;
}

describe('read_compound_file_stream', () => {
    it.each(fs.readdirSync(FIXTURES).filter((name) => name.endsWith('.xls')))(
        'returns the same Workbook bytes as cfb for %s',
        (name) => {
            const buf = fs.readFileSync(path.join(FIXTURES, name));
            expect(read_compound_file_stream(buf, ['Workbook', 'Book'])).toEqual(cfb_workbook(buf));
        },
    );

    it.each([
        ['mini stream', 1000],
        ['one byte below the cutoff', 4095],
        ['exactly the cutoff', 4096],
        ['many sectors', 300_000],
    ])('matches cfb for a Workbook stream in the %s', (_label, size) => {
        const buf = container({
            '/SummaryInformation': patterned(200, 7),
            '/Workbook': patterned(size, 3),
            '/Other': patterned(9000, 5),
        });
        const ours = read_compound_file_stream(buf, ['Workbook', 'Book']);
        expect(ours).toEqual(cfb_workbook(buf));
        expect(ours).toEqual(patterned(size, 3));
    });

    it('falls back to Book and ignores streams nested in storages', () => {
        const buf = container({
            '/Embedded/Workbook': patterned(5000, 1),
            '/Book': patterned(5000, 2),
        });
        expect(read_compound_file_stream(buf, ['Workbook', 'Book'])).toEqual(patterned(5000, 2));
    });

    it('returns undefined when no workbook stream exists', () => {
        const buf = container({ '/Other': patterned(5000, 2) });
        expect(read_compound_file_stream(buf, ['Workbook', 'Book'])).toBeUndefined();
    });

    it('stops at a FAT cycle that a stream enters mid-chain', () => {
        // Sectors 0 -> 1 -> 0. cfb's chain walk for a start sector it did not
        // index has no cycle check, so this 3.5 KB file exhausts its heap.
        const buf = hand_built(2, { 0: 1, 1: 0 }, [{ name: 'Workbook', start: 1, size: 8192 }]);
        const started = performance.now();
        const stream = read_compound_file_stream(buf, ['Workbook']);
        expect(stream!.length).toBe(1024);
        expect(performance.now() - started).toBeLessThan(1000);
    });

    it('reads each sector once when many entries start inside one long chain', () => {
        // One chain through every data sector, and an entry starting at each
        // sector of it. cfb copies the rest of the chain once per entry.
        const sectors = 2000;
        const fat: Record<number, number> = {};
        for (let s = 0; s < sectors; s++) fat[s] = s + 1 < sectors ? s + 1 : ENDOFCHAIN;
        const streams = Array.from({ length: 120 }, (_unused, i) => ({
            name: i === 0 ? 'Workbook' : `S${i}`,
            start: i * 16,
            size: 0x7fffffff,
        }));
        const buf = hand_built(sectors, fat, streams);
        const started = performance.now();
        expect(read_compound_file_stream(buf, ['Workbook'])!.length).toBeGreaterThan(0);
        expect(performance.now() - started).toBeLessThan(1000);
    });

    it('ignores a looping DIFAT the file does not need', () => {
        const buf = hand_built(2, { 0: ENDOFCHAIN }, [{ name: 'Workbook', start: 0, size: 100 }]);
        buf.writeInt32LE(3, 68);
        buf.writeInt32LE(5, 72);
        const difat_sector = 512 * 4;
        buf.fill(0xff, difat_sector, difat_sector + 512);
        buf.writeInt32LE(3, difat_sector + 508);
        // The header's one FAT sector already covers every sector.
        expect(read_compound_file_stream(buf, ['Workbook'])).toEqual(Buffer.alloc(0));
    });

    it('refuses a DIFAT chain that loops while FAT sectors are still missing', () => {
        // 300 data sectors need a second FAT sector; the header lists only the
        // first, and the DIFAT sector meant to list the second points at itself.
        const buf = hand_built(300, { 0: ENDOFCHAIN }, [{ name: 'Workbook', start: 0, size: 100 }]);
        buf.writeInt32LE(FREESECT, 76 + 4);
        const difat = 10; // a data sector, used as the DIFAT
        const at = 512 * (1 + difat);
        buf.fill(0xff, at, at + 512);
        buf.writeInt32LE(ENDOFCHAIN, at);
        buf.writeInt32LE(difat, at + 508);
        buf.writeInt32LE(difat, 68);
        buf.writeInt32LE(5, 72);
        expect(() => read_compound_file_stream(buf, ['Workbook'])).toThrow('Not a valid .xls file');
    });

    it('parse_xls reads the cyclic container through the bounded reader', () => {
        const buf = hand_built(2, { 0: 1, 1: 0 }, [{ name: 'Workbook', start: 1, size: 8192 }]);
        const started = performance.now();
        try {
            parse_xls(buf);
        } catch {
            // Refusing the zero-filled stream is fine; finishing quickly is the point.
        }
        expect(performance.now() - started).toBeLessThan(1000);
    });
});
