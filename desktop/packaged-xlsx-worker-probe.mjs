// Runs one XLSX write on the worker shipped inside a packaged app.asar, using
// the packaged Electron binary in Node mode, so the archive is read the way
// the app reads it:
//
//   ELECTRON_RUN_AS_NODE=1 "<packaged binary>" desktop/packaged-xlsx-worker-probe.mjs <app.asar> <fixture.xlsx>
//
// Exits non-zero unless the worker starts from the archive and writes the edit.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Worker } from 'node:worker_threads';

const [archive, fixture] = process.argv.slice(2);
if (!archive || !fixture) throw new Error('usage: packaged-xlsx-worker-probe.mjs <app.asar> <fixture.xlsx>');
const raw = new Uint8Array(readFileSync(fixture));
const worker = new Worker(resolve(archive, 'dist', 'desktop', 'xlsx-workbook-write-worker.js'));
const timer = setTimeout(() => {
    console.error('The XLSX write worker did not reply within 60 s.');
    process.exit(1);
}, 60_000);
worker.once('error', (error) => {
    console.error('The XLSX write worker failed:', error);
    process.exit(1);
});
worker.once('message', (reply) => {
    clearTimeout(timer);
    const bytes = reply.ok ? Buffer.from(reply.bytes) : undefined;
    if (!bytes || bytes.equals(Buffer.from(raw)) || bytes.readUInt32LE(0) !== 0x04034b50) {
        console.error('The XLSX write worker did not write the edit:', reply.ok ? `${bytes?.length} bytes` : reply.failure);
        process.exit(1);
    }
    console.log(`Packaged XLSX write worker wrote ${bytes.length} bytes (Electron ${process.versions.electron}).`);
    void worker.terminate();
});
worker.postMessage({ raw, worksheets: [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: 'probe' }] }] });
