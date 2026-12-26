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
        ask: (file: string, name = file, at_once = false): Promise<string> => queue.on_drive(file, () => {
            made.push(name);
            return new Promise<string>((resolve) => { answers.set(name, () => resolve(name)); });
        }, at_once),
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

    it.each([[4, 2], [16, 9]])(
        'over %i threads, never gives one drive more than %i, however often it seems to answer',
        async (threads, most) => {
            const queue = await queue_over(threads);
            // As a check answered from memory does, or any other wrong one.
            system.answering.add('/drives/dead');
            for (const file of files('dead', 20)) {
                void queue.ask(file, `${file} stamp`);
                void queue.ask(file, `${file} read`);
            }
            for (let round = 0; round < 100; round += 1) {
                await vi.advanceTimersByTimeAsync(queue.OVERDUE_MS);
                expect(queue.drive_calls_out()).toBeLessThanOrEqual(most);
            }
            const [healthy, other] = files('healthy', 2);
            void queue.ask(healthy);
            expect(queue.made.at(-1)).toBe(healthy);
            void queue.ask('/home/me/local.csv');
            expect(queue.made.at(-1)).toBe('/home/me/local.csv');
            await queue.answer(healthy);
            void queue.ask(other);
            expect(queue.made.at(-1)).toBe(other);
        },
    );

    it('leaves a place for another drive beside several that seem to answer', async () => {
        const queue = await queue_over(16);
        for (const drive of ['dead-1', 'dead-2']) {
            system.answering.add(`/drives/${drive}`);
            for (const file of files(drive, 20)) void queue.ask(file);
        }
        await vi.advanceTimersByTimeAsync(100 * queue.OVERDUE_MS);
        const [healthy] = files('healthy', 1);
        void queue.ask(healthy);
        expect(queue.made).toContain(healthy);
        expect(queue.drive_calls_out()).toBeLessThanOrEqual(15);
    });

    it('goes on, one call at a time, once a drive that lost all its calls works again', async () => {
        const queue = await queue_over(16);
        const [first, ...rest] = files('share', 10);
        const lost = [first, ...rest.slice(0, 7)];
        for (const file of lost) void queue.ask(file, `lost ${file}`);
        for (const file of rest.slice(7)) void queue.ask(file);
        void queue.ask(first, 'again');
        await vi.advanceTimersByTimeAsync(5 * queue.OVERDUE_MS);
        expect(queue.made).toHaveLength(8);

        system.answering.add('/drives/share');
        await vi.advanceTimersByTimeAsync(3 * queue.OVERDUE_MS);
        expect(queue.made.slice(8)).toEqual([rest[7]]);
        await queue.answer(rest[7]);
        expect(queue.made.slice(9)).toEqual([rest[8]]);
        await queue.answer(rest[8]);
        expect(queue.made.slice(10)).toEqual(['again']);
        await queue.answer('again');
        // Their threads are still gone, and still counted.
        expect(queue.drive_calls_out()).toBe(8);
        await queue.answer(`lost ${first}`);
        expect(queue.drive_calls_out()).toBe(7);
    });

    it('goes past the one lost call on a file, over four threads too', async () => {
        const queue = await queue_over(4);
        const [file] = files('share', 1);
        void queue.ask(file, 'lost');
        void queue.ask(file, 'again');
        await vi.advanceTimersByTimeAsync(5 * queue.OVERDUE_MS);
        expect(queue.made).toEqual(['lost']);
        system.answering.add('/drives/share');
        await vi.advanceTimersByTimeAsync(3 * queue.OVERDUE_MS);
        expect(queue.made).toEqual(['lost', 'again']);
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

describe('a save', () => {
    it.each([4, 16])('goes at once and only once, over %i threads, whatever waits', async (threads) => {
        const queue = await queue_over(threads);
        const [saved, ...others] = files('share', 20);
        for (const file of others) void queue.ask(file);
        void queue.ask(saved, 'stamp before');
        const before = queue.drive_calls_out();
        const save = queue.ask(saved, 'save', true);
        expect(queue.made.at(-1)).toBe('save');
        expect(queue.drive_calls_out()).toBe(before + 1);
        await queue.answer('save');
        await expect(save).resolves.toBe('save');
        for (let i = 0; i < queue.made.length; i += 1) await queue.answer(queue.made[i]);
        expect(queue.drive_calls_out()).toBe(0);
        expect(queue.made.filter((name) => name === 'save')).toHaveLength(1);
        expect(queue.made).toHaveLength(21);
    });

    it('has the later calls on its file wait for it', async () => {
        const queue = await queue_over(16);
        const [file, other] = files('share', 2);
        void queue.ask(file, 'save', true);
        void queue.ask(file, 'stamp');
        void queue.ask(other);
        expect(queue.made).toEqual(['save', other]);
        await queue.answer('save');
        expect(queue.made).toEqual(['save', other, 'stamp']);
    });

    it.each(['before', 'after'])(
        'made %s a drive\'s other calls leaves a thread for local files when all of them hang',
        async (when) => {
            const queue = await queue_over(4);
            const [saved, ...others] = files('dead', 20);
            if (when === 'before') void queue.ask(saved, 'save', true);
            for (const file of others) void queue.ask(file);
            if (when === 'after') void queue.ask(saved, 'save', true);
            // Wrong about the drive all along, too.
            system.answering.add('/drives/dead');
            for (const file of files('dead-too', 20)) void queue.ask(file);
            await vi.advanceTimersByTimeAsync(100 * queue.OVERDUE_MS);
            expect(queue.made).toContain('save');
            expect(queue.drive_calls_out()).toBe(3);
        },
    );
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
