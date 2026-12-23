import { describe, expect, it } from 'vitest';
import { release_bytes } from '../release-bytes';

const MIB = 1024 * 1024;

describe('release_bytes', () => {
    it('empties a large array that owns its buffer', () => {
        const bytes = new Uint8Array(2 * MIB);
        release_bytes(bytes);
        expect(bytes.length).toBe(0);
        const inflated = new Uint8Array(2 * MIB + 1).subarray(0, 2 * MIB);
        release_bytes(inflated);
        expect(inflated.length).toBe(0);
    });

    it('leaves a view of someone else\'s buffer, and a small array, alone', () => {
        const whole = new Uint8Array(4 * MIB);
        release_bytes(whole.subarray(0, 2 * MIB));
        release_bytes(whole.subarray(2 * MIB));
        expect(whole.length).toBe(4 * MIB);
        const small = new Uint8Array(16);
        release_bytes(small);
        expect(small.length).toBe(16);
    });
});
