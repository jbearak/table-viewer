// Worker thread entry: parses one workbook, then exits. Both hosts bundle this
// script alongside their main entry point.
import { parentPort } from 'node:worker_threads';
import { XlsxDataSource, xlsx_source_buffers } from './data-source/xlsx-source';
import type { XlsxWorkbookOpenJob, XlsxWorkbookOpenReply } from './xlsx-workbook-opener';
import { observe_xlsx_structure } from './xlsx-structural-observation';

const port = parentPort;
if (port === null) throw new Error('The XLSX open worker must run as a worker thread');

async function open(job: XlsxWorkbookOpenJob): Promise<XlsxWorkbookOpenReply> {
    try {
        const parts = (await XlsxDataSource.create(job.raw)).parts();
        return { ok: true, parts, ...(job.structure ? { structure: observe_xlsx_structure(job.raw) } : {}) };
    } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
}

port.once('message', (job: XlsxWorkbookOpenJob) => {
    void open(job).then((reply) => {
        port.postMessage(reply, reply.ok ? xlsx_source_buffers(reply.parts) : []);
        port.close();
    });
});
