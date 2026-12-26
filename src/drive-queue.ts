import { drive_answers, drive_of } from './drives';
import { canonical_file_key } from './resource-identity';

/**
 * Turns for the asynchronous calls this process makes on users' files.
 *
 * Node makes them on a few threads the whole process shares. A call on a drive
 * that has stopped answering (a network share whose server is gone) keeps its
 * thread until the system gives up, minutes later or never, and cannot be
 * taken back. When every thread is held so, nothing opens, local files and the
 * app's own pages included. So the calls are rationed as they are made:
 *
 * - All drives together never hold the last thread, however many are silent.
 *   Calls on the disks the app itself runs from are not rationed, so they
 *   always have it: if one of those disks hangs, so does the app.
 * - A drive may have no more calls out than there are places left. A silent
 *   one so takes at most half of what the silent ones before it left, and a
 *   healthy one that comes after still has several.
 * - A save takes a place but never waits for one: the last look at the file
 *   comes right before it, and a wait between the two would let another
 *   program's change through. That look does wait its turn, so a drive that
 *   has gone silent is never sent a save.
 *
 * Calls on one file are made in the order they were asked for, each after the
 * last has answered. `FileStampPoll` relies on that: a stamp asked for before
 * a load is taken before the load reads.
 *
 * What is rationed is for src/drives.ts to say; in VS Code nothing is.
 */

/**
 * The threads there are to ration. The desktop app raises Node's four (see
 * desktop/main/thread-pool.ts), but on Windows that has not been seen to work,
 * and counting on threads that do not exist would give the last one away.
 */
const THREADS = process.platform === 'win32' ? 4 : Number(process.env.UV_THREADPOOL_SIZE) || 4;
const PLACES = Math.max(1, THREADS - 1);

/** The most calls one drive has out while none is lost. */
const SHARE = Math.ceil(PLACES / 2);

/**
 * How long a call is out before the drive is asked whether it is lost. One can
 * be, for good, on a drive that works again. If the drive answers, the calls
 * overdue on it are lost: those behind them on the same file go ahead. A lost
 * call still holds its thread, so it still counts; see `has_place`.
 */
export const OVERDUE_MS = 10_000;

interface Call {
    readonly file: string;
    readonly make: () => void;
    made_at: number;
    lost: boolean;
}

interface Drive {
    /** The calls it has not answered, the lost ones too. */
    readonly out: Set<Call>;
    readonly waiting: Call[];
    /** Set while its overdue calls are watched. */
    overdue_timer?: ReturnType<typeof setTimeout>;
}

/** The drives with calls out or waiting. */
const drives = new Map<string, Drive>();
/** The calls of all drives that hold a thread. */
const calls_out = new Set<Call>();
/** Set by `stop_drive_calls`. */
let stopped = false;

/** How many rationed calls have not come back. */
export function drive_calls_out(): number {
    return calls_out.size;
}

/**
 * Make no more calls, and give those that are out `patience_ms` to come back.
 * Whether any has not. For a process about to exit, with nobody left to answer.
 */
export async function stop_drive_calls(patience_ms: number): Promise<boolean> {
    stopped = true;
    const until = Date.now() + patience_ms;
    while (calls_out.size > 0 && Date.now() < until) {
        await new Promise((resolve) => { setTimeout(resolve, 10); });
    }
    return calls_out.size > 0;
}

function has_place(drive: Drive): boolean {
    const left = PLACES - calls_out.size;
    if (drive.out.size < left) return true;
    // All its calls are lost, though it has answered a check: one more at a
    // time, so that a drive that works again is served. The check may be wrong
    // and that call lost too, so it ends at one over the share, and the last
    // place is left for another drive. A drive that has lost that many for
    // good is asked nothing more until the app restarts.
    return left > 1 && drive.out.size <= SHARE && [...drive.out].every((call) => call.lost);
}

function make(call: Call, drive: Drive): void {
    drive.out.add(call);
    calls_out.add(call);
    call.made_at = Date.now();
    call.make();
}

function make_waiting_calls(drive: Drive): void {
    if (stopped) return;
    while (has_place(drive)) {
        const busy = new Set([...drive.out].filter((call) => !call.lost).map((call) => call.file));
        const index = drive.waiting.findIndex((call) => !busy.has(call.file));
        if (index < 0) break;
        const [next] = drive.waiting.splice(index, 1);
        make(next, drive);
    }
    const oldest = [...drive.out].find((call) => !call.lost);
    // Windows gives up on a share's calls by itself, within minutes.
    if (process.platform === 'win32' || drive.waiting.length === 0 || oldest === undefined) return;
    drive.overdue_timer ??= setTimeout(
        () => void write_off_lost_calls(drive),
        // At least a second, for a drive that could not even be asked.
        Math.max(1000, oldest.made_at + OVERDUE_MS - Date.now()),
    );
    drive.overdue_timer.unref?.();
}

async function write_off_lost_calls(drive: Drive): Promise<void> {
    const overdue = [...drive.out].filter((call) =>
        !call.lost && Date.now() - call.made_at >= OVERDUE_MS);
    if (overdue.length > 0 && await drive_answers(overdue[0].file, OVERDUE_MS)) {
        for (const call of overdue) call.lost = true;
    }
    drive.overdue_timer = undefined;
    make_waiting_calls(drive);
}

/** Make `call`, one asynchronous file system call on `file_path`, when its
 *  drive's turn comes, or `at_once` if it is a save. */
export function on_drive<T>(
    file_path: string,
    call: () => Promise<T>,
    at_once = false,
): Promise<T> {
    const name = drive_of(file_path);
    if (name === undefined) return call();
    let drive = drives.get(name);
    if (drive === undefined) drives.set(name, drive = { out: new Set(), waiting: [] });
    const queue = drive;
    return new Promise<T>((resolve, reject) => {
        const entry: Call = {
            file: canonical_file_key(file_path),
            made_at: 0,
            lost: false,
            make: () => {
                void (async () => call())().then(resolve, reject).finally(() => {
                    queue.out.delete(entry);
                    calls_out.delete(entry);
                    // Every drive: the place this frees may be another's to take.
                    for (const waiting of [...drives.values()]) make_waiting_calls(waiting);
                    if (queue.out.size > 0 || queue.waiting.length > 0) return;
                    clearTimeout(queue.overdue_timer);
                    if (drives.get(name) === queue) drives.delete(name);
                });
            },
        };
        if (at_once) make(entry, queue);
        else queue.waiting.push(entry);
        make_waiting_calls(queue);
    });
}
