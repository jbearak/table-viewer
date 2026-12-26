/**
 * What the host learns about an `.xlsx` package's structure once per source
 * generation: the per-part digests its Structural Basis is made of, the
 * structural support scan, and where that scan found each worksheet's rows.
 *
 * The design ("External changes") makes an `.xlsx` worksheet's Structural
 * Basis the SHA-256 digests of the parts the save planner reads to restructure
 * it: the worksheet part, `sharedStrings.xml`, `styles.xml`, and
 * `workbook.xml`. A tool that rewrites only another worksheet's part leaves
 * the basis intact. The digests are of the parts' uncompressed bytes, so a
 * re-zip that keeps every part's content keeps the basis too.
 *
 * The scan ("XLSX structural support") runs with the tokenizer wired in as
 * its `formula_is_anchorable` check, so a formula the renderer could not
 * adjust refuses its worksheets before the user starts. Its answer is
 * advisory; the save planner runs the same scan on the bytes it rewrites.
 *
 * The paths are the ones the reader and the cell writer read
 * (`/xl/workbook.xml`, `/xl/sharedStrings.xml`, `/xl/styles.xml`), so the
 * basis covers exactly what a save depends on.
 */

import { content_digest } from './content-digest';
import { formula_blocks_structure } from './formula-anchors';
import { worksheet_part_entries_from_package } from './parse-xlsx';
import {
    scan_xlsx_structural_support,
    unanchorable_formula_refusal,
    type FormulaAnchorabilityCheck,
    type WorksheetStructuralSupport,
    type XlsxStructuralSupportOptions,
} from './xlsx-structural-support';
import { index_row_elements, type RowElementIndex } from './ooxml-worksheet-scan';
import { release_bytes } from './release-bytes';
import type { XlsxSavedCells } from './xlsx-saved-cells';
import { ZipPackage } from './zip-package';

export const XLSX_WORKBOOK_PART = 'xl/workbook.xml';
export const XLSX_SHARED_STRINGS_PART = 'xl/sharedStrings.xml';
export const XLSX_STYLES_PART = 'xl/styles.xml';

/** The digests one worksheet's `.xlsx` Structural Basis is made of. */
export interface XlsxPartDigests {
    readonly workbookDigest: string;
    readonly sharedStringsDigest: string | null;
    readonly stylesDigest: string | null;
    /** Per worksheet, in reader order; null for a part the package lacks. */
    readonly worksheetPartDigests: readonly (string | null)[];
}

export interface XlsxStructuralObservation {
    /** Undefined when the package cannot be read as a workbook. */
    readonly parts?: XlsxPartDigests;
    /** Per worksheet in reader order; undefined when the scan itself failed. */
    readonly support?: readonly WorksheetStructuralSupport[];
    /**
     * Per worksheet in reader order: where its rows are, noted by the support
     * scan so that inserting a row reads one row and not the whole worksheet.
     * A worksheet the cell writer refuses has none.
     */
    readonly rowElements?: readonly (RowElementIndex | undefined)[];
}

/** Rule 5 of the allowlist: the reference tokenizer decides what can be anchored. */
export const formula_is_anchorable: FormulaAnchorabilityCheck = (formula) => {
    const issue = formula_blocks_structure(formula);
    return issue === undefined
        ? undefined
        : unanchorable_formula_refusal(formula, formula.slice(issue.start, issue.end));
};

function part_digest(zip: ZipPackage, path: string): string | null {
    const bytes = zip.read(`/${path}`);
    if (bytes === null) return null;
    const digest = content_digest(bytes);
    release_bytes(bytes);
    return digest;
}

/** Per-part digests of a package, or undefined when it is not a readable workbook. */
export function xlsx_part_digests(raw: Uint8Array): XlsxPartDigests | undefined {
    try {
        const zip = ZipPackage.open(raw);
        const workbookDigest = part_digest(zip, XLSX_WORKBOOK_PART);
        if (workbookDigest === null) return undefined;
        return Object.freeze({
            workbookDigest,
            sharedStringsDigest: part_digest(zip, XLSX_SHARED_STRINGS_PART),
            stylesDigest: part_digest(zip, XLSX_STYLES_PART),
            worksheetPartDigests: Object.freeze(worksheet_part_entries_from_package(zip)
                .map((entry) => part_digest(zip, entry.path))),
        });
    } catch {
        return undefined;
    }
}

/** The structural support scan with the tokenizer wired in, or undefined when it cannot run. */
export function xlsx_structural_support(
    raw: Uint8Array,
    on_rows?: XlsxStructuralSupportOptions['on_rows'],
): readonly WorksheetStructuralSupport[] | undefined {
    try {
        return Object.freeze(scan_xlsx_structural_support(raw, { formula_is_anchorable, on_rows }));
    } catch {
        return undefined;
    }
}

/** All of it, for one source generation's bytes. */
export function observe_xlsx_structure(raw: Uint8Array): XlsxStructuralObservation {
    const parts = xlsx_part_digests(raw);
    const rowElements: (RowElementIndex | undefined)[] = [];
    const support = parts === undefined ? undefined : xlsx_structural_support(raw, (sheet_index, rows) => {
        rowElements[sheet_index] = index_row_elements(rows);
    });
    return Object.freeze({
        ...(parts === undefined ? {} : { parts }),
        ...(support === undefined ? {} : { support, rowElements }),
    });
}

/**
 * What `observe_xlsx_structure` finds in the file a Save wrote over the one
 * `before` describes, when it changed only the literal cells `saved` names.
 * The scan reads formulas, references, ranges and the worksheet's elements,
 * none of which a literal is, so only the digests of the written parts differ,
 * and where their rows are.
 * Undefined when `before` lacks an answer to carry over.
 */
export function structure_with_saved_cells(
    before: XlsxStructuralObservation | undefined, saved: XlsxSavedCells,
): XlsxStructuralObservation | undefined {
    if (before?.parts === undefined || before.support === undefined) return undefined;
    const worksheet_digests = [...before.parts.worksheetPartDigests];
    const row_elements = before.rowElements?.slice();
    for (const { sheetIndex, partDigest, rowElements } of saved.sheets) {
        worksheet_digests[sheetIndex] = partDigest;
        if (row_elements !== undefined) row_elements[sheetIndex] = rowElements;
    }
    return Object.freeze({
        parts: Object.freeze({ ...before.parts, worksheetPartDigests: Object.freeze(worksheet_digests) }),
        support: before.support,
        ...(row_elements === undefined ? {} : { rowElements: row_elements }),
    });
}
