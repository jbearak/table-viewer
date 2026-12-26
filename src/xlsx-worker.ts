import { Worker, type ResourceLimits } from 'node:worker_threads';
import { join } from 'node:path';
import type { XlsxWorkbookWriteJob, XlsxWorkbookWriteOutput, XlsxWorkbookWriteFailure } from './xlsx-workbook-write-job';
import type { CopyCaptureJob, CopyCaptureResult } from './xlsx-cell-versions';
import type { XlsxFirstRowsJob, XlsxFirstRowsReply, XlsxParseJob, XlsxWorkbookOpenReply } from './xlsx-workbook-opener';

export type XlsxWorkbookWriteReply =
    | { readonly ok: true; readonly output: XlsxWorkbookWriteOutput }
    | { readonly ok: false; readonly failure: XlsxWorkbookWriteFailure };

export function capture_in_worker(job: CopyCaptureJob): Promise<CopyCaptureResult> {
    return run_in_worker(join(__dirname, 'xlsx-workbook-write-worker.js'), job);
}

/** Resolves with the worker's one reply; rejects if it never gives one. */
export function run_in_worker(worker_path: string, job: CopyCaptureJob): Promise<CopyCaptureResult>;
export function run_in_worker(
    worker_path: string, job: XlsxWorkbookWriteJob, resource_limits?: ResourceLimits,
): Promise<XlsxWorkbookWriteReply>;
export function run_in_worker(
    worker_path: string, job: XlsxParseJob, resource_limits: ResourceLimits, signal?: AbortSignal,
): Promise<XlsxWorkbookOpenReply>;
export function run_in_worker(
    worker_path: string, job: XlsxFirstRowsJob, resource_limits: ResourceLimits, signal?: AbortSignal,
): Promise<XlsxFirstRowsReply>;
export function run_in_worker<Reply>(
    worker_path: string,
    job: XlsxWorkbookWriteJob | CopyCaptureJob | XlsxParseJob | XlsxFirstRowsJob,
    resource_limits?: ResourceLimits,
    /** Stops the worker, and rejects with its reason. */
    signal?: AbortSignal,
): Promise<Reply> {
    return new Promise((resolve, reject) => {
        const worker = new Worker(worker_path, resource_limits === undefined ? {} : { resourceLimits: resource_limits });
        // A write in flight must not keep a quitting app alive.
        worker.unref();
        let settled = false;
        const settle = (finish: () => void): void => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', stop);
            worker.removeAllListeners();
            // Keep a listener so a late error cannot become an uncaught exception.
            worker.on('error', () => {});
            void worker.terminate();
            finish();
        };
        const stop = (): void => settle(() => reject(signal!.reason));
        signal?.addEventListener('abort', stop);
        worker.once('message', (reply: Reply) => settle(() => resolve(reply)));
        worker.once('messageerror', (error) => settle(() => reject(error)));
        worker.once('error', (error) => settle(() => reject(error)));
        worker.once('exit', (code) => settle(() => reject(
            new Error(`The XLSX worker exited with code ${code} before replying`),
        )));
        try {
            worker.postMessage(job);
        } catch (error) {
            settle(() => reject(error));
        }
    });
}
