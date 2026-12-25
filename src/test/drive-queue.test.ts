import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** `/drives/<name>/…` is on the drive of that name, anything else on the app's own disk. */
const system = vi.hoisted(() => ({
    /** Drives another process gets an answer from. */
    answering: new Set<string>(),
    asked: 0,
    asking: 0,
    most_asking: 0,
}));

vi.mock('../drives', () => {
    const drive_of = (file: string) => /^\/drives\/[^/]+/.exec(file)?.[0];
    return {
        drive_of,
        drive_answers: async (file: string, patience_ms: number) => {
            system.asked += 1;
            system.asking += 1;
            system.most_asking = Math.max(system.most_asking, system.asking);
            const answers = system.answering.has(drive_of(file)!);
            if (!answers) await new Promise((resolve) => { setTimeout(resolve, patience_ms); });
            system.asking -= 1;
            return answers;
        },
    };
});

/** A queue of its own, over `threads`, whose calls answer only when told to. */
async function queue_over(threads: number | undefined) {
    vi.resetModules();
    vi.stubEnv('UV_THREADPOOL_SIZE', threads === undefined ? undefined : String(threads));
    const queue = await import('../drive-queue');
    const answers = new Map<string, () => void>();
    const made: string[] = [];
    return {
        ...queue,
        made,
        ask: (file: string, name = file): Promise<string> => queue.on_drive(file, () => {
            made.push(name);
            return new Promise<string>((resolve) => { answers.set(name, () => resolve(name)); });
        }),
        /** Answer one call, and let whatever that makes room for be made. */
        answer: async (name: string) => {
            answers.get(name)!();
            await vi.advanceTimersByTimeAsync(0);
        },
    };
}

function files(drive: string, count: number): string[] {
    return Array.from({ length: count }, (_, i) => `/drives/${drive}/folder-${i}/book.csv`);
}

beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(system, { answering: new Set(), asked: 0, asking: 0, most_asking: 0 });
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
});

describe('drive queue', () => {
    it.each([[4, undefined], [4, 4], [16, 16], [2, 2]])(
        'never holds the last of %i threads, however many drives are silent',
        async (threads, set) => {
            const queue = await queue_over(set);
            for (let drive = 0; drive < 40; drive += 1) {
                for (const file of files(`dead-${drive}`, 3)) void queue.ask(file);
            }
            await vi.advanceTimersByTimeAsync(10 * queue.OVERDUE_MS);
            expect(queue.drive_calls_out()).toBe(threads - 1);

            // A local file nobody has asked about before is not in line behind them.
            void queue.ask('/home/me/new/local.csv');
            expect(queue.made.at(-1)).toBe('/home/me/new/local.csv');
            expect(queue.drive_calls_out()).toBe(threads - 1);
        },
    );

    it.each([[4, 2], [16, 8]])(
        'gives one drive several of %i threads, but never more than half',
        async (threads, most) => {
            const queue = await queue_over(threads);
            for (const file of files('share', 20)) void queue.ask(file);
            expect(queue.drive_calls_out()).toBe(most);
            await vi.advanceTimersByTimeAsync(10 * queue.OVERDUE_MS);
            expect(queue.drive_calls_out()).toBe(most);
        },
    );

    it.each([[16, 0, 8], [16, 1, 4], [16, 2, 2], [16, 3, 1], [4, 0, 2], [4, 1, 1]])(
        'over %i threads, beside %i silent drives, gives a healthy one %i calls at once',
        async (threads, silent, at_once) => {
            const queue = await queue_over(threads);
            for (let drive = 0; drive < silent; drive += 1) {
                for (const file of files(`dead-${drive}`, 20)) void queue.ask(file);
            }
            const held = queue.drive_calls_out();
            const healthy = files('healthy', 20);
            for (const file of healthy) void queue.ask(file);
            for (const file of healthy) {
                expect(queue.made).toContain(file);
                const left = healthy.length - healthy.indexOf(file);
                expect(queue.drive_calls_out()).toBe(held + Math.min(at_once, left));
                await queue.answer(file);
            }
        },
    );

    it('serves a drive that found no place as soon as any call comes back', async () => {
        const queue = await queue_over(4);
        const silent = ['dead-1', 'dead-2'].flatMap((drive) => files(drive, 5));
        for (const file of silent) void queue.ask(file);
        const [healthy] = files('healthy', 1);
        void queue.ask(healthy);
        expect(queue.made).not.toContain(healthy);
        await queue.answer(silent[0]);
        expect(queue.made).toContain(healthy);
        expect(queue.drive_calls_out()).toBe(3);
    });

    it('makes the calls on one file in order, each after the last has answered', async () => {
        const queue = await queue_over(16);
        const [file, other] = files('share', 2);
        void queue.ask(file, 'stamp');
        void queue.ask(file, 'read');
        void queue.ask(other);
        expect(queue.made).toEqual(['stamp', other]);
        await queue.answer('stamp');
        expect(queue.made).toEqual(['stamp', other, 'read']);
    });

    it('goes past calls that are lost once their drive works again, all of them included', async () => {
        const queue = await queue_over(4);
        const [first, second, third] = files('share', 3);
        void queue.ask(first, 'lost 1');
        void queue.ask(second, 'lost 2');
        void queue.ask(third);
        void queue.ask(first, 'again');
        await vi.advanceTimersByTimeAsync(5 * queue.OVERDUE_MS);
        expect(queue.made).toEqual(['lost 1', 'lost 2']);

        system.answering.add('/drives/share');
        await vi.advanceTimersByTimeAsync(3 * queue.OVERDUE_MS);
        expect(queue.made).toEqual(['lost 1', 'lost 2', third]);
        await queue.answer(third);
        expect(queue.made.at(-1)).toBe('again');
        // Their threads are still gone, and still counted.
        expect(queue.drive_calls_out()).toBe(3);
        await queue.answer('again');
        await queue.answer('lost 1');
        expect(queue.drive_calls_out()).toBe(1);
    });

    it('asks a silent drive from one process at a time, and takes no more threads for it', async () => {
        const queue = await queue_over(16);
        for (const file of files('dead', 20)) void queue.ask(file);
        await vi.advanceTimersByTimeAsync(60 * queue.OVERDUE_MS);
        expect(system.asked).toBeGreaterThan(2);
        expect(system.most_asking).toBe(1);
        expect(queue.drive_calls_out()).toBe(8);
    });

    it('asks nothing of a drive that nobody waits for', async () => {
        const queue = await queue_over(16);
        void queue.ask(files('dead', 1)[0]);
        await vi.advanceTimersByTimeAsync(60 * queue.OVERDUE_MS);
        expect(system.asked).toBe(0);
    });

    it('gives the place back when a call fails', async () => {
        const queue = await queue_over(4);
        const [file] = files('share', 1);
        await expect(queue.on_drive(file, () => Promise.reject(new Error('gone')))).rejects.toThrow('gone');
        await expect(queue.on_drive(file, () => { throw new Error('at once'); })).rejects.toThrow('at once');
        await vi.advanceTimersByTimeAsync(0);
        expect(queue.drive_calls_out()).toBe(0);
    });
});

describe('before the process exits', () => {
    it('makes no further call, and sees one that is on its way back', async () => {
        const queue = await queue_over(4);
        const [file, other] = files('share', 2);
        void queue.ask(file, 'first');
        void queue.ask(file, 'second');
        const stopping = queue.stop_drive_calls(60_000);
        await queue.answer('first');
        await vi.advanceTimersByTimeAsync(100);
        await expect(stopping).resolves.toBe(false);
        void queue.ask(other);
        expect(queue.made).toEqual(['first']);
    });

    it('does not wait for a drive that is silent', async () => {
        const queue = await queue_over(4);
        void queue.ask(files('dead', 1)[0]);
        const stopping = queue.stop_drive_calls(300);
        await vi.advanceTimersByTimeAsync(400);
        await expect(stopping).resolves.toBe(true);
    });
});
