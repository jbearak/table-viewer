import { describe, expect, it } from 'vitest';
import { sheet_name_key } from '../sheet-name-key';

describe('sheet_name_key', () => {
    it('equates names that differ only in case, per code point', () => {
        expect(sheet_name_key('DATA')).toBe(sheet_name_key('data'));
        expect(sheet_name_key('ΟΣ')).toBe(sheet_name_key('οσ'));
        expect(sheet_name_key('ǅ')).toBe(sheet_name_key('ǆ'));
    });

    it('keeps width, invisible characters, ligatures, and ß significant', () => {
        expect(sheet_name_key('Ｄata')).not.toBe(sheet_name_key('Data'));
        expect(sheet_name_key('Da​ta')).not.toBe(sheet_name_key('Data'));
        expect(sheet_name_key('Da­ta')).not.toBe(sheet_name_key('Data'));
        expect(sheet_name_key('ﬀ')).not.toBe(sheet_name_key('ff'));
        expect(sheet_name_key('Straße')).not.toBe(sheet_name_key('STRASSE'));
    });
});
