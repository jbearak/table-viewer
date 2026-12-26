// Runs one XLSX open and one XLSX write on the workers shipped inside a
// packaged app.asar, using the packaged Electron binary in Node mode, so the
// archive is read the way the app reads it:
//
//   ELECTRON_RUN_AS_NODE=1 "<packaged binary>" desktop/packaged-xlsx-worker-probe.mjs <app.asar> <fixture.xlsx>
//
// Exits non-zero unless both workers start from the archive, the first reads
// the fixture's cells, and the second writes the edit and reports the cell it
// wrote (the Save receipt, `storedCells`).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { inflateRawSync } from 'node:zlib';

const EDIT = 'packaged worker probe';

/**
 * One part's XML, read through the ZIP central directory. The probe's fixture
 * (src/test/fixtures/basic.xlsx) keeps its first worksheet in sheet1.xml.
 */
function part_text(zip, part) {
    let end = zip.length - 22;
    while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) end -= 1;
    if (end < 0) throw new Error('The written package has no ZIP directory.');
    let entry = zip.readUInt32LE(end + 16);
    for (let index = 0; index < zip.readUInt16LE(end + 10); index += 1) {
        const method = zip.readUInt16LE(entry + 10);
        const size = zip.readUInt32LE(entry + 20);
        const name_length = zip.readUInt16LE(entry + 28);
        const name = zip.toString('utf8', entry + 46, entry + 46 + name_length);
        const local = zip.readUInt32LE(entry + 42);
        if (name === part) {
            const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
            const data = zip.subarray(start, start + size);
            return (method === 8 ? inflateRawSync(data) : data).toString('utf8');
        }
        entry += 46 + name_length + zip.readUInt16LE(entry + 30) + zip.readUInt16LE(entry + 32);
    }
    return undefined;
}

/** The first worksheet's A1 cell holds the edit as inline text. */
function a1_holds_edit(zip) {
    const cell = /<c\b[^>]*\br="A1"[^>]*>([\s\S]*?)<\/c>/.exec(part_text(zip, 'xl/worksheets/sheet1.xml') ?? '');
    return cell !== null && /<t\b[^>]*>([^<]*)<\/t>/.exec(cell[1])?.[1] === EDIT;
}

const [archive, fixture] = process.argv.slice(2);
if (!archive || !fixture) throw new Error('usage: packaged-xlsx-worker-probe.mjs <app.asar> <fixture.xlsx>');
const raw = new Uint8Array(readFileSync(fixture));

function fail(...reason) {
    console.error(...reason);
    process.exit(1);
}

/** The worker's one reply to `job`. */
function reply_from(name, job) {
    const worker = new Worker(resolve(archive, 'dist', 'desktop', name));
    const timer = setTimeout(() => fail(`${name} did not reply within 60 s.`), 60_000);
    worker.once('error', (error) => fail(`${name} failed:`, error));
    worker.postMessage(job);
    return new Promise((done) => worker.once('message', (reply) => {
        clearTimeout(timer);
        void worker.terminate();
        done(reply);
    }));
}

const opened = await reply_from('xlsx-workbook-open-worker.js', { raw, structure: true });
const first = opened.ok ? opened.parts.sheets[0] : undefined;
if (!first?.store.inner.pool.length || opened.structure?.support?.length !== opened.parts.sheets.length) {
    fail('The XLSX open worker did not read the workbook:', opened.ok ? first : opened.message);
}
console.log(`Packaged XLSX open worker read ${first.rowCount} rows (Electron ${process.versions.electron}).`);

const reply = await reply_from('xlsx-workbook-write-worker.js', {
    raw,
    worksheets: [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: EDIT }] }],
    captureStoredCells: true,
    storedCellKeys: [{ sheetIndex: 0, keys: ['0:0'] }],
});
const bytes = reply.ok ? Buffer.from(reply.output.bytes) : undefined;
if (!bytes || !a1_holds_edit(bytes)) {
    fail('The XLSX write worker did not write the edit:', reply.ok ? `${bytes?.length} bytes` : reply.failure);
}
// One plain edit carries nothing, so no cell can have been written as its value.
if (reply.output.cellsAsValues !== undefined) {
    fail('The XLSX write worker reported cells written as values:', reply.output.cellsAsValues);
}
const written = reply.output.storedCells?.find((sheet) => sheet.sheetIndex === 0)?.cells
    .find((cell) => cell.sourceRow === 0 && cell.sourceColumn === 0);
if (written?.after == null) {
    fail('The XLSX write worker did not report the cell it wrote:', JSON.stringify(reply.output.storedCells));
}
console.log(`Packaged XLSX write worker wrote ${bytes.length} bytes and reported A1 (Electron ${process.versions.electron}).`);
