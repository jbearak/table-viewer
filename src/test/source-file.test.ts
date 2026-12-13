import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { is_source_file_changed, open_file_source } from '../data-source/source-file';

describe('open_file_source', () => {
    let directory: string | undefined;
    afterEach(() => {
        if (directory !== undefined) fs.rmSync(directory, { recursive: true, force: true });
        directory = undefined;
    });

    function file_with(bytes: string): string {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-source-file-'));
        const file = path.join(directory, 'data.bin');
        fs.writeFileSync(file, bytes);
        return file;
    }

    function rewrite(file: string): void {
        fs.writeFileSync(file, 'other bytes');
        const later = new Date(Date.now() + 5_000);
        fs.utimesSync(file, later, later);
    }

    it('refuses a source built over a file rewritten while it was built', async () => {
        const file = file_with('first bytes');
        let closed = false;
        const opened = open_file_source(file, 'Test', true, () => false, () => {
            rewrite(file);
            return { close: () => { closed = true; } };
        });
        const error = await opened.then(() => undefined, (e: unknown) => e);
        expect(is_source_file_changed(error)).toBe(true);
        expect(closed).toBe(true);
    });

    it('opens a file left alone, and one whose permissions changed', async () => {
        const file = file_with('first bytes');
        const opened = await open_file_source(file, 'Test', true, () => false, () => {
            fs.chmodSync(file, 0o600);
            return { close: () => {} };
        });
        expect(opened.size).toBe('first bytes'.length);
        opened.source.close();
    });
});
