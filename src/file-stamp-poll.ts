import * as fs from 'fs';
import { drive_answered } from './data-source/source-file';
import { drive_of, find_drive } from './drives';
import { on_drive, OVERDUE_MS } from './drive-queue';
import type { FileRefreshWatcherEventKind } from './file-refresh-watcher';

export const DEFAULT_FILE_STAMP_POLL_INTERVAL_MS = 1000;

/** An answer this fast is a drive the main thread can afford a call on. */
const PROMPT_ANSWER_MS = 100;

/** One stat of the target, reduced to what changes when its bytes do, or
 *  `ABSENT_FILE_STAMP`. Nanosecond times so two writes in one millisecond
 *  still differ. */
type FileStamp = string;
const ABSENT_FILE_STAMP: FileStamp = 'absent';
/** Stands for a state that was never seen, so that any sample differs from it. */
const UNSEEN_FILE_STAMP: FileStamp = 'unseen';

function stamp_of(stat: fs.BigIntStats): FileStamp {
    drive_answered(Number(stat.dev));
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function read_file_stamp(file_path: string): FileStamp {
    try {
        return stamp_of(fs.statSync(file_path, { bigint: true }));
    } catch {
        return ABSENT_FILE_STAMP;
    }
}

export interface FileStampPollOptions {
    readonly poll_interval_ms?: number;
    /** Called once, after the first stamp, when the drive answers fast enough
     *  about the file for synchronous calls such as `fs.watch`. */
    readonly on_prompt_answer?: () => void;
}

/**
 * The safety net under a native file watcher. Native watchers can report a
 * change late or never: on macOS both Node's `fs.watch` and VS Code's
 * `createFileSystemWatcher` ride on FSEvents, which drops events under load,
 * and neither reports what it dropped. A missed event would leave the view on
 * stale data for good, so a stat poll runs alongside.
 *
 * Both sides compare the target's stamp with the last one either of them
 * reported, and the first is the stamp taken when watching starts.
 * (`fs.watchFile` would compare against its own first sample instead, which a
 * busy thread pool can take after a change, and then that change is never
 * reported.) The native watcher passes every event through `report_native`,
 * so the poll does not report that change a second time, and any change
 * after the last report always is, even the rest of a write the native watcher
 * reported only partway through.
 *
 * All of that needs each stamp to be no newer than what the reader it is for
 * then reads. Where calls are not rationed (see src/drives.ts: in VS Code, and
 * on the desktop app's own disks) the stamp is a synchronous stat, taken
 * before anything else can run. On any other drive that stat could stop the
 * main thread for as long as the drive is silent, so the stamp waits its turn
 * on the drive's queue instead: an event is reported once its stamp is in,
 * and the first load, asked for after the first stamp, reads after it.
 */
export class FileStampPoll {
    /** Undefined until the drive first answers. */
    private last_stamp: FileStamp | undefined;
    /** The native event whose stamp has not been asked for yet. */
    private native_event: { kind?: FileRefreshWatcherEventKind } | undefined;
    private poll_timer: ReturnType<typeof setTimeout> | undefined;
    /** The last poll begun: the one that schedules the next. */
    private polling = 0;
    private on_prompt_answer: (() => void) | undefined;
    private disposed = false;

    constructor(
        private readonly file_path: string,
        private readonly emit: (kind: FileRefreshWatcherEventKind) => void,
        private readonly options: FileStampPollOptions = {},
    ) {
        this.on_prompt_answer = options.on_prompt_answer;
        find_drive(file_path);
        if (this.may_block()) {
            this.last_stamp = read_file_stamp(file_path);
            this.drive_is_prompt();
            this.schedule_poll();
        } else {
            void this.poll();
        }
    }

    /** Whether stamps are synchronous. */
    private may_block(): boolean {
        return drive_of(this.file_path) === undefined;
    }

    /** Ask for the stamp in the drive's turn. `on_ask` runs as the stat is made. */
    private async sample(on_ask?: () => void): Promise<{ stamp: FileStamp; took_ms: number; prompt: boolean }> {
        let asked_at = 0;
        // Set for an error that tells of the drive, not of the file.
        let drive_failed = false;
        const stamp = await on_drive(this.file_path, () => {
            asked_at = Date.now();
            on_ask?.();
            return fs.promises.stat(this.file_path, { bigint: true });
        }).then(stamp_of, ({ code }: NodeJS.ErrnoException) => {
            drive_failed = code !== 'ENOENT' && code !== 'ENOTDIR';
            return ABSENT_FILE_STAMP;
        });
        const took_ms = Date.now() - asked_at;
        return { stamp, took_ms, prompt: took_ms < PROMPT_ANSWER_MS && !drive_failed };
    }

    private schedule_poll(): void {
        this.poll_timer = setTimeout(
            () => void this.poll(),
            this.options.poll_interval_ms ?? DEFAULT_FILE_STAMP_POLL_INTERVAL_MS,
        );
        this.poll_timer.unref?.();
    }

    private async poll(): Promise<void> {
        const poll = this.polling += 1;
        let overdue: ReturnType<typeof setTimeout> | undefined;
        const { stamp, took_ms, prompt } = await this.sample(() => {
            if (this.may_block()) return;
            // The answer can be lost for good, though the drive works again.
            // The next poll waits behind it for the queue to find out. By then
            // a load may have been let past, and what it read is not known.
            overdue = setTimeout(() => {
                if (this.disposed) return;
                this.last_stamp ??= UNSEEN_FILE_STAMP;
                void this.poll();
            }, OVERDUE_MS);
            overdue.unref?.();
        });
        clearTimeout(overdue);
        if (this.disposed) return;
        // Off the queue's promise of order: a load or a newer stamp may have
        // been let past, so this one says nothing about what they saw. One that
        // differs is still reported. At worst that is a refresh or two too many,
        // and a drive may answer no sooner than this for as long as it is slow.
        const overdue_answer = took_ms >= OVERDUE_MS && !this.may_block();
        if (this.last_stamp === undefined) this.last_stamp = overdue_answer ? UNSEEN_FILE_STAMP : stamp;
        else if (stamp !== this.last_stamp) this.reconcile(stamp);
        if (prompt) this.drive_is_prompt();
        if (poll === this.polling) this.schedule_poll();
    }

    private drive_is_prompt(): void {
        const notify = this.on_prompt_answer;
        this.on_prompt_answer = undefined;
        notify?.();
    }

    /**
     * Report an event the native watcher saw, with the file's stamp recorded
     * first. Every event is reported, even one whose stamp matches: the stamp
     * only tells the poll what has already been reported. Those that wait for
     * one stat are reported together. Without a `kind`, whether the file exists
     * decides between 'create' and 'delete'.
     */
    report_native(kind?: FileRefreshWatcherEventKind): void {
        if (this.may_block()) {
            this.record_native(read_file_stamp(this.file_path), kind);
            return;
        }
        if (this.native_event !== undefined) {
            // Not stat'ed yet, so that stat, and its report, cover this event too.
            if (this.native_event.kind !== kind) this.native_event.kind = undefined;
            return;
        }
        this.native_event = { kind };
        let event = this.native_event;
        void this.sample(() => {
            event = this.native_event!;
            this.native_event = undefined;
        }).then(({ stamp }) => {
            if (!this.disposed) this.record_native(stamp, event.kind);
        });
    }

    private record_native(stamp: FileStamp, kind?: FileRefreshWatcherEventKind): void {
        this.last_stamp = stamp;
        this.emit(kind ?? (stamp === ABSENT_FILE_STAMP ? 'delete' : 'create'));
    }

    /** Called when a poll's sample differs from the last reported stamp. Where
     *  stamps are synchronous it re-stats rather than trusting the sample, which
     *  may predate a stamp the native watcher has recorded since. Elsewhere the
     *  queue has kept the two in order, and the sample is the latest there is. */
    private reconcile(sample: FileStamp): void {
        const stamp = this.may_block() ? read_file_stamp(this.file_path) : sample;
        const previous = this.last_stamp;
        if (stamp === previous) return;
        this.last_stamp = stamp;
        if (previous === ABSENT_FILE_STAMP) this.emit('create');
        else if (stamp === ABSENT_FILE_STAMP) this.emit('delete');
        else this.emit('change');
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        if (this.poll_timer !== undefined) {
            clearTimeout(this.poll_timer);
            this.poll_timer = undefined;
        }
    }
}
