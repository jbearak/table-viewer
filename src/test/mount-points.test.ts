import { describe, expect, it } from 'vitest';
import { parse_mount_output, parse_mountinfo, read_mount_points } from '../mount-points';

describe('the system\'s list of mounts', () => {
    it('reads macOS\'s mount', () => {
        expect(parse_mount_output([
            '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
            '//me@server/Team%20Data on /Volumes/Team Data (smbfs, nodev, nosuid, mounted by me)',
            'map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)',
            'me@host:/srv on /Users/me/nas (2024) (macfuse, nodev, nosuid, mounted by me)',
            '',
        ].join('\n'))).toEqual([
            '/', '/Volumes/Team Data', '/System/Volumes/Data/home', '/Users/me/nas (2024)',
        ]);
    });

    it('takes every reading of a source that itself looks like a mount', () => {
        expect(parse_mount_output('host:/a on /b on /Users/me/nas (nfs)\n'))
            .toContain('/Users/me/nas');
    });

    it('reads Linux\'s mountinfo, with its octal escapes', () => {
        expect(parse_mountinfo([
            '22 1 0:21 / / rw,relatime shared:1 - ext4 /dev/sda1 rw',
            '40 22 0:35 / /home/me/my\\040nas rw,nosuid - fuse.sshfs me@host:/srv rw',
            '',
        ].join('\n'))).toEqual(['/', '/home/me/my nas']);
    });

    it.runIf(process.platform !== 'win32')('finds the root of this machine', () => {
        expect(read_mount_points()).toContain('/');
    });
});
