/**
 * The stable identity of an XLSX worksheet: its OOXML `sheetId` and its name
 * together.
 *
 * `sheetId` alone is not enough. Excel keeps it through reorder and rename,
 * but openpyxl and pandas write it as position + 1 on every save, so after
 * they reorder, insert or delete a sheet the same ID names another worksheet.
 * With the name included, a rename reads as a different worksheet, and a
 * draft on the old one is parked rather than moved to the wrong sheet.
 *
 * Opaque everywhere else. JSON keeps the two file-supplied parts unambiguous.
 */
export function worksheet_identity_key(sheet_id: string, name: string): string {
    return JSON.stringify([sheet_id, name]);
}

/**
 * A stored identity in the current form. Drafts written before the name was
 * part of the identity carry the bare `sheetId`; with the name they were
 * stored under, they resolve as they did. Current identities start with `[`,
 * which an unmigrated bare ID never needs to.
 */
export function current_worksheet_id(
    worksheet_id: string | undefined,
    sheet_name: string | undefined,
): string | undefined {
    if (worksheet_id === undefined || sheet_name === undefined || worksheet_id.startsWith('[')) {
        return worksheet_id;
    }
    return worksheet_identity_key(worksheet_id, sheet_name);
}
