// A main-process evaluate that lands while main is busy must still answer.
import * as fs from 'fs';
import * as path from 'path';
import { expect, test } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { isolated_user_data, launch_app } from './smoke-helpers';

type BusyMain = typeof globalThis & { __tableViewerSmokeProbes?: number };

let app: ElectronApplication | undefined;
let user_data_dir = '';

test.beforeEach(() => {
    user_data_dir = isolated_user_data('table-viewer-busy-main-');
});

test.afterEach(async () => {
    await app?.close().catch(() => {});
    app = undefined;
    fs.rmSync(user_data_dir, { recursive: true, force: true });
});

test('an evaluate that arrives while main is busy allocating still gets its answer', async () => {
    const file = path.join(user_data_dir, 'busy.csv');
    fs.writeFileSync(file, 'name\na\n');
    app = await launch_app(user_data_dir, [file]);

    // V8 can run inspector calls in the middle of synchronous work. Signal
    // from inside that work and keep allocating until every probe has entered.
    const values = [0, 1, 2, 3, 4];
    const started = app.waitForEvent('console', message => message.text() === 'allocating');
    const allocating = app.evaluate((_electron, expected) => new Promise<number>(resolve => {
        setImmediate(() => {
            const main = globalThis as BusyMain;
            main.__tableViewerSmokeProbes = 0;
            const allocate = () => Array.from({ length: 10_000 }, () => new Array(64).fill(0));
            // Bound a broken handshake so the test can still close the app.
            const deadline = Date.now() + 10_000;
            console.log('allocating');
            while (main.__tableViewerSmokeProbes < expected && Date.now() < deadline) allocate();
            const count = main.__tableViewerSmokeProbes;
            delete main.__tableViewerSmokeProbes;
            // Exercise young-generation collections while the replies still wait.
            for (let batch = 0; batch < 100; batch += 1) allocate();
            resolve(count);
        });
    }), values.length);
    const probes = started.then(() => Promise.all(values.map(value =>
        app!.evaluate((_electron, index) => {
            const main = globalThis as BusyMain;
            if (main.__tableViewerSmokeProbes === undefined) throw new Error('Missed the allocation loop');
            main.__tableViewerSmokeProbes += 1;
            return index;
        }, value))));
    const [count, answers] = await Promise.all([allocating, probes]);
    expect(count).toBe(values.length);
    expect(answers).toEqual(values);
});
