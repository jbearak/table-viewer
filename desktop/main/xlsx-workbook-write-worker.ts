// Worker thread entry: runs one XLSX workbook write, posts the bytes or the
// failure back, and exits. Built to dist/desktop/xlsx-workbook-write-worker.js.
import { parentPort } from 'node:worker_threads';
import {
    run_xlsx_workbook_write_job,
    xlsx_workbook_write_failure,
    type XlsxWorkbookWriteJob,
} from '../../src/xlsx-workbook-write-job';
import type { XlsxWorkbookWriteReply } from './xlsx-workbook-writer';

const port = parentPort;
if (port === null) throw new Error('The XLSX write worker must run as a worker thread');

port.once('message', (job: XlsxWorkbookWriteJob) => {
    let reply: XlsxWorkbookWriteReply;
    try {
        reply = { ok: true, output: run_xlsx_workbook_write_job(job) };
    } catch (error) {
        reply = { ok: false, failure: xlsx_workbook_write_failure(error) };
    }
    if (reply.ok) {
        try {
            // The worker exits next, so its buffer can move instead of being copied.
            port.postMessage(reply, [reply.output.bytes.buffer as ArrayBuffer]);
        } catch {
            port.postMessage(reply);
        }
    } else {
        port.postMessage(reply);
    }
    port.close();
});
