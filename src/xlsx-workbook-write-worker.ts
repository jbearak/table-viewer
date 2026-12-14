// Worker thread entry: handles one Save or Copy, then exits. Both hosts
// bundle this script alongside their main entry point.
import { parentPort } from 'node:worker_threads';
import {
    run_xlsx_workbook_write_job,
    xlsx_workbook_write_failure,
    type XlsxWorkbookWriteJob,
} from './xlsx-workbook-write-job';
import type { XlsxWorkbookWriteReply } from './xlsx-worker';
import { XlsxCellVersions, type CopyCaptureJob } from './xlsx-cell-versions';

const port = parentPort;
if (port === null) throw new Error('The XLSX write worker must run as a worker thread');

port.once('message', (job: XlsxWorkbookWriteJob | CopyCaptureJob) => {
    if ('keys' in job) {
        port.postMessage(XlsxCellVersions.capture_job(job));
        port.close();
        return;
    }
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
