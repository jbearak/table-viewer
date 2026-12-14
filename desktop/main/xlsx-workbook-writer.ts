// Writes XLSX workbooks on a worker thread, so a large save does not freeze
// every window while the package is rebuilt. The controller still owns every
// check, the disk write, and host state; the worker only turns bytes and edits
// into bytes.
import { run_in_worker } from '../../src/xlsx-worker';
import type { ResourceLimits } from 'node:worker_threads';
import {
    run_xlsx_workbook_write_job,
    xlsx_workbook_write_error,
    type XlsxWorkbookWriteJob,
    type XlsxWorkbookWriteOutput,
    type XlsxWorkbookWriterPort,
} from '../../src/xlsx-workbook-write-job';

/** Where a write ran: a test or log can tell a worker write from a fallback. */
export type XlsxWorkbookWritePath = 'worker' | 'inProcess' | 'fallback';

export interface WorkerXlsxWorkbookWriterOptions {
    /** The built worker script. */
    readonly worker_path: string;
    /**
     * Smaller packages are written on the calling thread: there a write takes
     * about as long as starting a worker.
     */
    readonly min_worker_bytes: number;
    /** Told when the worker could not run and the write ran in-process instead. */
    readonly on_fallback: (error: unknown) => void;
    readonly on_write?: (path: XlsxWorkbookWritePath) => void;
    /** Node's defaults when absent. */
    readonly resource_limits?: ResourceLimits;
}

/**
 * Packages under 64 KiB are written in-process. A worker job costs about
 * 17 ms beyond the write itself (Electron 43, Apple silicon), about what an
 * in-process write of a package this size takes.
 */
export const DEFAULT_MIN_WORKER_BYTES = 64 * 1024;

export function create_worker_xlsx_workbook_writer(
    options: WorkerXlsxWorkbookWriterOptions,
): XlsxWorkbookWriterPort {
    const in_process = (job: XlsxWorkbookWriteJob, path: XlsxWorkbookWritePath): XlsxWorkbookWriteOutput => {
        const output = run_xlsx_workbook_write_job(job);
        options.on_write?.(path);
        return output;
    };
    return {
        async write(job) {
            if (job.raw.byteLength < options.min_worker_bytes) return in_process(job, 'inProcess');
            const reply = await run_in_worker(options.worker_path, job, options.resource_limits).catch((error: unknown) => {
                // Running out of memory there would only freeze, or crash,
                // the main process here.
                if ((error as { code?: unknown } | null)?.code === 'ERR_WORKER_OUT_OF_MEMORY') {
                    throw Object.assign(new Error('There is not enough memory to save this workbook.'), {
                        code: 'ERR_WORKER_OUT_OF_MEMORY',
                    });
                }
                // Otherwise the worker could not start, load, or receive the
                // job, or it died. `job.raw` was copied, not moved, so the
                // same write can still run here.
                options.on_fallback(error);
                return undefined;
            });
            if (reply === undefined) return in_process(job, 'fallback');
            options.on_write?.('worker');
            if (!reply.ok) throw xlsx_workbook_write_error(reply.failure);
            return reply.output;
        },
    };
}
