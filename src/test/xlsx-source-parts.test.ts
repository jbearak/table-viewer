// A workbook taken apart for another thread: its sheets go on sharing their
// strings, which are otherwise copied once for every sheet that holds them.
import { describe, expect, it } from 'vitest';
import { SharedStrings } from '../data-source/columnar-store';
import { XlsxDataSource } from '../data-source/xlsx-source';
import { build_fixture_xlsx, cell, row } from './helpers/xlsx-structure-fixture';

const SHEETS = 5;
const TEXTS = Array.from({ length: 40 }, (_, index) => `shared text ${index}`);
const workbook = () => build_fixture_xlsx({
    sheets: Array.from({ length: SHEETS }, (_, sheet) => ({ name: `S${sheet}`, body: `<sheetData>${
        TEXTS.map((_, index) => row(index + 1, [`<c r="A${index + 1}" t="s"><v>${index}</v></c>`, cell(`B${index + 1}`, `own ${sheet}`)])).join('')
    // The last sheet is mostly empty, which another kind of store holds.
    }${sheet === SHEETS - 1 ? row(90_000, [cell('IV90000', 'far away')]) : ''}</sheetData>` })),
    sharedStrings: TEXTS,
});

describe('an .xlsx source as parts', () => {
    it('holds each string once, however many sheets it is on', async () => {
        const { sheets, strings } = (await XlsxDataSource.create(workbook())).parts();
        expect(new Set(strings).size).toBe(strings.length);
        expect(strings.filter((text) => text.startsWith('shared text'))).toHaveLength(TEXTS.length);
        const named = sheets.reduce((total, { store }) => total + ('inner' in store ? store.inner : store).pool.length, 0);
        expect(named).toBeGreaterThan(TEXTS.length * SHEETS);
        expect(sheets.some(({ store }) => 'inner' in store)).toBe(true);
    });

    it('names every string once and rightly when there are very many', () => {
        const strings = new SharedStrings();
        const texts = Array.from({ length: 100_010 }, (_, index) => `text ${index}`);
        const last = [...texts].reverse().concat('only on the last sheet');
        const named = [strings.add(texts, false), strings.add(texts, false), strings.add(last, true)];
        expect([texts, texts, last].every((pool, sheet) =>
            pool.every((text, at) => strings.list[named[sheet]![at]!] === text))).toBe(true);
        expect(strings.list).toHaveLength(texts.length + 1);
    });

    it('reads the same once it has been copied and put together again', async () => {
        const whole = await XlsxDataSource.create(workbook());
        const copy = XlsxDataSource.from_parts(structuredClone(whole.parts()));
        expect(copy.meta()).toEqual(whole.meta());
        for (let sheet = 0; sheet < SHEETS; sheet += 1) {
            expect(copy.read_rows(sheet, 0, 50)).toStrictEqual(whole.read_rows(sheet, 0, 50));
        }
        expect(copy.read_rows(SHEETS - 1, 89_999, 1)).toStrictEqual(whole.read_rows(SHEETS - 1, 89_999, 1));
    });
});
