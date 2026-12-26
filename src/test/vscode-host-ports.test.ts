import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { vscode_file_system_port, vscode_host_ui_port, vscode_viewer_host } from '../vscode-host-ports';
import * as vscode_mock from './mocks/vscode';

beforeEach(() => {
    vi.restoreAllMocks();
    vscode_mock.__reset();
});

describe('VS Code host UI port', () => {
    it('requires an explicit reset in the saved view warning', async () => {
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage')
            .mockResolvedValueOnce(undefined as never)
            .mockResolvedValueOnce('Reset and Open' as never);
        await expect(vscode_host_ui_port.show_saved_view_reset_dialog()).resolves.toBe('cancel');
        expect(warning).toHaveBeenCalledWith(
            "Table Viewer can't read this file's saved view.",
            { modal: true, detail: expect.stringContaining('Other files') },
            'Reset and Open',
        );
        await expect(vscode_host_ui_port.show_saved_view_reset_dialog()).resolves.toBe('reset');
    });

    it('maps the oversized-file warning actions', async () => {
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage')
            .mockResolvedValue('Open Anyway' as never);

        await expect(vscode_host_ui_port.show_file_size_limit_dialog({
            actualBytes: 784.9 * 1024 * 1024,
            limitBytes: 256 * 1024 * 1024,
        })).resolves.toBe('openAnyway');

        expect(warning).toHaveBeenCalledWith(
            'This file exceeds the configured file-size threshold.',
            {
                modal: true,
                detail: 'The file is 784.9 MiB. Table Viewer is configured to ask before opening files larger than 256 MiB. Opening it may use significant memory or take some time, depending on your computer and the file.',
            },
            'Open Anyway',
            'Change Limit',
        );

        warning.mockResolvedValue('Change Limit' as never);
        await expect(vscode_host_ui_port.show_file_size_limit_dialog({
            actualBytes: 2,
            limitBytes: 1,
        })).resolves.toBe('configure');

        warning.mockResolvedValue(undefined as never);
        await expect(vscode_host_ui_port.show_file_size_limit_dialog({
            actualBytes: 2,
            limitBytes: 1,
        })).resolves.toBe('cancel');
    });

    it.each([
        ['maxFileSizeMiB', '@id:tableViewer.maxFileSizeMiB'],
        ['csvMaxRows', '@id:tableViewer.csvMaxRows'],
    ] as const)('opens the exact %s setting', async (target, query) => {
        const execute = vi.spyOn(vscode_mock.commands, 'executeCommand');

        await vscode_host_ui_port.open_setting(target);

        expect(execute).toHaveBeenCalledWith(
            'workbench.action.openSettings',
            query,
        );
    });
});

describe('VS Code file system port', () => {
    it('replaces a local file atomically on disk', async () => {
        const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tv-vscode-port-')));
        try {
            const file = path.join(dir, 'book.csv');
            fs.writeFileSync(file, 'old');
            const inode = fs.statSync(file).ino;
            const provider_write = vi.fn(async () => {});
            vscode_mock.__setWriteFileImplementation(provider_write);

            await vscode_file_system_port.write_file(vscode_mock.Uri.file(file), Buffer.from('new'));

            expect(fs.readFileSync(file, 'utf8')).toBe('new');
            expect(fs.statSync(file).ino).not.toBe(inode);
            expect(provider_write).not.toHaveBeenCalled();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('leaves other schemes to their filesystem provider', async () => {
        const provider_write = vi.fn(async () => {});
        vscode_mock.__setWriteFileImplementation(provider_write);
        const uri = vscode_mock.Uri.from({ scheme: 'vscode-remote', authority: 'host', path: '/data/book.csv' });

        await vscode_file_system_port.write_file(uri, Buffer.from('new'));

        expect(provider_write).toHaveBeenCalledWith(expect.objectContaining({ scheme: 'vscode-remote' }), Buffer.from('new'));
    });

    // VS Code 1.134 reports a FIFO as type 0 and a symlink to /dev/zero as
    // type 64 (SymbolicLink alone), both size 0. Its readFile blocks on the
    // FIFO for good and grew the extension host past 8 GB on /dev/zero.
    it.each([
        ['a FIFO', vscode_mock.FileType.Unknown],
        ['a symlink to a device', vscode_mock.FileType.SymbolicLink],
        ['a directory', vscode_mock.FileType.Directory],
    ])('refuses to stat or read %s', async (_label, type) => {
        vscode_mock.__setStatImplementation(async () => ({ type, size: 0, mtime: 1 }));
        const provider_read = vi.fn(async () => new Uint8Array(1));
        vscode_mock.__setReadFileImplementation(provider_read);
        const uri = vscode_mock.Uri.file('/repo/data.csv');

        await expect(vscode_file_system_port.stat(uri)).rejects.toThrow('Not a regular file');
        await expect(vscode_file_system_port.read_file(uri)).rejects.toThrow('Not a regular file');
        expect(provider_read).not.toHaveBeenCalled();
    });

    it('reads a regular file, including through a symlink', async () => {
        vscode_mock.__setStatImplementation(async () => ({
            type: vscode_mock.FileType.File | vscode_mock.FileType.SymbolicLink,
            size: 1,
            mtime: 1,
        }));
        vscode_mock.__setReadFileImplementation(async () => new Uint8Array([65]));
        const uri = vscode_mock.Uri.file('/repo/data.csv');

        await expect(vscode_file_system_port.stat(uri)).resolves.toEqual({ size: 1, mtime: 1 });
        await expect(vscode_file_system_port.read_file(uri)).resolves.toEqual(new Uint8Array([65]));
    });

    it('leaves other schemes to their provider, without an extra stat before reading', async () => {
        const provider_stat = vi.fn(async () => ({ type: vscode_mock.FileType.Unknown, size: 1, mtime: 1 }));
        vscode_mock.__setStatImplementation(provider_stat);
        vscode_mock.__setReadFileImplementation(async () => new Uint8Array([65]));
        const uri = vscode_mock.Uri.from({ scheme: 'git', path: '/repo/data.csv' });

        await expect(vscode_file_system_port.read_file(uri)).resolves.toEqual(new Uint8Array([65]));
        expect(provider_stat).not.toHaveBeenCalled();
        await expect(vscode_file_system_port.stat(uri)).resolves.toEqual({ size: 1, mtime: 1 });
    });
});

describe('VS Code Git LFS port', () => {
    const resource = (fsPath: string) => ({
        scheme: 'file', authority: '', path: fsPath, query: '', fragment: '', fsPath,
    });
    const declined = { type: 'failed', detail: expect.stringContaining('not to trust') };

    it('asks before running Git, even inside a workspace folder, and remembers an approval', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-lfs-trust-'));
        try {
            // Workspace Trust covers the folder, but git may load a repository
            // it cannot vouch for, so even a repository in the folder asks.
            fs.mkdirSync(path.join(root, '.git'));
            vscode_mock.workspace.workspaceFolders = [{ uri: vscode_mock.Uri.file(root) }];
            const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage')
                .mockResolvedValue(undefined as never);
            const port = vscode_viewer_host.gitLfs!;
            const file = resource(path.join(root, 'data.csv'));

            expect(await port.pull(file)).toMatchObject(declined);
            expect(warning).toHaveBeenCalledTimes(1);
            expect(warning.mock.calls[0][0]).toBe('Run Git in this folder?');
            expect(warning.mock.calls[0][1]).toMatchObject({ modal: true });

            warning.mockResolvedValue('Run Git' as never);
            expect(await port.pull(file)).not.toMatchObject(declined);
            expect(await port.pull(file)).not.toMatchObject(declined);
            expect(warning).toHaveBeenCalledTimes(2);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }, 30_000);
});
