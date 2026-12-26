import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { read_mount_points } from './mount-points';
import { canonical_file_key } from './resource-identity';

/**
 * Which drive a file is on, told without touching the file: a call on a drive
 * that has stopped answering is exactly what this is for avoiding.
 */

/** Until this is set every file counts as on the app's own disks, and nothing
 *  is looked up. */
let rationing = false;

/** Tell drives apart from here on, so that src/drive-queue.ts rations the
 *  calls on them. For the desktop app; VS Code has threads and a file service
 *  of its own, and other extensions to share them with. */
export function ration_drives(): void {
    rationing = true;
}

/** How long the list of mounts serves before a file is looked up in a new one. */
const MOUNTS_FRESH_MS = 1000;
/** As many links as the system itself follows, about. */
const MAX_LINKS = 40;

let mounts: ReadonlySet<string> = new Set();
/** The mounts the app itself runs from: the root, and those of the home folder,
 *  where its database is, and the temporary folder. If one hangs, so does the app. */
let own_mounts: ReadonlySet<string> = new Set();
let mounts_read_at = -Infinity;

/** The drive of each file looked up and found; undefined for the app's own disks. */
const drive_by_file = new Map<string, string | undefined>();

/** Names one folder one way where the file system takes several. */
function fold(folder: string): string {
    return process.platform === 'linux' ? folder : folder.normalize('NFC').toLowerCase();
}

function mount_holding(folder: string): string {
    for (let at = folder; ; at = path.dirname(at)) {
        const name = fold(at);
        if (mounts.has(name) || path.dirname(at) === at) return name;
    }
}

/** Whether the list is one read just now. */
function refresh_mounts(): boolean {
    if (performance.now() - mounts_read_at < MOUNTS_FRESH_MS) return false;
    const found = read_mount_points();
    // Nothing found is a failure to look; the last list is the better guess.
    if (found.length > 0) mounts = new Set(found.map(fold));
    own_mounts = new Set([os.homedir(), os.tmpdir()].flatMap((folder) => {
        try {
            const real = fs.realpathSync.native(folder);
            return [mount_holding(real), fold(path.parse(real).root)];
        } catch {
            return [];
        }
    }));
    mounts_read_at = performance.now();
    // On Windows there is no list to read: a path's root names its drive.
    return found.length > 0 || process.platform === 'win32';
}

/** What each path links to, or that it is no link: kept while asking about many files at once. */
export type LinksRead = Map<string, string | undefined>;

function link_target(entry: string, links_read?: LinksRead): string | undefined {
    if (links_read?.has(entry)) return links_read.get(entry);
    let target: string | undefined;
    try {
        target = fs.readlinkSync(entry);
    } catch {
        // Not a link, or not there.
    }
    links_read?.set(entry, target);
    return target;
}

/** Walk the path, following links, for as long as it stays on the app's own
 *  disks. The first step off them names the drive, and is not taken. */
function locate(file: string, links_read?: LinksRead): string | undefined {
    let at = path.parse(file).root;
    const rest = file.slice(at.length).split(path.sep);
    for (let links = 0; ;) {
        const name = rest.shift();
        const next = name === undefined ? at : path.join(at, name);
        const mount = mount_holding(next);
        if (!own_mounts.has(mount)) return mount;
        if (name === undefined) return undefined;
        const target = links < MAX_LINKS ? link_target(next, links_read) : undefined;
        if (target === undefined) {
            at = next;
            continue;
        }
        links += 1;
        const { root } = path.parse(target);
        if (root !== '') at = root;
        rest.unshift(...target.slice(root.length).split(path.sep));
    }
}

/**
 * Look up which drive a file is on, as things are now: links and mounts may
 * have changed since the last time. For when a file is opened or asked about
 * afresh; every other call on it goes by `drive_of`.
 */
export function find_drive(file_path: string, links_read?: LinksRead): string | undefined {
    if (!rationing) return undefined;
    const mounts_are_new = refresh_mounts();
    const file = canonical_file_key(file_path);
    const drive = locate(file, links_read);
    // On the app's own disks, it seems. But if it is not there, it may be on a
    // share that is not mounted now, and if it is, on one mounted since the
    // list was read. So nothing is remembered that would hold after that.
    if (drive === undefined && !(mounts_are_new && fs.existsSync(file))) drive_by_file.delete(file);
    else drive_by_file.set(file, drive);
    return drive;
}

/** The mount point of the drive a file is on, or undefined for one of the
 *  app's own disks. */
export function drive_of(file_path: string): string | undefined {
    const file = canonical_file_key(file_path);
    return drive_by_file.has(file) ? drive_by_file.get(file) : find_drive(file);
}

/** Reads a byte of a file, or the names in a folder: that of the file, when it
 *  is gone. One process, whichever it does, for a kill to end. */
const READ_SCRIPT = '[ -e "$1" ] || set -- "${1%/*}"; '
    + '[ -d "$1" ] && exec ls -f "$1" >/dev/null; exec head -c 1 "$1" >/dev/null';

/**
 * Whether a file can be read within `patience_ms`. Another process tries: it
 * takes none of this one's file threads, and can be ended if no answer comes.
 * Only a read that works counts, because the system can go on answering for a
 * dead share's file attributes from memory, and fail other calls by itself.
 */
export function drive_answers(file_path: string, patience_ms: number): Promise<boolean> {
    return new Promise((resolve) => {
        execFile(
            '/bin/sh',
            ['-c', READ_SCRIPT, 'sh', file_path],
            { timeout: patience_ms, killSignal: 'SIGKILL' },
            (error) => resolve(error === null),
        );
    });
}
