// Opens XLSX workbooks on a worker thread, so parsing a large one does not
// freeze every window. The worker reads the bytes into the source the calling
// thread would have built, and its cells come back moved rather than copied.
import { getHeapStatistics } from 'node:v8';
import type { ResourceLimits } from 'node:worker_threads';
import { XlsxDataSource, type XlsxSourceParts } from './data-source/xlsx-source';
import type { XlsxStructuralObservation } from './xlsx-structural-observation';
import { run_in_worker } from './xlsx-worker';
import { ZipPackage } from './zip-package';

export interface XlsxWorkbookOpenJob {
    readonly raw: Uint8Array;
    /** Scan the workbook's structure too (`observe_xlsx_structure`). */
    readonly structure: boolean;
}

export type XlsxWorkbookOpenReply =
    | { readonly ok: true; readonly parts: XlsxSourceParts; readonly structure?: XlsxStructuralObservation }
    | { readonly ok: false; readonly message: string };

export interface OpenedXlsxWorkbook {
    readonly source: XlsxDataSource;
    /** Present only when the job asked for it and a worker ran it: the caller scans otherwise. */
    readonly structure?: XlsxStructuralObservation;
}

export interface XlsxWorkbookOpenOptions {
    /** Stops the worker; the open then rejects with the signal's reason. */
    readonly signal?: AbortSignal;
    /**
     * Told that the workbook will be parsed off this thread. From here on the
     * open always settles: a worker that dies is noticed.
     */
    readonly on_worker?: () => void;
}

/** Parses workbooks somewhere other than the calling thread. */
export interface XlsxWorkbookOpenerPort {
    /** Rejects as `XlsxDataSource.create` would. */
    open(job: XlsxWorkbookOpenJob, options?: XlsxWorkbookOpenOptions): Promise<OpenedXlsxWorkbook>;
}

export interface WorkerXlsxWorkbookOpenerOptions {
    /** The built worker script. */
    readonly worker_path: string;
    /** Workbooks whose parts inflate to less are parsed on the calling thread. */
    readonly min_worker_bytes?: number;
    /** Told when the worker could not run and the workbook was parsed on the calling thread. */
    readonly on_fallback: (error: unknown) => void;
    readonly resource_limits?: ResourceLimits;
}

/**
 * A parse takes about 40 ms per MiB of XML, and a worker costs about 40 ms to
 * start. Measured on the inflated size, not the file's: a file of repeated
 * values can inflate a hundredfold.
 */
const DEFAULT_MIN_WORKER_BYTES = 1024 * 1024;

const OUT_OF_MEMORY = 'ERR_WORKER_OUT_OF_MEMORY';

/** Whether an open failed for want of memory, which trying again would not mend. */
export function is_xlsx_open_out_of_memory(error: unknown): boolean {
    return (error as { code?: unknown } | null)?.code === OUT_OF_MEMORY;
}

export function create_worker_xlsx_workbook_opener(
    options: WorkerXlsxWorkbookOpenerOptions,
): XlsxWorkbookOpenerPort {
    const min_worker_bytes = options.min_worker_bytes ?? DEFAULT_MIN_WORKER_BYTES;
    // One parse at a time, as on the calling thread: a comparison's two sides,
    // or every window restored at launch, would otherwise hold all their
    // working memory at once.
    let last_turn: Promise<void> = Promise.resolve();
    return {
        async open(job, { signal, on_worker } = {}) {
            if (inflated_bytes(job.raw) < min_worker_bytes) {
                return { source: await XlsxDataSource.create(job.raw) };
            }
            on_worker?.();
            const turn = last_turn;
            let end_turn!: () => void;
            last_turn = new Promise((resolve) => { end_turn = resolve; });
            try {
                // One cancelled while it waits is let go, bytes and all.
                await Promise.race([turn, aborted(signal)]);
                signal?.throwIfAborted();
                const reply = await run_in_worker(options.worker_path, job, options.resource_limits ?? {
                    // What fits on this thread must fit there.
                    maxOldGenerationSizeMb: Math.ceil(getHeapStatistics().heap_size_limit / 2 ** 20),
                }, signal).catch((error: unknown) => {
                    signal?.throwIfAborted();
                    if (is_xlsx_open_out_of_memory(error)) {
                        // Trying here would freeze, or crash, every window.
                        throw Object.assign(new Error('There is not enough memory to open this workbook.'), {
                            code: OUT_OF_MEMORY,
                        });
                    }
                    // The worker could not start or load, or it died. The
                    // bytes were copied to it, not moved, so they are here.
                    options.on_fallback(error);
                    return undefined;
                });
                if (reply === undefined) return { source: await XlsxDataSource.create(job.raw) };
                if (!reply.ok) throw new Error(reply.message);
                return {
                    source: XlsxDataSource.from_parts(reply.parts),
                    ...(reply.structure === undefined ? {} : { structure: reply.structure }),
                };
            } finally {
                // Not before the turn it may still have been waiting for.
                void turn.then(end_turn);
            }
        },
    };
}

/** Settles only when `signal` aborts. */
function aborted(signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener('abort', () => resolve(), { once: true });
    });
}

/** What every part inflates to, as the package declares it; 0 for bytes that are no package. */
function inflated_bytes(raw: Uint8Array): number {
    try {
        return ZipPackage.open(raw).inflated_size;
    } catch {
        return 0;
    }
}
