import { describe, expect, it } from 'vitest';
import { renames_structured_references } from '../column-name';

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
