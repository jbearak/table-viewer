import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('the desktop app\'s thread pool', () => {
    it('is sized before anything else in main can use it', () => {
        // libuv reads the size at the first asynchronous file call and never
        // again, so this import has to stay above every other.
        const main = fs.readFileSync(path.join(__dirname, '..', 'main', 'main.ts'), 'utf8');
        expect(/^import .*$/m.exec(main)?.[0]).toBe('import \'./thread-pool\';');
    });
});
