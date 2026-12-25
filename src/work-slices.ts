/** How long work on the host's main thread runs before it lets other events in. */
const WORK_SLICE_MS = 4;

/** When the event-loop turn running now was handed to sliced work. */
let turn_started = 0;
/** Settles once every turn already asked for has been handed out. */
let turns: Promise<void> = Promise.resolve();

/**
 * Wait for an event-loop turn of one's own. Two sorts that yield together
 * would otherwise resume together, and stall the window for both slices.
 */
function next_turn(): Promise<void> {
    turns = turns.then(() => new Promise<void>((resolve) => {
        setImmediate(() => {
            turn_started = performance.now();
            resolve();
        });
    }));
    return turns;
}

function cancelled_error(): Error {
    const error = new Error('The work was cancelled.');
    error.name = 'AbortError';
    return error;
}

export function throw_if_cancelled(is_cancelled: () => boolean): void {
    if (is_cancelled()) throw cancelled_error();
}

/** Let other events in now, however little of the slice is spent. */
export async function take_turn(is_cancelled: () => boolean): Promise<void> {
    throw_if_cancelled(is_cancelled);
    await next_turn();
    throw_if_cancelled(is_cancelled);
}

/**
 * A point where long work on the main thread can stop. It yields only once the
 * slice is spent: a yield costs up to 0.2 ms in the window, more than most of
 * the steps between checkpoints. Only a yield can let a cancellation in, so
 * the ones that do not yield make it no slower to notice.
 */
export async function cancellation_checkpoint(is_cancelled: () => boolean): Promise<void> {
    throw_if_cancelled(is_cancelled);
    if (performance.now() - turn_started >= WORK_SLICE_MS) await next_turn();
    throw_if_cancelled(is_cancelled);
}

/** Do `work` over `[0, count)` in runs of `per_run`, with a checkpoint after each. */
export async function in_runs(
    count: number,
    per_run: number,
    is_cancelled: () => boolean,
    work: (start: number, end: number) => void,
): Promise<void> {
    for (let start = 0; start < count; start += per_run) {
        work(start, Math.min(start + per_run, count));
        await cancellation_checkpoint(is_cancelled);
    }
}
