import { describe, expect, it } from 'vitest';
import { normalized_column_name, renames_structured_references } from '../column-name';
import { header_name_key } from '../sheet-name-key';

describe('renames_structured_references', () => {
    it('keys names as the formula engine does, so fullwidth letters stay distinct', () => {
        // Under the old accent-sensitive collation `Ａmount` equalled `Amount`:
        // the webview skipped this rename the host and calculation apply.
        expect(renames_structured_references(['Amount', 'Ａmount'], 'Amount', 'Total')).toBe(true);
        expect(renames_structured_references(['Amount'], 'Amount', 'Ａmount')).toBe(true);
    });

    it('skips a respelling of the same name and a name more than one column holds', () => {
        expect(renames_structured_references(['Café'], 'Café', 'CAFÉ')).toBe(false);
        expect(renames_structured_references(['Total', 'TOTAL'], 'Total', 'Sum')).toBe(false);
        expect(renames_structured_references(['Total'], 'Total', '')).toBe(false);
    });
});

describe('normalized_column_name', () => {
    it('treats as duplicates every pair of names the formula engine matches as one', () => {
        // Whole-string lowercasing gave `ΟΣ` a final sigma, and NFKC then
        // lowercasing split `Ϲ` from `ϲ`; both pairs share a header_name_key.
        for (const [a, b] of [['\u039f\u03a3', '\u03bf\u03c3'], ['\u03f9', '\u03f2'], ['Cafe\u0301', 'CAF\u00c9']]) {
            expect(header_name_key(a)).toBe(header_name_key(b));
            expect(normalized_column_name(a)).toBe(normalized_column_name(b));
        }
        // Still stricter than the engine where it was: fullwidth letters and spacing.
        expect(normalized_column_name('\uff21mount')).toBe(normalized_column_name(' amount '));
    });
});
