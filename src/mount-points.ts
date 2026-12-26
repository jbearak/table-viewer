import { spawnSync } from 'child_process';
import * as fs from 'fs';

/** The mount points in the output of macOS's `mount`, whose lines read
 *  `<source> on <mount point> (<options>)`. */
export function parse_mount_output(output: string): string[] {
    return output.split('\n').flatMap((line) => {
        const [, ...rest] = line.replace(/ \([^()]*\)$/, '').split(' on /');
        // A source with " on /" in its own name makes the line ambiguous. Every
        // reading is taken: a mount point too many costs nothing.
        return rest.map((_, index) => `/${rest.slice(index).join(' on /')}`);
    });
}

/** The mount points in Linux's `/proc/self/mountinfo`: the fifth field, with
 *  spaces and the like in octal. */
export function parse_mountinfo(mountinfo: string): string[] {
    return mountinfo.split('\n').flatMap((line) => {
        const mount_point = line.split(' ')[4];
        return mount_point === undefined ? [] : [mount_point.replace(
            /\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)),
        )];
    });
}

/**
 * Where file systems are mounted, as the system lists them, which it does
 * without asking any of them: a drive that is silent holds nothing up here.
 * Node has no call for this. On macOS it takes a run of `mount`, about 4 ms.
 * Empty on Windows, where a path's root names its drive.
 */
export function read_mount_points(): string[] {
    if (process.platform === 'win32') return [];
    if (process.platform === 'darwin') {
        const { stdout } = spawnSync('/sbin/mount', { encoding: 'utf8', timeout: 1000 });
        return parse_mount_output(stdout ?? '');
    }
    try {
        return parse_mountinfo(fs.readFileSync('/proc/self/mountinfo', 'utf8'));
    } catch {
        return [];
    }
}
