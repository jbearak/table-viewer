import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const system = vi.hoisted(() => ({
    mounts: [] as string[],
    /** Paths a call was made on, other than to set a test up. */
    touched: [] as string[],
    ended: null as object | null,
}));

vi.mock('../mount-points', () => ({ read_mount_points: () => ['/', ...system.mounts] }));

vi.mock('child_process', async (import_original) => ({
    ...await import_original<typeof import('child_process')>(),
    execFile: (_command: string, _args: string[], _options: object, done: (error: unknown) => void) => {
        done(system.ended);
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
    system.mounts = [nas, '/Volumes/Share'];
    system.touched = [];
});

describe('which drive a file is on', () => {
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
        expect(drives.find_drive(late)).toBeUndefined();
        system.mounts.push(path.join(dir, 'late'));
        clock.mockReturnValue(performance.now() + 60_000);
        // Every other call goes by the last look.
        expect(drives.drive_of(late)).toBeUndefined();
        expect(drives.find_drive(late)).toBeDefined();
        expect(drives.drive_of(late)).toBeDefined();
        clock.mockRestore();
    });
});

describe('asking a drive from another process', () => {
    it.each([
        ['an exit without error', null, true],
        ['an exit that says the file is missing', { code: 1, killed: false }, true],
        ['being ended for want of an answer', { code: null, killed: true, signal: 'SIGKILL' }, false],
        ['not starting at all', { code: 'EAGAIN' }, false],
    ])('takes %s for %s', async (_how, ended, answers) => {
        system.ended = ended;
        await expect(drives.drive_answers('/Volumes/Share/x.csv', 1000)).resolves.toBe(answers);
    });
});
