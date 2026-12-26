import * as fs from 'fs';
import * as path from 'path';
import { canonical_file_key } from '../../src/resource-identity';
import { is_gone } from './drive-answers';

const OPEN_WINDOWS_FILE_NAME = 'open-windows.json';

function open_windows_file_path(user_data_dir: string): string {
    return path.join(user_data_dir, OPEN_WINDOWS_FILE_NAME);
}

/** Save the viewer files from a completed application quit. */
export function save_open_window_paths(
    user_data_dir: string,
    file_paths: readonly string[],
): void {
    const target = open_windows_file_path(user_data_dir);
    if (file_paths.length === 0) {
        fs.rmSync(target, { force: true });
        return;
    }

    fs.mkdirSync(user_data_dir, { recursive: true });
    const temporary = `${target}.${process.pid}.tmp`;
    try {
        fs.writeFileSync(
            temporary,
            JSON.stringify(file_paths),
            { encoding: 'utf8', mode: 0o600 },
        );
        fs.renameSync(temporary, target);
    } catch (error) {
        try {
            fs.rmSync(temporary, { force: true });
        } catch {
            // Best-effort temp cleanup.
        }
        throw error;
    }
}

/** Consume the last clean quit's viewer files, keeping only paths `can_restore` accepts. */
export function take_open_window_paths(
    user_data_dir: string,
    can_restore: (file_path: string) => boolean,
): string[] {
    const target = open_windows_file_path(user_data_dir);
    let raw: unknown;
    try {
        raw = JSON.parse(fs.readFileSync(target, 'utf8'));
    } catch {
        raw = [];
    }

    try {
        fs.rmSync(target, { force: true });
    } catch {
        // Restoration is a convenience and must never make startup fail. Do not
        // restore when the record cannot be consumed, or it would repeat forever.
        return [];
    }
    if (!Array.isArray(raw)) return [];
    return raw.filter(
        (candidate): candidate is string => typeof candidate === 'string' && can_restore(candidate),
    );
}

/**
 * Opens the previous session's files again, in their order, leaving out those
 * that are gone. A file whose drive has not answered by the end of
 * `ask_drive`'s patience is opened all the same: its window says "Loading…"
 * until the drive answers, in its place among the others, where a window left
 * out would be one the person never hears about.
 */
export class PreviousWindows {
    /** The files not dealt with yet, for a quit meanwhile to save again. */
    waiting: readonly string[] = [];
    private reopening: Promise<void> = Promise.resolve();

    constructor(
        /** Whether a window opened now would be let through. */
        private readonly may_open: () => boolean,
        private readonly open: (file_path: string) => void,
    ) {}

    reopen(file_paths: readonly string[]): Promise<void> {
        this.waiting = file_paths;
        return this.resume();
    }

    /** Go on where a quit stopped it, now that the quit has been refused. */
    resume(): Promise<void> {
        this.reopening = this.reopening.then(async () => {
            const answers = new Map(this.waiting.map((file_path) => [file_path, is_gone(file_path)]));
            while (this.waiting.length > 0) {
                const [file_path] = this.waiting;
                const gone = await answers.get(file_path);
                if (!this.may_open()) return;
                if (this.waiting[0] !== file_path) continue; // Left out meanwhile.
                this.waiting = this.waiting.slice(1);
                if (!gone) this.open(file_path);
            }
        });
        return this.reopening;
    }

    /** Wait no more for files the person opened: one they then close stays closed. */
    leave_out(file_paths: readonly string[]): void {
        const opened = new Set(file_paths.map((file_path) => canonical_file_key(file_path)));
        this.waiting = this.waiting.filter((file_path) => !opened.has(canonical_file_key(file_path)));
    }
}
