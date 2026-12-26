import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const system = vi.hoisted(() => ({
    mounts: [] as string[],
    /** Paths a call was made on, other than to set a test up. */
    touched: [] as string[],
    /** Times the list of mounts was read. */
    looked: 0,
    /** The list of mounts cannot be read. */
    unreadable: false,
}));

vi.mock('../mount-points', () => ({
    read_mount_points: () => {
        system.looked += 1;
        return system.unreadable ? [] : ['/', ...system.mounts];
    },
}));

vi.mock('fs', async (import_original) => {
    const actual = await import_original<typeof import('fs')>();
    const watched = Object.fromEntries((['readlinkSync', 'statSync', 'lstatSync'] as const).map(
        (name) => [name, (file: string, ...rest: never[]) => {
            system.touched.push(String(file));
            return (actual[name] as (...args: unknown[]) => unknown)(file, ...rest);
        }],
    ));
    return { ...actual, default: { ...actual, ...watched }, ...watched };
});

let dir: string;
let nas: string;
let drives: typeof import('../drives');

beforeAll(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tv-drives-')));
    // A mount in an ordinary folder, as sshfs makes: nothing in its path says so.
    nas = path.join(dir, 'nas');
    fs.mkdirSync(path.join(nas, 'deep', 'er'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tables'));
    fs.writeFileSync(path.join(nas, 'deep', 'far.csv'), 'far');
    fs.writeFileSync(path.join(dir, 'tables', 'near.csv'), 'near');
    fs.symlinkSync(path.join(nas, 'deep', 'far.csv'), path.join(dir, 'tables', 'far-link.csv'));
    fs.symlinkSync(path.join('..', 'nas', 'deep'), path.join(dir, 'tables', 'folder-link'));
    fs.symlinkSync(path.join(dir, 'tables', 'folder-link'), path.join(dir, 'link-to-link'));
    fs.symlinkSync('loop', path.join(dir, 'loop'));
    fs.symlinkSync(path.join('nas', '..', 'tables'), path.join(dir, 'over-and-back'));
});

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

beforeEach(async () => {
    vi.resetModules();
    drives = await import('../drives');
    Object.assign(system, { mounts: [nas, '/Volumes/Share'], touched: [], looked: 0, unreadable: false });
});

describe('which drive a file is on', () => {
    beforeEach(() => drives.ration_drives());

    it('is the mount above it, whatever the path looks like', () => {
        const files = ['a.csv', 'deep/b.csv', 'deep/er/c.csv', 'not/there/d.csv'];
        const found = files.map((file) => drives.drive_of(path.join(nas, file)));
        expect(new Set(found).size).toBe(1);
        expect(found[0]).toBeDefined();
        expect(drives.drive_of('/Volumes/Share/x/y.csv')).toBeDefined();
        expect(drives.drive_of('/Volumes/Share/x/y.csv')).not.toBe(found[0]);
    });

    it('is none for a file on the app\'s own disk that nobody has asked about yet', () => {
        expect(drives.drive_of(path.join(dir, 'tables', 'near.csv'))).toBeUndefined();
        expect(drives.drive_of(path.join(dir, 'nas-but-not-quite', 'x.csv'))).toBeUndefined();
        expect(drives.drive_of(path.join(os.homedir(), 'new', 'folder', 'x.csv'))).toBeUndefined();
    });

    it('is the target\'s for a link, and leaves the files beside the link alone', () => {
        const far = drives.drive_of(path.join(nas, 'deep', 'far.csv'));
        for (const link of ['tables/far-link.csv', 'tables/folder-link/far.csv', 'link-to-link/far.csv']) {
            expect(drives.drive_of(path.join(dir, link))).toBe(far);
        }
        expect(drives.drive_of(path.join(dir, 'tables', 'near.csv'))).toBeUndefined();
        // A link that goes round in circles is a file that cannot be opened.
        expect(drives.drive_of(path.join(dir, 'loop', 'x.csv'))).toBeUndefined();
    });

    it('is told without a call on the drive', () => {
        drives.find_drive(path.join(nas, 'deep', 'far.csv'));
        drives.find_drive(path.join(dir, 'tables', 'far-link.csv'));
        drives.find_drive(path.join(dir, 'link-to-link', 'far.csv'));
        // Not even to find that a path comes back out of it.
        drives.find_drive(path.join(dir, 'over-and-back', 'near.csv'));
        expect(system.touched.length).toBeGreaterThan(0);
        expect(system.touched.filter((file) => file.startsWith(nas))).toEqual([]);
    });

    it('is looked up afresh when a file is opened again', () => {
        const clock = vi.spyOn(performance, 'now');
        const late = path.join(dir, 'late', 'x.csv');
        fs.mkdirSync(path.dirname(late));
        fs.writeFileSync(late, 'late');
        expect(drives.find_drive(late)).toBeUndefined();
        system.mounts.push(path.join(dir, 'late'));
        clock.mockReturnValue(performance.now() + 60_000);
        // Every other call goes by the last look.
        expect(drives.drive_of(late)).toBeUndefined();
        expect(drives.find_drive(late)).toBeDefined();
        expect(drives.drive_of(late)).toBeDefined();
        clock.mockRestore();
    });

    it('is not forgotten to be a share\'s because the file was asked about while that was away', () => {
        const clock = vi.spyOn(performance, 'now');
        const file = '/Volumes/Share/x/y.csv';
        const share = drives.find_drive(file);
        expect(share).toBeDefined();
        const mounted = system.mounts;
        system.mounts = [nas];
        clock.mockReturnValue(performance.now() + 60_000);
        expect(drives.find_drive(file)).toBeUndefined();
        system.mounts = mounted;
        clock.mockReturnValue(performance.now() + 60_000);
        // A window's checks for changes, which ask for no new look.
        expect(drives.drive_of(file)).toBe(share);
        clock.mockRestore();
    });
});

it('does not take a share for the app\'s own disk by a list read before it came back', () => {
    drives.ration_drives();
    const clock = vi.spyOn(performance, 'now');
    const at = performance.now() + 600_000;
    const share = path.join(dir, 'returning');
    fs.mkdirSync(share);
    const files = ['a.csv', 'b.csv'].map((name) => path.join(share, name));
    for (const file of files) fs.writeFileSync(file, 'a');
    clock.mockReturnValue(at);
    drives.find_drive(path.join(dir, 'elsewhere.csv'));
    // The share comes back, and a window looks at its file, all within a second.
    system.mounts.push(share);
    clock.mockReturnValue(at + 600);
    expect(drives.drive_of(files[0])).toBeUndefined();
    clock.mockReturnValue(at + 60_000);
    expect(drives.drive_of(files[0])).toBeDefined();
    expect(drives.drive_of(files[1])).toBe(drives.drive_of(files[0]));

    // Nor by an older list, when a new one cannot be read.
    const later = path.join(dir, 'later');
    fs.mkdirSync(later);
    fs.writeFileSync(path.join(later, 'c.csv'), 'c');
    system.mounts.push(later);
    system.unreadable = true;
    clock.mockReturnValue(at + 120_000);
    expect(drives.drive_of(path.join(later, 'c.csv'))).toBeUndefined();
    system.unreadable = false;
    clock.mockReturnValue(at + 180_000);
    expect(drives.drive_of(path.join(later, 'c.csv'))).toBeDefined();
    clock.mockRestore();
});

it('looks nothing up until the app asks for drives to be told apart', () => {
    const file = path.join(nas, 'deep', 'far.csv');
    expect(drives.find_drive(file)).toBeUndefined();
    expect(drives.drive_of(file)).toBeUndefined();
    expect(system.looked).toBe(0);
    expect(system.touched).toEqual([]);
    drives.ration_drives();
    expect(drives.drive_of(file)).toBeDefined();
});

describe.skipIf(process.platform === 'win32')('reading a file from another process', () => {
    const answers = (name: string, patience_ms = 10_000) =>
        drives.drive_answers(path.join(dir, name), patience_ms);

    it('takes a file, an empty one or a folder that can be read for an answer', async () => {
        fs.writeFileSync(path.join(dir, 'empty.csv'), '');
        fs.writeFileSync(path.join(dir, "it's $(a) \"name\".csv"), 'x');
        await expect(answers('nas/deep/far.csv')).resolves.toBe(true);
        await expect(answers('empty.csv')).resolves.toBe(true);
        await expect(answers("it's $(a) \"name\".csv")).resolves.toBe(true);
        await expect(answers('nas/deep')).resolves.toBe(true);
        // Gone, says the folder it was in.
        await expect(answers('nas/deep/gone.csv')).resolves.toBe(true);
    });

    it('takes an error for none, and does not wait for ever', async () => {
        await expect(answers('no/such/folder.csv')).resolves.toBe(false);
        // Nobody writes to it, so reading it hangs as on a dead drive.
        execFileSync('mkfifo', [path.join(dir, 'hangs.csv')]);
        await expect(answers('hangs.csv', 200)).resolves.toBe(false);
        if (process.getuid?.() !== 0) {
            const locked = path.join(dir, 'locked');
            fs.mkdirSync(locked, { mode: 0o000 });
            await expect(answers('locked')).resolves.toBe(false);
            fs.chmodSync(locked, 0o700);
        }
    });
});
