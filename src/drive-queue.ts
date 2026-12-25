import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { canonical_file_key } from './resource-identity';

/**
 * Turns for the asynchronous calls this process makes on users' files.
 *
 * Node makes them on four threads the whole process shares. A call on a drive
 * that has stopped answering (a network share whose server is gone) keeps its
 * thread until the system gives up, minutes later or never, and cannot be
 * taken back. Four of those and nothing opens, local files and the app's own
 * pages included. So the calls are rationed as they are made: each drive has
 * one out, and a second only while no other drive has any, which leaves
 * threads for every other drive however many windows wait on a dead one.
 *
 * Calls on one file are made in the order they were asked for, each after the
 * last has answered. `FileStampPoll` relies on that: a stamp asked for before
 * a load is taken before the load reads.
 *
 * What counts as a drive is `drive_key`'s business. The disks the app itself
 * runs from are not rationed: if one of them hangs, so does the app.
 */

/**
 * How long a call is out before another may be made past it, the same file's
 * included. A call can be lost for good on a drive that works again, and the
 * files behind it must not wait for a restart.
 */
export const OVERDUE_MS = 10_000;

interface Call {
    readonly file: string;
    readonly background: boolean;
    readonly make: () => void;
    made_at: number;
}

interface Drive {
    readonly out: Set<Call>;
    readonly waiting: Call[];
    overdue_timer?: ReturnType<typeof setTimeout>;
}

/** The drives with calls out or waiting. */
const drives = new Map<string, Drive>();
/** The calls that have not come back, on every drive. */
const calls_out = new Set<Call>();
/** Set by `stop_drive_calls`. */
let stopped = false;

/** The device number behind each file that has answered, and behind its folder. */
const devices = new Map<string, number>();
let own_devices: ReadonlySet<number> | undefined;

/** Whether a device is one the app itself runs from: the disks of the home
 *  folder, where its database is, and of the temporary folder. */
function is_own_device(device: number): boolean {
    own_devices ??= new Set([os.homedir(), os.tmpdir()].flatMap((folder) => {
        try {
            return [fs.statSync(folder).dev];
        } catch {
            return [];
        }
    }));
    return own_devices.has(device);
}

/** The volume a path names by the platform's conventions, if it does. */
function named_volume(file: string): string | undefined {
    if (process.platform === 'win32') return path.parse(file).root;
    return /^\/(?:Volumes|net|mnt|media\/[^/]+|run\/media\/[^/]+)\/[^/]+/.exec(file)?.[0];
}

/**
 * Which drive a file is on, as far as can be told without touching it: the
 * volume its path names; failing that, the device number its last answer
 * carried, or a neighbour's; before any answer, its folder. Undefined for one
 * of the app's own disks.
 *
 * A file with calls pending stays where they are, so that learning its device
 * meanwhile does not let a later call overtake them.
 */
function drive_key(file: string): string | undefined {
    for (const [key, drive] of drives) {
        for (const call of [...drive.out, ...drive.waiting]) if (call.file === file) return key;
    }
    const folder = path.dirname(file);
    const device = devices.get(file) ?? devices.get(folder);
    if (device !== undefined && is_own_device(device)) return undefined;
    return named_volume(file) ?? (device === undefined ? folder : `device ${device}`);
}

/** Remember which device a file's stat came from. */
export function note_device(file_path: string, stat: { readonly dev: number | bigint }): void {
    const file = canonical_file_key(file_path);
    devices.set(file, Number(stat.dev));
    devices.set(path.dirname(file), Number(stat.dev));
}

/**
 * Whether the main thread may make a synchronous call on a file: it is on one
 * of the app's own disks, or nothing is known of its drive, not even a call
 * that is still out.
 */
export function may_block_on(file_path: string): boolean {
    const file = canonical_file_key(file_path);
    const device = devices.get(file);
    if (device !== undefined) return is_own_device(device);
    const key = drive_key(file);
    return key === undefined || !drives.has(key);
}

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

function may_make(drive: Drive, call: Call): boolean {
    if (stopped) return false;
    const [other] = drive.out;
    if (other === undefined) return true;
    // `calls_out` counts `other`, so this keeps two threads free.
    if (drive.out.size > 1 || calls_out.size > 1) return false;
    return Date.now() - other.made_at >= OVERDUE_MS
        || !(call.background || call.file === other.file);
}

function make_waiting_calls(drive: Drive): void {
    for (let next = drive.waiting[0]; next !== undefined; next = drive.waiting[0]) {
        if (!may_make(drive, next)) {
            const [other] = drive.out;
            if (stopped || other === undefined) return;
            // At least a second: an overdue call can also be held back by other drives.
            drive.overdue_timer ??= setTimeout(() => {
                drive.overdue_timer = undefined;
                make_waiting_calls(drive);
            }, Math.max(1000, other.made_at + OVERDUE_MS - Date.now()));
            drive.overdue_timer.unref?.();
            return;
        }
        drive.waiting.shift();
        drive.out.add(next);
        calls_out.add(next);
        next.made_at = Date.now();
        next.make();
    }
}

/**
 * Make `call`, one asynchronous file system call on `file_path`, when its
 * drive's turn comes. A `background` call is one nobody is waiting for; it
 * never takes the drive's second place unless the first is overdue.
 */
export function on_drive<T>(
    file_path: string,
    call: () => Promise<T>,
    background = false,
): Promise<T> {
    const file = canonical_file_key(file_path);
    const key = drive_key(file);
    if (key === undefined) return call();
    let drive = drives.get(key);
    if (drive === undefined) drives.set(key, drive = { out: new Set(), waiting: [] });
    const queue = drive;
    return new Promise<T>((resolve, reject) => {
        const entry: Call = {
            file,
            background,
            made_at: 0,
            make: () => {
                void (async () => call())().then(resolve, reject).finally(() => {
                    queue.out.delete(entry);
                    calls_out.delete(entry);
                    // Every drive: the number this lowers may have held another back.
                    for (const waiting of [...drives.values()]) make_waiting_calls(waiting);
                    if (queue.out.size > 0 || queue.waiting.length > 0) return;
                    clearTimeout(queue.overdue_timer);
                    if (drives.get(key) === queue) drives.delete(key);
                });
            },
        };
        queue.waiting.push(entry);
        make_waiting_calls(queue);
    });
}
