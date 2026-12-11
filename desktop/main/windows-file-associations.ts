import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { TABLE_FILE_EXTENSIONS, TABLE_FORMATS } from '../../src/table-format';

export const WINDOWS_FILE_ASSOCIATIONS = TABLE_FORMATS.map(
    ({ extension, description }) => ({ extension, description }),
);

export const SUPPORTED_FILE_EXTENSIONS = TABLE_FILE_EXTENSIONS;

export type RegistryCommandRunner = (args: readonly string[]) => Promise<void>;

/** Registry writes used only by electron-builder's portable wrapper.
 *
 * Portable ProgIDs are separate from the installed app's TableViewer.* keys:
 * running one form must not redirect or remove the other form's handler. Like
 * desktop/installer.nsh, OpenWithProgids is populated without changing the
 * extension key's default value, so Excel or another spreadsheet app remains
 * the user's default.
 */
export function portable_file_association_commands(
    portable_executable: string,
): readonly (readonly string[])[] {
    const executable_command = `"${portable_executable}" "%1"`;
    const executable_icon = `"${portable_executable}",0`;
    const commands: string[][] = [];

    for (const { extension, description } of WINDOWS_FILE_ASSOCIATIONS) {
        const prog_id = `TableViewerPortable.${extension}`;
        const prog_id_key = `HKCU\\Software\\Classes\\${prog_id}`;
        commands.push(
            ['add', prog_id_key, '/ve', '/d', description, '/f'],
            ['add', `${prog_id_key}\\DefaultIcon`, '/ve', '/d', executable_icon, '/f'],
            [
                'add',
                `${prog_id_key}\\shell\\open\\command`,
                '/ve',
                '/d',
                executable_command,
                '/f',
            ],
            [
                'add',
                `HKCU\\Software\\Classes\\.${extension}\\OpenWithProgids`,
                '/v',
                prog_id,
                '/t',
                'REG_NONE',
                '/d',
                '',
                '/f',
            ],
        );
    }

    return commands;
}

/**
 * The absolute path of Windows' own `reg.exe`.
 *
 * A bare `reg.exe` is unsafe: libuv, like `CreateProcess`, tries the working
 * directory before `PATH`, and a launch by file association can start this app in
 * the opened file's folder. A `reg.exe` shipped next to a `.csv` would then run
 * on every start (see git-executable.ts for the same rule for `git`). Only a
 * `SystemRoot` with a drive letter or UNC prefix is used, so the lookup can't
 * fall back to the working directory or its drive.
 */
export function registry_executable(
    env: Readonly<Record<string, string | undefined>> = process.env,
): string {
    let system_root: string | undefined;
    for (const [name, value] of Object.entries(env)) {
        if (name.toUpperCase() === 'SYSTEMROOT') system_root = value?.trim();
    }
    const root = system_root && /^(?:[a-zA-Z]:[\\/]|[\\/]{2}[^\\/])/u.test(system_root)
        ? system_root
        : 'C:\\Windows';
    return path.win32.join(root, 'System32', 'reg.exe');
}

function run_registry_command(args: readonly string[]): Promise<void> {
    return new Promise((resolve, reject) => {
        execFile(registry_executable(), [...args], { windowsHide: true }, (error) => {
            if (error) reject(error);
            else resolve();
        });
    });
}

/** Register the stable outer portable executable, never Electron's temporary
 * extracted executable. Re-running refreshes every command after the portable
 * file has been moved. Registration failure is reported to the caller but must
 * not prevent the viewer from starting. */
export async function register_portable_file_associations(
    portable_executable: string,
    run: RegistryCommandRunner = run_registry_command,
): Promise<boolean> {
    let succeeded = true;
    for (const command of portable_file_association_commands(portable_executable)) {
        try {
            await run(command);
        } catch {
            succeeded = false;
        }
    }
    return succeeded;
}
