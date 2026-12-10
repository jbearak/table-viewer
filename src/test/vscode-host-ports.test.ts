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
});

describe('VS Code Git LFS port', () => {
    const resource = (fsPath: string) => ({
        scheme: 'file', authority: '', path: fsPath, query: '', fragment: '', fsPath,
    });
    const declined = { type: 'failed', detail: expect.stringContaining('not to trust') };

    it('asks before running Git unless the repository lies inside a workspace folder', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-lfs-trust-'));
        try {
            // outside/          a repository, not a workspace folder
            // outside/nested/   a workspace folder inside that repository
            // workspace/        a workspace folder holding its own repository
            const outside = path.join(root, 'outside');
            const nested = path.join(outside, 'nested');
            const workspace = path.join(root, 'workspace');
            fs.mkdirSync(path.join(outside, '.git'), { recursive: true });
            fs.mkdirSync(nested);
            fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
            vscode_mock.workspace.workspaceFolders = [
                { uri: vscode_mock.Uri.file(workspace) },
                { uri: vscode_mock.Uri.file(nested) },
            ];
            const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage')
                .mockResolvedValue(undefined as never);
            const port = vscode_viewer_host.gitLfs!;

            expect(await port.pull(resource(path.join(outside, 'data.csv')))).toMatchObject(declined);
            expect(warning).toHaveBeenCalledTimes(1);
            expect(warning.mock.calls[0][0]).toBe('Run Git in this folder?');
            // Trusting a folder does not trust the repository around it.
            expect(await port.pull(resource(path.join(nested, 'data.csv')))).toMatchObject(declined);
            expect(warning).toHaveBeenCalledTimes(2);

            // A repository inside a workspace folder runs git unasked, including
            // when the folder comes from a remote host.
            expect(await port.pull(resource(path.join(workspace, 'data.csv'))))
                .not.toMatchObject(declined);
            vscode_mock.workspace.workspaceFolders = [{
                uri: { ...vscode_mock.Uri.file(workspace), scheme: 'vscode-remote' },
            }];
            expect(await port.pull(resource(path.join(workspace, 'data.csv'))))
                .not.toMatchObject(declined);
            expect(warning).toHaveBeenCalledTimes(2);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }, 30_000);
});
