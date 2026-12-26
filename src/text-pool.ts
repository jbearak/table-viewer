import { Buffer } from 'node:buffer';

const PAGE_BITS = 12;
const TEXTS_PER_PAGE = 1 << PAGE_BITS;
/**
 * Past this, 64 characters a text, a page's texts stay strings of their own:
 * their overhead matters less, and one the source holds anyway, as an Excel
 * file's shared strings are, costs nothing however many rows repeat it.
 */
const MAX_PAGE_CHARACTERS = TEXTS_PER_PAGE * 64;
const LONG_TEXT_OVERHEAD_BYTES = 24;

type Page =
    | { readonly text: string; readonly ends: Uint32Array }
    | readonly string[];

/**
 * Many short texts, each page of them held end to end in one string. As
 * strings of their own, a million of them cost the heap two to four times
 * their characters, and slow every collection.
 */
export class TextPool {
    private readonly pages: Page[] = [];
    private open_page: string[] = [];
    private open_characters = 0;
    private page_bytes = 0;

    /** Bytes the closed pages hold. */
    get bytes(): number {
        return this.page_bytes;
    }

    push(text: string): void {
        this.open_page.push(text);
        this.open_characters += text.length;
        if (this.open_page.length === TEXTS_PER_PAGE) this.close_page();
    }

    /** Pack the last page. Nothing may be pushed afterwards. */
    close(): void {
        if (this.open_page.length > 0) this.close_page();
    }

    /** The text pushed `index`th, counting from 0. */
    at(index: number): string {
        const page = this.pages[index >>> PAGE_BITS];
        const offset = index & (TEXTS_PER_PAGE - 1);
        if (!('ends' in page)) return page[offset];
        return page.text.slice(offset === 0 ? 0 : page.ends[offset - 1], page.ends[offset]);
    }

    private close_page(): void {
        const texts = this.open_page;
        const characters = this.open_characters;
        this.open_page = [];
        this.open_characters = 0;
        if (characters > MAX_PAGE_CHARACTERS) {
            this.pages.push(texts);
            this.page_bytes += characters * 2 + texts.length * LONG_TEXT_OVERHEAD_BYTES;
            return;
        }
        const ends = new Uint32Array(texts.length);
        let end = 0;
        for (let index = 0; index < texts.length; index += 1) {
            end += texts[index].length;
            ends[index] = end;
        }
        const joined = texts.join('');
        const one_byte = !/[^\u0000-\u00ff]/.test(joined);
        // Text decoded beside wider text is held two bytes a character even
        // when it needs one; the round trip makes it one.
        const text = one_byte ? Buffer.from(joined, 'latin1').toString('latin1') : joined;
        this.pages.push({ text, ends });
        this.page_bytes += ends.byteLength + characters * (one_byte ? 1 : 2);
    }
}
