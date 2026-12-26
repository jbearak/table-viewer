// Worker thread entry: parses one workbook, or reads one sheet's first rows,
// then exits. Both hosts bundle this script alongside their main entry point.
import { parentPort } from 'node:worker_threads';
import { XlsxDataSource, xlsx_source_buffers, type XlsxSourceParts } from './data-source/xlsx-source';
import { read_xlsx_first_rows, xlsx_first_rows_signature } from './xlsx-first-rows';
import type { XlsxFirstRowsJob, XlsxFirstRowsReply, XlsxParseJob, XlsxWorkbookOpenReply } from './xlsx-workbook-opener';
import { observe_xlsx_structure } from './xlsx-structural-observation';

const port = parentPort;
if (port === null) throw new Error('The XLSX open worker must run as a worker thread');

async function parse({ raw, structure, firstRows }: XlsxParseJob): Promise<XlsxWorkbookOpenReply> {
    try {
        const source = await XlsxDataSource.create(raw);
        const kept = firstRows !== undefined
            && xlsx_first_rows_signature({ ...firstRows, source }) === firstRows.signature;
        return {
            ok: true,
            parts: source.parts(),
            ...(structure ? { structure: observe_xlsx_structure(raw) } : {}),
            ...(kept ? { firstRowsKept: true } : {}),
        };
    } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
}

async function read_first_rows({ raw, firstRowsOf }: XlsxFirstRowsJob): Promise<XlsxFirstRowsReply> {
    const first = await read_xlsx_first_rows(raw, firstRowsOf);
    if (first === undefined) return {};
    const { source, ...place } = first;
    return { firstRows: { ...place, signature: xlsx_first_rows_signature(first), parts: source.parts() } };
}

port.once('message', (job: XlsxParseJob | XlsxFirstRowsJob) => {
    const send = (reply: XlsxWorkbookOpenReply | XlsxFirstRowsReply, parts: XlsxSourceParts | undefined): void => {
        port.postMessage(reply, parts === undefined ? [] : xlsx_source_buffers(parts));
        port.close();
    };
    if ('firstRowsOf' in job) void read_first_rows(job).then((reply) => send(reply, reply.firstRows?.parts));
    else void parse(job).then((reply) => send(reply, reply.ok ? reply.parts : undefined));
});
