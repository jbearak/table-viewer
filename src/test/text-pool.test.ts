import { describe, expect, it } from 'vitest';
import { TextPool } from '../text-pool';

function pool_of(texts: readonly string[]): TextPool {
    const pool = new TextPool();
    for (const text of texts) pool.push(text);
    pool.close();
    return pool;
}

describe('TextPool', () => {
    it.each([
        ['nothing', []],
        ['one short of a page', Array.from({ length: 4_095 }, (_, index) => `v${index}`)],
        ['more than two pages', Array.from({ length: 9_000 }, (_, index) => `v${index}`)],
        ['empty and accented text', ['', 'é', '', 'ÿ', '\u0000']],
        ['wide and broken text', ['日本', '\ud800', '\udc00', '\ud83d\ude00', '', 'a']],
        ['texts too long to join', ['x'.repeat(3_000_000), 'é'.repeat(3_000_000), 'tail']],
    ])('gives back %s', (_name, texts) => {
        const pool = pool_of(texts);
        expect(texts.every((text, index) => pool.at(index) === text)).toBe(true);
    });

    it('charges one byte a character, or two on a page that needs them', () => {
        const ends = 4 * 4_096;
        const narrow = Array.from({ length: 4_096 }, () => 'caf\u00e9');
        expect(pool_of(narrow).bytes).toBe(4 * 4_096 + ends);
        expect(pool_of([...narrow.slice(1), '日本日本']).bytes).toBe(2 * 4 * 4_096 + ends);
    });

    it('makes no copies of long text that repeats', () => {
        const long = '文'.repeat(1_024);
        // The last page is not full, and is held to the same average.
        const pool = pool_of(Array.from({ length: 4_096 + 256 }, () => long));
        const { pages } = pool as unknown as { pages: string[][] };
        expect([pages[0][4_095], pages[1][255]]).toEqual([long, long]);
    });
});
