// Opens XLSX workbooks on a worker thread, so parsing a large one does not
// freeze every window. The worker reads the bytes into the source the calling
// thread would have built, and its cells come back moved rather than copied.
import { getHeapStatistics } from 'node:v8';
import type { ResourceLimits } from 'node:worker_threads';
import { XlsxDataSource, type XlsxSourceParts } from './data-source/xlsx-source';
import type { XlsxFirstRows } from './xlsx-first-rows';
import type { XlsxStructuralObservation } from './xlsx-structural-observation';
import { run_in_worker } from './xlsx-worker';
import { ZipPackage } from './zip-package';

export interface XlsxWorkbookOpenJob {
    readonly raw: Uint8Array;
    /** Scan the workbook's structure too (`observe_xlsx_structure`). */
    readonly structure: boolean;
    /** The sheet whose first rows `on_first_rows` is to be given. */
    readonly firstRowsOf?: number;
}

/** What the worker is asked for the workbook itself. */
export interface XlsxParseJob extends Omit<XlsxWorkbookOpenJob, 'firstRowsOf'> {
    /** Rows already shown, to be compared with the workbook's own. */
    readonly firstRows?: ShownFirstRows;
}

export type XlsxWorkbookOpenReply =
    | {
        readonly ok: true;
        readonly parts: XlsxSourceParts;
        readonly structure?: XlsxStructuralObservation;
        readonly firstRowsKept?: true;
    }
    | { readonly ok: false; readonly message: string };

/** What it is asked for a sheet's first rows, which it reads and nothing else. */
export interface XlsxFirstRowsJob extends Pick<XlsxWorkbookOpenJob, 'raw'> {
    readonly firstRowsOf: number;
}

type ShownFirstRows = Omit<XlsxFirstRows, 'source'> & { readonly signature: string };

export interface XlsxFirstRowsReply {
    readonly firstRows?: ShownFirstRows & { readonly parts: XlsxSourceParts };
}

export interface OpenedXlsxWorkbook {
    readonly source: XlsxDataSource;
    /** Present only when the job asked for it and a worker ran it: the caller scans otherwise. */
    readonly structure?: XlsxStructuralObservation;
    /** The first rows sent ahead are in `source` as they were shown. */
    readonly firstRowsKept?: true;
}

export interface XlsxWorkbookOpenOptions {
    /** Stops the worker; the open then rejects with the signal's reason. */
    readonly signal?: AbortSignal;
    /**
     * Told that the workbook will be parsed off this thread. From here on the
     * open always settles: a worker that dies is noticed.
     */
    readonly on_worker?: () => void;
    /**
     * Given the first rows of `firstRowsOf`, which do not wait for the parsing
     * of other workbooks. Not called for a workbook that opens quickly, for a
     * sheet that must be read whole, or once `signal` has aborted.
     */
    readonly on_first_rows?: (first: XlsxFirstRows) => void;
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
    /** Workbooks whose parts inflate to less send no first rows ahead. */
    readonly min_first_rows_bytes?: number;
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
/** Below this the whole workbook follows its first rows too soon to be worth two deliveries. */
const DEFAULT_MIN_FIRST_ROWS_BYTES = 4 * 1024 * 1024;

const OUT_OF_MEMORY = 'ERR_WORKER_OUT_OF_MEMORY';

/** Whether an open failed for want of memory, which trying again would not mend. */
export function is_xlsx_open_out_of_memory(error: unknown): boolean {
    return (error as { code?: unknown } | null)?.code === OUT_OF_MEMORY;
}

export function create_worker_xlsx_workbook_opener(
    options: WorkerXlsxWorkbookOpenerOptions,
): XlsxWorkbookOpenerPort {
    const min_worker_bytes = options.min_worker_bytes ?? DEFAULT_MIN_WORKER_BYTES;
    const min_first_rows_bytes = options.min_first_rows_bytes ?? DEFAULT_MIN_FIRST_ROWS_BYTES;
    // One parse at a time, as on the calling thread: a comparison's two sides,
    // or every window restored at launch, would otherwise hold all their
    // working memory at once. First rows are read one at a time too, beside
    // the parse, so there are never more than two workers, each with a copy
    // of one file.
    const parse_in_turn = one_at_a_time();
    const read_first_rows_in_turn = one_at_a_time();
    const resource_limits = () => options.resource_limits ?? {
        // What fits on this thread must fit there.
        maxOldGenerationSizeMb: Math.ceil(getHeapStatistics().heap_size_limit / 2 ** 20),
    };

    const parse = async (job: XlsxParseJob, signal: AbortSignal | undefined): Promise<OpenedXlsxWorkbook> => {
        const reply = await run_in_worker(options.worker_path, job, resource_limits(), signal).catch((error: unknown) => {
            signal?.throwIfAborted();
            if (is_xlsx_open_out_of_memory(error)) {
                // Trying here would freeze, or crash, every window.
                throw Object.assign(new Error('There is not enough memory to open this workbook.'), {
                    code: OUT_OF_MEMORY,
                });
            }
            // The worker could not start or load, or it died. The bytes were
            // copied to it, not moved, so they are here.
            options.on_fallback(error);
            return undefined;
        });
        if (reply === undefined) return { source: await XlsxDataSource.create(job.raw) };
        if (!reply.ok) throw new Error(reply.message);
        return {
            source: XlsxDataSource.from_parts(reply.parts),
            ...(reply.structure === undefined ? {} : { structure: reply.structure }),
            ...(reply.firstRowsKept ? { firstRowsKept: true as const } : {}),
        };
    };

    const read_first_rows = (job: XlsxFirstRowsJob, signal: AbortSignal | undefined): Promise<XlsxFirstRowsReply> => (
        // Whatever stops the worker from reading them is the parse's to report.
        run_in_worker(options.worker_path, job, resource_limits(), signal).catch(() => ({}))
    );

    return {
        async open({ raw, structure, firstRowsOf }, { signal, on_worker, on_first_rows } = {}) {
            const size = inflated_bytes(raw);
            if (size < min_worker_bytes) return { source: await XlsxDataSource.create(raw) };
            on_worker?.();
            let firstRows: ShownFirstRows | undefined;
            if (firstRowsOf !== undefined && on_first_rows !== undefined && size >= min_first_rows_bytes) {
                const reply = await read_first_rows_in_turn(() => read_first_rows({ raw, firstRowsOf }, signal), signal);
                if (reply.firstRows !== undefined) {
                    const { parts, ...shown } = reply.firstRows;
                    firstRows = shown;
                    on_first_rows({ ...shown, source: XlsxDataSource.from_parts(parts) });
                }
            }
            const job = { raw, structure, ...(firstRows === undefined ? {} : { firstRows }) };
            return parse_in_turn(() => parse(job, signal), signal);
        },
    };
}

/**
 * Runs what it is given one after another, in the order given. One whose
 * signal aborts while it waits is let go at once, bytes and all, and the next
 * goes on waiting for the one that is running.
 */
function one_at_a_time(): <T>(run: () => Promise<T>, signal: AbortSignal | undefined) => Promise<T> {
    let last: Promise<unknown> = Promise.resolve();
    return async (run, signal) => {
        const turn = last;
        let end_turn!: () => void;
        last = new Promise<void>((resolve) => { end_turn = resolve; });
        try {
            await Promise.race([turn, aborted(signal)]);
            signal?.throwIfAborted();
            return await run();
        } finally {
            // Not before the turn it may still have been waiting for.
            void turn.then(end_turn);
        }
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
