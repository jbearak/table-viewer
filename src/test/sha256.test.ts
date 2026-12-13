import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sha256_hex } from '../sha256';

describe('sha256_hex', () => {
    it.each([
        '',
        'abc',
        'a'.repeat(55),
        'a'.repeat(56),
        'a'.repeat(64),
        'Café 漢字 😀 \u0001',
        JSON.stringify(['\ud800 lone', 'x'.repeat(10_000)]),
    ])('matches node:crypto for %#', (text) => {
        expect(sha256_hex(text)).toBe(createHash('sha256').update(text, 'utf8').digest('hex'));
    });
});
