import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type * as vscode from 'vscode';
import { attach_viewer, profile_for } from '../viewer-controller';
import { ExcelHeaderDataSource } from '../data-source/excel-header-source';
import { with_in_memory_authority_transactions } from '../state-authority';
import { versioned_state_store } from './helpers/versioned-state-store';
import CFB from 'cfb';
import {
    decode_stored_per_file_state,
    dirty_entry_with_observed_file_base,
    own_wire_pending_changes,
    pending_changes_for_sheet,
    worksheet_identity_key,
    type PerFileState,
    type SheetPendingEditCells,
    type WorksheetTarget,
} from '../types';
import { parse_xlsx } from '../parse-xlsx';
import { capture_xlsx_append_row_format, xlsx_saved_append_row_reader } from '../xlsx-package';
import { ZipPackage } from '../zip-package';
import {
    MAX_PENDING_CHANGES_ENCODED_BYTES,
    MAX_PENDING_USER_CHANGES_ENCODED_BYTES,
    type PendingStructuralChanges,
} from '../pending-changes';
import { HISTORY_REPLAY_LEASE_TTL_MS } from '../history-replay-protocol';
import * as vscode_mock from './mocks/vscode';
import { fake_viewer_host } from './mocks/host-ports';
import { sheet_cells } from './pending-edits-helper';
import { saved_row_snapshot_fingerprint } from '../saved-append-row';
import { ROW_DIGEST_PREFIX } from '../xlsx-row-digest';
import { create_pending_row_store } from '../webview/pending-row-store';
import { pending_change_notices } from '../webview/pending-change-notices';
import { tail_removals_after_cancellation } from '../webview/pending-row-history';
import { commit_staged_transaction } from '../webview/staged-mutation';

/**
 * The whole xlsx edit path, from the Edit button to the bytes on disk.
 *
 * The unit tests in xlsx-cell-write.test.ts already prove the splice preserves
 * untouched parts; what these ask is whether a save reaches it at all, with the
 * right worksheet and the right coordinates. That is where a worksheet-scoped
 * feature can go wrong silently: writing sheet 0's edits into sheet 1 produces a
 * perfectly valid file that is simply wrong.
 */

const FIXTURES = path.join(__dirname, 'fixtures');

function read_fixture(name: string): Uint8Array {
    return fs.readFileSync(path.join(FIXTURES, name));
}

function build_many_sheet_xlsx(sheet_count: number): Uint8Array {
    const package_file = CFB.utils.cfb_new();
    const sheet_overrides = Array.from({ length: sheet_count }, (_, index) =>
        `  <Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
        .join('\n');
    const content_types = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
${sheet_overrides}
</Types>`;
    const root_relationships = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;
    const workbook_sheets = Array.from({ length: sheet_count }, (_, index) =>
        `<sheet name="S${index}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`)
        .join('');
    const workbook = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>${workbook_sheets}</sheets>
</workbook>`;
    const workbook_relationships = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${Array.from({ length: sheet_count }, (_, index) =>
        `  <Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`)
        .join('\n')}
</Relationships>`;
    const worksheet = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1"/>
  <sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>base</t></is></c></row></sheetData>
</worksheet>`;
    CFB.utils.cfb_add(package_file, '/[Content_Types].xml', Buffer.from(content_types));
    CFB.utils.cfb_add(package_file, '/_rels/.rels', Buffer.from(root_relationships));
    CFB.utils.cfb_add(package_file, '/xl/workbook.xml', Buffer.from(workbook));
    CFB.utils.cfb_add(
        package_file,
        '/xl/_rels/workbook.xml.rels',
        Buffer.from(workbook_relationships),
    );
    for (let index = 0; index < sheet_count; index += 1) {
        CFB.utils.cfb_add(
            package_file,
            `/xl/worksheets/sheet${index + 1}.xml`,
            Buffer.from(worksheet),
        );
    }
    const written = CFB.write(package_file, {
        type: 'buffer',
        fileType: 'zip',
        compression: true,
    });
    return written instanceof Uint8Array
        ? written
        : new Uint8Array(written as ArrayBufferLike);
}

function build_repeated_shared_string_xlsx(cell_count: number, value: string): Uint8Array {
    const package_file = CFB.utils.cfb_new();
    const content_types = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
</Types>`;
    const root_relationships = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;
    const workbook = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Repeated" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;
    const workbook_relationships = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
</Relationships>`;
    const rows = Array.from({ length: cell_count }, (_, row) =>
        `<row r="${row + 1}"><c r="A${row + 1}" t="s"><v>0</v></c></row>`)
        .join('');
    const worksheet = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:A${cell_count}"/><sheetData>${rows}</sheetData>
</worksheet>`;
    const shared_strings = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${cell_count}" uniqueCount="1"><si><t>${value}</t></si></sst>`;
    for (const [part, content] of [
        ['/[Content_Types].xml', content_types],
        ['/_rels/.rels', root_relationships],
        ['/xl/workbook.xml', workbook],
        ['/xl/_rels/workbook.xml.rels', workbook_relationships],
        ['/xl/worksheets/sheet1.xml', worksheet],
        ['/xl/sharedStrings.xml', shared_strings],
    ] as const) {
        CFB.utils.cfb_add(package_file, part, Buffer.from(content));
    }
    const written = CFB.write(package_file, {
        type: 'buffer', fileType: 'zip', compression: true,
    });
    return written instanceof Uint8Array
        ? written
        : new Uint8Array(written as ArrayBufferLike);
}

function uri(file_path: string): vscode.Uri {
    return vscode_mock.Uri.file(file_path) as unknown as vscode.Uri;
}

function open_xlsx(
    file_path: string,
    state = versioned_state_store({}),
    profile: ReturnType<typeof profile_for> = profile_for(file_path),
) {
    const panel = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'table');
    const controller = attach_viewer(
        panel as unknown as Parameters<typeof attach_viewer>[0],
        uri(file_path),
        with_in_memory_authority_transactions(state.store),
        profile,
        fake_viewer_host,
    );
    panel.onDidDispose(() => controller.dispose());
    // Stashed rather than returned: every caller wants the panel, and only the
    // disposed-cleanup test below needs to dispose and drain the controller itself.
    (panel as { __controller?: unknown }).__controller = controller;
    return panel;
}

function controller_of(panel: unknown) {
    return (panel as { __controller: {
        select_sheet(sheetName: string): Promise<boolean>;
        dispose(): void;
        drain(): Promise<void>;
    } }).__controller;
}

async function wait_for_observable(predicate: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        if (predicate()) return;
        await new Promise((done) => { setImmediate(done); });
    }
    throw new Error('Observable result did not arrive.');
}

function has_snapshot(panel: { __messages: unknown[] }): boolean {
    return panel.__messages.some((candidate) => (
        typeof candidate === 'object'
        && candidate !== null
        && (candidate as { type?: unknown }).type === 'workbookSnapshot'
    ));
}

function latest_snapshot(panel: { __messages: unknown[] }) {
    const message = [...panel.__messages].reverse().find((candidate) => (
        typeof candidate === 'object'
        && candidate !== null
        && (candidate as { type?: unknown }).type === 'workbookSnapshot'
    )) as { snapshot: { identity: unknown } };
    return message.snapshot as unknown as {
        identity: unknown;
        generation: number;
        sourceGeneration: number;
        presentation: 'initial' | 'refresh';
        reason: string;
        capabilities: { csvEditSessionId?: string };
        meta: { sheets: {
            name: string;
            worksheetId?: string;
            rowCount: number;
            sourceRowCount: number;
            columnCount: number;
            excelFirstRowHeader?: { active: boolean; sourceRow?: number };
        }[] };
        state?: PerFileState;
    };
}

function refresh_snapshots(panel: { __messages: unknown[] }) {
    return panel.__messages.flatMap((message) => {
        if (
            typeof message !== 'object'
            || message === null
            || (message as { type?: unknown }).type !== 'workbookSnapshot'
        ) return [];
        const snapshot = (message as { snapshot: ReturnType<typeof latest_snapshot> }).snapshot;
        return snapshot.presentation === 'refresh' ? [snapshot] : [];
    });
}

function source_refresh_snapshots(panel: { __messages: unknown[] }) {
    return refresh_snapshots(panel).filter((snapshot) => snapshot.reason !== 'other');
}

/** Open, and acknowledge the first snapshot: a save refuses until the webview
 *  has confirmed it is looking at the bytes the save will be validated against. */
async function open_ready_xlsx(
    file_path: string,
    state?: ReturnType<typeof versioned_state_store>,
    profile?: ReturnType<typeof profile_for>,
) {
    const panel = open_xlsx(file_path, state, profile);
    await panel.__receive({ type: 'ready' });
    // The source build is async, so the first snapshot arrives some turns after
    // `ready` resolves. Polled, never counted: a fixed number of turns that passes
    // here is a CI flake already written.
    await wait_for_observable(() => has_snapshot(panel));
    await panel.__receive({
        type: 'snapshotApplied',
        identity: latest_snapshot(panel).identity,
        disposition: 'applied',
    });
    return panel;
}

/** Worksheet names in the most recent delivered snapshot. */
/** The draft the snapshot attaches to the worksheet at `sheet_index`, by identity. */
function shown_cells(panel: { __messages: unknown[] }, sheet_index: number) {
    const snapshot = latest_snapshot(panel);
    const sheet = snapshot.meta.sheets[sheet_index];
    return pending_changes_for_sheet(
        snapshot.state?.pendingEdits,
        sheet_index,
        sheet.name,
        sheet.worksheetId,
    )?.cells;
}

function sheet_names(panel: { __messages: unknown[] }): string[] {
    return latest_snapshot(panel).meta.sheets.map((sheet) => sheet.name);
}

function latest_edit_session(panel: { __messages: unknown[] }) {
    return panel.__messages.filter(
        (message): message is {
            type: string;
            granted: boolean;
            editSessionId?: string;
            sheetIndex?: number;
            pendingEdits?: SheetPendingEditCells;
        } => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'editSessionResult'
        ),
    ).at(-1);
}

async function request_edit_session_when_available(
    panel: { __messages: unknown[]; __receive(message: unknown): Promise<void> },
    request_prefix: string,
    sheet_index = 0,
): Promise<string> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        const requestId = `${request_prefix}-${attempt}`;
        await panel.__receive({
            type: 'requestEditSession',
            requestId,
            sheetIndex: sheet_index,
        });
        const result = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'editSessionResult'
            && (message as { requestId?: unknown }).requestId === requestId
        )) as { granted?: boolean; editSessionId?: string } | undefined;
        if (result?.granted && result.editSessionId !== undefined) {
            return result.editSessionId;
        }
        await new Promise((done) => { setImmediate(done); });
    }
    throw new Error('Edit session did not become available.');
}

function save_results(panel: { __messages: unknown[] }) {
    return panel.__messages.filter(
        (message): message is {
            type: string;
            success: boolean;
            lifecycle: { operation: import('../types').CsvSaveOperation };
            receipt?: import('../types').PendingChangesSaveReceipt;
        } => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'saveResult'
        ),
    );
}

async function worksheet_loss_flush_request(
    panel: { __messages: unknown[] },
): Promise<{ requestId: string }> {
    let request: { requestId: string } | undefined;
    await wait_for_observable(() => {
        request = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'requestPendingEditsFlush'
            && String((message as { requestId?: unknown }).requestId)
                .startsWith('worksheet-loss:')
        )) as { requestId: string } | undefined;
        return request !== undefined;
    });
    return request!;
}

describe('xlsx edit sessions', () => {
    // Distinct per test: a controller registers against the file path, and a
    // panel from a previous test is still holding its own registration.
    let file_path: string;
    let case_index = 0;
    let bytes: Uint8Array;

    beforeEach(() => {
        vscode_mock.__reset();
        file_path = `/tmp/edit-me-${++case_index}.xlsx`;
        bytes = read_fixture('basic.xlsx');
        vscode_mock.__setStatImplementation(async () => ({
            size: bytes.byteLength,
            mtime: 1,
        }));
        vscode_mock.__setReadFileImplementation(async () => bytes);
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            bytes = new Uint8Array(content);
        });
    });

    const STYLED_A2 = '<c r="A2" t="inlineStr"><is>'
        + '<r><t>Al</t></r><r><rPr><b/></rPr><t>ice</t></r>'
        + '</is></c>';

    function cell_xml_a2(zip: Uint8Array): string | undefined {
        return read_part(zip, 'xl/worksheets/sheet1.xml')!
            .toString('utf8').match(/<c r="A2"[^>]*>[\s\S]*?<\/c>/)?.[0];
    }

    async function patch_styled_a2() {
        const file = CFB.read(bytes, { type: 'buffer' });
        const sheet = CFB.find(file, '/xl/worksheets/sheet1.xml')!;
        const source = Buffer.from(sheet.content as Uint8Array).toString('utf8');
        const patched = Buffer.from(
            source.replace('<c r="A2" t="s"><v>4</v></c>', STYLED_A2),
            'utf8',
        );
        sheet.content = patched;
        sheet.size = patched.length;
        const written = CFB.write(file, {
            type: 'buffer',
            fileType: 'zip',
            compression: true,
        });
        bytes = written instanceof Uint8Array
            ? written
            : new Uint8Array(written as ArrayBufferLike);

        const before = await parse_xlsx(bytes);
        const before_cell = before.data.sheets[0].rows[1][0]!;
        expect(before_cell.richText).toBeDefined();
        expect(cell_xml_a2(bytes)).toBe(STYLED_A2);
        return {
            before,
            before_cell,
            base_text: String(before_cell.raw ?? ''),
            cell_xml_before: STYLED_A2,
        };
    }

    async function open_with_plan_spy() {
        const base_profile = profile_for(file_path);
        if (!base_profile.editing) throw new Error('XLSX profile must be editable.');
        const plan_save = vi.fn(base_profile.plan_save);
        const panel = await open_ready_xlsx(file_path, undefined, {
            ...base_profile,
            plan_save,
        });
        return { panel, plan_save };
    }

    function save_worksheet(overrides: Record<string, unknown> = {}): Record<string, unknown> {
        return {
            sheetIndex: 0,
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
            edits: { '1:0': 'Alicia' },
            dirtyEdits: { '1:0': { value: 'Alicia', base: 'Alice' } },
            ...overrides,
        };
    }

    function with_shared_formula_follower(raw: Uint8Array): Uint8Array {
        const file = CFB.read(raw, { type: 'buffer' });
        const sheet = CFB.find(file, '/xl/worksheets/sheet2.xml')!;
        const before = Buffer.from(sheet.content as Uint8Array).toString('utf8');
        const patched_text = before
            .replace(
                /<c r="A2"[^>]*(?:\/>|>[\s\S]*?<\/c>)/,
                '<c r="A2"><f t="shared" ref="A2:A3" si="0">B2*2</f><v>1</v></c>',
            )
            .replace(
                /<c r="A3"[^>]*(?:\/>|>[\s\S]*?<\/c>)/,
                '<c r="A3"><f t="shared" si="0"/><v>2</v></c>',
            );
        expect(patched_text).toContain(
            '<f t="shared" ref="A2:A3" si="0">B2*2</f>',
        );
        expect(patched_text).toContain('<c r="A3"><f t="shared" si="0"/><v>2</v></c>');
        const patched = Buffer.from(patched_text, 'utf8');
        sheet.content = patched;
        sheet.size = patched.length;
        const written = CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true });
        return written instanceof Uint8Array
            ? written
            : new Uint8Array(written as ArrayBufferLike);
    }

    function workbook_request(
        session: string,
        request_id: string,
        worksheet: unknown,
    ): Record<string, unknown> {
        return {
            editSessionId: session,
            saveRequestId: request_id,
            worksheets: [worksheet],
        };
    }

    /** Append one row to People and save it, returning the save's assignment. */
    async function save_appended_row(
        panel: Awaited<ReturnType<typeof open_ready_xlsx>>,
        prefix: string,
        value = `${prefix}-saved`,
        column = 0,
    ) {
        await panel.__receive({
            type: 'requestEditSession',
            requestId: `${prefix}-append-edit`,
            sheetIndex: 0,
        });
        const append_session = latest_edit_session(panel)!.editSessionId!;
        const initial = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: `${prefix}-append`,
            editSessionId: append_session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: initial.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === `${prefix}-append`
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        expect(admission.granted, admission.reason).toBe(true);
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: `${prefix}-append`,
            editSessionId: append_session,
            accepted: true,
        });
        const original_row = {
            id: admission.rowIds![0],
            cells: { [column]: { value, valueEditOrder: 1 } },
            formatTemplateId: admission.formatTemplate!.id,
            createdOrder: 1,
        };
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(
                append_session,
                `${prefix}-save-append`,
                save_worksheet({
                    edits: {},
                    dirtyEdits: {},
                    structuralChanges: {
                        formatTemplates: [admission.formatTemplate!],
                        appendedRows: [original_row],
                        tailRemovals: [],
                        appendBasis: admission.appendBasis!,
                        conflicts: [],
                    },
                }),
            ),
        });
        await wait_for_observable(() => save_results(panel).some(
            (result) => result.lifecycle.operation.saveRequestId === `${prefix}-save-append`,
        ));
        const append_result = save_results(panel).find(
            (result) => result.lifecycle.operation.saveRequestId === `${prefix}-save-append`,
        )!;
        expect(append_result.success).toBe(true);
        return append_result.receipt!.appendedRows[0];
    }

    async function prepare_saved_row_restoration(
        panel: Awaited<ReturnType<typeof open_ready_xlsx>>,
        prefix: string,
    ) {
        const assignment = await save_appended_row(panel, prefix);

        const remove_session = await request_edit_session_when_available(
            panel,
            `${prefix}-remove-edit`,
        );
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(
                remove_session,
                `${prefix}-save-remove`,
                save_worksheet({
                    edits: {},
                    dirtyEdits: {},
                    structuralChanges: {
                        formatTemplates: [],
                        appendedRows: [],
                        tailRemovals: [{
                            appendHistoryId: assignment.pendingRowId,
                            sourceRow: assignment.sourceRow,
                            savedFingerprint: assignment.savedFingerprint,
                            savedRow: assignment.savedRow!,
                        }],
                        conflicts: [],
                    },
                }),
            ),
        });
        await wait_for_observable(() => save_results(panel).some(
            (result) => result.lifecycle.operation.saveRequestId === `${prefix}-save-remove`,
        ));
        expect(save_results(panel).find(
            (result) => result.lifecycle.operation.saveRequestId === `${prefix}-save-remove`,
        )?.success).toBe(true);

        const restore_session = await request_edit_session_when_available(
            panel,
            `${prefix}-restore-edit`,
        );
        const source_generation = latest_snapshot(panel).sourceGeneration;
        const restore_request_id = `${prefix}-restore`;
        await panel.__receive({
            type: 'requestRestoreSavedRows',
            requestId: restore_request_id,
            editSessionId: restore_session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: source_generation,
            appendHistoryIds: [assignment.pendingRowId],
            formatTemplateIds: [`restored-format:${assignment.pendingRowId}`],
        });
        const restoration = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'restoreSavedRowsResult'
            && (message as { requestId?: unknown }).requestId === restore_request_id
        )) as Extract<import('../types').HostMessage, { type: 'restoreSavedRowsResult' }>;
        expect(restoration.granted, restoration.reason).toBe(true);
        const format = assignment.savedRow!.format;
        const template = {
            id: `restored-format:${assignment.pendingRowId}`,
            format,
        };
        const row = {
            id: assignment.pendingRowId,
            cells: assignment.savedRow!.cells,
            formatTemplateId: template.id,
            createdOrder: Number.MAX_SAFE_INTEGER,
        };
        const desired = {
            formatTemplates: [template],
            appendedRows: [row],
            tailRemovals: [],
            appendBasis: restoration.appendBasis!,
            conflicts: [],
        };
        return {
            assignment,
            desired,
            restoreRequestId: restore_request_id,
            restoreSession: restore_session,
            sourceGeneration: source_generation,
        };
    }

    it('grants an edit session on .xlsx and refuses one on .xls', async () => {
        const xlsx = open_xlsx(file_path);
        await xlsx.__receive({ type: 'ready' });
        await xlsx.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        expect(latest_edit_session(xlsx)?.granted).toBe(true);

        // The writer is an OOXML package splice; .xls shares none of it, and the
        // profile must say so rather than failing inside a confirmed save.
        expect(profile_for('/tmp/legacy.xls').editing).toBe(false);
        expect(profile_for('/tmp/read-only.dta').editing).toBe(false);
    });

    it.each([
        ['a missing index', undefined],
        ['a null index', null],
        ['NaN', Number.NaN],
        ['infinity', Number.POSITIVE_INFINITY],
        ['a fractional index', 0.5],
        ['a negative index', -1],
        ['an unsafe index', Number.MAX_SAFE_INTEGER + 1],
    ])('refuses %s before planning', async (_label, sheet_index) => {
        const { panel, plan_save } = await open_with_plan_spy();
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const before = bytes;
        const requested = save_worksheet({ sheetIndex: sheet_index });
        if (sheet_index === undefined) delete requested.sheetIndex;

        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, `invalid-sheet:${_label}`, requested),
        } as never);
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({
            success: false,
            lifecycle: { state: 'failed', failure: 'malformedRequest' },
        });
        expect(plan_save).not.toHaveBeenCalled();
        expect(bytes).toEqual(before);
    });

    it('writes an edit into the worksheet the session named, leaving the other alone', async () => {
        const panel = await open_ready_xlsx(file_path);
        // Sheet 1 is "Inventory"; row 1 col 0 is "Widget" in the fixture.
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const before = await parse_xlsx(bytes);
        const people_before = before.data.sheets[0].rows[1][0]?.raw;

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-1',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        const after = await parse_xlsx(bytes);
        expect(after.data.sheets[1].rows[1][0]?.raw).toBe('Gadget');
        // The sibling worksheet is untouched, which is the whole point of the
        // worksheet being the edited object.
        expect(after.data.sheets[0].rows[1][0]?.raw).toBe(people_before);
    });

    it('saves a date typed the way an m/d/yy cell shows it as that date', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        // D3 holds 45078 (2023-06-01) under built-in format 14, `m/d/yy`, so
        // the grid shows "6/1/23"; typing the next day the same way must keep a date.
        const before = await parse_xlsx(bytes);
        expect(before.data.sheets[0].rows[2][3]?.formatted).toBe('6/1/23');

        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'typed-display-date', save_worksheet({
                edits: { '2:3': '6/2/23' },
                dirtyEdits: { '2:3': { value: '6/2/23', base: '2023-06-01T00:00:00.000Z' } },
            })),
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        expect(read_part(bytes, 'xl/worksheets/sheet1.xml')!.toString('utf8'))
            .toContain('<c r="D3" s="1"><v>45079</v></c>');
        const after = await parse_xlsx(bytes);
        expect(after.data.sheets[0].rows[2][3]).toMatchObject({
            raw: '2023-06-02T00:00:00.000Z',
            rawType: 'date',
            formatted: '6/2/23',
        });
    });

    /** basic.xlsx with D3 (2023-06-01 in the fixture) holding `serial` under `code`. */
    function with_date_format(code: string, serial: number): void {
        const file = CFB.read(bytes, { type: 'buffer' });
        const patch = (part: string, edit: (text: string) => string) => {
            const entry = CFB.find(file, part)!;
            const before = Buffer.from(entry.content as Uint8Array).toString('utf8');
            const after = edit(before);
            expect(after).not.toBe(before);
            entry.content = Buffer.from(after, 'utf8');
            entry.size = entry.content.length;
        };
        patch('/xl/styles.xml', (text) => text
            .replace('<fonts', `<numFmts count="1"><numFmt numFmtId="164" formatCode="${code}"/></numFmts><fonts`)
            .replace('<xf numFmtId="14"', '<xf numFmtId="164"'));
        if (serial !== 45078) {
            patch('/xl/worksheets/sheet1.xml', (text) => text
                .replace('<c r="D3" s="1"><v>45078</v></c>', `<c r="D3" s="1"><v>${serial}</v></c>`));
        }
        const written = CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true });
        bytes = written instanceof Uint8Array ? written : new Uint8Array(written as ArrayBufferLike);
    }

    async function save_typed_d3(value: string, base: string): Promise<string | undefined> {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'typed-display-date', save_worksheet({
                edits: { '2:3': value },
                dirtyEdits: { '2:3': { value, base } },
            })),
        });
        await wait_for_observable(() => save_results(panel).length > 0);
        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        return read_part(bytes, 'xl/worksheets/sheet1.xml')!.toString('utf8')
            .match(/<c r="D3"[^>]*>[\s\S]*?<\/c>/)?.[0];
    }

    it.each([
        // Retyping what the cell shows keeps the 15th: no change.
        ['Jun-23', 45092],
        ['Jul-23', 45122],
    ])('keeps the day of a date when %s is typed into an mmm-yy cell holding 2023-06-15', async (value, serial) => {
        with_date_format('mmm-yy', 45092);
        const before = await parse_xlsx(bytes);
        expect(before.data.sheets[0].rows[2][3]).toMatchObject({ formatted: 'Jun-23', rawType: 'date' });

        expect(await save_typed_d3(value, '2023-06-15T00:00:00.000Z'))
            .toBe(`<c r="D3" s="1"><v>${serial}</v></c>`);
        const after = await parse_xlsx(bytes);
        expect(after.data.sheets[0].rows[2][3]).toMatchObject({ rawType: 'date', formatted: value });
    });

    it.each([
        ['Friday, June 2, 2023', 45079, 'Friday, June 2, 2023'],
        ['June 3, 2023', 45080, 'Saturday, June 3, 2023'],
    ])('saves %s typed into a dddd, mmmm d, yyyy cell as a date', async (value, serial, shown) => {
        with_date_format('dddd, mmmm d, yyyy', 45078);
        const before = await parse_xlsx(bytes);
        expect(before.data.sheets[0].rows[2][3]?.formatted).toBe('Thursday, June 1, 2023');

        expect(await save_typed_d3(value, '2023-06-01T00:00:00.000Z'))
            .toBe(`<c r="D3" s="1"><v>${serial}</v></c>`);
        const after = await parse_xlsx(bytes);
        expect(after.data.sheets[0].rows[2][3]?.formatted).toBe(shown);
    });

    it('renames a promoted header through its canonical source coordinate', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;

        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'rename-header', {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                edits: { '0:1': 'Years' },
                dirtyEdits: { '0:1': { value: 'Years', base: 'Age' } },
            }),
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        const after = await parse_xlsx(bytes);
        expect(after.data.sheets[0].rows[0][1]?.raw).toBe('Years');
    });

    it('writes the same canonical name into the header and its structured formulas', async () => {
        const file = CFB.read(bytes, { type: 'buffer' });
        const sheet = CFB.find(file, '/xl/worksheets/sheet1.xml')!;
        const patched = Buffer.from(
            Buffer.from(sheet.content as Uint8Array).toString('utf8').replace(
                '<c r="C2" t="b"><v>1</v></c>',
                '<c r="C2"><f>SUM([Age])</f><v>55</v></c>',
            ),
            'utf8',
        );
        sheet.content = patched;
        sheet.size = patched.length;
        const written = CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true });
        bytes = written instanceof Uint8Array
            ? written
            : new Uint8Array(written as ArrayBufferLike);

        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'canonical-header', {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                edits: { '0:1': '  Net\t Revenue  ' },
                dirtyEdits: { '0:1': { value: '  Net\t Revenue  ', base: 'Age' } },
            }),
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        const after = await parse_xlsx(bytes);
        expect(after.data.sheets[0].rows[0][1]?.raw).toBe('Net Revenue');
        expect(after.data.sheets[0].rows[1][2]?.formula).toBe('=SUM([Net Revenue])');
    });

    it('refuses to clear a promoted header through a malformed rename request', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const before = bytes;

        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'blank-header', {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                edits: { '0:1': '   ' },
                dirtyEdits: { '0:1': { value: '   ', base: 'Age' } },
            }),
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: false });
        expect(bytes).toEqual(before);
    });

    it('refuses a duplicate promoted header from a malformed rename request', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const before = bytes;

        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'duplicate-header', {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                edits: { '0:1': ' name ' },
                dirtyEdits: { '0:1': { value: ' name ', base: 'Age' } },
            }),
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: false });
        expect(bytes).toEqual(before);
    });

    it('uses fileReload semantics when a save changes automatic header projection', async () => {
        const panel = await open_ready_xlsx(file_path);
        const initial = latest_snapshot(panel);
        expect(initial.meta.sheets[0]).toMatchObject({
            rowCount: 2,
            excelFirstRowHeader: { active: true },
        });
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const edits = {
            '1:1': 'thirty',
            '1:2': 'yes',
            '1:3': 'unknown',
            '2:1': 'twenty-five',
            '2:2': 'no',
            '2:3': 'unknown',
        };
        const dirtyEdits = {
            '1:1': { value: 'thirty', base: '30' },
            '1:2': { value: 'yes', base: 'true' },
            '1:3': { value: 'unknown', base: '2024-01-15T00:00:00.000Z' },
            '2:1': { value: 'twenty-five', base: '25' },
            '2:2': { value: 'no', base: 'false' },
            '2:3': { value: 'unknown', base: '2023-06-01T00:00:00.000Z' },
        };

        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'header-projection-change', {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                edits,
                dirtyEdits,
            }),
        });
        await wait_for_observable(() => source_refresh_snapshots(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        expect(source_refresh_snapshots(panel)).toHaveLength(1);
        expect(source_refresh_snapshots(panel)[0].reason).toBe('fileReload');
        expect(source_refresh_snapshots(panel)[0].meta.sheets[0]).toMatchObject({
            rowCount: 3,
            excelFirstRowHeader: { active: false },
        });
    });

    it('keeps the saved XLSX rows when the watcher arrives as a menu acquires an edit session', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;

        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'stable-header-projection', save_worksheet()),
        });
        await wait_for_observable(() => source_refresh_snapshots(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        expect(source_refresh_snapshots(panel)).toHaveLength(1);
        expect(source_refresh_snapshots(panel)[0].reason).toBe('save');
        expect(source_refresh_snapshots(panel)[0].meta.sheets[0]).toMatchObject({
            rowCount: 2,
            excelFirstRowHeader: { active: true },
        });

        // A menu requests an edit session on the saved rows. Let the watcher
        // report the save before the viewer acknowledges the grant.
        panel.__autoAckSnapshots = false;
        await panel.__receive({ type: 'requestEditSession', sheetIndex: 0 });
        const grant = latest_snapshot(panel);
        expect(grant.reason).toBe('other');
        expect(grant.capabilities.csvEditSessionId).toBeDefined();

        // The refresh reads the file, finds the saved bytes and keeps their
        // source: a reload would close it.
        const close = vi.spyOn(ExcelHeaderDataSource.prototype, 'close');
        onTestFinished(() => close.mockRestore());
        let reads = 0;
        vscode_mock.__setReadFileImplementation(async () => {
            reads += 1;
            return bytes;
        });
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => reads === 1);
        await controller_of(panel).drain();
        expect(close).not.toHaveBeenCalled();
        expect(source_refresh_snapshots(panel).map((snapshot) => snapshot.reason)).toEqual(['save']);
    });

    it('reloads an externally restored XLSX after saving an appended row', async () => {
        const original = new Uint8Array(bytes);
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const initial = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append-before-restore',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: initial.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'append-before-restore'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        expect(admission.granted, admission.reason).toBe(true);
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'append-before-restore',
            editSessionId: session,
            accepted: true,
        });
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'save-before-restore', save_worksheet({
                edits: {},
                dirtyEdits: {},
                structuralChanges: {
                    formatTemplates: [admission.formatTemplate!],
                    appendedRows: [{
                        id: admission.rowIds![0],
                        cells: {},
                        formatTemplateId: admission.formatTemplate!.id,
                        createdOrder: 1,
                    }],
                    tailRemovals: [],
                    appendBasis: admission.appendBasis!,
                    conflicts: [],
                },
            })),
        });
        await wait_for_observable(() => source_refresh_snapshots(panel).length > 0);
        expect(source_refresh_snapshots(panel).at(-1)!.meta.sheets[0].rowCount).toBe(3);

        // This models `git reset --hard`: the file is replaced outside the app.
        // Keep the mtime deliberately unchanged so the watcher/reload pipeline
        // cannot depend on timestamp luck.
        bytes = original;
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => source_refresh_snapshots(panel).some(
            (snapshot) => snapshot.reason === 'fileReload'
                && snapshot.meta.sheets[0].rowCount === 2,
        ));

        expect(latest_snapshot(panel).meta.sheets[0]).toMatchObject({
            rowCount: 2,
            sourceRowCount: 3,
        });
    });

    it('saves a formula anchored to an appended row as it renders after an earlier one is discarded', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const initial = latest_snapshot(panel);
        const source_rows = initial.meta.sheets[0].sourceRowCount;
        // Two Append gestures, one row each.
        const admit = async (request_id: string) => {
            await panel.__receive({
                type: 'requestAppendRows',
                requestId: request_id,
                editSessionId: session,
                worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                sourceGeneration: initial.sourceGeneration,
                count: 1,
            });
            const result = panel.__messages.find((message) => (
                typeof message === 'object'
                && message !== null
                && (message as { type?: unknown }).type === 'appendRowsResult'
                && (message as { requestId?: unknown }).requestId === request_id
            )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
            expect(result.granted, result.reason).toBe(true);
            await panel.__receive({
                type: 'settleRowAdmission',
                requestId: request_id,
                editSessionId: session,
                accepted: true,
            });
            return result;
        };
        await admit('append-first');
        const admission = await admit('append-second');
        const [second] = admission.rowIds!;
        // `=A<n>` names the second appended row, committed while both rows were pending.
        const written = `=A${source_rows + 2}`;
        const base = String((await parse_xlsx(bytes)).data.sheets[0].rows[1][1]?.raw ?? '');
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'save-anchored', save_worksheet({
                edits: { '1:1': written },
                dirtyEdits: { '1:1': {
                    value: written,
                    base,
                    formulaAnchors: { references: [{
                        start: 1,
                        end: written.length,
                        corners: [{
                            row: { kind: 'identity', row: { kind: 'pending', pendingRowId: second } },
                            column: { kind: 'identity', column: { kind: 'source', sourceColumn: 0 } },
                        }],
                    }] },
                } },
                // The first appended row was discarded: the band compacts.
                structuralChanges: {
                    formatTemplates: [admission.formatTemplate!],
                    appendedRows: [{
                        id: second,
                        cells: { 0: { value: 'second' } },
                        formatTemplateId: admission.formatTemplate!.id,
                        createdOrder: 2,
                    }],
                    tailRemovals: [],
                    appendBasis: admission.appendBasis!,
                    conflicts: [],
                },
            })),
        });
        await wait_for_observable(() => save_results(panel).length > 0);
        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        const saved = (await parse_xlsx(bytes)).data.sheets[0];
        expect(saved.rows[1][1]?.formula).toBe(`=A${source_rows + 1}`);
        expect(saved.rows[source_rows][0]?.raw).toBe('second');
    });

    it('refuses to save a formula whose anchors cannot render, leaving the file alone', async () => {
        const original = new Uint8Array(bytes);
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const base = String((await parse_xlsx(bytes)).data.sheets[0].rows[1][1]?.raw ?? '');
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'save-unrenderable', save_worksheet({
                edits: { '1:1': '=Gone!A1' },
                dirtyEdits: { '1:1': {
                    value: '=Gone!A1',
                    base,
                    // Names a worksheet the workbook does not have.
                    formulaAnchors: { references: [{
                        start: 1,
                        end: 8,
                        worksheet: { sheetIndex: 9, sheetName: 'Gone' },
                        corners: [{
                            row: { kind: 'fixed', row: 1 },
                            column: { kind: 'identity', column: { kind: 'source', sourceColumn: 0 } },
                        }],
                    }] },
                } },
            })),
        });
        await wait_for_observable(() => save_results(panel).length > 0);
        expect(save_results(panel).at(-1)).toMatchObject({ success: false });
        expect(Buffer.compare(Buffer.from(bytes), Buffer.from(original))).toBe(0);
    });

    it('saves and exits the first of two editing files after an auto-grown row height', async () => {
        // A sparse per-sheet array is persisted with JSON nulls. Editing a long
        // value can auto-grow a row before the save-on-exit request arrives, so
        // this is the user-visible sequence that used to leave the durable height
        // written but make the following save fail with Object.keys(null).
        const second_path = `/tmp/edit-peer-${case_index}.xlsx`;
        const initial_a = read_fixture('basic.xlsx');
        const initial_b = read_fixture('basic.xlsx');
        const disks = new Map<string, Uint8Array>([
            [file_path, initial_a],
            [second_path, initial_b],
        ]);
        vscode_mock.__setStatImplementation(async (resource) => {
            const content = disks.get(resource.fsPath);
            if (!content) throw new Error('missing test file');
            return { size: content.byteLength, mtime: 1 };
        });
        vscode_mock.__setReadFileImplementation(async (resource) => {
            const content = disks.get(resource.fsPath);
            if (!content) throw new Error('missing test file');
            return content;
        });
        vscode_mock.__setWriteFileImplementation(async (resource, content) => {
            disks.set(resource.fsPath, new Uint8Array(content));
        });
        const state = versioned_state_store(decode_stored_per_file_state({
            rowHeights: [null, null],
        }));
        const first = await open_ready_xlsx(file_path, state);
        const second = await open_ready_xlsx(second_path, state);
        await first.__receive({ type: 'requestEditSession', requestId: 'edit-a', sheetIndex: 0 });
        await second.__receive({ type: 'requestEditSession', requestId: 'edit-b', sheetIndex: 0 });
        const first_result = latest_edit_session(first);
        const second_result = latest_edit_session(second);
        expect(first_result).toMatchObject({ granted: true, editSessionId: expect.any(String) });
        expect(second_result).toMatchObject({ granted: true, editSessionId: expect.any(String) });
        const first_session = first_result!.editSessionId!;
        const second_session = second_result!.editSessionId!;
        expect(first_session).not.toBe('');
        expect(second_session).not.toBe('');
        expect(latest_snapshot(first).capabilities.csvEditSessionId).toBe(first_session);
        expect(latest_snapshot(second).capabilities.csvEditSessionId).toBe(second_session);
        const basis = latest_snapshot(first);

        await first.__receive({
            type: 'setRowHeights',
            sheetIndex: 0,
            rows: [{ start: 1, end: 1 }],
            height: 44,
            generation: basis.generation,
            sourceGeneration: basis.sourceGeneration,
        });
        await wait_for_observable(() => (
            // People promotes its first source row to headers, so display row 1
            // maps back to canonical source row 2.
            state.get_state(file_path).rowHeights?.[0]?.[2] === 44
        ));

        await first.__receive({
            type: 'saveCsv',
            operation: workbook_request(first_session, 'save-a', save_worksheet()),
        });
        await wait_for_observable(() => save_results(first).length > 0);
        await wait_for_observable(
            () => latest_snapshot(first).capabilities.csvEditSessionId === undefined,
        );

        expect(save_results(first).at(-1)).toMatchObject({ success: true });
        expect(latest_snapshot(second).capabilities.csvEditSessionId).toBe(second_session);
        const saved_a = await parse_xlsx(disks.get(file_path)!);
        expect(saved_a.data.sheets[0].rows[1][0]?.raw).toBe('Alicia');
        expect(disks.get(second_path)).toEqual(initial_b);
    });

    it('writes a styled edit as a rich inline string the reader resolves back', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-rich',
                worksheets: [{
                    sheetIndex: 0,
                    sheetName: 'People',
                    worksheetId: worksheet_identity_key('1', 'People'),
                    edits: { '1:0': 'plain bold' },
                    dirtyEdits: {
                        '1:0': {
                            value: 'plain bold',
                            base: 'Alice',
                            valueRuns: {
                                runs: [
                                    { text: 'plain ' },
                                    { text: 'bold', style: { bold: true } },
                                ],
                            },
                        },
                    },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        const after = await parse_xlsx(bytes);
        const cell = after.data.sheets[0].rows[1][0];
        expect(cell?.raw).toBe('plain bold');
        expect(cell?.richText).toEqual({
            runs: [
                { text: 'plain ' },
                { text: 'bold', style: { bold: true } },
            ],
        });
    });

    it('admits formula-shaped rich text under the writer\'s text rules', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const value = `=${'x'.repeat(8_193)}`;

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-formula-shaped-rich-text',
                worksheets: [{
                    sheetIndex: 0,
                    sheetName: 'People',
                    worksheetId: worksheet_identity_key('1', 'People'),
                    edits: { '1:0': value },
                    dirtyEdits: {
                        '1:0': {
                            value,
                            base: 'Alice',
                            valueRuns: {
                                runs: [{ text: value, style: { bold: true } }],
                            },
                        },
                    },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        const after = await parse_xlsx(bytes);
        expect(after.data.sheets[0].rows[1][0]).toMatchObject({ raw: value });
    });

    it('writes a hyperlink-only edit without rewriting the cell', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const before = await parse_xlsx(bytes);
        const base_text = String(before.data.sheets[0].rows[1][0]?.raw ?? '');

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-link',
                worksheets: [{
                    sheetIndex: 0,
                    sheetName: 'People',
                    worksheetId: worksheet_identity_key('1', 'People'),
                    // A link-only edit contributes no text edit at all: the
                    // cell's own `<c>` element must survive untouched.
                    edits: {},
                    dirtyEdits: {
                        '1:0': {
                            value: base_text,
                            base: base_text,
                            link: { kind: 'external', target: 'https://example.com/a' },
                            baseLink: null,
                        },
                    },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        const after = await parse_xlsx(bytes);
        const cell = after.data.sheets[0].rows[1][0];
        expect(cell?.raw).toBe(base_text);
        expect(cell?.hyperlink).toEqual({
            kind: 'external',
            target: 'https://example.com/a',
        });
    });

    it('retains ambiguous value membership without rewriting styled cell XML', async () => {
        const { before, before_cell, base_text, cell_xml_before } =
            await patch_styled_a2();

        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-retained-value-link',
                worksheets: [{
                    sheetIndex: 0,
                    sheetName: 'People',
                    worksheetId: worksheet_identity_key('1', 'People'),
                    edits: {},
                    dirtyEdits: {
                        '1:0': {
                            value: base_text,
                            base: base_text,
                            link: { kind: 'external', target: 'https://example.com/retained' },
                            baseLink: null,
                            observedBase: {
                                value: base_text,
                                runs: before_cell.richText,
                                link: null,
                            },
                            retainValue: true,
                        },
                    },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        const cell_xml_after = cell_xml_a2(bytes);
        expect(cell_xml_after).toBe(cell_xml_before);
        const after = await parse_xlsx(bytes);
        expect(after.data.sheets[0].rows[1][0]?.richText)
            .toEqual(before.data.sheets[0].rows[1][0]?.richText);
        expect(after.data.sheets[0].rows[1][0]?.hyperlink).toEqual({
            kind: 'external',
            target: 'https://example.com/retained',
        });
    });

    it('preserves styled cell XML after resolving an equal legacy scalar', async () => {
        const { before_cell, base_text, cell_xml_before } = await patch_styled_a2();

        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-resolved-equal-rich-value',
                worksheets: [{
                    sheetIndex: 0,
                    sheetName: 'People',
                    worksheetId: worksheet_identity_key('1', 'People'),
                    edits: {},
                    dirtyEdits: {
                        '1:0': {
                            value: base_text,
                            base: base_text,
                            valueRuns: before_cell.richText,
                            baseRuns: before_cell.richText,
                        },
                    },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        const cell_xml_after = cell_xml_a2(bytes);
        expect(cell_xml_after).toBe(cell_xml_before);
        const after = await parse_xlsx(bytes);
        expect(after.data.sheets[0].rows[1][0]?.richText).toEqual(before_cell.richText);
    });

    it('rejects a stale equal-value write before it can replace newer formatting', async () => {
        const { before_cell, base_text, cell_xml_before } = await patch_styled_a2();
        const untouched = bytes;

        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'reject-stale-equal-value-write',
                worksheets: [{
                    sheetIndex: 0,
                    sheetName: 'People',
                    worksheetId: worksheet_identity_key('1', 'People'),
                    edits: { '1:0': base_text },
                    dirtyEdits: {
                        '1:0': {
                            value: base_text,
                            base: base_text,
                            observedBase: { value: 'Different file text' },
                            writeValue: true,
                        },
                    },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({
            success: false,
            rejection: {
                reason: 'baseMismatch',
                worksheetOperationIndex: 0,
                keys: ['1:0'],
                observedBases: {
                    '1:0': {
                        value: base_text,
                        runs: before_cell.richText,
                    },
                },
            },
        });
        expect(bytes).toBe(untouched);
        const cell_xml_after = cell_xml_a2(bytes);
        expect(cell_xml_after).toBe(cell_xml_before);
        expect((await parse_xlsx(bytes)).data.sheets[0].rows[1][0]?.richText)
            .toEqual(before_cell.richText);
    });

    it('clears a hyperlink the workbook already carried', async () => {
        // Seed the fixture with an internal link (no relationship part needed),
        // so this exercises the clear against a link the *file* owns rather than
        // one this same session just wrote.
        const raw = read_fixture('basic.xlsx');
        const file = CFB.read(raw, { type: 'buffer' });
        const sheet = CFB.find(file, '/xl/worksheets/sheet1.xml')!;
        const patched = Buffer.from(
            Buffer.from(sheet.content as Uint8Array).toString('utf8').replace(
                '</sheetData>',
                '</sheetData><hyperlinks><hyperlink ref="A2" location="Inventory!A1"/></hyperlinks>',
            ),
            'utf8',
        );
        sheet.content = patched;
        sheet.size = patched.length;
        const written = CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true });
        bytes = written instanceof Uint8Array
            ? written
            : new Uint8Array(written as ArrayBufferLike);

        const seeded = await parse_xlsx(bytes);
        const base_link = seeded.data.sheets[0].rows[1][0]?.hyperlink;
        expect(base_link).toEqual({ kind: 'internal', location: 'Inventory!A1' });
        const base_text = String(seeded.data.sheets[0].rows[1][0]?.raw ?? '');

        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-clear',
                worksheets: [{
                    sheetIndex: 0,
                    sheetName: 'People',
                    worksheetId: worksheet_identity_key('1', 'People'),
                    edits: {},
                    dirtyEdits: {
                        '1:0': {
                            value: base_text,
                            base: base_text,
                            link: null,
                            baseLink: base_link,
                        },
                    },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        const after = await parse_xlsx(bytes);
        expect(after.data.sheets[0].rows[1][0]?.hyperlink).toBeUndefined();
        expect(after.data.sheets[0].rows[1][0]?.raw).toBe(base_text);
    });

    it('refuses a hyperlink whose base no longer matches the cell', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const base_text = String(
            (await parse_xlsx(bytes)).data.sheets[0].rows[1][0]?.raw ?? '',
        );
        const untouched = bytes;

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-stale',
                worksheets: [{
                    sheetIndex: 0,
                    sheetName: 'People',
                    worksheetId: worksheet_identity_key('1', 'People'),
                    edits: {},
                    dirtyEdits: {
                        '1:0': {
                            value: base_text,
                            base: base_text,
                            link: { kind: 'external', target: 'https://example.com/a' },
                            // The cell has no link, so this base is stale.
                            baseLink: { kind: 'external', target: 'https://was-here.test/' },
                        },
                    },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({
            success: false,
            rejection: { reason: 'baseMismatch', worksheetOperationIndex: 0 },
        });
        expect(bytes).toBe(untouched);
    });

    it('fails the save rather than writing a non-http hyperlink target', async () => {
        // The webview validates before offering Save, so a target like this can
        // only arrive from a stale or tampered renderer. The host re-validates
        // and refuses: nothing unvalidated reaches the file, or later the OS
        // opener that reads it back.
        const show_error = vi.spyOn(vscode_mock.window, 'showErrorMessage');
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const base_text = String(
            (await parse_xlsx(bytes)).data.sheets[0].rows[1][0]?.raw ?? '',
        );
        const untouched = bytes;

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-bad-url',
                worksheets: [{
                    sheetIndex: 0,
                    sheetName: 'People',
                    worksheetId: worksheet_identity_key('1', 'People'),
                    edits: {},
                    dirtyEdits: {
                        '1:0': {
                            value: base_text,
                            base: base_text,
                            link: { kind: 'external', target: 'javascript:alert(1)' },
                            baseLink: null,
                        },
                    },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: false });
        // Pin the cause: this guards a security control, so a save that failed
        // for some unrelated plumbing regression must not pass as a refusal.
        // The rejection reason is not on the wire message (the planner throws),
        // so the user-facing error is where it surfaces.
        expect(show_error.mock.calls.some(([message]) => /hyperlink/i.test(String(message))))
            .toBe(true);
        expect(bytes).toBe(untouched);
        show_error.mockRestore();
    });

    it('drops wire runs whose text disagrees with the edit and writes the plain value', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-smuggled',
                worksheets: [{
                    sheetIndex: 0,
                    sheetName: 'People',
                    worksheetId: worksheet_identity_key('1', 'People'),
                    edits: { '1:0': 'Alicia' },
                    dirtyEdits: {
                        '1:0': {
                            value: 'Alicia',
                            base: 'Alice',
                            // Malicious/buggy renderer: runs spelling a different
                            // value than the one base validation checked. The
                            // sanitizer drops the runs; the validated text wins.
                            valueRuns: {
                                runs: [{ text: 'SMUGGLED', style: { bold: true } }],
                            },
                        },
                    },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        const after = await parse_xlsx(bytes);
        const cell = after.data.sheets[0].rows[1][0];
        expect(cell?.raw).toBe('Alicia');
        expect(cell?.richText).toBeUndefined();
    });

    it('writes and clears several worksheets as one atomic workbook save', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-workbook',
                worksheets: [
                    {
                        sheetIndex: 0,
                        sheetName: 'People',
                        worksheetId: worksheet_identity_key('1', 'People'),
                        edits: { '1:0': 'Alicia' },
                        dirtyEdits: { '1:0': { value: 'Alicia', base: 'Alice' } },
                    },
                    {
                        sheetIndex: 1,
                        sheetName: 'Inventory',
                        worksheetId: worksheet_identity_key('2', 'Inventory'),
                        edits: { '1:0': 'Gadget' },
                        dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                    },
                ],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);
        expect(save_results(panel).at(-1)).toMatchObject({ success: true });

        const after = await parse_xlsx(bytes);
        expect(after.data.sheets[0].rows[1][0]?.raw).toBe('Alicia');
        expect(after.data.sheets[1].rows[1][0]?.raw).toBe('Gadget');
        await controller_of(panel).drain();
        expect(state.get_state(file_path).pendingEdits).toBeUndefined();
    });

    it('validates every worksheet before writing any workbook bytes', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const untouched = bytes;

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'conflicted-workbook',
                worksheets: [
                    {
                        sheetIndex: 0,
                        sheetName: 'People',
                        worksheetId: worksheet_identity_key('1', 'People'),
                        edits: { '1:0': 'Alicia' },
                        dirtyEdits: { '1:0': { value: 'Alicia', base: 'Alice' } },
                    },
                    {
                        sheetIndex: 1,
                        sheetName: 'Inventory',
                        worksheetId: worksheet_identity_key('2', 'Inventory'),
                        edits: { '1:0': 'Gadget' },
                        dirtyEdits: { '1:0': { value: 'Gadget', base: 'wrong' } },
                    },
                ],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({
            success: false,
            rejection: { reason: 'baseMismatch', worksheetOperationIndex: 1 },
        });
        expect(bytes).toBe(untouched);
        const after = await parse_xlsx(bytes);
        expect(after.data.sheets[0].rows[1][0]?.raw).toBe('Alice');
        expect(after.data.sheets[1].rows[1][0]?.raw).toBe('Widget');
    });

    it.each([
        ['a present non-array worksheets field', null],
        ['an empty workbook operation', []],
    ])('rejects %s before planning', async (_label, worksheets) => {
        const { panel, plan_save } = await open_with_plan_spy();
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const untouched = bytes;

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'legacy-with-malformed-worksheets',
                sheetIndex: 1,
                sheetName: 'Inventory',
                worksheetId: worksheet_identity_key('2', 'Inventory'),
                edits: { '1:0': 'Gadget' },
                dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                worksheets,
            },
        } as never);
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({
            success: false,
            lifecycle: { state: 'failed', failure: 'malformedRequest' },
        });
        expect(plan_save).not.toHaveBeenCalled();
        expect(bytes).toBe(untouched);
    });

    it.each([
        ['a null worksheet element', () => null],
        ['a primitive worksheet element', () => 'worksheet'],
        ['a null edits container', () => save_worksheet({ edits: null })],
        ['an array edits container', () => save_worksheet({ edits: [] })],
        ['a null dirtyEdits container', () => save_worksheet({ dirtyEdits: null })],
        ['an array dirtyEdits container', () => save_worksheet({ dirtyEdits: [] })],
        ['a malformed dirty entry', () => save_worksheet({
            dirtyEdits: { '1:0': null },
        })],
        ['a non-string edit value', () => save_worksheet({
            edits: { '1:0': 7 },
        })],
        ['an extra edit entry', () => save_worksheet({
            edits: { '1:0': 'Alicia', '1:1': 'unvalidated' },
        })],
        ['a missing edit entry', () => save_worksheet({ edits: {} })],
        ['an edit value that disagrees with dirtyEdits', () => save_worksheet({
            edits: { '1:0': 'Mallory' },
        })],
    ])('rejects %s atomically before planning', async (_label, make_worksheet) => {
        const { panel, plan_save } = await open_with_plan_spy();
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const untouched = bytes;

        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(
                session,
                `malformed:${_label}`,
                make_worksheet(),
            ),
        } as never);
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({
            success: false,
            lifecycle: { state: 'failed', failure: 'malformedRequest' },
        });
        expect(plan_save).not.toHaveBeenCalled();
        expect(bytes).toBe(untouched);
    });

    it('accepts a valid save after a correlated malformed request', async () => {
        const { panel, plan_save } = await open_with_plan_spy();
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;

        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(
                session,
                'malformed-before-valid',
                save_worksheet({ edits: { '1:0': 'Alicia', '1:1': 'extra' } }),
            ),
        } as never);
        await wait_for_observable(() => save_results(panel).length > 0);
        expect(save_results(panel).at(-1)).toMatchObject({
            success: false,
            lifecycle: { state: 'failed', failure: 'malformedRequest' },
        });
        expect(plan_save).not.toHaveBeenCalled();

        const result_count = save_results(panel).length;
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'valid-after-malformed', save_worksheet()),
        });
        await wait_for_observable(() => save_results(panel).length > result_count);

        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        expect(plan_save).toHaveBeenCalledTimes(1);
        const after = await parse_xlsx(bytes);
        expect(after.data.sheets[0].rows[1][0]?.raw).toBe('Alicia');
    });

    it('fails closed on uncorrelatable operation envelopes and accepts a later save', async () => {
        const { panel, plan_save } = await open_with_plan_spy();
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const untouched = bytes;

        for (const operation of [null, 17, []]) {
            await panel.__receive({ type: 'saveCsv', operation } as never);
        }

        expect(save_results(panel)).toHaveLength(0);
        expect(plan_save).not.toHaveBeenCalled();
        expect(bytes).toBe(untouched);

        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'valid-after-bad-envelope', save_worksheet()),
        });
        await wait_for_observable(() => save_results(panel).length > 0);
        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        expect(plan_save).toHaveBeenCalledTimes(1);
    });

    it('rejects duplicate physical worksheets before planning', async () => {
        const { panel, plan_save } = await open_with_plan_spy();
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'duplicate-physical-sheet',
                worksheets: [
                    {
                        sheetIndex: 1,
                        worksheetId: worksheet_identity_key('2', 'Inventory'),
                        edits: { '1:0': 'Gadget' },
                        dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                    },
                    {
                        sheetIndex: 1,
                        sheetName: 'Inventory',
                        edits: { '1:1': '25' },
                        dirtyEdits: { '1:1': { value: '25', base: '10' } },
                    },
                ],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({
            success: false,
            lifecycle: { state: 'failed', failure: 'malformedRequest' },
        });
        expect(plan_save).not.toHaveBeenCalled();
        expect(panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'saveOperationStarted'
        ))).toBe(false);
    });

    it('rejects duplicate strongest worksheet identities before planning', async () => {
        const { panel, plan_save } = await open_with_plan_spy();
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'duplicate-worksheet-id',
                worksheets: [
                    {
                        sheetIndex: 0,
                        worksheetId: worksheet_identity_key('2', 'Inventory'),
                        edits: { '1:0': 'Gadget' },
                        dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                    },
                    {
                        sheetIndex: 1,
                        worksheetId: worksheet_identity_key('2', 'Inventory'),
                        edits: { '1:1': '25' },
                        dirtyEdits: { '1:1': { value: '25', base: '10' } },
                    },
                ],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({
            success: false,
            lifecycle: { state: 'failed', failure: 'malformedRequest' },
        });
        expect(plan_save).not.toHaveBeenCalled();
    });

    it('rejects an identity-less save for a multi-sheet workbook', async () => {
        const { panel, plan_save } = await open_with_plan_spy();
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'identity-less',
                worksheets: [{
                    sheetIndex: 1,
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: false });
        expect(plan_save).not.toHaveBeenCalled();
    });

    it('refuses a session on a worksheet the workbook does not have', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 9 });
        expect(latest_edit_session(panel)?.granted).toBe(false);
    });

    it('refuses a queued edit request whose stamped worksheet left its index', async () => {
        const panel = await open_ready_xlsx(file_path);
        bytes = swap_sheet_order(bytes);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => sheet_names(panel)[0] === 'Inventory');

        await panel.__receive({
            type: 'requestEditSession',
            requestId: 'stale-index',
            sheetIndex: 1,
            sheetName: 'Inventory',
            worksheetId: worksheet_identity_key('2', 'Inventory'),
        });

        expect(latest_edit_session(panel)).toMatchObject({
            requestId: 'stale-index',
            granted: false,
            sheetIndex: 1,
        });
    });

    it('refuses a save naming a worksheet the session does not hold', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const untouched = bytes;

        // A valid session id naming the other worksheet. The host must not take
        // the message's word for which sheet it is saving: the coordinates were
        // validated against sheet 1, and sheet 0's cells were never checked.
        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-1',
                worksheets: [{
                    sheetIndex: 0,
                    sheetName: 'People',
                    worksheetId: worksheet_identity_key('1', 'People'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: false });
        expect(bytes).toBe(untouched);
    });

    it('fails the save, keeping the file, when a cell is in a formula group', async () => {
        // The writer refuses a shared or array formula rather than breaking the
        // group. That refusal happens at write time, after the user confirmed, so
        // what matters here is that it lands as a clean failed save with the file
        // untouched — not a half-written workbook.
        const raw = read_fixture('basic.xlsx');
        const file = CFB.read(raw, { type: 'buffer' });
        const sheet = CFB.find(file, '/xl/worksheets/sheet2.xml')!;
        const patched = Buffer.from(
            Buffer.from(sheet.content as Uint8Array).toString('utf8')
                .replace(
                    /<c r="A2"[^>]*(?:\/>|>[\s\S]*?<\/c>)/,
                    '<c r="A2"><f t="shared" ref="A2:A3" si="0">B2*2</f><v>1</v></c>',
                ),
            'utf8',
        );
        sheet.content = patched;
        sheet.size = patched.length;
        const written = CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true });
        bytes = written instanceof Uint8Array
            ? written
            : new Uint8Array(written as ArrayBufferLike);
        const untouched = bytes;

        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const base = String(
            (await parse_xlsx(bytes)).data.sheets[1].rows[1][0]?.formula ?? '',
        );

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-1',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        // Not a base mismatch — the base was read from the patched file — so the
        // refusal is the writer's, which is what this test is about.
        expect(save_results(panel).at(-1)).toMatchObject({ success: false });
        expect(save_results(panel).at(-1)).not.toHaveProperty('rejection');
        expect(bytes).toBe(untouched);
    });

    it('refuses a literal over a shared-formula follower without modifying the file', async () => {
        bytes = with_shared_formula_follower(read_fixture('basic.xlsx'));
        const untouched = bytes;

        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const base = String(
            (await parse_xlsx(bytes)).data.sheets[1].rows[2][0]?.formula ?? '',
        );

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-shared-follower',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '2:0': 'Gadget' },
                    dirtyEdits: { '2:0': { value: 'Gadget', base } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: false });
        expect(bytes).toBe(untouched);
    });

    it('saves a formula edit over a shared-formula follower', async () => {
        bytes = with_shared_formula_follower(read_fixture('basic.xlsx'));
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const base = String(
            (await parse_xlsx(bytes)).data.sheets[1].rows[2][0]?.formula ?? '',
        );
        expect(base).toBe('=B3*2');

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-shared-formula-edit',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '2:0': '=B3*3' },
                    dirtyEdits: { '2:0': { value: '=B3*3', base } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        const saved = CFB.read(bytes, { type: 'buffer' });
        const saved_sheet = Buffer.from(
            CFB.find(saved, '/xl/worksheets/sheet2.xml')!.content as Uint8Array,
        ).toString('utf8');
        expect(saved_sheet).toContain('<c r="A3"><f>B3*3</f><v>73.5</v></c>');
        expect(saved_sheet).toContain(
            '<f t="shared" ref="A2:A3" si="0">B2*2</f>',
        );
        expect((await parse_xlsx(bytes)).data.sheets[1].rows[2][0])
            .toMatchObject({
                formula: '=B3*3',
                raw: 73.5,
                formatted: '73.5',
            });
    });

    it('recalculates and reopens the garden-cafe shelf value after a price edit', async () => {
        bytes = fs.readFileSync(path.join(
            __dirname,
            '..',
            '..',
            'docs',
            'examples',
            'garden-cafe-sample.xlsx',
        ));
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 4 });
        const session = latest_edit_session(panel)!.editSessionId!;

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'garden-cafe-price-edit',
                worksheets: [{
                    sheetIndex: 4,
                    sheetName: 'Berry Corner',
                    worksheetId: worksheet_identity_key('5', 'Berry Corner'),
                    edits: { '2:5': '5.24' },
                    dirtyEdits: { '2:5': { value: '5.24', base: '5.25' } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        const reopened = (await parse_xlsx(bytes)).data.sheets[4];
        expect(reopened.rows[2][4]?.raw).toBe(9);
        expect(reopened.rows[2][5]?.raw).toBe(5.24);
        expect(reopened.rows[2][8]).toMatchObject({
            formula: '=E3*F3',
            raw: 47.16,
            formatted: '$47.16',
        });
    });

    it('refuses a save whose base no longer matches the cell', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const untouched = bytes;

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-1',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base: 'Something else' } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({
            success: false,
            rejection: { reason: 'baseMismatch', worksheetOperationIndex: 0 },
        });
        expect(bytes).toBe(untouched);
    });

    it('keeps another worksheet\u2019s unsaved draft through a save', async () => {
        // A draft on sheet 0 that outlived its session \u2014 the shape a closed panel
        // or a previous window leaves behind. Saving sheet 1 must not touch it: the
        // single-sheet code dropped the whole leaf, which is exactly this bug.
        // The base matches the fixture ('Alice'), so the rehydrated draft
        // validates cleanly \u2014 both at open and when the surviving slot
        // re-projects after the sibling sheet's save.
        const state = versioned_state_store({
            pendingEdits: [
                { sheetName: 'People', cells: { '1:0': { value: 'Draft', base: 'Alice' } } },
            ],
        });
        const panel = await open_ready_xlsx(file_path, state);

        // Opening the file rehydrates the draft's workbook-scoped session, and a
        // request for sheet 1 is that same session \u2014 granted, on the sheet asked.
        await panel.__receive({ type: 'requestEditSession', requestId: 'b', sheetIndex: 1 });
        const session = latest_edit_session(panel)!;
        expect(session.granted).toBe(true);
        expect(session.sheetIndex).toBe(1);
        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session.editSessionId!,
                saveRequestId: 'save-1',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);
        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        await controller_of(panel).drain();
        expect(state.get_state(file_path).pendingEdits?.[1]).toBeUndefined();
        expect(sheet_cells(state.get_state(file_path).pendingEdits, 0))
            .toEqual({ '1:0': { value: 'Draft', base: 'Alice' } });
        // And the draft still reaches the panel. The clear's snapshot carries the
        // surviving slot at the very revision the clear completed, so recording
        // that revision as \u201ceverything at or below is cleared\u201d would
        // strip the sibling draft from every projection from here on \u2014
        // durable on disk, invisible in the grid.
        await wait_for_observable(() => JSON.stringify(
            sheet_cells(latest_snapshot(panel).state?.pendingEdits, 0) ?? null,
        ).includes('Draft'));
    });

    it('settles an admitted sibling clear before successful save cleanup', async () => {
        const state = versioned_state_store({
            pendingEdits: [{
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: { '1:0': { value: 'Draft', base: 'Alice' } },
            }],
        });
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({
            type: 'requestEditSession',
            requestId: 'edit-inventory',
            sheetIndex: 1,
            sheetName: 'Inventory',
            worksheetId: worksheet_identity_key('2', 'Inventory'),
        });
        const session = latest_edit_session(panel)!.editSessionId!;

        let release_write: (() => void) | undefined;
        let writing = false;
        let write_completed = false;
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            writing = true;
            await new Promise<void>((done) => { release_write = done; });
            bytes = new Uint8Array(content);
            write_completed = true;
        });

        const compare = state.store.compare_and_set.bind(state.store);
        let release_publication_write: (() => void) | undefined;
        let publication_write_pending = false;
        state.store.compare_and_set = async (...args) => {
            if (
                writing
                && !publication_write_pending
                && !JSON.stringify(args[2]).includes('Draft')
            ) {
                publication_write_pending = true;
                await new Promise<void>((done) => {
                    release_publication_write = done;
                });
            }
            return compare(...args);
        };
        const save = panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-inventory',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                }],
            },
        });
        await wait_for_observable(() => writing);

        const publication = panel.__receive({
            type: 'pendingEditsChanged',
            editSessionId: session,
            sequence: 1,
            sheetIndex: 0,
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
            edits: null,
        });
        await wait_for_observable(() => publication_write_pending);
        release_write!();
        await wait_for_observable(() => write_completed);

        // Physical save has completed, but successful cleanup cannot revoke the
        // session authority under the sibling publication already inside its CAS.
        expect(save_results(panel)).toHaveLength(0);
        expect(panel.__messages).not.toContainEqual({
            type: 'pendingEditsAcknowledged',
            editSessionId: session,
            sequence: 1,
        });

        release_publication_write!();
        await Promise.all([save, publication]);
        await controller_of(panel).drain();

        expect(panel.__messages).toContainEqual({
            type: 'pendingEditsAcknowledged',
            editSessionId: session,
            sequence: 1,
        });
        expect(JSON.stringify(state.get_state(file_path).pendingEdits ?? null))
            .not.toContain('Draft');
        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
    });

    it('follows its worksheet when the workbook is reordered underneath it', async () => {
        // A save names a sheet by *position*, and an external reorder makes
        // that position somebody else's worksheet. Saving through the stale index
        // would splice this sheet's edits into the other one and produce a
        // perfectly valid, wrong workbook. The workbook-scoped session survives
        // the reorder; the save posted against the reloaded snapshot names the
        // sheet's new index and lands on the right rows.
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;

        bytes = swap_sheet_order(bytes);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => sheet_names(panel)[0] === 'Inventory');

        // "Inventory" is slot 0 now, and the session went with it: the save the
        // webview posts against the reloaded snapshot lands on Inventory's rows.
        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-1',
                worksheets: [{
                    sheetIndex: 0,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        const after = await parse_xlsx(bytes);
        const inventory = after.data.sheets.find((sheet) => sheet.name === 'Inventory')!;
        const people = after.data.sheets.find((sheet) => sheet.name === 'People')!;
        expect(inventory.rows[1][0]?.raw).toBe('Gadget');
        expect(people.rows[1][0]?.raw).toBe('Alice');
    });

    it('rejects a save whose posted worksheet name moved away from its index', async () => {
        const { panel, plan_save } = await open_with_plan_spy();
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;

        bytes = swap_sheet_order(bytes);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => sheet_names(panel)[0] === 'Inventory');
        const before = bytes;
        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'stale-sheet-index',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: false });
        expect(plan_save).not.toHaveBeenCalled();
        expect(bytes).toEqual(before);
    });

    it('refuses an edit request whose worksheet moves out from under it', async () => {
        // An established session *follows* its worksheet through a reorder (above),
        // because it knows which sheet is its own. A request in flight does not have
        // one yet: it validated an index before its state read, and a reorder landing
        // inside that read made the index somebody else's worksheet. Granting it
        // opened a session on `People` for a button pressed on `Inventory`, and every
        // keystroke after went into a sheet the user never chose.
        //
        // Refused, not retargeted: by now the grid the button was pressed on is being
        // replaced anyway, and pressing Edit again on the reordered grid works.
        const store = versioned_state_store({});
        let armed = false;
        let swapped = false;
        const read = store.store.read.bind(store.store);
        store.store.read = async (target: string) => {
            if (armed && !swapped) {
                swapped = true;
                bytes = swap_sheet_order(bytes);
                await vscode_mock.__getActiveWatchers()[0].__fireChange();
            }
            return read(target);
        };
        const panel = await open_ready_xlsx(file_path, store);
        expect(sheet_names(panel)).toEqual(['People', 'Inventory']);

        armed = true;
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        await wait_for_observable(() => latest_edit_session(panel) !== undefined);

        expect(latest_edit_session(panel)).toMatchObject({ granted: false, sheetIndex: 1 });
        // And the reorder is what caused it, so the workbook really did move.
        await wait_for_observable(() => sheet_names(panel)[0] === 'Inventory');
    });

    it('keeps a rehydrated session on its worksheet through a reorder', async () => {
        // A session nobody claimed interactively: the draft on disk rehydrates one
        // during adoption, and that claim happens *before* the new source is
        // installed, so it cannot name its own sheet from the workbook being
        // adopted. Unnamed, it would not follow the reorder below.
        const state = versioned_state_store({
            pendingEdits: [
                undefined,
                { sheetName: 'Inventory', cells: { '1:0': { value: 'Draft', base: 'Widget' } } },
            ],
        });
        const panel = await open_ready_xlsx(file_path, state);
        const session = latest_snapshot(panel).capabilities.csvEditSessionId!;
        expect(sheet_cells(latest_snapshot(panel).state?.pendingEdits, 1))
            .toEqual({ '1:0': { value: 'Draft', base: 'Widget' } });

        bytes = swap_sheet_order(bytes);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => sheet_names(panel)[0] === 'Inventory');

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-1',
                worksheets: [{
                    sheetIndex: 0,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        const after = await parse_xlsx(bytes);
        const inventory = after.data.sheets.find((sheet) => sheet.name === 'Inventory')!;
        const people = after.data.sheets.find((sheet) => sheet.name === 'People')!;
        expect(inventory.rows[1][0]?.raw).toBe('Gadget');
        expect(people.rows[1][0]?.raw).toBe('Alice');
    });

    it('rehydrates onto the worksheet a slot is tagged for, not the one it sits at', async () => {
        // Two slots tagged alike is what an external rename onto a name another slot
        // already recorded leaves behind, and reconciliation cannot place both: the
        // loser stays where it is, so an Inventory-tagged draft can sit at index 0
        // while sheet 0 is People. Adopting the first occupied slot by position
        // opened a People session holding Inventory's cells — and saving it wrote
        // them into People, the exact cross-worksheet corruption the tags prevent.
        const state = versioned_state_store({
            pendingEdits: [
                { sheetName: 'Inventory', cells: { '1:0': { value: 'Mallory', base: 'Widget' } } },
                { sheetName: 'Inventory', cells: { '1:0': { value: 'Draft', base: 'Widget' } } },
            ],
        });
        const panel = await open_ready_xlsx(file_path, state);
        // The projection shows the winning slot at Inventory's own index and
        // withholds the displaced duplicate.
        expect(sheet_cells(latest_snapshot(panel).state?.pendingEdits, 1))
            .toEqual({ '1:0': { value: 'Draft', base: 'Widget' } });
        expect(latest_snapshot(panel).state?.pendingEdits?.[0]).toBeUndefined();

        const session = latest_snapshot(panel).capabilities.csvEditSessionId!;
        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-1',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        // The displaced duplicate names a live worksheet, so restoring can't
        // help it and it doesn't block Save. It stays durable.
        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        const after = await parse_xlsx(bytes);
        expect(after.data.sheets[1].rows[1][0]?.raw).toBe('Gadget');
        expect(after.data.sheets[0].rows[1][0]?.raw).toBe('Alice');
        expect(JSON.stringify(state.get_state(file_path).pendingEdits ?? null)).toContain('Mallory');
    });

    it('keeps a restored draft visible when the workbook is reordered', async () => {
        // Session and durable slots are *both* positional, and a reorder invalidates
        // each separately. Moving only the session leaves the projection reading the
        // wrong slot: it finds nothing and drops the leaf, so the draft disappears
        // from the grid while still sitting on disk — the user's unsaved work,
        // silently gone from view with no way to notice.
        const state = versioned_state_store({
            pendingEdits: [
                undefined,
                { sheetName: 'Inventory', cells: { '1:0': { value: 'Draft', base: 'Widget' } } },
            ],
        });
        const panel = await open_ready_xlsx(file_path, state);
        expect(sheet_cells(latest_snapshot(panel).state?.pendingEdits, 1))
            .toEqual({ '1:0': { value: 'Draft', base: 'Widget' } });

        bytes = swap_sheet_order(bytes);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        // Inventory is slot 0 now, and the draft moved with it.
        await wait_for_observable(() => {
            const entry = sheet_cells(
                latest_snapshot(panel).state?.pendingEdits,
                0,
            )?.['1:0'];
            return sheet_names(panel)[0] === 'Inventory'
                && (typeof entry === 'string' ? entry : entry?.value) === 'Draft';
        });
    });

    it('grants the requested sheet its relocated draft after a reorder', async () => {
        // The installed source already has the new workbook order, while the
        // durable read made by the request still carries slots written in the old
        // order. This is the real authority boundary: state is positional on disk
        // and can lag workbook bytes until a write reconciles it. Taking index 0
        // directly would therefore return no draft for Inventory.
        const state = versioned_state_store({});
        let expose_old_order_slots = false;
        const read = state.store.read.bind(state.store);
        state.store.read = async (target: string) => {
            const snapshot = await read(target);
            return expose_old_order_slots
                ? {
                    ...snapshot,
                    state: {
                        pendingEdits: [
                            undefined,
                            {
                                sheetName: 'Inventory',
                                cells: { '1:0': { value: 'Draft', base: 'Widget' } },
                            },
                        ],
                    },
                }
                : snapshot;
        };
        bytes = swap_sheet_order(bytes);
        const panel = await open_ready_xlsx(file_path, state);
        expect(sheet_names(panel)).toEqual(['Inventory', 'People']);

        expose_old_order_slots = true;
        await panel.__receive({
            type: 'requestEditSession',
            requestId: 'reordered-inventory',
            sheetIndex: 0,
        });

        expect(latest_edit_session(panel)).toMatchObject({
            granted: true,
            sheetIndex: 0,
            pendingEdits: {
                '1:0': { value: 'Draft', base: 'Widget' },
            },
        });
    });

    it('admits a pending-edit post by sheet name after a reorder', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({
            type: 'requestEditSession',
            requestId: 'inventory',
            sheetIndex: 1,
        });
        const session = latest_edit_session(panel)!.editSessionId!;

        bytes = swap_sheet_order(bytes);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => sheet_names(panel)[0] === 'Inventory');
        await panel.__receive({
            type: 'pendingEditsChanged',
            editSessionId: session,
            sequence: 1,
            // Inventory moved to index 0 while this full-map post was queued.
            sheetIndex: 1,
            sheetName: 'Inventory',
            edits: { '1:0': { value: 'Draft', base: 'Widget' } },
        });
        await controller_of(panel).drain();

        expect(state.get_state(file_path).pendingEdits?.[0]).toEqual({
            sheetName: 'Inventory',
            worksheetId: worksheet_identity_key('2', 'Inventory'),
            cells: { '1:0': { value: 'Draft', base: 'Widget' } },
        });
        expect(panel.__messages).toContainEqual({
            type: 'pendingEditsAcknowledged',
            editSessionId: session,
            sequence: 1,
        });
    });

    it('flushes the live editor before releasing a session whose edited sheets are gone', async () => {
        // The session's only durable work names a worksheet the reloaded workbook
        // no longer has. The replacement snapshot must reach the renderer before
        // release fences its final publication, or the newer live overlay is lost
        // and only this older committed draft survives.
        const state = versioned_state_store({
            pendingEdits: [
                undefined,
                {
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    cells: { '1:0': { value: 'Draft', base: 'Widget' } },
                },
            ],
        });
        const panel = await open_ready_xlsx(file_path, state);
        const session = latest_snapshot(panel).capabilities.csvEditSessionId!;

        bytes = drop_second_sheet(bytes);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        const flush_request = await worksheet_loss_flush_request(panel);
        await panel.__receive({
            type: 'pendingEditsChanged',
            editSessionId: session,
            sequence: 1,
            sheetIndex: 1,
            sheetName: 'Inventory',
            worksheetId: worksheet_identity_key('2', 'Inventory'),
            edits: { '1:0': { value: 'Half typed', base: 'Widget' } },
        });
        await panel.__receive({
            type: 'pendingEditsFlush',
            requestId: flush_request!.requestId,
            editSessionId: session,
            highestProducedSequence: 1,
        });
        await wait_for_observable(
            () => latest_snapshot(panel).capabilities.csvEditSessionId === undefined,
        );

        // The old session id no longer buys a save on the surviving worksheet.
        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-1',
                worksheets: [{
                    sheetIndex: 0,
                    sheetName: 'People',
                    worksheetId: worksheet_identity_key('1', 'People'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base: 'Alice' } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);
        expect(save_results(panel).at(-1)).toMatchObject({ success: false });
        expect((await parse_xlsx(bytes)).data.sheets[0].rows[1][0]?.raw).toBe('Alice');
        // The renderer's final live value survived the release in the parked slot.
        const parked = JSON.stringify(state.get_state(file_path).pendingEdits ?? null);
        expect(parked).toContain('Half typed');
        expect(parked).not.toContain('Draft');
    });

    it('flushes and releases a live-only session after its edited worksheet disappears', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({
            type: 'requestEditSession',
            requestId: 'edit-inventory',
            sheetIndex: 1,
            sheetName: 'Inventory',
            worksheetId: worksheet_identity_key('2', 'Inventory'),
        });
        const session = latest_edit_session(panel)!.editSessionId!;

        bytes = drop_second_sheet(bytes);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        const flush_request = await worksheet_loss_flush_request(panel);
        await panel.__receive({
            type: 'pendingEditsFlush',
            requestId: flush_request!.requestId,
            editSessionId: session,
            highestProducedSequence: 0,
        });

        await wait_for_observable(
            () => latest_snapshot(panel).capabilities.csvEditSessionId === undefined,
        );
    });

    it('releases when the current clean target disappears despite an older visited sheet', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({
            type: 'requestEditSession',
            requestId: 'edit-people',
            sheetIndex: 0,
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
        });
        const session = latest_edit_session(panel)!.editSessionId!;
        await panel.__receive({
            type: 'requestEditSession',
            requestId: 'edit-inventory',
            sheetIndex: 1,
            sheetName: 'Inventory',
            worksheetId: worksheet_identity_key('2', 'Inventory'),
        });

        bytes = drop_second_sheet(bytes);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        const flush_request = await worksheet_loss_flush_request(panel);
        await panel.__receive({
            type: 'pendingEditsFlush',
            requestId: flush_request.requestId,
            editSessionId: session,
            highestProducedSequence: 0,
        });

        await wait_for_observable(
            () => latest_snapshot(panel).capabilities.csvEditSessionId === undefined,
        );
    });

    it('keeps a worksheet-loss session retargeted before its flush completes', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({
            type: 'requestEditSession',
            requestId: 'edit-inventory',
            sheetIndex: 1,
            sheetName: 'Inventory',
            worksheetId: worksheet_identity_key('2', 'Inventory'),
        });
        const session = latest_edit_session(panel)!.editSessionId!;

        bytes = drop_second_sheet(bytes);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        const flush_request = await worksheet_loss_flush_request(panel);
        await panel.__receive({
            type: 'requestEditSession',
            requestId: 'retarget-people',
            sheetIndex: 0,
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
        });
        expect(latest_edit_session(panel)).toMatchObject({
            granted: true,
            editSessionId: session,
            sheetIndex: 0,
        });
        await panel.__receive({
            type: 'pendingEditsFlush',
            requestId: flush_request.requestId,
            editSessionId: session,
            highestProducedSequence: 0,
        });
        await controller_of(panel).drain();

        expect(latest_snapshot(panel).capabilities.csvEditSessionId).toBe(session);
    });

    it('keeps the session when a volatile target disappears but a durable target survives', async () => {
        const state = versioned_state_store({
            pendingEdits: [
                undefined,
                {
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    cells: { '1:0': { value: 'Draft', base: 'Widget' } },
                },
            ],
        });
        const panel = await open_ready_xlsx(file_path, state);
        const session = latest_snapshot(panel).capabilities.csvEditSessionId!;
        await panel.__receive({
            type: 'requestEditSession',
            requestId: 'observe-people',
            sheetIndex: 0,
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
        });

        bytes = drop_first_sheet(bytes);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => sheet_names(panel)[0] === 'Inventory');
        await controller_of(panel).drain();

        expect(latest_snapshot(panel).capabilities.csvEditSessionId).toBe(session);
        expect(panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'requestPendingEditsFlush'
            && String((message as { requestId?: unknown }).requestId)
                .startsWith('worksheet-loss:')
        ))).toBe(false);
        expect(sheet_cells(latest_snapshot(panel).state?.pendingEdits, 0))
            .toEqual({ '1:0': { value: 'Draft', base: 'Widget' } });
    });

    it('preserves deleted-sheet failed-save cleanup when a surviving sheet posts', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({
            type: 'requestEditSession',
            requestId: 'edit-inventory',
            sheetIndex: 1,
            sheetName: 'Inventory',
            worksheetId: worksheet_identity_key('2', 'Inventory'),
        });
        const session = latest_edit_session(panel)!.editSessionId!;
        await panel.__receive({
            type: 'pendingEditsChanged',
            editSessionId: session,
            sequence: 1,
            sheetIndex: 0,
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
            edits: { '1:0': { value: 'Bob', base: 'Alice' } },
        });
        await controller_of(panel).drain();

        vscode_mock.__setWriteFileImplementation(async () => {
            throw new Error('disk is full');
        });
        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-inventory',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);
        expect(save_results(panel).at(-1)).toMatchObject({ success: false });

        bytes = drop_second_sheet(bytes);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => sheet_names(panel).length === 1);
        expect(latest_snapshot(panel).capabilities.csvEditSessionId).toBe(session);

        await panel.__receive({
            type: 'pendingEditsChanged',
            editSessionId: session,
            sequence: 2,
            sheetIndex: 0,
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
            edits: { '1:0': { value: 'Bobby', base: 'Alice' } },
        });
        await controller_of(panel).drain();
        await panel.__receive({ type: 'releaseEditSession', editSessionId: session });
        await controller_of(panel).drain();

        const pending = JSON.stringify(state.get_state(file_path).pendingEdits ?? null);
        expect(pending).toContain('Bobby');
        expect(pending).not.toContain('Gadget');
    });

    it('clears a failed name-only save\u2019s ID-tagged edits after its worksheet moves', async () => {
        // The save accepts its edits into Inventory's slot and then fails at the
        // write, leaving a tombstone whose cleanup runs when the session is
        // released. A reorder in between moves the slot: durable state is
        // reconciled by name on every write, so reading the captured *position*
        // found nothing, cleared the tombstone anyway, and the edits the failed
        // save made durable survived into the next session as a phantom draft.
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;

        vscode_mock.__setWriteFileImplementation(async () => {
            throw new Error('disk is full');
        });
        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-1',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);
        const started = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'saveOperationStarted'
        )) as { lifecycle: { operation: import('../types').CsvSaveOperation } };
        const failed = save_results(panel).at(-1)!;
        expect(started.lifecycle.operation.worksheets[0].worksheetId).toBeUndefined();
        expect(failed).toMatchObject({ success: false });
        expect(failed.lifecycle.operation.worksheets[0].worksheetId).toBeUndefined();
        expect(state.get_state(file_path).pendingEdits?.[1]).toEqual({
            sheetName: 'Inventory',
            worksheetId: worksheet_identity_key('2', 'Inventory'),
            cells: { '1:0': { value: 'Gadget', base: 'Widget' } },
        });

        bytes = swap_sheet_order(bytes);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => sheet_names(panel)[0] === 'Inventory');

        await panel.__receive({
            type: 'releaseEditSession',
            editSessionId: latest_snapshot(panel).capabilities.csvEditSessionId!,
        });
        await wait_for_observable(
            () => latest_snapshot(panel).capabilities.csvEditSessionId === undefined,
        );
        // Asserted against the whole leaf, not a fixed slot: the durable array is
        // only reconciled when something writes it, so "gone" has to mean gone from
        // every slot rather than absent from the one Inventory now occupies.
        await wait_for_observable(() => !JSON.stringify(
            state.get_state(file_path).pendingEdits ?? null,
        ).includes('Gadget'));
    });

    it('clears a successful name-only save from its ID-tagged durable slot', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'name-only-success',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);
        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        await controller_of(panel).drain();

        expect(JSON.stringify(state.get_state(file_path).pendingEdits ?? null))
            .not.toContain('Gadget');
        expect((await parse_xlsx(bytes)).data.sheets[1].rows[1][0]?.raw).toBe('Gadget');
    });

    it('fails a save whose worksheet is reordered away mid-flight', async () => {
        // The reorder lands after the operation is installed, so it stops being
        // current — but nothing else is holding the lifecycle. Returning quietly
        // left it `active` forever: no later save could start and no edit post
        // could be admitted, with no way for the user to get out of it.
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;

        // Reorder while the save is between its first await and the write.
        let reordered = false;
        vscode_mock.__setStatImplementation(async () => {
            if (!reordered) {
                reordered = true;
                bytes = swap_sheet_order(bytes);
                await vscode_mock.__getActiveWatchers()[0].__fireChange();
            }
            return { size: bytes.byteLength, mtime: 1 };
        });

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-1',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);
        expect(save_results(panel).at(-1)).toMatchObject({ success: false });

        // The lifecycle came back: a later save is admitted rather than blocked.
        const before = save_results(panel).length;
        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: latest_snapshot(panel).capabilities.csvEditSessionId ?? session,
                saveRequestId: 'save-2',
                worksheets: [{
                    sheetIndex: 0,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > before);
    });

    it('clears every live slot after a reorder when a discard is retried', async () => {
        // The discard's durable clear fails, leaving the cleanup `uncertain`; the
        // retry runs whenever editing is next requested, which may be long after
        // an external reorder. The session covers the whole workbook, so the
        // discard the user confirmed covers every sheet it was showing — and
        // the retry must find those slots by name after the reorder, not clear
        // by stale positions.
        const state = versioned_state_store({
            pendingEdits: [
                { sheetName: 'People', cells: { '1:0': { value: 'Draft', base: 'Alice' } } },
                { sheetName: 'Inventory', cells: { '1:0': { value: 'Gadget', base: 'Widget' } } },
            ],
        });
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;

        // Fail the clear once, which is what strands the cleanup as `uncertain`.
        const inner = state.store.compare_and_set.bind(state.store);
        let failed_once = false;
        state.store.compare_and_set = async (...args) => {
            if (!failed_once && !JSON.stringify(args[2]).includes('Gadget')) {
                failed_once = true;
                throw new Error('state store is unavailable');
            }
            return inner(...args);
        };
        await panel.__receive({ type: 'discardEditSession', editSessionId: session });
        expect(failed_once).toBe(true);
        expect(JSON.stringify(state.get_state(file_path).pendingEdits)).toContain('Gadget');

        bytes = swap_sheet_order(bytes);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => sheet_names(panel)[0] === 'Inventory');

        // Requesting a session drives the recovery retry.
        await panel.__receive({ type: 'requestEditSession', requestId: 'y', sheetIndex: 0 });
        await wait_for_observable(() => !JSON.stringify(
            state.get_state(file_path).pendingEdits ?? null,
        ).includes('Gadget'));
        expect(JSON.stringify(state.get_state(file_path).pendingEdits ?? null))
            .not.toContain('Draft');
    });

    it('clears a disposed panel’s failed save by name, not by its old index', async () => {
        // Disposal drops `source` before the failed save's cleanup runs, so there is
        // no workbook left to resolve the operation's sheet name against — but
        // another window still attached can reorder the workbook and write
        // name-reconciled slots that this cleanup then reads. Falling back to the
        // captured position cleared whatever draft had inherited that index and left
        // the failed save's own entries behind, tombstone retired either way.
        const failed = { '1:0': { value: 'Gadget', base: 'Widget' } };
        const other = { '2:0': { value: 'Bob', base: 'Alice' } };
        const state = versioned_state_store({
            pendingEdits: [{ sheetName: 'People', cells: other }],
        });
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({
            type: 'releaseEditSession',
            editSessionId: latest_snapshot(panel).capabilities.csvEditSessionId!,
        });
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;

        vscode_mock.__setWriteFileImplementation(async () => {
            throw new Error('disk is full');
        });
        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-1',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: failed,
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);
        expect(save_results(panel).at(-1)).toMatchObject({ success: false });

        // Stand in for the other window: commit the reordered, reconciled slots
        // under the cleanup's first write, so it retries against the new order.
        const inner = state.store.compare_and_set.bind(state.store);
        let reordered = false;
        state.store.compare_and_set = async (...args) => {
            if (!reordered) {
                reordered = true;
                const current = await state.store.read(args[0]);
                await inner(args[0], current.revision, {
                    ...(current.state as object),
                    pendingEdits: [
                        { sheetName: 'Inventory', cells: failed },
                        { sheetName: 'People', cells: other },
                    ],
                } as never);
            }
            return inner(...args);
        };

        controller_of(panel).dispose();
        await wait_for_observable(() => reordered);
        await controller_of(panel).drain();

        // Inventory's entries are the failed save's own and must go; People's draft
        // belongs to nobody in this flow and must stay.
        expect(state.get_state(file_path).pendingEdits).toEqual([
            undefined,
            { sheetName: 'People', cells: other },
        ]);
    });

    it('clears a disposed save’s own slot when two carry the same name', async () => {
        // Two slots tagged alike is what an external rename onto a name another
        // slot already recorded leaves behind. Taking the first match cleared a
        // draft this operation never owned and left its own failed-save entries
        // standing; the captured position still carries the name, so prefer it.
        const failed = { '1:0': { value: 'Gadget', base: 'Widget' } };
        const other = { '2:0': { value: 'Bob', base: 'Alice' } };
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;

        vscode_mock.__setWriteFileImplementation(async () => {
            throw new Error('disk is full');
        });
        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-1',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: failed,
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        const inner = state.store.compare_and_set.bind(state.store);
        let injected = false;
        state.store.compare_and_set = async (...args) => {
            if (!injected) {
                injected = true;
                const current = await state.store.read(args[0]);
                await inner(args[0], current.revision, {
                    ...(current.state as object),
                    pendingEdits: [
                        { sheetName: 'Inventory', cells: other },
                        { sheetName: 'Inventory', cells: failed },
                    ],
                } as never);
            }
            return inner(...args);
        };

        controller_of(panel).dispose();
        await wait_for_observable(() => injected);
        await controller_of(panel).drain();

        // Trailing empty slots are trimmed, so the operation's own slot going is
        // the array getting shorter — the neighbour's draft is what must remain.
        expect(state.get_state(file_path).pendingEdits).toEqual([
            { sheetName: 'Inventory', cells: other },
        ]);
    });

    it('clears a disposed successful save by name, not by its old index', async () => {
        // The same hazard as the failed-save case, on the path that runs after every
        // ordinary save. Disposal drops `source` before the cleanup resolves its
        // sheet, and its fallback was the captured position — so a window still
        // attached that reordered the workbook meanwhile made the cleanup delete
        // whichever live draft had inherited that index, leaving the saved sheet's
        // own now-stale entries behind to reappear as phantom edits next session.
        const saved = { '1:0': { value: 'Gadget', base: 'Widget' } };
        const other = { '2:0': { value: 'Bob', base: 'Alice' } };
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;

        // Hold the write open so disposal lands before the cleanup resolves its
        // sheet — that is what leaves the cleanup with no source to ask.
        let release_write: (() => void) | undefined;
        let writing = false;
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            writing = true;
            await new Promise<void>((done) => { release_write = done; });
            bytes = new Uint8Array(content);
        });

        const save = panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-1',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: saved,
                }],
            },
        });
        await wait_for_observable(() => writing);

        // Stand in for the other window: commit the reordered, reconciled slots
        // under the cleanup's first write, so it retries against the new order.
        // Inventory — the saved sheet, captured at index 1 — is now at index 0.
        const inner = state.store.compare_and_set.bind(state.store);
        let reordered = false;
        state.store.compare_and_set = async (...args) => {
            if (!reordered) {
                reordered = true;
                const current = await state.store.read(args[0]);
                await inner(args[0], current.revision, {
                    ...(current.state as object),
                    pendingEdits: [
                        { sheetName: 'Inventory', cells: saved },
                        { sheetName: 'People', cells: other },
                    ],
                } as never);
            }
            return inner(...args);
        };

        controller_of(panel).dispose();
        release_write?.();
        await save;
        await wait_for_observable(() => reordered);
        await controller_of(panel).drain();

        // Inventory's entries are the save's own and must go; People's draft
        // belongs to nobody in this flow and must stay.
        expect(state.get_state(file_path).pendingEdits).toEqual([
            undefined,
            { sheetName: 'People', cells: other },
        ]);
    });

    it('follows its own entries when a duplicate tag inherited its captured index', async () => {
        // The captured position was preferred whenever the slot there carried the
        // right name — but with two slots tagged alike that slot can be an
        // unrelated draft that merely inherited the index, while the failed save's
        // own entries sit elsewhere. Cleanup then stripped nothing, retired the
        // tombstone anyway, and left its entries behind as a phantom draft that
        // reappeared next session. The operation's own entries say which slot is
        // really its own.
        const failed = { '1:0': { value: 'Gadget', base: 'Widget' } };
        const other = { '2:0': { value: 'Bob', base: 'Alice' } };
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;

        vscode_mock.__setWriteFileImplementation(async () => {
            throw new Error('disk is full');
        });
        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-1',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: failed,
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        // The save's own entries are at 0; an unrelated same-named draft holds the
        // captured index 1.
        const inner = state.store.compare_and_set.bind(state.store);
        let injected = false;
        state.store.compare_and_set = async (...args) => {
            if (!injected) {
                injected = true;
                const current = await state.store.read(args[0]);
                await inner(args[0], current.revision, {
                    ...(current.state as object),
                    pendingEdits: [
                        { sheetName: 'Inventory', cells: failed },
                        { sheetName: 'Inventory', cells: other },
                    ],
                } as never);
            }
            return inner(...args);
        };

        controller_of(panel).dispose();
        await wait_for_observable(() => injected);
        await controller_of(panel).drain();

        expect(state.get_state(file_path).pendingEdits).toEqual([
            undefined,
            { sheetName: 'Inventory', cells: other },
        ]);
    });

    it('does not hand a displaced slot’s draft to the sheet sitting at its index', async () => {
        // Reconciliation cannot place two same-named slots at one index, so an
        // Inventory-tagged draft can sit at index 0 while sheet 0 is People. The
        // grant path read the slot purely by position, so asking to edit People
        // came back holding Inventory's cells — keyed to rows that mean something
        // else there, and one save away from writing them into the wrong sheet.
        const state = versioned_state_store({
            pendingEdits: [
                { sheetName: 'Inventory', cells: { '1:0': { value: 'Mallory', base: 'Widget' } } },
                { sheetName: 'Inventory', cells: { '1:0': { value: 'Draft', base: 'Widget' } } },
            ],
        });
        const panel = await open_ready_xlsx(file_path, state);
        // Rehydration adopts Inventory at its own index; release it so People can
        // be requested.
        await panel.__receive({
            type: 'releaseEditSession',
            editSessionId: latest_snapshot(panel).capabilities.csvEditSessionId!,
        });
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });

        const granted = latest_edit_session(panel)!;
        expect(granted.granted).toBe(true);
        expect(granted.sheetIndex).toBe(0);
        expect((granted as { pendingEdits?: unknown }).pendingEdits).toBeUndefined();
    });

    it('clears its entries from every same-named slot holding them', async () => {
        // Two slots tagged alike can both hold entries matching the operation's —
        // the user legitimately retyped the same value on the other worksheet's
        // draft — and nothing distinguishes them. Picking one deleted an unrelated
        // draft and left the failed save's own entries behind as a phantom. The
        // strip matches key *and* value, so removing them wherever they appear
        // under this name is exactly as targeted.
        const failed = {
            '1:0': { value: 'Gadget', base: 'Widget' },
            '2:0': { value: 'Shared', base: 'Gadget' },
        };
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;

        vscode_mock.__setWriteFileImplementation(async () => {
            throw new Error('disk is full');
        });
        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-1',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget', '2:0': 'Shared' },
                    dirtyEdits: failed,
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        // Slot 0 keeps the operation's partially-cleaned remainder; slot 1 holds an
        // unrelated draft that happens to share one exact entry.
        const inner = state.store.compare_and_set.bind(state.store);
        let injected = false;
        state.store.compare_and_set = async (...args) => {
            if (!injected) {
                injected = true;
                const current = await state.store.read(args[0]);
                await inner(args[0], current.revision, {
                    ...(current.state as object),
                    pendingEdits: [
                        {
                            sheetName: 'Inventory',
                            cells: { '1:0': { value: 'Gadget', base: 'Widget' } },
                        },
                        {
                            sheetName: 'Inventory',
                            cells: {
                                '2:0': { value: 'Shared', base: 'Gadget' },
                                '0:1': { value: 'Mine', base: 'Price' },
                            },
                        },
                    ],
                } as never);
            }
            return inner(...args);
        };

        controller_of(panel).dispose();
        await wait_for_observable(() => injected);
        await controller_of(panel).drain();

        // Both of the operation's entries are gone; the unrelated one survives.
        expect(state.get_state(file_path).pendingEdits).toEqual([
            undefined,
            { sheetName: 'Inventory', cells: { '0:1': { value: 'Mine', base: 'Price' } } },
        ]);
    });

    it('clears every same-named slot while the panel is still open', async () => {
        // Same ambiguity as above, reached by releasing the session rather than
        // disposing the panel. With the workbook still adopted, cleanup resolved
        // the worksheet's *position* and cleaned only the slot sitting there — but
        // reconciliation seats just one of two same-named slots at that index, so
        // the operation's entries survived in the other as a phantom draft, and
        // the tombstone was retired regardless.
        const failed = { '1:0': { value: 'Gadget', base: 'Widget' } };
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;

        vscode_mock.__setWriteFileImplementation(async () => {
            throw new Error('disk is full');
        });
        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-1',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: failed,
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        // Both slots are tagged Inventory and both hold the failed entry; only one
        // can occupy Inventory's own index.
        const inner = state.store.compare_and_set.bind(state.store);
        let injected = false;
        state.store.compare_and_set = async (...args) => {
            if (!injected) {
                injected = true;
                const current = await state.store.read(args[0]);
                await inner(args[0], current.revision, {
                    ...(current.state as object),
                    pendingEdits: [
                        { sheetName: 'Inventory', cells: { ...failed } },
                        { sheetName: 'Inventory', cells: { ...failed } },
                    ],
                } as never);
            }
            return inner(...args);
        };

        await panel.__receive({ type: 'releaseEditSession', editSessionId: session });
        await wait_for_observable(() => injected);
        await controller_of(panel).drain();

        // The cleanup commit lands after the release settles, so poll for the
        // durable state rather than assuming a fixed number of turns.
        const remaining = () => (state.get_state(file_path).pendingEdits ?? [])
            .filter((slot: unknown) => slot !== undefined && slot !== null);
        await wait_for_observable(() => remaining().length === 0);
        expect(JSON.stringify(remaining())).toBe('[]');
    });


    it('rejects pending-edit posts without complete sheet identity for XLSX', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const identities = [
            {},
            { sheetIndex: 0 },
            { sheetName: 'People' },
        ];

        for (let index = 0; index < identities.length; index += 1) {
            const sequence = index + 1;
            const value = `rejected-${sequence}`;
            await panel.__receive({
                type: 'pendingEditsChanged',
                editSessionId: session,
                sequence,
                edits: { '0:0': { value, base: 'Alice' } },
                ...identities[index],
            });
            await controller_of(panel).drain();

            expect(JSON.stringify(state.get_state(file_path).pendingEdits ?? null))
                .not.toContain(value);
            expect(panel.__messages).not.toContainEqual({
                type: 'pendingEditsAcknowledged',
                editSessionId: session,
                sequence,
            });
        }

        // Rejected higher sequences do not poison the watermark: the first valid
        // publication is still admitted and acknowledged at sequence one.
        await panel.__receive({
            type: 'pendingEditsChanged',
            editSessionId: session,
            sequence: 1,
            sheetIndex: 0,
            sheetName: 'People',
            edits: { '0:0': { value: 'accepted', base: 'Alice' } },
        });
        await controller_of(panel).drain();
        expect(state.get_state(file_path).pendingEdits?.[0]).toMatchObject({
            sheetName: 'People',
            cells: { '0:0': { value: 'accepted', base: 'Alice' } },
        });
        expect(panel.__messages).toContainEqual({
            type: 'pendingEditsAcknowledged',
            editSessionId: session,
            sequence: 1,
        });
    });

    it('keeps a displaced duplicate-tag draft when the sheet at its index is written', async () => {
        // Reconciliation seats only one of two same-named slots at their sheet's
        // own index; the other sits wherever a free position happens to be. That
        // position can be another worksheet's, and writing that worksheet's own
        // edits overwrote the displaced draft — unsaved work deleted with no
        // message asking to discard it, and recoverable work at that: the loser
        // moves back to its own index as soon as the winner clears.
        const state = versioned_state_store({
            pendingEdits: [
                { sheetName: 'Inventory', cells: { '1:0': { value: 'Mallory', base: 'Widget' } } },
                { sheetName: 'Inventory', cells: { '1:0': { value: 'Draft', base: 'Widget' } } },
            ],
        });
        const panel = await open_ready_xlsx(file_path, state);
        // Rehydration adopts Inventory at its own index; release it so People can
        // be requested.
        await panel.__receive({
            type: 'releaseEditSession',
            editSessionId: latest_snapshot(panel).capabilities.csvEditSessionId!,
        });
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;

        await panel.__receive({
            type: 'pendingEditsChanged',
            editSessionId: session,
            sequence: 1,
            sheetIndex: 0,
            sheetName: 'People',
            edits: { '0:0': { value: 'Bob', base: 'Alice' } },
        });
        await controller_of(panel).drain();
        const durable = () => JSON.stringify(state.get_state(file_path).pendingEdits ?? []);
        await wait_for_observable(() => durable().includes('Bob'));

        // People's own draft is stored, and neither Inventory draft was lost.
        expect(durable()).toContain('Mallory');
        expect(durable()).toContain('Draft');
    });

    it('clears displaced drafts when the workbook session is discarded', async () => {
        // Discard is workbook-wide: the renderer clears live and parked stores, so
        // the host must also clear every durable slot or a removed/displaced draft
        // can reappear after the user explicitly discarded the session.
        const state = versioned_state_store({
            pendingEdits: [
                { sheetName: 'Inventory', cells: { '1:0': { value: 'Mallory', base: 'Widget' } } },
                { sheetName: 'Inventory', cells: { '1:0': { value: 'Draft', base: 'Widget' } } },
            ],
        });
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({
            type: 'releaseEditSession',
            editSessionId: latest_snapshot(panel).capabilities.csvEditSessionId!,
        });
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;

        await panel.__receive({ type: 'discardEditSession', editSessionId: session });
        await controller_of(panel).drain();

        expect(state.get_state(file_path).pendingEdits).toBeUndefined();
    });

    it('parks a durable draft when its worksheet is renamed externally, and restores it with the name', async () => {
        // Worksheet identity is the sheetId and the name together, because
        // openpyxl and pandas hand a sheetId to another sheet when they reorder.
        // A rename therefore parks the draft: kept durably, shown on no sheet,
        // and back on its worksheet when the name returns.
        const state = versioned_state_store({
            pendingEdits: [
                undefined,
                {
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    cells: { '1:0': { value: 'Draft', base: 'Widget' } },
                },
            ],
        });
        const panel = await open_ready_xlsx(file_path, state);
        expect(sheet_names(panel)).toContain('Inventory');
        const original = bytes;

        // Rename Inventory -> Stock in the workbook part, on disk, behind our back.
        bytes = rewrite_workbook_xml(bytes, (xml) =>
            xml.replace('name="Inventory"', 'name="Stock"'));

        await vscode_mock.__getWatchers()[0].__fireChange();
        await wait_for_observable(() => sheet_names(panel).includes('Stock'));
        await controller_of(panel).drain();

        const durable = JSON.stringify(state.get_state(file_path).pendingEdits ?? null);
        expect(durable, 'durable draft').toContain('Draft');
        expect(shown_cells(panel, 0)).toBeUndefined();
        expect(shown_cells(panel, 1)).toBeUndefined();

        bytes = original;
        await vscode_mock.__getWatchers()[0].__fireChange();
        await wait_for_observable(() => sheet_names(panel).includes('Inventory'));
        await controller_of(panel).drain();
        const inventory_index = sheet_names(panel).indexOf('Inventory');
        expect(sheet_cells(
            latest_snapshot(panel).state?.pendingEdits,
            inventory_index,
        )).toEqual({ '1:0': { value: 'Draft', base: 'Widget' } });
    });

    it('does not give a durable draft to the sheet that took its ID in a renumbering reorder', async () => {
        // openpyxl and pandas write sheetId by position. Moving Inventory to the
        // front hands it People's ID 1, so following the ID put People's draft
        // on Inventory, and a later save wrote it there.
        const state = versioned_state_store({
            pendingEdits: [{
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: { '1:0': { value: 'Draft', base: 'Alice' } },
            }],
        });
        bytes = rewrite_workbook_xml(bytes, (xml) => {
            const sheets = [...xml.matchAll(/<sheet\b[^>]*\/>/g)].map((m) => m[0]);
            expect(sheets).toHaveLength(2);
            const renumber = (tag: string, id: string) => tag.replace(/\bsheetId="\d+"/, `sheetId="${id}"`);
            return xml.replace(sheets[0] + sheets[1], renumber(sheets[1], '1') + renumber(sheets[0], '2'));
        });

        const panel = await open_ready_xlsx(file_path, state);
        expect(sheet_names(panel)).toEqual(['Inventory', 'People']);
        expect(shown_cells(panel, 0)).toBeUndefined();
        expect(shown_cells(panel, 1)).toBeUndefined();
        expect(JSON.stringify(state.get_state(file_path).pendingEdits ?? null))
            .toContain('Draft');
    });

    it('does not give a recreated same-name worksheet an old ID draft', async () => {
        const state = versioned_state_store({
            pendingEdits: [{
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: { '1:0': { value: 'Draft', base: 'Alice' } },
            }],
        });
        bytes = rewrite_workbook_xml(bytes, (xml) => {
            const rewritten = xml.replace(
                /(<sheet\b(?=[^>]*\bname="People")[^>]*\bsheetId=")1("[^>]*>)/,
                (_match, prefix: string, suffix: string) => `${prefix}99${suffix}`,
            );
            expect(rewritten).toMatch(
                /<sheet\b(?=[^>]*\bname="People")[^>]*\bsheetId="99"/,
            );
            return rewritten;
        });

        const panel = await open_ready_xlsx(file_path, state);
        expect(latest_snapshot(panel).capabilities.csvEditSessionId).toBeUndefined();
        expect(JSON.stringify(latest_snapshot(panel).state?.pendingEdits ?? null))
            .not.toContain('Draft');
        expect(JSON.stringify(state.get_state(file_path).pendingEdits ?? null))
            .toContain('Draft');
    });

    it('parks an outgoing old-ID flush after same-name replacement', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;

        bytes = rewrite_workbook_xml(bytes, (xml) => xml.replace(
            /(<sheet\b(?=[^>]*\bname="People")[^>]*\bsheetId=")1("[^>]*>)/,
            (_match, prefix: string, suffix: string) => `${prefix}99${suffix}`,
        ));

        await vscode_mock.__getWatchers()[0].__fireChange();
        await wait_for_observable(() => (
            latest_snapshot(panel).capabilities.csvEditSessionId === session
            && latest_snapshot(panel).meta.sheets[0]?.worksheetId === worksheet_identity_key('99', 'People')
        ));

        await panel.__receive({
            type: 'pendingEditsChanged',
            editSessionId: session,
            sequence: 1,
            sheetIndex: 0,
            sheetName: 'People',
            worksheetId: worksheet_identity_key('99', 'People'),
            edits: { '0:0': { value: 'current draft', base: 'Alice' } },
        });
        await panel.__receive({
            type: 'pendingEditsChanged',
            editSessionId: session,
            sequence: 2,
            sheetIndex: 0,
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
            edits: { '1:0': { value: 'half-typed old draft', base: 'Alice' } },
        });
        await controller_of(panel).drain();

        const pending = state.get_state(file_path).pendingEdits ?? [];
        expect(pending.find((slot) => slot?.worksheetId === worksheet_identity_key('99', 'People'))).toEqual({
            sheetName: 'People',
            worksheetId: worksheet_identity_key('99', 'People'),
            cells: { '0:0': { value: 'current draft', base: 'Alice' } },
        });
        expect(pending.find((slot) => slot?.worksheetId === worksheet_identity_key('1', 'People'))).toEqual({
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
            cells: { '1:0': { value: 'half-typed old draft', base: 'Alice' } },
        });
        expect(panel.__messages).toContainEqual({
            type: 'pendingEditsAcknowledged',
            editSessionId: session,
            sequence: 2,
        });
    });

    it('rehydrates a live draft sitting behind a parked one', async () => {
        // Declining the parked slot is right; stopping there was not. Only one
        // worksheet holds a session at a time, so this asks *which* — and a slot with
        // no worksheet is not an answer to that question, it is a slot to skip. The
        // first-occupied rule hid every later draft behind it, leaving a perfectly
        // live `Inventory` draft durable but invisible, recoverable only by renaming
        // a sheet the user may know nothing about.
        const state = versioned_state_store({
            pendingEdits: [
                { sheetName: 'Ghost', cells: { '1:0': { value: 'Parked', base: 'Widget' } } },
                { sheetName: 'Inventory', cells: { '1:0': { value: 'Real', base: 'Widget' } } },
            ],
        });
        const panel = await open_ready_xlsx(file_path, state);
        const snapshot = latest_snapshot(panel);
        expect(snapshot.capabilities.csvEditSessionId).toBeDefined();
        const projected = JSON.stringify(snapshot.state?.pendingEdits ?? null);
        expect(projected).toContain('Real');
        // And the parked draft is still not projected anywhere — it has no worksheet.
        expect(projected).not.toContain('Parked');
        expect(JSON.stringify(state.get_state(file_path).pendingEdits ?? null))
            .toContain('Parked');
    });

    it('does not project a parked foreign draft when the session moves onto its slot', async () => {
        // A parked slot has no worksheet, so it has no claim on an index either —
        // it is only sitting somewhere. Reconciliation placed it in the same pass as
        // slots whose names resolve, and array order decided: `Ghost` at 0 was
        // reached first, took index 0, and the `Inventory` slot that had a *right*
        // to that index found it occupied and fell aside. The session followed
        // `Inventory` to index 0 as it should and found `Ghost`'s cells there —
        // another worksheet's draft projected as the user's own, keyed to rows that
        // mean something else, with the real draft displaced and invisible.
        const state = versioned_state_store({
            pendingEdits: [
                { sheetName: 'Ghost', cells: { '1:0': { value: 'Parked', base: 'Widget' } } },
                { sheetName: 'Inventory', cells: { '1:0': { value: 'Real', base: 'Widget' } } },
            ],
        });
        const panel = await open_ready_xlsx(file_path, state);
        expect(JSON.stringify(latest_snapshot(panel).state?.pendingEdits ?? null))
            .toContain('Real');

        // Externally reorder, so `Inventory` lands exactly where `Ghost` is parked.
        bytes = swap_sheet_order(bytes);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => (
            sheet_names(panel)[0] === 'Inventory'
            && JSON.stringify(latest_snapshot(panel).state?.pendingEdits ?? null)
                .includes('Real')
        ));

        const projected = JSON.stringify(latest_snapshot(panel).state?.pendingEdits ?? null);
        expect(projected).not.toContain('Parked');
    });

    it('does not adopt a parked draft into the worksheet at its stale index', async () => {
        // A draft whose name the workbook no longer has is parked at its old index
        // rather than deleted, because a rename and a deletion look the same from
        // the tag alone. The index is therefore where the draft was *last* seen and
        // says nothing about what sits there now — but rehydration took it anyway,
        // opening a session on the unrelated worksheet at that position with the
        // parked cells projected into it. With matching bases the save then wrote
        // one worksheet's draft into another.
        const state = versioned_state_store({
            pendingEdits: [
                undefined,
                { sheetName: 'Ghost', cells: { '1:0': { value: 'Draft', base: 'Widget' } } },
            ],
        });
        const panel = await open_ready_xlsx(file_path, state);
        // Sheet 1 is `Inventory`, and `Ghost` is nobody — so no session, and none
        // of `Ghost`'s cells reach `Inventory`.
        expect(sheet_names(panel)).toEqual(['People', 'Inventory']);
        const snapshot = latest_snapshot(panel);
        expect(snapshot.capabilities.csvEditSessionId).toBeUndefined();
        expect(JSON.stringify(snapshot.state?.pendingEdits ?? null)).not.toContain('Draft');
        // Declined, not discarded: the draft survives for the rename that brings
        // its worksheet back.
        expect(JSON.stringify(state.get_state(file_path).pendingEdits ?? null))
            .toContain('Draft');
    });

    it('preserves the styles part byte-for-byte across a save', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const styles_before = read_part(bytes, 'xl/styles.xml');

        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-1',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);

        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        expect(read_part(bytes, 'xl/styles.xml')).toEqual(styles_before);
    });

    it('settles source-display lookups beyond the current worksheet extent', async () => {
        const panel = await open_ready_xlsx(file_path);
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestSourceDisplayRows',
            requestId: 'resolve-future-row',
            sheetIndex: 0,
            sourceRows: [1, 100],
            generation: snapshot.generation,
        });
        expect(panel.__messages).toContainEqual({
            type: 'sourceDisplayRows',
            requestId: 'resolve-future-row',
            sheetIndex: 0,
            sourceRows: [1, 100],
            displayRows: [0, null],
            generation: snapshot.generation,
            mappingGeneration: expect.any(Number),
        });
    });

    it('fingerprints only the style dependencies used by appended rows', async () => {
        const parsed = await parse_xlsx(bytes);
        const source_row_count = parsed.data.sheets[0].rows.length;
        const column_count = parsed.data.sheets[0].rows.reduce(
            (largest, row) => Math.max(largest, row.length),
            1,
        );
        const baseline = capture_xlsx_append_row_format(
            bytes,
            0,
            source_row_count,
            column_count,
        );
        const rewrite_styles = (transform: (xml: string) => string): Uint8Array => {
            const file = CFB.read(bytes, { type: 'buffer' });
            const entry = CFB.find(file, '/xl/styles.xml')!;
            const rewritten = Buffer.from(
                transform(Buffer.from(entry.content as Uint8Array).toString('utf8')),
                'utf8',
            );
            entry.content = rewritten;
            entry.size = rewritten.length;
            const written = CFB.write(file, {
                type: 'buffer',
                fileType: 'zip',
                compression: true,
            });
            return written instanceof Uint8Array
                ? written
                : new Uint8Array(written as ArrayBufferLike);
        };
        const unrelated = rewrite_styles((xml) => xml.replace(
            'defaultSlicerStyle="SlicerStyleLight1"',
            'defaultSlicerStyle="SlicerStyleDark1"',
        ));
        const referenced = rewrite_styles((xml) => xml.replace(
            '<color theme="1"/>',
            '<color theme="2"/>',
        ));

        expect(capture_xlsx_append_row_format(
            unrelated,
            0,
            source_row_count,
            column_count,
        ).styleFingerprint).toBe(baseline.styleFingerprint);
        expect(capture_xlsx_append_row_format(
            referenced,
            0,
            source_row_count,
            column_count,
        ).styleFingerprint).not.toBe(baseline.styleFingerprint);
    });

    it('does not read a parked append draft as the provisional rows of the sheet at its index', async () => {
        // The Gone draft is parked at index 0, which is People. Its band
        // starts at row 6, so Inventory's =People!A6 looked like a reference
        // to a moved pending row and was marked ambiguous.
        const state = versioned_state_store({
            pendingEdits: [
                {
                    sheetName: 'Gone',
                    worksheetId: worksheet_identity_key('9', 'Gone'),
                    cells: {},
                    formatTemplates: [{ id: 'plain', format: { kind: 'none' } }],
                    appendedRows: [{ id: 'gone-row', cells: {}, formatTemplateId: 'plain', createdOrder: 1 }],
                    tailRemovals: [],
                    appendBasis: {
                        sourceRowCount: 5,
                        provisionalStartRow: 5,
                        provisionalRowCount: 1,
                        columnCount: 4,
                        schemaFingerprint: 'sha256:gone',
                    },
                },
                {
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    cells: { '1:1': { value: '=People!A6', base: '' } },
                },
            ],
        });
        const panel = await open_ready_xlsx(file_path, state);
        const inventory = latest_snapshot(panel).state?.pendingEdits?.[1];
        expect(inventory?.cells).toEqual({ '1:1': { value: '=People!A6', base: '' } });
        expect(inventory?.conflicts ?? []).toEqual([]);
    });

    it('refuses a save of another worksheet while a parked draft waits, leaving the file alone', async () => {
        // The draft names a worksheet this workbook lacks (renamed, renumbered
        // or deleted elsewhere), so it is parked and shown on no sheet. After a
        // reopen the renderer has no store for it, so the host must refuse as
        // the renderer does for a store it parked.
        const state = versioned_state_store({
            pendingEdits: [{
                sheetName: 'Gone',
                worksheetId: worksheet_identity_key('9', 'Gone'),
                cells: { '1:0': { value: 'parked draft', base: 'Alice' } },
            }],
        });
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'x', sheetIndex: 1 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage');
        const before = bytes;
        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: session,
                saveRequestId: 'save-other',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 0);
        await controller_of(panel).drain();
        expect(save_results(panel).at(-1)).toMatchObject({ success: false });
        expect(warning).toHaveBeenCalledWith(
            "A worksheet containing unsaved edits was removed, renamed, or renumbered by another program, or its edits could not be carried over from an earlier version. Discard the workbook edit session to continue, or, if another program changed the workbook, restore the version that still has that worksheet.",
        );
        expect(bytes).toBe(before);
        expect(JSON.stringify(state.get_state(file_path).pendingEdits ?? null)).toContain('parked draft');

        // Discarding the workbook edit session drops the parked draft, and the
        // same save then goes through.
        await panel.__receive({ type: 'discardEditSession', editSessionId: session });
        await controller_of(panel).drain();
        expect(state.get_state(file_path).pendingEdits).toBeUndefined();
        await panel.__receive({ type: 'requestEditSession', requestId: 'y', sheetIndex: 1 });
        const next_session = latest_edit_session(panel)!.editSessionId!;
        await panel.__receive({
            type: 'saveCsv',
            operation: {
                editSessionId: next_session,
                saveRequestId: 'save-after-discard',
                worksheets: [{
                    sheetIndex: 1,
                    sheetName: 'Inventory',
                    worksheetId: worksheet_identity_key('2', 'Inventory'),
                    edits: { '1:0': 'Gadget' },
                    dirtyEdits: { '1:0': { value: 'Gadget', base: 'Widget' } },
                }],
            },
        });
        await wait_for_observable(() => save_results(panel).length > 1);
        expect(save_results(panel).at(-1)).toMatchObject({ success: true });
        expect((await parse_xlsx(bytes)).data.sheets[1].rows[1][0]?.raw).toBe('Gadget');
    });

    it('leaves a parked append draft alone when another worksheet takes its index', async () => {
        // A renumbering reorder parks People's draft at index 0, where
        // Inventory now sits. Reconciling the draft against Inventory's schema
        // rewrote the parked draft from a worksheet it doesn't belong to.
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append-before-renumber',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'append-before-renumber'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        expect(admission.granted, admission.reason).toBe(true);
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'append-before-renumber',
            editSessionId: session,
            accepted: true,
        });
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                formatTemplates: [admission.formatTemplate!],
                appendedRows: [{
                    id: admission.rowIds![0],
                    cells: { 3: { value: 'kept', valueEditOrder: 2 } },
                    formatTemplateId: admission.formatTemplate!.id,
                    createdOrder: 1,
                }],
                tailRemovals: [],
                appendBasis: admission.appendBasis!,
                conflicts: [],
            },
        });
        await controller_of(panel).drain();
        const people_slot = () => (state.get_state(file_path).pendingEdits ?? [])
            .find((slot) => slot?.sheetName === 'People');
        const before = JSON.stringify(people_slot());
        expect(before).toContain('kept');

        bytes = rewrite_workbook_xml(bytes, (xml) => {
            const sheets = [...xml.matchAll(/<sheet\b[^>]*\/>/g)].map((m) => m[0]);
            expect(sheets).toHaveLength(2);
            const renumber = (tag: string, id: string) => tag.replace(/\bsheetId="\d+"/, `sheetId="${id}"`);
            return xml.replace(sheets[0] + sheets[1], renumber(sheets[1], '1') + renumber(sheets[0], '2'));
        });
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => sheet_names(panel)[0] === 'Inventory');
        await controller_of(panel).drain();

        const projected = (latest_snapshot(panel).state?.pendingEdits ?? [])
            .find((slot) => slot?.sheetName === 'People');
        expect(projected?.conflicts ?? []).toEqual([]);
        expect(JSON.stringify(people_slot())).toBe(before);
    });

    it('does not bless a width shrink when a retained style dependency also changed', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append-before-width-and-style-change',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId
                === 'append-before-width-and-style-change'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        expect(admission.granted, admission.reason).toBe(true);
        expect(admission.appendBasis?.provisionalRowCount).toBe(1);
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'append-before-width-and-style-change',
            editSessionId: session,
            accepted: true,
        });
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                formatTemplates: [admission.formatTemplate!],
                appendedRows: [{
                    id: admission.rowIds![0],
                    cells: {},
                    formatTemplateId: admission.formatTemplate!.id,
                    createdOrder: 1,
                }],
                tailRemovals: [],
                appendBasis: admission.appendBasis!,
                conflicts: [],
            },
        });
        await controller_of(panel).drain();

        const file = CFB.read(bytes, { type: 'buffer' });
        const sheet = CFB.find(file, '/xl/worksheets/sheet1.xml')!;
        const sheet_before = Buffer.from(sheet.content as Uint8Array).toString('utf8');
        const sheet_after = sheet_before
            .replace('<dimension ref="A1:D3"/>', '<dimension ref="A1:C3"/>')
            .replace(/ spans="1:4"/g, ' spans="1:3"')
            .replace(/<c r="D[123]"[^>]*>[\s\S]*?<\/c>/g, '');
        expect(sheet_after).not.toBe(sheet_before);
        sheet.content = Buffer.from(sheet_after, 'utf8');
        sheet.size = sheet.content.length;
        const styles = CFB.find(file, '/xl/styles.xml')!;
        const styles_before = Buffer.from(styles.content as Uint8Array).toString('utf8');
        const styles_after = styles_before.replace(
            '<color theme="1"/>',
            '<color theme="2"/>',
        );
        expect(styles_after).not.toBe(styles_before);
        styles.content = Buffer.from(styles_after, 'utf8');
        styles.size = styles.content.length;
        const written = CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true });
        bytes = written instanceof Uint8Array
            ? written
            : new Uint8Array(written as ArrayBufferLike);

        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => source_refresh_snapshots(panel).length > 0);
        const reconciled = latest_snapshot(panel).state?.pendingEdits?.[0];
        expect(reconciled?.appendBasis?.columnCount).toBe(4);
        expect(reconciled?.conflicts).toContainEqual({
            reason: 'templateChanged',
            pendingRowIds: admission.rowIds,
            tailRemovalIds: [],
        });
    });

    it('rejects a delayed structural publication from before a source refresh', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const before_refresh = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append-before-delayed-publication',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: before_refresh.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId
                === 'append-before-delayed-publication'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        expect(admission.granted, admission.reason).toBe(true);
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'append-before-delayed-publication',
            editSessionId: session,
            accepted: true,
        });
        const delayed_changes = {
            sheetIndex: 0,
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
            cells: {},
            formatTemplates: [admission.formatTemplate!],
            appendedRows: [{
                id: admission.rowIds![0],
                cells: { 3: { value: 'stale-width', valueEditOrder: 1 } },
                formatTemplateId: admission.formatTemplate!.id,
                createdOrder: 1,
            }],
            tailRemovals: [],
            appendBasis: admission.appendBasis!,
            conflicts: [],
        };

        const file = CFB.read(bytes, { type: 'buffer' });
        const sheet = CFB.find(file, '/xl/worksheets/sheet1.xml')!;
        const before = Buffer.from(sheet.content as Uint8Array).toString('utf8');
        const after = before
            .replace('<dimension ref="A1:D3"/>', '<dimension ref="A1:C3"/>')
            .replace(/ spans="1:4"/g, ' spans="1:3"')
            .replace(/<c r="D[123]"[^>]*>[\s\S]*?<\/c>/g, '');
        sheet.content = Buffer.from(after, 'utf8');
        sheet.size = sheet.content.length;
        const written = CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true });
        bytes = written instanceof Uint8Array
            ? written
            : new Uint8Array(written as ArrayBufferLike);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => latest_snapshot(panel).meta.sheets[0].columnCount === 3);

        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: before_refresh.sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: delayed_changes,
        });
        await controller_of(panel).drain();
        expect(panel.__messages).not.toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: session,
            sequence: 1,
        });
        expect(state.get_state(file_path).pendingEdits).toBeUndefined();
    });

    it('fences a structural publication queued behind a blocked state write', async () => {
        const state = versioned_state_store({});
        const original_read = state.store.read.bind(state.store);
        let block_next_read = false;
        let blocked_read_entered = false;
        let release_read!: () => void;
        const blocked_read = new Promise<void>((resolve) => { release_read = resolve; });
        state.store.read = async (...args: Parameters<typeof original_read>) => {
            if (block_next_read) {
                block_next_read = false;
                blocked_read_entered = true;
                await blocked_read;
            }
            return original_read(...args);
        };
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;

        block_next_read = true;
        const blocking_write = panel.__receive({
            type: 'pendingEditsChanged',
            editSessionId: session,
            sequence: 1,
            sheetIndex: 0,
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
            edits: { '0:0': { value: 'queued first', base: 'Alice' } },
        });
        await wait_for_observable(() => blocked_read_entered);

        const before_refresh = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append-behind-blocked-write',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: before_refresh.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId
                === 'append-behind-blocked-write'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        expect(admission.granted, admission.reason).toBe(true);
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'append-behind-blocked-write',
            editSessionId: session,
            accepted: true,
        });
        const structural_write = panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: before_refresh.sourceGeneration,
            editSessionId: session,
            sequence: 2,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: { '0:0': { value: 'queued first', base: 'Alice' } },
                formatTemplates: [admission.formatTemplate!],
                appendedRows: [{
                    id: admission.rowIds![0],
                    cells: {},
                    formatTemplateId: admission.formatTemplate!.id,
                    createdOrder: 1,
                }],
                tailRemovals: [],
                appendBasis: admission.appendBasis!,
                conflicts: [],
            },
        });

        const file = CFB.read(bytes, { type: 'buffer' });
        const sheet = CFB.find(file, '/xl/worksheets/sheet1.xml')!;
        const before = Buffer.from(sheet.content as Uint8Array).toString('utf8');
        const after = before
            .replace('<dimension ref="A1:D3"/>', '<dimension ref="A1:C3"/>')
            .replace(/ spans="1:4"/g, ' spans="1:3"')
            .replace(/<c r="D[123]"[^>]*>[\s\S]*?<\/c>/g, '');
        sheet.content = Buffer.from(after, 'utf8');
        sheet.size = sheet.content.length;
        const written = CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true });
        bytes = written instanceof Uint8Array
            ? written
            : new Uint8Array(written as ArrayBufferLike);
        const refresh = vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => latest_snapshot(panel).meta.sheets[0].columnCount === 3);

        release_read();
        await Promise.all([blocking_write, structural_write, refresh]);
        await controller_of(panel).drain();
        expect(panel.__messages).not.toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: session,
            sequence: 2,
        });
        expect(state.get_state(file_path).pendingEdits?.[0]?.appendedRows ?? [])
            .toEqual([]);
    });

    it('does not let a repeated settlement overtake structural publication', async () => {
        const state = versioned_state_store({});
        const compare = state.store.compare_and_set.bind(state.store);
        let block_publication = false;
        let publication_entered = false;
        let release_publication!: () => void;
        const publication_gate = new Promise<void>((resolve) => {
            release_publication = resolve;
        });
        state.store.compare_and_set = async (...args) => {
            if (block_publication) {
                block_publication = false;
                publication_entered = true;
                await publication_gate;
            }
            return compare(...args);
        };
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'settled-once',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'settled-once'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'settled-once',
            editSessionId: session,
            accepted: true,
        });
        const row = {
            id: admission.rowIds![0],
            cells: {},
            formatTemplateId: admission.formatTemplate!.id,
            createdOrder: 1,
        };
        block_publication = true;
        const publication = panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: snapshot.sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                formatTemplates: [admission.formatTemplate!],
                appendedRows: [row],
                tailRemovals: [],
                appendBasis: admission.appendBasis!,
                conflicts: [],
            },
        });
        await wait_for_observable(() => publication_entered);
        const repeated_settlement = panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'settled-once',
            editSessionId: session,
            accepted: false,
        });

        release_publication();
        await Promise.all([publication, repeated_settlement]);
        await controller_of(panel).drain();
        expect(panel.__messages).toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: session,
            sequence: 1,
        });
        expect(state.get_state(file_path).pendingEdits?.[0]?.appendedRows).toEqual([row]);
    });

    it('keeps append authority until an admitted publication settles during release', async () => {
        const state = versioned_state_store({});
        const compare = state.store.compare_and_set.bind(state.store);
        let publication_entered = false;
        let release_publication!: () => void;
        const publication_gate = new Promise<void>((resolve) => {
            release_publication = resolve;
        });
        let block_publication = false;
        state.store.compare_and_set = async (...args) => {
            if (block_publication) {
                block_publication = false;
                publication_entered = true;
                await publication_gate;
            }
            return compare(...args);
        };
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'publish-while-releasing',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'publish-while-releasing'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'publish-while-releasing',
            editSessionId: session,
            accepted: true,
        });
        const row = {
            id: admission.rowIds![0],
            cells: {},
            formatTemplateId: admission.formatTemplate!.id,
            createdOrder: 1,
        };
        block_publication = true;
        const publication = panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: snapshot.sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                formatTemplates: [admission.formatTemplate!],
                appendedRows: [row],
                tailRemovals: [],
                appendBasis: admission.appendBasis!,
                conflicts: [],
            },
        });
        await wait_for_observable(() => publication_entered);
        const releasing = panel.__receive({
            type: 'releaseEditSession',
            editSessionId: session,
        });

        release_publication();
        await Promise.all([publication, releasing]);
        await controller_of(panel).drain();
        expect(panel.__messages).toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: session,
            sequence: 1,
        });
        expect(state.get_state(file_path).pendingEdits?.[0]?.appendedRows).toEqual([row]);

        await panel.__receive({ type: 'requestEditSession', requestId: 'restore', sheetIndex: 0 });
        const restored = latest_edit_session(panel) as ReturnType<typeof latest_edit_session> & {
            pendingChanges?: import('../types').WorksheetPendingChanges;
        };
        expect(restored.pendingChanges?.appendedRows).toEqual([row]);
    });

    it('revalidates append authority after an earlier publication drains before Save', async () => {
        const state = versioned_state_store({});
        const compare = state.store.compare_and_set.bind(state.store);
        let publication_entered = false;
        let release_publication!: () => void;
        const publication_gate = new Promise<void>((resolve) => {
            release_publication = resolve;
        });
        let block_publication = false;
        state.store.compare_and_set = async (...args) => {
            if (block_publication) {
                block_publication = false;
                publication_entered = true;
                await publication_gate;
            }
            return compare(...args);
        };
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'consumed-before-save',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'consumed-before-save'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'consumed-before-save',
            editSessionId: session,
            accepted: true,
        });
        const row = {
            id: admission.rowIds![0],
            cells: {},
            formatTemplateId: admission.formatTemplate!.id,
            createdOrder: 1,
        };
        block_publication = true;
        const publication = panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: snapshot.sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: { '0:0': { value: 'queued first', base: 'Alice' } },
                formatTemplates: [],
                appendedRows: [],
                tailRemovals: [],
                conflicts: [],
            },
        });
        await wait_for_observable(() => publication_entered);

        const bytes_before_save = bytes;
        const save_count = save_results(panel).length;
        const save = panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'save-consumed-admission', save_worksheet({
                edits: {},
                dirtyEdits: {},
                structuralChanges: {
                    formatTemplates: [admission.formatTemplate!],
                    appendedRows: [row],
                    tailRemovals: [],
                    appendBasis: admission.appendBasis!,
                    conflicts: [],
                },
            })),
        });
        release_publication();
        await Promise.all([publication, save]);
        await wait_for_observable(() => save_results(panel).length > save_count);

        expect(save_results(panel).at(-1)?.success).toBe(false);
        expect(bytes).toBe(bytes_before_save);
        expect(state.get_state(file_path).pendingEdits?.[0]?.appendedRows ?? []).toEqual([]);
        expect(state.get_state(file_path).pendingEdits?.[0]?.cells).toEqual({
            '0:0': { value: 'queued first', base: 'Alice' },
        });
    });

    it('refuses redo of an undone append after the worksheet width changes', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append-before-undo-and-shrink',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId
                === 'append-before-undo-and-shrink'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        expect(admission.granted, admission.reason).toBe(true);
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'append-before-undo-and-shrink',
            editSessionId: session,
            accepted: true,
        });
        await panel.__receive({
            type: 'retainedSavedAppendAuthoritiesChanged',
            authorities: [{
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                appendHistoryIds: [],
                pendingRowIds: admission.rowIds!,
            }],
        });
        const appended = {
            formatTemplates: [admission.formatTemplate!],
            appendedRows: [{
                id: admission.rowIds![0],
                cells: { 3: { value: 'removed-column value', valueEditOrder: 1 } },
                formatTemplateId: admission.formatTemplate!.id,
                createdOrder: 1,
            }],
            tailRemovals: [],
            appendBasis: admission.appendBasis!,
            conflicts: [],
        };
        const empty = {
            formatTemplates: [],
            appendedRows: [],
            tailRemovals: [],
            conflicts: [],
        };
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                ...appended,
            },
        });
        await controller_of(panel).drain();

        await panel.__receive({
            type: 'prepareHistoryReplay',
            request: {
                requestId: 'undo-append-prepare',
                replayId: 'undo-append-replay',
                cells: [],
                highlights: [],
                structures: [{
                    ordinal: 0,
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    expected: appended,
                    desired: empty,
                }],
                focus: {
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    sourceRowStart: 2,
                    sourceRowEnd: 2,
                    sourceColumnStart: 0,
                    sourceColumnEnd: 0,
                },
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepared'
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'undo-append-replay'
        )));
        const undo_prepared = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepared'
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'undo-append-replay'
        )) as Extract<import('../types').HostMessage, { type: 'historyReplayPrepared' }>;
        const compare = state.store.compare_and_set.bind(state.store);
        let replay_write_entered = false;
        let release_replay_write!: () => void;
        const replay_write_gate = new Promise<void>((resolve) => {
            release_replay_write = resolve;
        });
        let block_replay_write = true;
        state.store.compare_and_set = async (...args) => {
            if (block_replay_write) {
                block_replay_write = false;
                replay_write_entered = true;
                await replay_write_gate;
            }
            return compare(...args);
        };
        const undo_commit = panel.__receive({
            type: 'commitHistoryReplay',
            request: {
                requestId: undo_prepared.prepared.requestId,
                replayId: undo_prepared.prepared.replayId,
                leaseId: undo_prepared.prepared.leaseId,
                mutationId: 'undo-append-mutation',
                cells: [],
                highlights: [],
                structures: [{ ordinal: 0 }],
            },
        });
        await wait_for_observable(() => replay_write_entered);
        const late_publication = panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: snapshot.sourceGeneration,
            editSessionId: session,
            sequence: 2,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                ...appended,
            },
        });
        release_replay_write();
        await Promise.all([undo_commit, late_publication]);
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayCommitted'
            && (message as { committed?: { replayId?: unknown } }).committed?.replayId
                === 'undo-append-replay'
        )));
        expect(state.get_state(file_path).pendingEdits).toBeUndefined();
        expect(panel.__messages).not.toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: session,
            sequence: 2,
        });

        const file = CFB.read(bytes, { type: 'buffer' });
        const sheet = CFB.find(file, '/xl/worksheets/sheet1.xml')!;
        const sheet_before = Buffer.from(sheet.content as Uint8Array).toString('utf8');
        const sheet_after = sheet_before
            .replace('<dimension ref="A1:D3"/>', '<dimension ref="A1:C3"/>')
            .replace(/ spans="1:4"/g, ' spans="1:3"')
            .replace(/<c r="D[123]"[^>]*>[\s\S]*?<\/c>/g, '');
        expect(sheet_after).not.toBe(sheet_before);
        sheet.content = Buffer.from(sheet_after, 'utf8');
        sheet.size = sheet.content.length;
        const written = CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true });
        bytes = written instanceof Uint8Array
            ? written
            : new Uint8Array(written as ArrayBufferLike);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => latest_snapshot(panel).meta.sheets[0].columnCount === 3);

        await panel.__receive({
            type: 'prepareHistoryReplay',
            request: {
                requestId: 'redo-append-prepare',
                replayId: 'redo-append-replay',
                cells: [],
                highlights: [],
                structures: [{
                    ordinal: 0,
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    expected: empty,
                    desired: appended,
                }],
                focus: {
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    sourceRowStart: 2,
                    sourceRowEnd: 2,
                    sourceColumnStart: 0,
                    sourceColumnEnd: 0,
                },
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepareRefused'
            && (message as { refusal?: { replayId?: unknown } }).refusal?.replayId
                === 'redo-append-replay'
        )));
        const refusal = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepareRefused'
            && (message as { refusal?: { replayId?: unknown } }).refusal?.replayId
                === 'redo-append-replay'
        )) as Extract<import('../types').HostMessage, { type: 'historyReplayPrepareRefused' }>;
        expect(refusal.refusal.reason).toBe('conflict');
        expect(state.get_state(file_path).pendingEdits).toBeUndefined();
    });

    it('refuses redo when external growth captures a provisional formula coordinate', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append-formula-band',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 2,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'append-formula-band'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'append-formula-band',
            editSessionId: session,
            accepted: true,
        });
        await panel.__receive({
            type: 'retainedSavedAppendAuthoritiesChanged',
            authorities: [{
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                appendHistoryIds: [],
                pendingRowIds: admission.rowIds!,
            }],
        });
        const appended = {
            formatTemplates: [admission.formatTemplate!],
            appendedRows: [{
                id: admission.rowIds![0],
                cells: { 0: { value: 'pending target', valueEditOrder: 1 } },
                formatTemplateId: admission.formatTemplate!.id,
                createdOrder: 1,
            }, {
                id: admission.rowIds![1],
                cells: {
                    1: {
                        value: '=A4',
                        valueEditOrder: 2,
                        formulaReferenceBases: [{
                            targetSheetIndex: 0,
                            targetSheetName: 'People',
                            targetWorksheetId: worksheet_identity_key('1', 'People'),
                            provisionalStartRow: 3,
                            provisionalRowCount: 2,
                        }],
                    },
                },
                formatTemplateId: admission.formatTemplate!.id,
                createdOrder: 2,
            }],
            tailRemovals: [],
            appendBasis: admission.appendBasis!,
            conflicts: [],
        };
        const empty = {
            formatTemplates: [],
            appendedRows: [],
            tailRemovals: [],
            conflicts: [],
        };
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: snapshot.sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                ...appended,
            },
        });
        await controller_of(panel).drain();
        await panel.__receive({
            type: 'prepareHistoryReplay',
            request: {
                requestId: 'undo-formula-band',
                replayId: 'undo-formula-band',
                cells: [],
                highlights: [],
                structures: [{
                    ordinal: 0,
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    expected: appended,
                    desired: empty,
                }],
                focus: {
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    sourceRowStart: 3,
                    sourceRowEnd: 4,
                    sourceColumnStart: 0,
                    sourceColumnEnd: 1,
                },
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepared'
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'undo-formula-band'
        )));
        const prepared = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepared'
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'undo-formula-band'
        )) as Extract<import('../types').HostMessage, { type: 'historyReplayPrepared' }>;
        await panel.__receive({
            type: 'commitHistoryReplay',
            request: {
                requestId: prepared.prepared.requestId,
                replayId: prepared.prepared.replayId,
                leaseId: prepared.prepared.leaseId,
                mutationId: 'undo-formula-band',
                cells: [],
                highlights: [],
                structures: [{ ordinal: 0 }],
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayCommitted'
            && (message as { committed?: { replayId?: unknown } }).committed?.replayId
                === 'undo-formula-band'
        )));

        const grown = CFB.read(bytes, { type: 'buffer' });
        const sheet = CFB.find(grown, '/xl/worksheets/sheet1.xml')!;
        const before = Buffer.from(sheet.content as Uint8Array).toString('utf8');
        const after = before
            .replace('<dimension ref="A1:D3"/>', '<dimension ref="A1:D4"/>')
            .replace('</sheetData>', '<row r="4"><c r="A4" t="inlineStr"><is><t>external</t></is></c></row></sheetData>');
        sheet.content = Buffer.from(after, 'utf8');
        sheet.size = sheet.content.length;
        const written = CFB.write(grown, {
            type: 'buffer', fileType: 'zip', compression: true,
        });
        bytes = written instanceof Uint8Array
            ? written
            : new Uint8Array(written as ArrayBufferLike);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => latest_snapshot(panel).meta.sheets[0].sourceRowCount === 4);

        await panel.__receive({
            type: 'prepareHistoryReplay',
            request: {
                requestId: 'redo-formula-band',
                replayId: 'redo-formula-band',
                cells: [],
                highlights: [],
                structures: [{
                    ordinal: 0,
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    expected: empty,
                    desired: appended,
                }],
                focus: {
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    sourceRowStart: 3,
                    sourceRowEnd: 4,
                    sourceColumnStart: 0,
                    sourceColumnEnd: 1,
                },
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepareRefused'
            && (message as { refusal?: { replayId?: unknown } }).refusal?.replayId
                === 'redo-formula-band'
        )));
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'historyReplayPrepareRefused',
            refusal: expect.objectContaining({
                replayId: 'redo-formula-band',
                reason: 'conflict',
            }),
        }));
        expect(state.get_state(file_path).pendingEdits).toBeUndefined();
    });

    it('marks pending rows conflicted after a style-only external change', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append-before-style-only-change',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId
                === 'append-before-style-only-change'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'append-before-style-only-change',
            editSessionId: session,
            accepted: true,
        });
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                formatTemplates: [admission.formatTemplate!],
                appendedRows: [{
                    id: admission.rowIds![0],
                    cells: {},
                    formatTemplateId: admission.formatTemplate!.id,
                    createdOrder: 1,
                }],
                tailRemovals: [],
                appendBasis: admission.appendBasis!,
                conflicts: [],
            },
        });
        await controller_of(panel).drain();

        const file = CFB.read(bytes, { type: 'buffer' });
        const styles = CFB.find(file, '/xl/styles.xml')!;
        const before = Buffer.from(styles.content as Uint8Array).toString('utf8');
        const after = before.replace('<color theme="1"/>', '<color theme="2"/>');
        expect(after).not.toBe(before);
        styles.content = Buffer.from(after, 'utf8');
        styles.size = styles.content.length;
        const written = CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true });
        bytes = written instanceof Uint8Array
            ? written
            : new Uint8Array(written as ArrayBufferLike);

        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => source_refresh_snapshots(panel).length > 0);
        const reconciled = latest_snapshot(panel).state?.pendingEdits?.[0];
        expect(reconciled?.appendBasis).toEqual(admission.appendBasis);
        expect(reconciled?.conflicts).toContainEqual({
            reason: 'templateChanged',
            pendingRowIds: admission.rowIds,
            tailRemovalIds: [],
        });
    });

    it('keeps a many-row reconciliation conflict inside the reserved byte budget', async () => {
        const format = capture_xlsx_append_row_format(bytes, 0, 3, 4, 0);
        const template = { id: 'near-limit-template', format };
        const rows = Array.from({ length: 1_000 }, (_, index) => ({
            id: `near-limit-row-${index.toString().padStart(4, '0')}`,
            cells: {},
            formatTemplateId: template.id,
            createdOrder: index + 1,
        }));
        const basis = {
            sourceRowCount: 3,
            provisionalStartRow: 3,
            provisionalRowCount: rows.length,
            columnCount: 4,
            schemaFingerprint: `sha256:${createHash('sha256').update(JSON.stringify({
                columnCount: 4,
                columnNames: ['Name', 'Age', 'Active', 'Joined'],
            })).digest('hex')}`,
            styleFingerprint: format.styleFingerprint,
        };
        const base_slot = {
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
            cells: {},
            formatTemplates: [template],
            appendedRows: rows,
            tailRemovals: [],
            appendBasis: basis,
            conflicts: [],
        };
        const base_bytes = Buffer.byteLength(JSON.stringify({
            sheetIndex: 0,
            ...base_slot,
        }), 'utf8');
        const filler_size = MAX_PENDING_USER_CHANGES_ENCODED_BYTES - base_bytes - 256;
        expect(filler_size).toBeGreaterThan(0);
        rows[0] = {
            ...rows[0],
            cells: { 0: { value: 'x'.repeat(filler_size), valueEditOrder: 1 } },
        };
        const near_limit_slot = { ...base_slot, appendedRows: rows };
        expect(Buffer.byteLength(JSON.stringify(near_limit_slot), 'utf8'))
            .toBeLessThanOrEqual(MAX_PENDING_USER_CHANGES_ENCODED_BYTES);
        expect(Buffer.byteLength(JSON.stringify({
            ...near_limit_slot,
            conflicts: [{
                reason: 'templateChanged',
                pendingRowIds: rows.map((row) => row.id),
                tailRemovalIds: [],
            }],
        }), 'utf8')).toBeGreaterThan(MAX_PENDING_CHANGES_ENCODED_BYTES);

        const state = versioned_state_store({ pendingEdits: [near_limit_slot] });
        const panel = await open_ready_xlsx(file_path, state);
        const file = CFB.read(bytes, { type: 'buffer' });
        const styles = CFB.find(file, '/xl/styles.xml')!;
        const before = Buffer.from(styles.content as Uint8Array).toString('utf8');
        const after = before.replace('<color theme="1"/>', '<color theme="2"/>');
        expect(after).not.toBe(before);
        styles.content = Buffer.from(after, 'utf8');
        styles.size = styles.content.length;
        const written = CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true });
        bytes = written instanceof Uint8Array
            ? written
            : new Uint8Array(written as ArrayBufferLike);

        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => source_refresh_snapshots(panel).length > 0);
        const reconciled = latest_snapshot(panel).state?.pendingEdits?.[0];
        expect(reconciled?.conflicts).toEqual([{
            reason: 'templateChanged',
            pendingRowIds: rows.slice(0, 16).map((row) => row.id),
            tailRemovalIds: [],
        }]);
        expect(Buffer.byteLength(JSON.stringify(reconciled), 'utf8'))
            .toBeLessThanOrEqual(MAX_PENDING_CHANGES_ENCODED_BYTES);
    });

    it('uses the conflict reserve when width reconciliation crosses the user cap', async () => {
        const format = capture_xlsx_append_row_format(bytes, 0, 3, 4, 0);
        const template = { id: 'gap-template', format };
        const basis = {
            sourceRowCount: 3,
            provisionalStartRow: 3,
            provisionalRowCount: 1,
            columnCount: 4,
            schemaFingerprint: `sha256:${createHash('sha256').update(JSON.stringify({
                columnCount: 4,
                columnNames: ['Name', 'Age', 'Active', 'Joined'],
            })).digest('hex')}`,
            styleFingerprint: format.styleFingerprint,
        };
        const row = {
            id: 'gap-row',
            cells: { 0: { value: '', valueEditOrder: 1 } },
            formatTemplateId: template.id,
            createdOrder: 1,
        };
        const base_slot = {
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
            cells: {},
            formatTemplates: [template],
            appendedRows: [row],
            tailRemovals: [],
            appendBasis: basis,
            conflicts: [],
        };
        const base_bytes = Buffer.byteLength(JSON.stringify({
            sheetIndex: 0,
            ...base_slot,
        }), 'utf8');
        row.cells[0].value = 'x'.repeat(
            MAX_PENDING_USER_CHANGES_ENCODED_BYTES - base_bytes - 1,
        );
        const near_user_cap = { ...base_slot, appendedRows: [row] };
        expect(Buffer.byteLength(JSON.stringify({
            sheetIndex: 0,
            ...near_user_cap,
        }), 'utf8'))
            .toBeLessThanOrEqual(MAX_PENDING_USER_CHANGES_ENCODED_BYTES);

        const state = versioned_state_store({ pendingEdits: [near_user_cap] });
        const panel = await open_ready_xlsx(file_path, state);
        const grown = CFB.read(bytes, { type: 'buffer' });
        const sheet = CFB.find(grown, '/xl/worksheets/sheet1.xml')!;
        const before = Buffer.from(sheet.content as Uint8Array).toString('utf8');
        const after = before
            .replace('<dimension ref="A1:D3"/>', '<dimension ref="A1:E3"/>')
            .replace(/ spans="1:4"/g, ' spans="1:5"')
            .replace(
                '<c r="D3" s="1"><v>45078</v></c>',
                '<c r="D3" s="1"><v>45078</v></c><c r="E3"><v>1</v></c>',
            );
        sheet.content = Buffer.from(after, 'utf8');
        sheet.size = sheet.content.length;
        const written = CFB.write(grown, {
            type: 'buffer', fileType: 'zip', compression: true,
        });
        bytes = written instanceof Uint8Array
            ? written
            : new Uint8Array(written as ArrayBufferLike);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => source_refresh_snapshots(panel).length > 0);

        const reconciled = latest_snapshot(panel).state?.pendingEdits?.[0];
        expect(reconciled?.appendBasis).toEqual(basis);
        expect(reconciled?.conflicts).toEqual([{
            reason: 'templateChanged',
            pendingRowIds: ['gap-row'],
            tailRemovalIds: [],
        }]);
        expect(Buffer.byteLength(JSON.stringify(reconciled), 'utf8'))
            .toBeLessThanOrEqual(MAX_PENDING_CHANGES_ENCODED_BYTES);
        const roundtrip = {
            sheetIndex: 0,
            ...reconciled!,
            tailRemovals: reconciled!.tailRemovals ?? [],
        };
        expect(Buffer.byteLength(JSON.stringify(roundtrip), 'utf8'))
            .toBeGreaterThan(MAX_PENDING_USER_CHANGES_ENCODED_BYTES);
        expect(Buffer.byteLength(JSON.stringify(roundtrip), 'utf8'))
            .toBeLessThanOrEqual(MAX_PENDING_CHANGES_ENCODED_BYTES);
        expect(Buffer.byteLength(JSON.stringify({
            ...roundtrip,
            conflicts: [],
        }), 'utf8')).toBeLessThanOrEqual(MAX_PENDING_USER_CHANGES_ENCODED_BYTES);

        const session = await request_edit_session_when_available(panel, 'conflict-roundtrip');
        expect(own_wire_pending_changes(roundtrip)).toBeDefined();
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: roundtrip,
        });
        await controller_of(panel).drain();
        expect(panel.__messages).toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: session,
            sequence: 1,
        });
        const save_count = save_results(panel).length;
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(
                session,
                'save-host-conflict-in-reserve',
                save_worksheet({
                    edits: {},
                    dirtyEdits: {},
                    structuralChanges: {
                        formatTemplates: reconciled!.formatTemplates!,
                        appendedRows: reconciled!.appendedRows!,
                        tailRemovals: reconciled!.tailRemovals ?? [],
                        appendBasis: reconciled!.appendBasis!,
                        conflicts: reconciled!.conflicts!,
                    },
                }),
            ),
        });
        await wait_for_observable(() => save_results(panel).length > save_count);
        expect(save_results(panel).at(-1)).toMatchObject({
            success: false,
            rejection: {
                reason: 'structuralConflict',
                structuralReason: 'templateChanged',
            },
        });

        const bytes_before_stripped_save = bytes;
        const stripped_save_count = save_results(panel).length;
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(
                session,
                'save-with-stripped-host-conflict',
                save_worksheet({
                    edits: {},
                    dirtyEdits: {},
                    structuralChanges: {
                        formatTemplates: reconciled!.formatTemplates!,
                        appendedRows: reconciled!.appendedRows!,
                        tailRemovals: reconciled!.tailRemovals ?? [],
                        appendBasis: reconciled!.appendBasis!,
                        conflicts: [],
                    },
                }),
            ),
        });
        await wait_for_observable(() => save_results(panel).length > stripped_save_count);
        expect(save_results(panel).at(-1)?.success).toBe(false);
        expect(bytes).toBe(bytes_before_stripped_save);
        expect(state.get_state(file_path).pendingEdits?.[0]?.conflicts).toEqual(
            reconciled?.conflicts,
        );
    }, 15_000);

    it('drops style dependencies belonging only to a removed blank column', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append-before-shrink',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'append-before-shrink'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        expect(admission.formatTemplate?.format).toMatchObject({
            cellStyleIndexes: [null, null, null, 1],
        });
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'append-before-shrink',
            editSessionId: session,
            accepted: true,
        });
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                formatTemplates: [admission.formatTemplate!],
                appendedRows: [{
                    id: admission.rowIds![0],
                    cells: {},
                    formatTemplateId: admission.formatTemplate!.id,
                    createdOrder: 1,
                }],
                tailRemovals: [],
                appendBasis: admission.appendBasis!,
                conflicts: [],
            },
        });
        await controller_of(panel).drain();

        const file = CFB.read(bytes, { type: 'buffer' });
        const sheet = CFB.find(file, '/xl/worksheets/sheet1.xml')!;
        const sheet_before = Buffer.from(sheet.content as Uint8Array).toString('utf8');
        const sheet_after = sheet_before
            .replace('<dimension ref="A1:D3"/>', '<dimension ref="A1:C3"/>')
            .replace(/ spans="1:4"/g, ' spans="1:3"')
            .replace(/<c r="D[123]"[^>]*>[\s\S]*?<\/c>/g, '');
        expect(sheet_after).not.toBe(sheet_before);
        sheet.content = Buffer.from(sheet_after, 'utf8');
        sheet.size = sheet.content.length;
        const styles = CFB.find(file, '/xl/styles.xml')!;
        const styles_before = Buffer.from(styles.content as Uint8Array).toString('utf8');
        const styles_after = styles_before.replace(
            '<xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>',
            '<xf numFmtId="15" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>',
        );
        expect(styles_after).not.toBe(styles_before);
        styles.content = Buffer.from(styles_after, 'utf8');
        styles.size = styles.content.length;
        const written = CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true });
        bytes = written instanceof Uint8Array
            ? written
            : new Uint8Array(written as ArrayBufferLike);

        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => source_refresh_snapshots(panel).length > 0);
        const reconciled = latest_snapshot(panel).state?.pendingEdits?.[0];
        expect(reconciled?.appendBasis?.columnCount).toBe(3);
        expect(reconciled?.formatTemplates?.[0]?.format).toMatchObject({
            cellStyleIndexes: [null, null, null],
        });
        expect(reconciled?.appendBasis?.styleFingerprint).toBe(
            reconciled?.formatTemplates?.[0]?.format.kind === 'xlsx'
                ? reconciled.formatTemplates[0].format.styleFingerprint
                : undefined,
        );
        expect(reconciled?.conflicts ?? []).toEqual([]);
    });

    it('uses the row-style display recipe for columns added after admission', async () => {
        const styled = CFB.read(bytes, { type: 'buffer' });
        const styled_sheet = CFB.find(styled, '/xl/worksheets/sheet1.xml')!;
        const styled_before = Buffer.from(styled_sheet.content as Uint8Array).toString('utf8');
        const styled_after = styled_before.replace(
            '<row r="3" spans="1:4" x14ac:dyDescent="0.25">',
            '<row r="3" spans="1:4" x14ac:dyDescent="0.25" s="1" customFormat="1">',
        ).replace('<c r="A3"', '<c r="A3" s="0"');
        expect(styled_after).not.toBe(styled_before);
        styled_sheet.content = Buffer.from(styled_after, 'utf8');
        styled_sheet.size = styled_sheet.content.length;
        const styled_bytes = CFB.write(styled, {
            type: 'buffer', fileType: 'zip', compression: true,
        });
        bytes = styled_bytes instanceof Uint8Array
            ? styled_bytes
            : new Uint8Array(styled_bytes as ArrayBufferLike);

        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append-before-row-style-growth',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId
                === 'append-before-row-style-growth'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        expect(admission.formatTemplate?.format).toMatchObject({
            rowStyleIndex: 1,
            rowNumberFormat: { code: 'm/d/yy' },
            rowFontStyle: { bold: false, italic: false },
        });
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'append-before-row-style-growth',
            editSessionId: session,
            accepted: true,
        });
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                formatTemplates: [admission.formatTemplate!],
                appendedRows: [{
                    id: admission.rowIds![0],
                    cells: {},
                    formatTemplateId: admission.formatTemplate!.id,
                    createdOrder: 1,
                }],
                tailRemovals: [],
                appendBasis: admission.appendBasis!,
                conflicts: [],
            },
        });
        await controller_of(panel).drain();

        const grown = CFB.read(bytes, { type: 'buffer' });
        const grown_sheet = CFB.find(grown, '/xl/worksheets/sheet1.xml')!;
        const grown_before = Buffer.from(grown_sheet.content as Uint8Array).toString('utf8');
        const grown_after = grown_before
            .replace('<dimension ref="A1:D3"/>', '<dimension ref="A1:E3"/>')
            .replace(/ spans="1:4"/g, ' spans="1:5"')
            .replace(
                '<c r="D3" s="1"><v>45078</v></c>',
                '<c r="D3" s="1"><v>45078</v></c><c r="E3"><v>1</v></c>',
            );
        expect(grown_after).not.toBe(grown_before);
        grown_sheet.content = Buffer.from(grown_after, 'utf8');
        grown_sheet.size = grown_sheet.content.length;
        const grown_bytes = CFB.write(grown, {
            type: 'buffer', fileType: 'zip', compression: true,
        });
        bytes = grown_bytes instanceof Uint8Array
            ? grown_bytes
            : new Uint8Array(grown_bytes as ArrayBufferLike);

        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => source_refresh_snapshots(panel).length > 0);
        const reconciled = latest_snapshot(panel).state?.pendingEdits?.[0];
        expect(reconciled?.appendBasis?.columnCount).toBe(5);
        expect(reconciled?.formatTemplates?.[0]?.format).toMatchObject({
            cellStyleIndexes: [0, null, null, 1, null],
            cellNumberFormats: [
                null,
                { code: 'm/d/yy' },
                { code: 'm/d/yy' },
                { code: 'm/d/yy' },
                { code: 'm/d/yy' },
            ],
            cellFontStyles: [
                { bold: false, italic: false },
                { bold: false, italic: false },
                { bold: false, italic: false },
                { bold: false, italic: false },
                { bold: false, italic: false },
            ],
        });
        expect(reconciled?.conflicts ?? []).toEqual([]);
    });

    it('conflicts instead of expanding a row display recipe past the pending byte bound', async () => {
        // The longest number format Excel allows. Widening the sheet repeats it
        // into each new slot of the row recipe, which takes the draft (held
        // just under the bound by one long pending value) past the bound.
        const long_number_format = '0'.repeat(255);
        const width_growth_margin = 40_000;
        const styled = CFB.read(bytes, { type: 'buffer' });
        const styles = CFB.find(styled, '/xl/styles.xml')!;
        const styles_before = Buffer.from(styles.content as Uint8Array).toString('utf8');
        const styles_after = styles_before
            .replace(
                '<fonts count="1"',
                `<numFmts count="1"><numFmt numFmtId="164" formatCode="${long_number_format}"/></numFmts><fonts count="1"`,
            )
            .replace(
                '<xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>',
                '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>',
            );
        expect(styles_after).not.toBe(styles_before);
        styles.content = Buffer.from(styles_after, 'utf8');
        styles.size = styles.content.length;
        const styled_sheet = CFB.find(styled, '/xl/worksheets/sheet1.xml')!;
        const sheet_before = Buffer.from(styled_sheet.content as Uint8Array).toString('utf8');
        const sheet_after = sheet_before.replace(
            '<row r="3" spans="1:4" x14ac:dyDescent="0.25">',
            '<row r="3" spans="1:4" x14ac:dyDescent="0.25" s="1" customFormat="1">',
        ).replace('<c r="A3"', '<c r="A3" s="0"');
        expect(sheet_after).not.toBe(sheet_before);
        styled_sheet.content = Buffer.from(sheet_after, 'utf8');
        styled_sheet.size = styled_sheet.content.length;
        const styled_bytes = CFB.write(styled, {
            type: 'buffer', fileType: 'zip', compression: true,
        });
        bytes = styled_bytes instanceof Uint8Array
            ? styled_bytes
            : new Uint8Array(styled_bytes as ArrayBufferLike);

        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append-before-extreme-growth',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId
                === 'append-before-extreme-growth'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        expect(admission.granted, admission.reason).toBe(true);
        expect(admission.formatTemplate?.format).toMatchObject({
            rowNumberFormat: { code: long_number_format },
        });
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'append-before-extreme-growth',
            editSessionId: session,
            accepted: true,
        });
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                formatTemplates: [admission.formatTemplate!],
                appendedRows: [{
                    id: admission.rowIds![0],
                    cells: {
                        0: {
                            value: 'x'.repeat(
                                MAX_PENDING_USER_CHANGES_ENCODED_BYTES - width_growth_margin,
                            ),
                            valueEditOrder: 1,
                        },
                    },
                    formatTemplateId: admission.formatTemplate!.id,
                    createdOrder: 1,
                }],
                tailRemovals: [],
                appendBasis: admission.appendBasis!,
                conflicts: [],
            },
        });
        await controller_of(panel).drain();

        const grown = CFB.read(bytes, { type: 'buffer' });
        const grown_sheet = CFB.find(grown, '/xl/worksheets/sheet1.xml')!;
        const grown_before = Buffer.from(grown_sheet.content as Uint8Array).toString('utf8');
        const grown_after = grown_before
            .replace('<dimension ref="A1:D3"/>', '<dimension ref="A1:IV3"/>')
            .replace(/ spans="1:4"/g, ' spans="1:256"')
            .replace(
                '<c r="D3" s="1"><v>45078</v></c>',
                '<c r="D3" s="1"><v>45078</v></c><c r="IV3"><v>1</v></c>',
            );
        expect(grown_after).not.toBe(grown_before);
        grown_sheet.content = Buffer.from(grown_after, 'utf8');
        grown_sheet.size = grown_sheet.content.length;
        const grown_bytes = CFB.write(grown, {
            type: 'buffer', fileType: 'zip', compression: true,
        });
        bytes = grown_bytes instanceof Uint8Array
            ? grown_bytes
            : new Uint8Array(grown_bytes as ArrayBufferLike);
        expect((await parse_xlsx(bytes)).data.sheets[0].columnCount).toBe(256);
        vscode_mock.__setStatImplementation(async () => ({
            size: bytes.byteLength,
            mtime: 2,
        }));

        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await controller_of(panel).drain();
        await wait_for_observable(() => source_refresh_snapshots(panel).length > 0);
        const reconciled = latest_snapshot(panel).state?.pendingEdits?.[0];
        expect(reconciled?.appendBasis).toEqual(admission.appendBasis);
        expect(reconciled?.formatTemplates).toEqual([admission.formatTemplate]);
        expect(reconciled?.conflicts).toContainEqual({
            reason: 'templateChanged',
            pendingRowIds: admission.rowIds,
            tailRemovalIds: [],
        });
    });

    it('releases a refused maximum-size append reservation immediately', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        const request = async (requestId: string, count: number) => {
            await panel.__receive({
                type: 'requestAppendRows',
                requestId,
                editSessionId: session,
                worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                sourceGeneration: snapshot.sourceGeneration,
                count,
            });
            return panel.__messages.find((message) => (
                typeof message === 'object'
                && message !== null
                && (message as { type?: unknown }).type === 'appendRowsResult'
                && (message as { requestId?: unknown }).requestId === requestId
            )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        };

        const refused_locally = await request('maximum-reservation', 10_000);
        expect(refused_locally.granted, refused_locally.reason).toBe(true);
        expect(refused_locally.rowIds).toHaveLength(10_000);
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'maximum-reservation',
            editSessionId: session,
            accepted: false,
        });

        const current = await request('after-cancel', 1);
        expect(current.granted, current.reason).toBe(true);
        expect(current.rowIds).toHaveLength(1);
        expect(current.appendBasis?.provisionalRowCount).toBe(1);
        expect(current.appendBasis?.provisionalStartRow)
            .toBe(refused_locally.appendBasis?.provisionalStartRow);
        expect(current.formatTemplate?.id).not.toBe(refused_locally.formatTemplate?.id);
    });

    it('cancels an undelivered admission when the receiver reloads', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'first', sheetIndex: 0 });
        const first_session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'stale-admission',
            editSessionId: first_session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 1,
        });
        const stale = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'stale-admission'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        expect(stale.granted, stale.reason).toBe(true);

        const prior_snapshots = panel.__messages.filter((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'workbookSnapshot'
        )).length;
        await panel.__receive({ type: 'ready' });
        await wait_for_observable(() => panel.__messages.filter((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'workbookSnapshot'
        )).length > prior_snapshots);
        await panel.__receive({ type: 'requestEditSession', requestId: 'second', sheetIndex: 0 });
        const second_session = latest_edit_session(panel)!.editSessionId!;
        const reloaded = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'fresh-admission',
            editSessionId: second_session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: reloaded.sourceGeneration,
            count: 1,
        });
        const fresh = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'fresh-admission'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        expect(fresh.granted, fresh.reason).toBe(true);
        expect(fresh.appendBasis?.provisionalRowCount).toBe(1);
    });

    it('builds append receipts from canonical cells parsed from the saved XLSX', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append-canonical',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 2,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'append-canonical'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        expect(admission.granted, admission.reason).toBe(true);
        expect(admission.appendBasis?.provisionalRowCount).toBe(2);
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'append-canonical',
            editSessionId: session,
            accepted: true,
        });
        const rich = { runs: [{ text: 'Rich', style: { bold: true } }] };
        const formula_reference_bases = [{
            targetSheetIndex: 0,
            targetSheetName: 'People',
            targetWorksheetId: worksheet_identity_key('1', 'People'),
            provisionalStartRow: 3,
            provisionalRowCount: 2,
        }];
        const input_rows = [{
            id: admission.rowIds![0],
            cells: {
                0: { value: '1.0', valueEditOrder: 1 },
                1: { value: 'TRUE', valueEditOrder: 1 },
                2: { value: '=1+1', valueEditOrder: 1 },
                3: { value: '2024-01-01', valueEditOrder: 1 },
            },
            formatTemplateId: admission.formatTemplate!.id,
            createdOrder: 1,
        }, {
            id: admission.rowIds![1],
            cells: {
                0: { value: 'Rich', valueRuns: rich, valueEditOrder: 2 },
                1: {
                    value: 'site',
                    link: { kind: 'external' as const, target: 'HTTPS://Example.COM/a/../b' },
                    valueEditOrder: 2,
                },
                2: {
                    value: '=A4',
                    valueEditOrder: 2,
                    formulaReferenceBases: formula_reference_bases,
                },
            },
            formatTemplateId: admission.formatTemplate!.id,
            createdOrder: 2,
        }];
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'save-canonical-append', save_worksheet({
                edits: {},
                dirtyEdits: {},
                structuralChanges: {
                    formatTemplates: [admission.formatTemplate!],
                    appendedRows: input_rows,
                    tailRemovals: [],
                    appendBasis: admission.appendBasis!,
                    conflicts: [],
                },
            })),
        });
        await wait_for_observable(() => save_results(panel).some(
            (result) => result.lifecycle.operation.saveRequestId === 'save-canonical-append',
        ));

        const result = save_results(panel).find(
            (candidate) => candidate.lifecycle.operation.saveRequestId === 'save-canonical-append',
        )!;
        expect(result.success).toBe(true);
        expect(result.receipt?.appendedRows).toHaveLength(2);
        const parsed = await parse_xlsx(bytes);
        for (const assignment of result.receipt!.appendedRows) {
            const persisted = parsed.data.sheets[0].rows[assignment.sourceRow];
            expect(assignment.savedCells).toBeDefined();
            for (const [column_text, cell] of Object.entries(assignment.savedCells!)) {
                const persisted_cell = persisted[Number(column_text)]!;
                expect(cell.value).toBe(persisted_cell.formula ?? String(persisted_cell.raw ?? ''));
                expect(cell.valueRuns).toEqual(persisted_cell.richText);
                expect(cell.link).toEqual(persisted_cell.hyperlink);
            }
        }
        expect(result.receipt!.appendedRows[0].savedCells![0].value).not.toBe('1.0');
        expect(result.receipt!.appendedRows[1].savedCells![0].valueRuns).toEqual(rich);
        expect(result.receipt!.appendedRows[1].savedCells![1].link).toEqual({
            kind: 'external',
            target: 'https://example.com/b',
        });
        expect(result.receipt!.appendedRows[1].savedRow?.cells[2].formulaReferenceBases)
            .toEqual(formula_reference_bases);
    });

    it('recalculates workbook formula caches for a completely blank append', async () => {
        const file = CFB.read(bytes, { type: 'buffer' });
        const formula_sheet = CFB.find(file, '/xl/worksheets/sheet2.xml')!;
        const formula_xml = Buffer.from(formula_sheet.content as Uint8Array).toString('utf8')
            .replace('<c r="C2"><v>100</v></c>', '<c r="C2"><f>1+1</f><v>99</v></c>');
        expect(formula_xml).toContain('<c r="C2"><f>1+1</f><v>99</v></c>');
        formula_sheet.content = Buffer.from(formula_xml, 'utf8');
        formula_sheet.size = formula_sheet.content.length;
        const patched = CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true });
        bytes = patched instanceof Uint8Array
            ? patched
            : new Uint8Array(patched as ArrayBufferLike);

        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append-blank',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'append-blank'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        expect(admission.granted, admission.reason).toBe(true);
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'append-blank',
            editSessionId: session,
            accepted: true,
        });
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'save-blank-append', save_worksheet({
                edits: {},
                dirtyEdits: {},
                structuralChanges: {
                    formatTemplates: [admission.formatTemplate!],
                    appendedRows: [{
                        id: admission.rowIds![0],
                        cells: {},
                        formatTemplateId: admission.formatTemplate!.id,
                        createdOrder: 1,
                    }],
                    tailRemovals: [],
                    appendBasis: admission.appendBasis!,
                    conflicts: [],
                },
            })),
        });
        await wait_for_observable(() => save_results(panel).some(
            (result) => result.lifecycle.operation.saveRequestId === 'save-blank-append',
        ));

        expect(save_results(panel).find(
            (result) => result.lifecycle.operation.saveRequestId === 'save-blank-append',
        )?.success).toBe(true);
        const saved_formula_xml = read_part(bytes, 'xl/worksheets/sheet2.xml')!.toString('utf8');
        expect(saved_formula_xml).toContain('<c r="C2"><f>1+1</f></c>');
        expect(saved_formula_xml).not.toContain('<f>1+1</f><v>99</v>');
    });

    it('returns a structured rejection with every affected structural identity', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append-conflicted',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'append-conflicted'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'append-conflicted',
            editSessionId: session,
            accepted: true,
        });
        const untouched = bytes;
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'save-conflicted-append', save_worksheet({
                edits: {},
                dirtyEdits: {},
                structuralChanges: {
                    formatTemplates: [admission.formatTemplate!],
                    appendedRows: [{
                        id: admission.rowIds![0],
                        cells: {},
                        formatTemplateId: admission.formatTemplate!.id,
                        createdOrder: 1,
                    }],
                    tailRemovals: [],
                    appendBasis: admission.appendBasis!,
                    conflicts: [{
                        reason: 'rowLimitExceeded',
                        pendingRowIds: admission.rowIds!,
                        tailRemovalIds: [],
                    }],
                },
            })),
        });
        await wait_for_observable(() => save_results(panel).some(
            (result) => result.lifecycle.operation.saveRequestId === 'save-conflicted-append',
        ));

        expect(save_results(panel).find(
            (result) => result.lifecycle.operation.saveRequestId === 'save-conflicted-append',
        )).toMatchObject({
            success: false,
            rejection: {
                reason: 'structuralConflict',
                worksheetOperationIndex: 0,
                structuralReason: 'rowLimitExceeded',
                pendingRowIds: admission.rowIds,
                tailRemovalIds: [],
            },
        });
        expect(bytes).toBe(untouched);
    });

    it('round-trips complete admitted row basis through durable publication', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'append'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        expect(admission.granted, admission.reason).toBe(true);
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'append',
            editSessionId: session,
            accepted: true,
        });
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                formatTemplates: [admission.formatTemplate!],
                appendedRows: [{
                    id: admission.rowIds![0],
                    cells: {},
                    formatTemplateId: admission.formatTemplate!.id,
                    createdOrder: 1,
                }],
                tailRemovals: [],
                appendBasis: admission.appendBasis!,
                conflicts: [],
            },
        });
        await controller_of(panel).drain();

        expect(state.get_state(file_path).pendingEdits?.[0]).toMatchObject({
            appendBasis: admission.appendBasis,
            conflicts: [],
        });

        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 2,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                formatTemplates: [admission.formatTemplate!],
                appendedRows: [{
                    id: admission.rowIds![0],
                    cells: {},
                    formatTemplateId: admission.formatTemplate!.id,
                    createdOrder: 1,
                }],
                tailRemovals: [],
                appendBasis: {
                    ...admission.appendBasis!,
                    sourceRowCount: admission.appendBasis!.sourceRowCount + 1,
                },
                conflicts: [],
            },
        });
        await controller_of(panel).drain();
        expect(state.get_state(file_path).pendingEdits?.[0]?.appendBasis)
            .toEqual(admission.appendBasis);
        expect(panel.__messages).not.toContainEqual({
            type: 'pendingEditsAcknowledged',
            editSessionId: session,
            sequence: 2,
        });

        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 3,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                formatTemplates: [admission.formatTemplate!],
                appendedRows: [{
                    id: admission.rowIds![0],
                    cells: {},
                    formatTemplateId: admission.formatTemplate!.id,
                    createdOrder: 1,
                }],
                tailRemovals: [{
                    appendHistoryId: 'forged-history',
                    sourceRow: snapshot.meta.sheets[0].sourceRowCount - 1,
                    savedFingerprint: 'forged-fingerprint',
                    savedRow: { cells: {}, format: { kind: 'none' } },
                }],
                appendBasis: admission.appendBasis!,
                conflicts: [],
            },
        });
        await controller_of(panel).drain();
        expect(state.get_state(file_path).pendingEdits?.[0]?.tailRemovals).toEqual([]);
        expect(panel.__messages).not.toContainEqual({
            type: 'pendingEditsAcknowledged',
            editSessionId: session,
            sequence: 3,
        });

        await panel.__receive({ type: 'releaseEditSession', editSessionId: session });
        await panel.__receive({ type: 'requestEditSession', requestId: 'restore', sheetIndex: 0 });
        const restored = latest_edit_session(panel) as typeof admission & {
            pendingChanges?: import('../types').WorksheetPendingChanges;
        };
        expect(restored.pendingChanges).toMatchObject({
            appendBasis: admission.appendBasis,
            // Reconciliation proved the blank row's formula mapping unambiguous,
            // so the stale formula-only conflict is resolved on restoration.
            conflicts: [],
        });
    });

    it('binds every admitted row identity to the exact format template it was granted', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const request_append = async (requestId: string) => {
            const snapshot = latest_snapshot(panel);
            await panel.__receive({
                type: 'requestAppendRows',
                requestId,
                editSessionId: session,
                worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                sourceGeneration: snapshot.sourceGeneration,
                count: 1,
            });
            return panel.__messages.find((message) => (
                typeof message === 'object'
                && message !== null
                && (message as { type?: unknown }).type === 'appendRowsResult'
                && (message as { requestId?: unknown }).requestId === requestId
            )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        };
        const first = await request_append('first-format');
        expect(first.granted, first.reason).toBe(true);
        expect(first.appendBasis?.provisionalRowCount).toBe(1);
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'first-format',
            editSessionId: session,
            accepted: true,
        });

        const before_resize = latest_snapshot(panel);
        await panel.__receive({
            type: 'setRowHeights',
            sheetIndex: 0,
            rows: [{ start: 1, end: 1 }],
            height: 44,
            generation: before_resize.generation,
            sourceGeneration: before_resize.sourceGeneration,
        });
        await wait_for_observable(() => state.get_state(file_path).rowHeights?.[0]?.[2] === 44);
        const second = await request_append('second-format');
        expect(second.granted, second.reason).toBe(true);
        expect(second.appendBasis?.provisionalRowCount).toBe(2);
        expect(second.formatTemplate!.id).not.toBe(first.formatTemplate!.id);
        expect(second.formatTemplate?.format).toMatchObject({ viewerRowHeight: 44 });
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'second-format',
            editSessionId: session,
            accepted: true,
        });

        const rows = [{
            id: first.rowIds![0],
            cells: {},
            formatTemplateId: second.formatTemplate!.id,
            createdOrder: 1,
        }, {
            id: second.rowIds![0],
            cells: {},
            formatTemplateId: first.formatTemplate!.id,
            createdOrder: 2,
        }];
        const changes = {
            sheetIndex: 0,
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
            cells: {},
            formatTemplates: [first.formatTemplate!, second.formatTemplate!],
            appendedRows: rows,
            tailRemovals: [],
            appendBasis: second.appendBasis!,
            conflicts: [],
        };
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes,
        });
        await controller_of(panel).drain();
        expect(panel.__messages).not.toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: session,
            sequence: 1,
        });
        expect(state.get_state(file_path).pendingEdits).toBeUndefined();

        const valid_changes = {
            ...changes,
            appendedRows: [{
                ...rows[0],
                formatTemplateId: first.formatTemplate!.id,
            }, {
                ...rows[1],
                formatTemplateId: second.formatTemplate!.id,
            }],
        };
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: valid_changes,
        });
        await controller_of(panel).drain();
        expect(panel.__messages).toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: session,
            sequence: 1,
        });
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(
                session,
                'save-inherited-viewer-height',
                save_worksheet({
                    edits: {},
                    dirtyEdits: {},
                    structuralChanges: valid_changes,
                }),
            ),
        });
        await wait_for_observable(() => save_results(panel).some(
            (result) => result.lifecycle?.operation.saveRequestId
                === 'save-inherited-viewer-height',
        ));
        const result = save_results(panel).find(
            (candidate) => candidate.lifecycle?.operation.saveRequestId
                === 'save-inherited-viewer-height',
        );
        expect(result?.success).toBe(true);
        expect(result?.receipt?.appendedRows.find(
            (row) => row.pendingRowId === second.rowIds?.[0],
        )?.savedRow).toMatchObject({
            viewerRowHeight: 44,
            format: { viewerRowHeight: 44 },
        });
    });

    it('uses one canonical append ledger across equivalent worksheet target spellings', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'name-only-grant',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People' },
            sourceGeneration: snapshot.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'name-only-grant'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        expect(admission.granted, admission.reason).toBe(true);
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'name-only-grant',
            editSessionId: session,
            accepted: true,
        });

        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                formatTemplates: [admission.formatTemplate!],
                appendedRows: [{
                    id: admission.rowIds![0],
                    cells: {},
                    formatTemplateId: admission.formatTemplate!.id,
                    createdOrder: 1,
                }],
                tailRemovals: [],
                appendBasis: admission.appendBasis!,
                conflicts: [],
            },
        });
        await controller_of(panel).drain();

        expect(panel.__messages).toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: session,
            sequence: 1,
        });
    });

    it('rejects a live row-admission request identity reused on another worksheet', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const source_generation = latest_snapshot(panel).sourceGeneration;
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'same-request',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: source_generation,
            count: 1,
        });
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'same-request',
            editSessionId: session,
            worksheet: { sheetIndex: 1, sheetName: 'Inventory', worksheetId: worksheet_identity_key('2', 'Inventory') },
            sourceGeneration: source_generation,
            count: 1,
        });
        const results = panel.__messages.filter((message): message is Extract<
            import('../types').HostMessage,
            { type: 'appendRowsResult' }
        > => typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'same-request');
        expect(results).toHaveLength(2);
        expect(results[0].granted).toBe(true);
        expect(results[1]).toMatchObject({ granted: false });
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'same-request',
            editSessionId: session,
            accepted: false,
        });
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'fresh-inventory-request',
            editSessionId: session,
            worksheet: { sheetIndex: 1, sheetName: 'Inventory', worksheetId: worksheet_identity_key('2', 'Inventory') },
            sourceGeneration: source_generation,
            count: 1,
        });
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'appendRowsResult',
            requestId: 'fresh-inventory-request',
            granted: true,
        }));
    });

    it('rejects a partial publication of one accepted row-admission batch', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'two-row-batch',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 2,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'two-row-batch'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'two-row-batch',
            editSessionId: session,
            accepted: true,
        });
        const rows = admission.rowIds!.map((id, index) => ({
            id,
            cells: {},
            formatTemplateId: admission.formatTemplate!.id,
            createdOrder: index + 1,
        }));
        const changes = {
            sheetIndex: 0,
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
            cells: {},
            formatTemplates: [admission.formatTemplate!],
            appendedRows: rows,
            tailRemovals: [],
            appendBasis: admission.appendBasis!,
            conflicts: [],
        };
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: { ...changes, appendedRows: [rows[0]] },
        });
        await controller_of(panel).drain();
        expect(panel.__messages).not.toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: session,
            sequence: 1,
        });
        expect(state.get_state(file_path).pendingEdits).toBeUndefined();

        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes,
        });
        await controller_of(panel).drain();
        expect(panel.__messages).toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: session,
            sequence: 1,
        });
        expect(state.get_state(file_path).pendingEdits?.[0]?.appendedRows).toEqual(rows);
    });

    it('rejects partial Save and replay of one accepted row-admission gesture', async () => {
        const state = versioned_state_store({});
        const untouched = bytes;
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'two-row-direct-consumer',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 2,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'two-row-direct-consumer'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'two-row-direct-consumer',
            editSessionId: session,
            accepted: true,
        });
        const partial = {
            formatTemplates: [admission.formatTemplate!],
            appendedRows: [{
                id: admission.rowIds![0],
                cells: {},
                formatTemplateId: admission.formatTemplate!.id,
                createdOrder: 1,
            }],
            tailRemovals: [],
            appendBasis: admission.appendBasis!,
            conflicts: [],
        };

        const save_count = save_results(panel).length;
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'partial-direct-save', save_worksheet({
                edits: {},
                dirtyEdits: {},
                structuralChanges: partial,
            })),
        });
        await wait_for_observable(() => save_results(panel).length > save_count);
        expect(save_results(panel).at(-1)?.success).toBe(false);
        expect(bytes).toBe(untouched);

        await panel.__receive({
            type: 'prepareHistoryReplay',
            request: {
                requestId: 'partial-direct-replay-prepare',
                replayId: 'partial-direct-replay',
                cells: [],
                highlights: [],
                structures: [{
                    ordinal: 0,
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    expected: {
                        formatTemplates: [],
                        appendedRows: [],
                        tailRemovals: [],
                        conflicts: [],
                    },
                    desired: partial,
                }],
                focus: {
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    sourceRowStart: snapshot.meta.sheets[0].sourceRowCount - 1,
                    sourceRowEnd: snapshot.meta.sheets[0].sourceRowCount - 1,
                    sourceColumnStart: 0,
                    sourceColumnEnd: 0,
                },
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepareRefused'
            && (message as { refusal?: { replayId?: unknown } }).refusal?.replayId
                === 'partial-direct-replay'
        )));
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'historyReplayPrepareRefused',
            refusal: expect.objectContaining({
                replayId: 'partial-direct-replay',
                reason: 'conflict',
            }),
        }));
    });

    it('rejects a structural replay that forges a host-owned conflict', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const empty = {
            formatTemplates: [],
            appendedRows: [],
            tailRemovals: [],
            conflicts: [],
        };

        await panel.__receive({
            type: 'prepareHistoryReplay',
            request: {
                requestId: 'forged-conflict-prepare',
                replayId: 'forged-conflict-replay',
                cells: [],
                highlights: [],
                structures: [{
                    ordinal: 0,
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    expected: empty,
                    desired: {
                        ...empty,
                        conflicts: [{
                            reason: 'templateChanged',
                            pendingRowIds: [],
                            tailRemovalIds: [],
                        }],
                    },
                }],
                focus: {
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    sourceRowStart: 0,
                    sourceRowEnd: 0,
                    sourceColumnStart: 0,
                    sourceColumnEnd: 0,
                },
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepared'
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'forged-conflict-replay'
        )));
        const prepared = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepared'
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'forged-conflict-replay'
        )) as Extract<import('../types').HostMessage, { type: 'historyReplayPrepared' }>;
        await panel.__receive({
            type: 'commitHistoryReplay',
            request: {
                requestId: prepared.prepared.requestId,
                replayId: prepared.prepared.replayId,
                leaseId: prepared.prepared.leaseId,
                mutationId: 'forged-conflict-mutation',
                cells: [],
                highlights: [],
                structures: [{ ordinal: 0 }],
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayCommitRefused'
            && (message as { refusal?: { replayId?: unknown } }).refusal?.replayId
                === 'forged-conflict-replay'
        )));
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'historyReplayCommitRefused',
            refusal: expect.objectContaining({
                replayId: 'forged-conflict-replay',
                reason: 'conflict',
            }),
        }));
        expect(state.get_state(file_path).pendingEdits).toBeUndefined();
    });

    it('keeps the conflict reserve unavailable to replayed row content', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'near-cap-replay-admission',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'near-cap-replay-admission'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        expect(admission.granted, admission.reason).toBe(true);
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'near-cap-replay-admission',
            editSessionId: session,
            accepted: true,
        });

        const row = {
            id: admission.rowIds![0],
            cells: { 0: { value: '', valueEditOrder: 1 } },
            formatTemplateId: admission.formatTemplate!.id,
            createdOrder: 1,
        };
        const desired = {
            formatTemplates: [admission.formatTemplate!],
            appendedRows: [row],
            tailRemovals: [],
            appendBasis: admission.appendBasis!,
            conflicts: [],
        };
        const wire_target = {
            sheetIndex: 0,
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
            cells: {},
            ...desired,
        };
        const base_bytes = Buffer.byteLength(JSON.stringify(wire_target), 'utf8');
        row.cells[0].value = 'x'.repeat(
            MAX_PENDING_USER_CHANGES_ENCODED_BYTES - base_bytes + 1,
        );
        expect(Buffer.byteLength(JSON.stringify(wire_target), 'utf8'))
            .toBeGreaterThan(MAX_PENDING_USER_CHANGES_ENCODED_BYTES);
        expect(Buffer.byteLength(JSON.stringify(wire_target), 'utf8'))
            .toBeLessThanOrEqual(MAX_PENDING_CHANGES_ENCODED_BYTES);

        await panel.__receive({
            type: 'prepareHistoryReplay',
            request: {
                requestId: 'near-cap-replay-prepare',
                replayId: 'near-cap-replay',
                cells: [],
                highlights: [],
                structures: [{
                    ordinal: 0,
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    expected: {
                        formatTemplates: [],
                        appendedRows: [],
                        tailRemovals: [],
                        conflicts: [],
                    },
                    desired,
                }],
                focus: {
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    sourceRowStart: snapshot.meta.sheets[0].sourceRowCount,
                    sourceRowEnd: snapshot.meta.sheets[0].sourceRowCount,
                    sourceColumnStart: 0,
                    sourceColumnEnd: 0,
                },
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (
                (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                    === 'near-cap-replay'
                || (message as { refusal?: { replayId?: unknown } }).refusal?.replayId
                    === 'near-cap-replay'
            )
        )));
        const prepared = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepared'
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'near-cap-replay'
        )) as Extract<import('../types').HostMessage, { type: 'historyReplayPrepared' }> | undefined;
        expect(prepared, JSON.stringify(panel.__messages.filter((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { refusal?: { replayId?: unknown } }).refusal?.replayId
                === 'near-cap-replay'
        )))).toBeDefined();
        await panel.__receive({
            type: 'commitHistoryReplay',
            request: {
                requestId: prepared!.prepared.requestId,
                replayId: prepared!.prepared.replayId,
                leaseId: prepared!.prepared.leaseId,
                mutationId: 'near-cap-replay-mutation',
                cells: [],
                highlights: [],
                structures: [{ ordinal: 0 }],
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayCommitRefused'
            && (message as { refusal?: { replayId?: unknown } }).refusal?.replayId
                === 'near-cap-replay'
        )));
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'historyReplayCommitRefused',
            refusal: expect.objectContaining({
                replayId: 'near-cap-replay',
                reason: 'conflict',
            }),
        }));
        expect(state.get_state(file_path).pendingEdits).toBeUndefined();
    });

    it('rejects duplicate resolved replay coordinates before materializing source content', async () => {
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const target = { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') };
        await panel.__receive({
            type: 'prepareHistoryReplay',
            request: {
                requestId: 'duplicate-coordinate-prepare',
                replayId: 'duplicate-coordinate-replay',
                cells: [0, 1].map((ordinal) => ({
                    ordinal,
                    worksheet: target,
                    sourceRow: 1,
                    sourceColumn: 0,
                    overlay: { kind: 'absent' as const },
                })),
                highlights: [],
                focus: {
                    worksheet: target,
                    sourceRowStart: 1,
                    sourceRowEnd: 1,
                    sourceColumnStart: 0,
                    sourceColumnEnd: 0,
                },
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { refusal?: { replayId?: unknown } }).refusal?.replayId
                === 'duplicate-coordinate-replay'
        )));
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'historyReplayPrepareRefused',
            refusal: expect.objectContaining({
                replayId: 'duplicate-coordinate-replay',
                reason: 'malformed',
            }),
        }));
        expect(panel.__messages).not.toContainEqual(expect.objectContaining({
            type: 'historyReplayPrepared',
            prepared: expect.objectContaining({ replayId: 'duplicate-coordinate-replay' }),
        }));
    });

    it('bounds source-content amplification in the exact prepared response', async () => {
        const cell_count = 10_000;
        bytes = build_repeated_shared_string_xlsx(
            cell_count,
            'x'.repeat(32_767),
        );
        const panel = await open_ready_xlsx(file_path);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const snapshot = latest_snapshot(panel);
        const sheet = snapshot.meta.sheets[0];
        expect(sheet.sourceRowCount).toBe(cell_count);
        const target = {
            sheetIndex: 0,
            sheetName: sheet.name,
            ...(sheet.worksheetId === undefined ? {} : { worksheetId: sheet.worksheetId }),
        };
        await panel.__receive({
            type: 'prepareHistoryReplay',
            request: {
                requestId: 'prepared-amplification-prepare',
                replayId: 'prepared-amplification-replay',
                cells: Array.from({ length: cell_count }, (_, ordinal) => ({
                    ordinal,
                    worksheet: target,
                    sourceRow: ordinal,
                    sourceColumn: 0,
                    overlay: { kind: 'absent' as const },
                })),
                highlights: [],
                focus: {
                    worksheet: target,
                    sourceRowStart: 0,
                    sourceRowEnd: cell_count - 1,
                    sourceColumnStart: 0,
                    sourceColumnEnd: 0,
                },
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { refusal?: { replayId?: unknown } }).refusal?.replayId
                === 'prepared-amplification-replay'
        )));
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'historyReplayPrepareRefused',
            refusal: expect.objectContaining({
                replayId: 'prepared-amplification-replay',
                reason: 'unavailable',
            }),
        }));
        expect(panel.__messages).not.toContainEqual(expect.objectContaining({
            type: 'historyReplayPrepared',
            prepared: expect.objectContaining({ replayId: 'prepared-amplification-replay' }),
        }));
    }, 30_000);

    it('refuses an oversized combined replay terminal before changing durable state', async () => {
        const sheet_count = 34;
        bytes = build_many_sheet_xlsx(sheet_count);
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        expect(snapshot.meta.sheets).toHaveLength(sheet_count);

        const current_structures: PendingStructuralChanges[] = [];
        const targets: WorksheetTarget[] = [];
        for (let sheet_index = 0; sheet_index < sheet_count; sheet_index += 1) {
            const sheet = snapshot.meta.sheets[sheet_index];
            const target = {
                sheetIndex: sheet_index,
                sheetName: sheet.name,
                ...(sheet.worksheetId === undefined
                    ? {}
                    : { worksheetId: sheet.worksheetId }),
            };
            targets.push(target);
            const request_id = `terminal-bound-admission-${sheet_index}`;
            await panel.__receive({
                type: 'requestAppendRows',
                requestId: request_id,
                editSessionId: session,
                worksheet: target,
                sourceGeneration: snapshot.sourceGeneration,
                count: 1,
            });
            const admission = panel.__messages.find((message) => (
                typeof message === 'object'
                && message !== null
                && (message as { type?: unknown }).type === 'appendRowsResult'
                && (message as { requestId?: unknown }).requestId === request_id
            )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
            expect(admission.granted, admission.reason).toBe(true);
            await panel.__receive({
                type: 'settleRowAdmission',
                requestId: request_id,
                editSessionId: session,
                accepted: true,
            });
            const current = {
                formatTemplates: [admission.formatTemplate!],
                appendedRows: [{
                    id: admission.rowIds![0],
                    cells: { 0: { value: 'seed' } },
                    formatTemplateId: admission.formatTemplate!.id,
                    createdOrder: 1,
                }],
                tailRemovals: [],
                appendBasis: admission.appendBasis!,
                conflicts: [],
            };
            current_structures.push(current);
            await panel.__receive({
                type: 'pendingChangesChanged',
                sourceGeneration: snapshot.sourceGeneration,
                editSessionId: session,
                sequence: sheet_index + 1,
                changes: {
                    ...target,
                    cells: {},
                    ...current,
                },
            });
        }
        await controller_of(panel).drain();

        // Reused deliberately: the byte measurer must count every logical
        // occurrence while scanning the shared string's UTF-8 only once.
        const large = 'x'.repeat(4_050_000);
        const desired_structures = current_structures.map((current) => ({
            ...current,
            appendedRows: [{
                ...current.appendedRows[0],
                cells: { 0: { value: large } },
            }],
        }));
        await panel.__receive({
            type: 'prepareHistoryReplay',
            request: {
                requestId: 'terminal-bound-prepare',
                replayId: 'terminal-bound-replay',
                cells: targets.map((worksheet, ordinal) => ({
                    ordinal,
                    worksheet,
                    sourceRow: 0,
                    sourceColumn: 0,
                    overlay: { kind: 'absent' as const },
                })),
                highlights: [],
                structures: targets.map((worksheet, ordinal) => ({
                    ordinal,
                    worksheet,
                    expected: current_structures[ordinal],
                    desired: desired_structures[ordinal],
                })),
                focus: {
                    worksheet: targets[0],
                    sourceRowStart: 0,
                    sourceRowEnd: 0,
                    sourceColumnStart: 0,
                    sourceColumnEnd: 0,
                },
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'terminal-bound-replay'
        )));
        const prepared = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepared'
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'terminal-bound-replay'
        )) as Extract<import('../types').HostMessage, { type: 'historyReplayPrepared' }>;

        await panel.__receive({
            type: 'commitHistoryReplay',
            request: {
                requestId: prepared.prepared.requestId,
                replayId: prepared.prepared.replayId,
                leaseId: prepared.prepared.leaseId,
                mutationId: 'terminal-bound-mutation',
                cells: targets.map((_target, ordinal) => ({
                    ordinal,
                    entry: { value: large, base: 'base' },
                })),
                highlights: [],
                structures: targets.map((_target, ordinal) => ({ ordinal })),
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { refusal?: { replayId?: unknown } }).refusal?.replayId
                === 'terminal-bound-replay'
        )));
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'historyReplayCommitRefused',
            refusal: expect.objectContaining({
                replayId: 'terminal-bound-replay',
                reason: 'unavailable',
            }),
        }));
        const durable = state.get_state(file_path).pendingEdits;
        expect(durable).toHaveLength(sheet_count);
        for (let sheet_index = 0; sheet_index < sheet_count; sheet_index += 1) {
            expect(durable?.[sheet_index]?.cells).toEqual({});
            expect(durable?.[sheet_index]?.appendedRows?.[0].cells[0]?.value).toBe('seed');
        }
    }, 180_000);

    it('recomputes a resolved formula conflict across Undo and Redo', async () => {
        const format = capture_xlsx_append_row_format(bytes, 0, 3, 4, 0);
        const template = { id: 'formula-replay-template', format };
        const row = {
            id: 'formula-replay-row',
            cells: {},
            formatTemplateId: template.id,
            createdOrder: 1,
        };
        const basis = {
            sourceRowCount: 2,
            provisionalStartRow: 2,
            provisionalRowCount: 1,
            columnCount: 4,
            schemaFingerprint: `sha256:${createHash('sha256').update(JSON.stringify({
                columnCount: 4,
                columnNames: ['Name', 'Age', 'Active', 'Joined'],
            })).digest('hex')}`,
            styleFingerprint: format.styleFingerprint,
        };
        const resolved_entry = { value: 'resolved', base: 'Alice', valueEditOrder: 2 };
        const formula_reference_bases = [{
            targetSheetIndex: 0,
            targetSheetName: 'People',
            targetWorksheetId: worksheet_identity_key('1', 'People'),
            provisionalStartRow: 2,
            provisionalRowCount: 1,
        }];
        const formula_entry = {
            value: '=A3',
            base: 'Alice',
            valueEditOrder: 1,
            formulaReferenceBases: formula_reference_bases,
        };
        const clean_structural = {
            formatTemplates: [template],
            appendedRows: [row],
            tailRemovals: [],
            appendBasis: basis,
            conflicts: [],
        };
        const conflicted_structural = {
            ...clean_structural,
            conflicts: [{
                reason: 'ambiguousPendingFormula',
                pendingRowIds: [],
                tailRemovalIds: [],
                formulaCells: [{
                    rowIdentity: { kind: 'source', sourceRow: 1 },
                    sourceColumn: 0,
                }],
            }],
        };
        const state = versioned_state_store({ pendingEdits: [{
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
            cells: { '1:0': resolved_entry },
            ...clean_structural,
        }] });
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        expect(latest_edit_session(panel)?.granted).toBe(true);

        const resolved_overlay = {
            kind: 'present',
            value: {
                kind: 'present',
                value: { text: resolved_entry.value },
                base: { text: resolved_entry.base },
                basePending: false,
                valueEditOrder: resolved_entry.valueEditOrder,
            },
            hyperlink: { kind: 'untouched' },
        };
        await panel.__receive({
            type: 'prepareHistoryReplay',
            request: {
                requestId: 'restore-formula-conflict-prepare',
                replayId: 'restore-formula-conflict',
                cells: [{
                    ordinal: 0,
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    sourceRow: 1,
                    sourceColumn: 0,
                    overlay: resolved_overlay,
                }],
                highlights: [],
                structures: [{
                    ordinal: 0,
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    expected: clean_structural,
                    desired: conflicted_structural,
                }],
                focus: {
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    sourceRowStart: 1,
                    sourceRowEnd: 1,
                    sourceColumnStart: 0,
                    sourceColumnEnd: 0,
                },
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (
                (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                    === 'restore-formula-conflict'
                || (message as { refusal?: { replayId?: unknown } }).refusal?.replayId
                    === 'restore-formula-conflict'
            )
        )));
        const undo_prepared = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepared'
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'restore-formula-conflict'
        )) as Extract<import('../types').HostMessage, { type: 'historyReplayPrepared' }> | undefined;
        expect(undo_prepared, JSON.stringify(panel.__messages.filter((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { refusal?: { replayId?: unknown } }).refusal?.replayId
                === 'restore-formula-conflict'
        )))).toBeDefined();
        await panel.__receive({
            type: 'commitHistoryReplay',
            request: {
                requestId: undo_prepared!.prepared.requestId,
                replayId: undo_prepared!.prepared.replayId,
                leaseId: undo_prepared!.prepared.leaseId,
                mutationId: 'restore-formula-conflict-mutation',
                cells: [{ ordinal: 0, entry: formula_entry }],
                highlights: [],
                structures: [{ ordinal: 0 }],
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayCommitted'
            && (message as { committed?: { replayId?: unknown } }).committed?.replayId
                === 'restore-formula-conflict'
        )));
        expect(state.get_state(file_path).pendingEdits?.[0]).toMatchObject({
            cells: { '1:0': formula_entry },
            conflicts: conflicted_structural.conflicts,
        });

        const formula_overlay = {
            kind: 'present',
            value: {
                kind: 'present',
                value: { text: formula_entry.value },
                base: { text: formula_entry.base },
                basePending: false,
                valueEditOrder: formula_entry.valueEditOrder,
                formulaReferenceBases: formula_reference_bases,
            },
            hyperlink: { kind: 'untouched' },
        };
        await panel.__receive({
            type: 'prepareHistoryReplay',
            request: {
                requestId: 'resolve-formula-conflict-prepare',
                replayId: 'resolve-formula-conflict',
                cells: [{
                    ordinal: 0,
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    sourceRow: 1,
                    sourceColumn: 0,
                    overlay: formula_overlay,
                }],
                highlights: [],
                structures: [{
                    ordinal: 0,
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    expected: conflicted_structural,
                    desired: clean_structural,
                }],
                focus: {
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    sourceRowStart: 1,
                    sourceRowEnd: 1,
                    sourceColumnStart: 0,
                    sourceColumnEnd: 0,
                },
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepared'
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'resolve-formula-conflict'
        )));
        const redo_prepared = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepared'
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'resolve-formula-conflict'
        )) as Extract<import('../types').HostMessage, { type: 'historyReplayPrepared' }>;
        await panel.__receive({
            type: 'commitHistoryReplay',
            request: {
                requestId: redo_prepared.prepared.requestId,
                replayId: redo_prepared.prepared.replayId,
                leaseId: redo_prepared.prepared.leaseId,
                mutationId: 'resolve-formula-conflict-mutation',
                cells: [{ ordinal: 0, entry: resolved_entry }],
                highlights: [],
                structures: [{ ordinal: 0 }],
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayCommitted'
            && (message as { committed?: { replayId?: unknown } }).committed?.replayId
                === 'resolve-formula-conflict'
        )));
        expect(state.get_state(file_path).pendingEdits?.[0]).toMatchObject({
            cells: { '1:0': resolved_entry },
            conflicts: [],
        });
    });

    it('commits host-derived cross-sheet formula conflicts across append Undo and Redo', async () => {
        const format = capture_xlsx_append_row_format(bytes, 1, 3, 3, 0);
        const template = { id: 'inventory-replay-template', format };
        const row = {
            id: 'inventory-replay-row',
            cells: {},
            formatTemplateId: template.id,
            createdOrder: 1,
        };
        const basis = {
            sourceRowCount: 2,
            provisionalStartRow: 2,
            provisionalRowCount: 1,
            columnCount: 3,
            schemaFingerprint: `sha256:${createHash('sha256').update(JSON.stringify({
                columnCount: 3,
                columnNames: ['Product', 'Price', 'Quantity'],
            })).digest('hex')}`,
            styleFingerprint: format.styleFingerprint,
        };
        const appended = {
            formatTemplates: [template],
            appendedRows: [row],
            tailRemovals: [],
            appendBasis: basis,
            conflicts: [],
        };
        const empty = {
            formatTemplates: [],
            appendedRows: [],
            tailRemovals: [],
            conflicts: [],
        };
        const formula_entry = {
            value: "='Inventory'!A3",
            base: 'Alice',
            valueEditOrder: 1,
            formulaReferenceBases: [{
                targetSheetIndex: 1,
                targetSheetName: 'Inventory',
                targetWorksheetId: worksheet_identity_key('2', 'Inventory'),
                provisionalStartRow: 2,
                provisionalRowCount: 1,
            }],
        };
        const formula_conflict = {
            reason: 'ambiguousPendingFormula',
            pendingRowIds: [],
            tailRemovalIds: [],
            formulaCells: [{
                rowIdentity: { kind: 'source', sourceRow: 1 },
                sourceColumn: 0,
            }],
        };
        const state = versioned_state_store({ pendingEdits: [{
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
            cells: { '1:0': formula_entry },
            ...empty,
        }, {
            sheetName: 'Inventory',
            worksheetId: worksheet_identity_key('2', 'Inventory'),
            cells: {},
            ...appended,
        }] });
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 1 });
        expect(latest_edit_session(panel)?.granted).toBe(true);

        const replay_structure = async (
            replay_id: string,
            expected: typeof appended | typeof empty,
            desired: typeof appended | typeof empty,
        ) => {
            await panel.__receive({
                type: 'prepareHistoryReplay',
                request: {
                    requestId: `${replay_id}-prepare`,
                    replayId: replay_id,
                    cells: [],
                    highlights: [],
                    structures: [{
                        ordinal: 0,
                        worksheet: {
                            sheetIndex: 1,
                            sheetName: 'Inventory',
                            worksheetId: worksheet_identity_key('2', 'Inventory'),
                        },
                        expected,
                        desired,
                    }],
                    focus: {
                        worksheet: {
                            sheetIndex: 1,
                            sheetName: 'Inventory',
                            worksheetId: worksheet_identity_key('2', 'Inventory'),
                        },
                        sourceRowStart: 2,
                        sourceRowEnd: 2,
                        sourceColumnStart: 0,
                        sourceColumnEnd: 0,
                    },
                },
            });
            await wait_for_observable(() => panel.__messages.some((message) => (
                typeof message === 'object'
                && message !== null
                && (message as { type?: unknown }).type === 'historyReplayPrepared'
                && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                    === replay_id
            )));
            const prepared = panel.__messages.find((message) => (
                typeof message === 'object'
                && message !== null
                && (message as { type?: unknown }).type === 'historyReplayPrepared'
                && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                    === replay_id
            )) as Extract<import('../types').HostMessage, { type: 'historyReplayPrepared' }>;
            await panel.__receive({
                type: 'commitHistoryReplay',
                request: {
                    requestId: prepared.prepared.requestId,
                    replayId: prepared.prepared.replayId,
                    leaseId: prepared.prepared.leaseId,
                    mutationId: `${replay_id}-mutation`,
                    cells: [],
                    highlights: [],
                    structures: [{ ordinal: 0 }],
                },
            });
            await wait_for_observable(() => panel.__messages.some((message) => (
                typeof message === 'object'
                && message !== null
                && (message as { type?: unknown }).type === 'historyReplayCommitted'
                && (message as { committed?: { replayId?: unknown } }).committed?.replayId
                    === replay_id
            )));
            return panel.__messages.find((message) => (
                typeof message === 'object'
                && message !== null
                && (message as { type?: unknown }).type === 'historyReplayCommitted'
                && (message as { committed?: { replayId?: unknown } }).committed?.replayId
                    === replay_id
            )) as Extract<import('../types').HostMessage, { type: 'historyReplayCommitted' }>;
        };

        const undone = await replay_structure('undo-cross-sheet-append', appended, empty);
        expect(undone.committed.structures).toContainEqual({
            ordinal: 1,
            resolvedSheetIndex: 0,
            expectedConflicts: [formula_conflict],
            desiredConflicts: [],
            hostDerived: true,
        });
        expect(state.get_state(file_path).pendingEdits?.[0]?.cells)
            .toEqual({ '1:0': formula_entry });
        expect(state.get_state(file_path).pendingEdits?.[0]?.conflicts ?? []).toEqual([]);
        expect(state.get_state(file_path).pendingEdits?.[1]).toBeUndefined();

        const redone = await replay_structure('redo-cross-sheet-append', empty, appended);
        expect(redone.committed.structures).toContainEqual({
            ordinal: 1,
            resolvedSheetIndex: 0,
            expectedConflicts: [],
            desiredConflicts: [formula_conflict],
            hostDerived: true,
        });
        expect(state.get_state(file_path).pendingEdits?.[0]).toMatchObject({
            cells: { '1:0': formula_entry },
            conflicts: [formula_conflict],
        });
        expect(state.get_state(file_path).pendingEdits?.[1]?.appendedRows).toEqual([row]);
    });

    it('strips an omitted accepted admission basis while preserving dirty cells', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'accepted-then-omitted',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'accepted-then-omitted'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'accepted-then-omitted',
            editSessionId: session,
            accepted: true,
        });
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: snapshot.sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: { '0:0': { value: 'edited', base: 'Alice' } },
                formatTemplates: [],
                appendedRows: [],
                tailRemovals: [],
                appendBasis: admission.appendBasis!,
                conflicts: [],
            },
        });
        await controller_of(panel).drain();

        expect(panel.__messages).toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: session,
            sequence: 1,
        });
        expect(state.get_state(file_path).pendingEdits?.[0]).toEqual(expect.objectContaining({
            cells: { '0:0': { value: 'edited', base: 'Alice' } },
            appendedRows: [],
        }));
        expect(state.get_state(file_path).pendingEdits?.[0]).not.toHaveProperty('appendBasis');
    });

    it('rejects publication and save before an append admission is settled', async () => {
        const state = versioned_state_store({});
        const untouched = bytes;
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'unsettled-append',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'unsettled-append'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        const row = {
            id: admission.rowIds![0],
            cells: {},
            formatTemplateId: admission.formatTemplate!.id,
            createdOrder: 1,
        };
        const changes = {
            sheetIndex: 0,
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
            cells: {},
            formatTemplates: [admission.formatTemplate!],
            appendedRows: [row],
            tailRemovals: [],
            appendBasis: admission.appendBasis!,
            conflicts: [],
        };

        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes,
        });
        await controller_of(panel).drain();
        expect(panel.__messages).not.toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: session,
            sequence: 1,
        });
        expect(state.get_state(file_path).pendingEdits).toBeUndefined();

        const save_result_count = save_results(panel).length;
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'save-unsettled-append', save_worksheet({
                edits: {},
                dirtyEdits: {},
                structuralChanges: changes,
            })),
        });
        await wait_for_observable(() => save_results(panel).length > save_result_count);
        expect(save_results(panel).at(-1)?.success).toBe(false);
        expect(bytes).toBe(untouched);

        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'unsettled-append',
            editSessionId: session,
            accepted: false,
        });
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes,
        });
        await controller_of(panel).drain();
        expect(state.get_state(file_path).pendingEdits).toBeUndefined();
    });

    it('releases restoration reservations when an unspent replay lease expires', async () => {
        const panel = await open_ready_xlsx(file_path, versioned_state_store({}));
        const restoration = await prepare_saved_row_restoration(panel, 'expired-lease');
        await panel.__receive({
            type: 'prepareHistoryReplay',
            request: {
                requestId: 'expired-lease-prepare',
                replayId: 'expired-lease-replay',
                rowAdmissionRequestIds: [restoration.restoreRequestId],
                cells: [],
                highlights: [],
                structures: [{
                    ordinal: 0,
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    expected: {
                        formatTemplates: [],
                        appendedRows: [],
                        tailRemovals: [],
                        conflicts: [],
                    },
                    desired: restoration.desired,
                }],
                focus: {
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    sourceRowStart: 2,
                    sourceRowEnd: 2,
                    sourceColumnStart: 0,
                    sourceColumnEnd: 0,
                },
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'expired-lease-replay'
        )));
        const prepared = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepared'
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'expired-lease-replay'
        )) as Extract<import('../types').HostMessage, { type: 'historyReplayPrepared' }>;
        const clock = vi.spyOn(Date, 'now').mockReturnValue(
            Date.now() + HISTORY_REPLAY_LEASE_TTL_MS,
        );
        await panel.__receive({
            type: 'commitHistoryReplay',
            request: {
                requestId: prepared.prepared.requestId,
                replayId: prepared.prepared.replayId,
                leaseId: prepared.prepared.leaseId,
                mutationId: 'expired-lease-mutation',
                cells: [],
                highlights: [],
                structures: [{ ordinal: 0 }],
            },
        });
        clock.mockRestore();
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'historyReplayCommitRefused',
            refusal: expect.objectContaining({
                replayId: 'expired-lease-replay',
                reason: 'expired',
            }),
        }));

        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: restoration.restoreRequestId,
            editSessionId: restoration.restoreSession,
            accepted: false,
        });
        await panel.__receive({
            type: 'requestRestoreSavedRows',
            requestId: 'expired-lease-restore-retry',
            editSessionId: restoration.restoreSession,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            appendHistoryIds: [restoration.assignment.pendingRowId],
            formatTemplateIds: [`restored-format:${restoration.assignment.pendingRowId}`],
        });
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'restoreSavedRowsResult',
            requestId: 'expired-lease-restore-retry',
            granted: true,
        }));
    });

    it('cancels restoration reservations when source adoption invalidates a lease', async () => {
        const panel = await open_ready_xlsx(file_path, versioned_state_store({}));
        const restoration = await prepare_saved_row_restoration(panel, 'invalidated-lease');
        await panel.__receive({
            type: 'prepareHistoryReplay',
            request: {
                requestId: 'invalidated-lease-prepare',
                replayId: 'invalidated-lease-replay',
                rowAdmissionRequestIds: [restoration.restoreRequestId],
                cells: [],
                highlights: [],
                structures: [{
                    ordinal: 0,
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    expected: {
                        formatTemplates: [],
                        appendedRows: [],
                        tailRemovals: [],
                        conflicts: [],
                    },
                    desired: restoration.desired,
                }],
                focus: {
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    sourceRowStart: 2,
                    sourceRowEnd: 2,
                    sourceColumnStart: 0,
                    sourceColumnEnd: 0,
                },
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'invalidated-lease-replay'
        )));

        bytes = rewrite_workbook_xml(bytes, (xml) =>
            xml.replace('name="Inventory"', 'name="Stock"'));
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => sheet_names(panel).includes('Stock'));

        await panel.__receive({
            type: 'requestRestoreSavedRows',
            requestId: 'invalidated-lease-restore-retry',
            editSessionId: restoration.restoreSession,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            appendHistoryIds: [restoration.assignment.pendingRowId],
            formatTemplateIds: [`restored-format:${restoration.assignment.pendingRowId}`],
        });
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'restoreSavedRowsResult',
            requestId: 'invalidated-lease-restore-retry',
            granted: true,
        }));
    });

    it('answers a restoration replay whose view moved after its write as committed, with the rows durable', async () => {
        // The view moves after the write: a delivery goes out between the
        // commit's compare-and-swap and its answer. The write is
        // in the file, so the replay is a step carried out, not a refusal.
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        const restoration = await prepare_saved_row_restoration(panel, 'moved-after-write');
        await panel.__receive({
            type: 'prepareHistoryReplay',
            request: {
                requestId: 'moved-after-write-prepare',
                replayId: 'moved-after-write-replay',
                rowAdmissionRequestIds: [restoration.restoreRequestId],
                cells: [],
                highlights: [],
                structures: [{
                    ordinal: 0,
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    expected: {
                        formatTemplates: [],
                        appendedRows: [],
                        tailRemovals: [],
                        conflicts: [],
                    },
                    desired: restoration.desired,
                }],
                focus: {
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    sourceRowStart: 2,
                    sourceRowEnd: 2,
                    sourceColumnStart: 0,
                    sourceColumnEnd: 0,
                },
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'moved-after-write-replay'
        )));
        const prepared = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepared'
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'moved-after-write-replay'
        )) as Extract<import('../types').HostMessage, { type: 'historyReplayPrepared' }>;
        const compare_and_set = state.store.compare_and_set.bind(state.store);
        let moved = false;
        state.store.compare_and_set = async (...args) => {
            const result = await compare_and_set(...args);
            const pending = (args[2] as { pendingEdits?: unknown }).pendingEdits;
            if (!moved && result.type === 'committed' && pending !== undefined) {
                moved = true;
                // A delivery the window has not acknowledged yet.
                panel.__autoAckSnapshots = false;
                const before = panel.__messages.filter((message) =>
                    (message as { type?: unknown }).type === 'workbookSnapshot').length;
                void panel.__receive({ type: 'releaseEditSession', editSessionId: restoration.restoreSession } as never);
                await wait_for_observable(() => panel.__messages.filter((message) =>
                    (message as { type?: unknown }).type === 'workbookSnapshot').length > before);
            }
            return result;
        };
        await panel.__receive({
            type: 'commitHistoryReplay',
            request: {
                requestId: prepared.prepared.requestId,
                replayId: prepared.prepared.replayId,
                leaseId: prepared.prepared.leaseId,
                mutationId: 'moved-after-write-mutation',
                cells: [],
                highlights: [],
                structures: [{ ordinal: 0 }],
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && ((message as { committed?: { replayId?: unknown } }).committed?.replayId
                === 'moved-after-write-replay'
                || (message as { refusal?: { replayId?: unknown } }).refusal?.replayId
                    === 'moved-after-write-replay')
        )));
        expect(moved).toBe(true);
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'historyReplayCommitted',
            committed: expect.objectContaining({
                replayId: 'moved-after-write-replay',
                viewMoved: true,
            }),
        }));
        expect(JSON.stringify(state.get_state(file_path).pendingEdits))
            .toContain(restoration.assignment.pendingRowId);
    });

    it('cancels restoration reservations when replay preparation delivery fails', async () => {
        const panel = await open_ready_xlsx(file_path, versioned_state_store({}));
        const restoration = await prepare_saved_row_restoration(panel, 'undelivered-lease');
        const post_message = panel.webview.postMessage.bind(panel.webview);
        let delivery_entered = false;
        let release_delivery!: () => void;
        const delivery_gate = new Promise<void>((resolve) => {
            release_delivery = resolve;
        });
        panel.webview.postMessage = async (message: unknown) => {
            if (
                typeof message === 'object'
                && message !== null
                && (message as { type?: unknown }).type === 'historyReplayPrepared'
            ) {
                delivery_entered = true;
                await delivery_gate;
                return false;
            }
            return post_message(message);
        };
        const preparing = panel.__receive({
            type: 'prepareHistoryReplay',
            request: {
                requestId: 'undelivered-lease-prepare',
                replayId: 'undelivered-lease-replay',
                rowAdmissionRequestIds: [restoration.restoreRequestId],
                cells: [],
                highlights: [],
                structures: [{
                    ordinal: 0,
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    expected: {
                        formatTemplates: [],
                        appendedRows: [],
                        tailRemovals: [],
                        conflicts: [],
                    },
                    desired: restoration.desired,
                }],
                focus: {
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    sourceRowStart: 2,
                    sourceRowEnd: 2,
                    sourceColumnStart: 0,
                    sourceColumnEnd: 0,
                },
            },
        });
        await wait_for_observable(() => delivery_entered);
        const clock = vi.spyOn(Date, 'now').mockReturnValue(
            Date.now() + HISTORY_REPLAY_LEASE_TTL_MS,
        );
        release_delivery();
        await preparing;
        clock.mockRestore();
        panel.webview.postMessage = post_message;
        expect(panel.__messages).not.toContainEqual(expect.objectContaining({
            type: 'historyReplayPrepared',
            prepared: expect.objectContaining({ replayId: 'undelivered-lease-replay' }),
        }));

        await panel.__receive({
            type: 'requestRestoreSavedRows',
            requestId: 'undelivered-lease-restore-retry',
            editSessionId: restoration.restoreSession,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            appendHistoryIds: [restoration.assignment.pendingRowId],
            formatTemplateIds: [`restored-format:${restoration.assignment.pendingRowId}`],
        });
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'restoreSavedRowsResult',
            requestId: 'undelivered-lease-restore-retry',
            granted: true,
        }));
    });

    it('keeps saved-row authority when a retention report still names the row as pending', async () => {
        const panel = await open_ready_xlsx(file_path, versioned_state_store({}));
        const opened = latest_snapshot(panel).sourceGeneration;
        const assignment = await save_appended_row(panel, 'stale-retention');
        // The host validates against the file it has observed, so wait for the
        // post-save reload that observes the saved row.
        await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== opened);
        const people = { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') };
        const validate = async (request_id: string) => {
            const session = await request_edit_session_when_available(panel, `${request_id}-edit`);
            await panel.__receive({
                type: 'validateTailRemovalReplay',
                requestId: request_id,
                editSessionId: session,
                sourceGeneration: latest_snapshot(panel).sourceGeneration,
                worksheets: [{
                    ...people,
                    removals: [{
                        appendHistoryId: assignment.pendingRowId,
                        sourceRow: assignment.sourceRow,
                        savedFingerprint: assignment.savedFingerprint,
                    }],
                }],
            });
            return panel.__messages.find((message) => (
                typeof message === 'object'
                && message !== null
                && (message as { type?: unknown }).type === 'tailRemovalReplayValidated'
                && (message as { requestId?: unknown }).requestId === request_id
            )) as { valid?: boolean } | undefined;
        };

        // The report the renderer built before it applied the save's receipt:
        // its history still calls the row pending. It arrives after the save
        // created the capability, and must not retire it.
        await panel.__receive({
            type: 'retainedSavedAppendAuthoritiesChanged',
            authorities: [{ ...people, appendHistoryIds: [], pendingRowIds: [assignment.pendingRowId] }],
        });
        // And the one it sends once its history names the row as saved.
        await panel.__receive({
            type: 'retainedSavedAppendAuthoritiesChanged',
            authorities: [{ ...people, appendHistoryIds: [assignment.pendingRowId], pendingRowIds: [] }],
        });
        expect((await validate('stale-retention-kept'))?.valid).toBe(true);

        // A report that names the row neither way still retires it.
        await panel.__receive({
            type: 'retainedSavedAppendAuthoritiesChanged',
            authorities: [{ ...people, appendHistoryIds: [], pendingRowIds: [] }],
        });
        expect((await validate('stale-retention-retired'))?.valid).toBe(false);
    });

    it('leaves a whole-column link whole when Undo removes a saved appended row', async () => {
        const sheet_path = '/xl/worksheets/sheet1.xml';
        const sheet_xml = () => Buffer.from(ZipPackage.open(bytes).read(sheet_path)!).toString('utf8');
        const link = '<hyperlink ref="$E$1:$E$1048576" location="People!A1"/>';
        const zip = ZipPackage.open(bytes);
        zip.replace(sheet_path, Buffer.from(sheet_xml().replace('</sheetData>', `</sheetData><hyperlinks>${link}</hyperlinks>`)));
        bytes = zip.write();
        const panel = await open_ready_xlsx(file_path, versioned_state_store({}));
        const assignment = await save_appended_row(panel, 'column-link');
        expect(sheet_xml()).toContain(link);
        const session = await request_edit_session_when_available(panel, 'column-link-remove-edit');
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'column-link-remove', save_worksheet({
                edits: {},
                dirtyEdits: {},
                structuralChanges: {
                    formatTemplates: [],
                    appendedRows: [],
                    tailRemovals: [{
                        appendHistoryId: assignment.pendingRowId,
                        sourceRow: assignment.sourceRow,
                        savedFingerprint: assignment.savedFingerprint,
                        savedRow: assignment.savedRow!,
                    }],
                    conflicts: [],
                },
            })),
        });
        await wait_for_observable(() => save_results(panel).some(
            (result) => result.lifecycle.operation.saveRequestId === 'column-link-remove',
        ));
        expect(save_results(panel).find(
            (result) => result.lifecycle.operation.saveRequestId === 'column-link-remove',
        )?.success).toBe(true);
        expect(sheet_xml()).not.toContain('column-link-saved');
        expect(sheet_xml()).toContain(`<hyperlinks>${link}</hyperlinks>`);
    });

    it('refuses to remove a saved appended row that another program gave a note', async () => {
        // Removing the row would leave the note on its empty cell, and the
        // next row saved there would carry it.
        const panel = await open_ready_xlsx(file_path, versioned_state_store({}));
        const opened = latest_snapshot(panel).sourceGeneration;
        const assignment = await save_appended_row(panel, 'noted');
        await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== opened);
        const people = { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') };
        await panel.__receive({
            type: 'retainedSavedAppendAuthoritiesChanged',
            authorities: [{ ...people, appendHistoryIds: [assignment.pendingRowId], pendingRowIds: [] }],
        });
        const removal = {
            appendHistoryId: assignment.pendingRowId,
            sourceRow: assignment.sourceRow,
            savedFingerprint: assignment.savedFingerprint,
        };
        const validate = async (request_id: string) => {
            const session = await request_edit_session_when_available(panel, `${request_id}-edit`);
            await panel.__receive({
                type: 'validateTailRemovalReplay',
                requestId: request_id,
                editSessionId: session,
                sourceGeneration: latest_snapshot(panel).sourceGeneration,
                worksheets: [{ ...people, removals: [removal] }],
            });
            await panel.__receive({ type: 'releaseEditSession', editSessionId: session });
            return (panel.__messages.find((message) => (
                typeof message === 'object'
                && message !== null
                && (message as { type?: unknown }).type === 'tailRemovalReplayValidated'
                && (message as { requestId?: unknown }).requestId === request_id
            )) as { valid?: boolean } | undefined)?.valid;
        };
        /** The saved file with one note on `ref`, written by another program. */
        const note_on = async (ref: string) => {
            const zip = ZipPackage.open(bytes);
            zip.add('/xl/worksheets/_rels/sheet1.xml.rels', Buffer.from(
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="../comments1.xml"/>'
                + '</Relationships>',
            ));
            zip.add('/xl/comments1.xml', Buffer.from(
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                + '<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                + `<authors><author>Maria</author></authors><commentList><comment ref="${ref}" authorId="0">`
                + '<text><r><t>Approved by Maria</t></r></text></comment></commentList></comments>',
            ));
            const before = latest_snapshot(panel).sourceGeneration;
            bytes = zip.write();
            await vscode_mock.__getActiveWatchers()[0].__fireChange();
            await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== before);
        };

        // A note on another row leaves the saved row removable.
        await note_on(`A${assignment.sourceRow}`);
        expect(await validate('noted-elsewhere')).toBe(true);

        await note_on(`B${assignment.sourceRow + 1}`);
        expect(await validate('noted-row')).toBe(false);
        const before_save = new Uint8Array(bytes);
        const session = await request_edit_session_when_available(panel, 'noted-save-edit');
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'noted-save', save_worksheet({
                edits: {},
                dirtyEdits: {},
                structuralChanges: {
                    formatTemplates: [],
                    appendedRows: [],
                    tailRemovals: [{ ...removal, savedRow: assignment.savedRow! }],
                    conflicts: [],
                },
            })),
        });
        await wait_for_observable(() => save_results(panel).some(
            (result) => result.lifecycle.operation.saveRequestId === 'noted-save',
        ));
        expect(save_results(panel).find(
            (result) => result.lifecycle.operation.saveRequestId === 'noted-save',
        )).toMatchObject({
            success: false,
            rejection: {
                reason: 'structuralConflict',
                structuralReason: 'savedSuffixChanged',
                tailRemovalIds: [assignment.pendingRowId],
            },
        });
        expect(Buffer.from(bytes).equals(before_save)).toBe(true);
    });

    it.each([[1, ''], [0, 'CO2']] as const)(
        'can remove the append after saving and reversing an edit in column %i',
        async (column, original) => {
            const panel = await open_ready_xlsx(file_path);
            const assignment = await save_appended_row(panel, 'reverse', 'CO2');
            const sheet = () => Buffer.from(ZipPackage.open(bytes).read('/xl/worksheets/sheet1.xml')!).toString();
            const tail = () => sheet().slice(sheet().lastIndexOf('<row '), sheet().indexOf('</sheetData>'));
            const saved = tail();
            const save = async (id: string, changes: Record<string, unknown>) => {
                const session = await request_edit_session_when_available(panel, id);
                await panel.__receive({
                    type: 'saveCsv', operation: workbook_request(session, id, save_worksheet(changes)),
                });
                const result = () => save_results(panel).find((r) => r.lifecycle.operation.saveRequestId === id);
                await wait_for_observable(() => result() !== undefined);
                expect(result()).toMatchObject({ success: true });
            };
            const key = `${assignment.sourceRow}:${column}`;
            await save('type', { edits: { [key]: '42' }, dirtyEdits: { [key]: { value: '42', base: original } } });
            expect(tail()).toContain('<v>42</v>');
            await save('undo-type', { edits: { [key]: original }, dirtyEdits: { [key]: { value: original, base: '42' } } });
            expect(tail().replace('<c r="B4"/>', '')).toBe(saved);
            await save('undo-append', {
                edits: {}, dirtyEdits: {},
                structuralChanges: {
                    formatTemplates: [], appendedRows: [], conflicts: [],
                    tailRemovals: [{
                        appendHistoryId: assignment.pendingRowId, sourceRow: assignment.sourceRow,
                        savedFingerprint: assignment.savedFingerprint, savedRow: assignment.savedRow!,
                    }],
                },
            });
            expect(sheet()).not.toContain('<row r="4"');
        },
    );

    async function rewrite_saved_row(value: string, column: number, original: string, replacement: string) {
        const panel = await open_ready_xlsx(file_path, versioned_state_store({}));
        const opened = latest_snapshot(panel).sourceGeneration;
        const assignment = await save_appended_row(panel, 'kind', value, column);
        await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== opened);
        const people = { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') };
        await panel.__receive({
            type: 'retainedSavedAppendAuthoritiesChanged',
            authorities: [{ ...people, appendHistoryIds: [assignment.pendingRowId], pendingRowIds: [] }],
        });
        const removal = {
            appendHistoryId: assignment.pendingRowId,
            sourceRow: assignment.sourceRow,
            savedFingerprint: assignment.savedFingerprint,
        };
        const validate = async (request_id: string) => {
            const session = await request_edit_session_when_available(panel, `${request_id}-edit`);
            await panel.__receive({
                type: 'validateTailRemovalReplay',
                requestId: request_id,
                editSessionId: session,
                sourceGeneration: latest_snapshot(panel).sourceGeneration,
                worksheets: [{ ...people, removals: [removal] }],
            });
            await panel.__receive({ type: 'releaseEditSession', editSessionId: session });
            return (panel.__messages.find((message) => (
                typeof message === 'object'
                && message !== null
                && (message as { type?: unknown }).type === 'tailRemovalReplayValidated'
                && (message as { requestId?: unknown }).requestId === request_id
            )) as Extract<import('../types').HostMessage, { type: 'tailRemovalReplayValidated' }> | undefined);
        };
        expect(await validate('kind-saved')).toMatchObject({ valid: true });

        // Change just one property in the writer's output. A full workbook
        // rewrite would also change unrelated formatting and mask the bug.
        const sheet_part = '/xl/worksheets/sheet1.xml';
        const zip = ZipPackage.open(bytes);
        const xml = Buffer.from(zip.read(sheet_part)!).toString('utf8');
        const start = xml.lastIndexOf('<row ');
        const changed = xml.slice(0, start) + xml.slice(start).replace(original, replacement);
        expect(changed).not.toBe(xml);
        zip.replace(sheet_part, Buffer.from(changed, 'utf8'));
        const before_change = latest_snapshot(panel).sourceGeneration;
        bytes = zip.write();
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== before_change);

        return { panel, assignment, removal, validate, sheet_part };
    }

    describe('a saved appended row under a row of custom height', () => {
        beforeEach(() => {
            const zip = ZipPackage.open(bytes);
            const part = '/xl/worksheets/sheet1.xml';
            zip.replace(part, Buffer.from(Buffer.from(zip.read(part)!).toString('utf8')
                .replace('<row r="3"', '<row r="3" ht="18" customHeight="1"'), 'utf8'));
            bytes = zip.write();
        });

        it.each([
            ['the height respelled', 'r="4" ht="18"', 'r="4" ht="18.0"'],
            ['the custom-height flag respelled', 'customHeight="1"', 'customHeight="true"'],
        ] as const)('still validates Undo with %s', async (_change, original, replacement) => {
            const { validate } = await rewrite_saved_row('CO2', 0, original, replacement);
            expect(await validate('respelled')).toMatchObject({ valid: true });
        });

        it('refuses Undo after another program changes the height', async () => {
            const { assignment, validate } = await rewrite_saved_row('CO2', 0, 'r="4" ht="18"', 'r="4" ht="19"');
            expect(await validate('taller')).toMatchObject({
                valid: false,
                reason: 'changed',
                tailRemovalId: assignment.pendingRowId,
            });
        });
    });

    it('still validates Undo after a prefix-only rewrite of an inline string', async () => {
        const { validate } = await rewrite_saved_row(
            'CO2', 0, '<t xml:space="preserve">CO2</t>',
            '<x:t xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xml:space="preserve">CO2</x:t>',
        );
        expect(await validate('prefixed')).toMatchObject({ valid: true });
    });

    it.each([
        ['number stored as text', '42', 0, '><v>42</v></c>', ' t="inlineStr"><is><t>42</t></is></c>'],
        ['subscript', 'CO2', 0, '<t xml:space="preserve">CO2</t>',
            '<r><t>CO</t></r><r><rPr><vertAlign val="subscript"/></rPr><t>2</t></r>'],
        ['run colour', 'CO2', 0, '<t xml:space="preserve">CO2</t>',
            '<r><t>CO</t></r><r><rPr><color rgb="FFFF0000"/></rPr><t>2</t></r>'],
        ['array formula', '=SUM(B2:B3*C2:C3)', 0, '<f>SUM(', '<f t="array" ref="A4">SUM('],
        ['date serial', '2023-06-01T00:00:00.000Z', 3, '<v>45078</v>', '<v>45078.00000001</v>'],
        ['hidden row', 'CO2', 0, '<row r="4"', '<row r="4" hidden="1"'],
        // A one-cell rectangle is not a cell link to the reader, but Save
        // drops it with the row all the same.
        ['one-cell range link', 'CO2', 0, '</sheetData>',
            '</sheetData><hyperlinks><hyperlink ref="A4:A4" location="People!A1"/></hyperlinks>'],
        ['one-cell range link with a tooltip', 'CO2', 0, '</sheetData>',
            '</sheetData><hyperlinks><hyperlink ref="A4:A4" location="People!A1" tooltip="New target"/></hyperlinks>'],
    ] as const)('keeps a saved appended row changed by another program (%s)', async (
        _change, value, column, original, replacement,
    ) => {
        const { panel, assignment, removal, validate, sheet_part } = await rewrite_saved_row(
            value, column, original, replacement,
        );
        expect(await validate('changed')).toMatchObject({
            valid: false,
            reason: 'changed',
            tailRemovalId: assignment.pendingRowId,
        });
        const before_save = new Uint8Array(bytes);
        const session = await request_edit_session_when_available(panel, 'kind-save-edit');
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'kind-save', save_worksheet({
                structuralChanges: {
                    formatTemplates: [],
                    appendedRows: [],
                    tailRemovals: [{ ...removal, savedRow: assignment.savedRow! }],
                    conflicts: [],
                },
            })),
        });
        await wait_for_observable(() => save_results(panel).some(
            (result) => result.lifecycle.operation.saveRequestId === 'kind-save',
        ));
        const refused = save_results(panel).find(
            (result) => result.lifecycle.operation.saveRequestId === 'kind-save',
        )!;
        expect(refused).toMatchObject({
            success: false,
            rejection: {
                reason: 'structuralConflict',
                structuralReason: 'savedSuffixChanged',
                tailRemovalIds: [assignment.pendingRowId],
            },
        });
        expect(Buffer.from(bytes).equals(before_save)).toBe(true);

        // Not a dead end: the conflict notice's "Cancel affected row removals"
        // (`cancel_tail_removals`) keeps the row, which drops the removal and
        // the conflict naming it, and the remaining edit saves.
        const pending = create_pending_row_store({ session_id: 'webview' });
        expect(commit_staged_transaction([pending.stage_replace('webview', pending.snapshot(), {
            ...pending.snapshot(),
            tailRemovals: [{ ...removal, savedRow: assignment.savedRow! }],
            conflicts: [{
                reason: 'savedSuffixChanged',
                pendingRowIds: [],
                tailRemovalIds: [assignment.pendingRowId],
            }],
        })!])).toBe(true);
        const [notice] = pending_change_notices({
            singleTable: false,
            activeSheetIndex: 0,
            worksheets: [{ name: 'People', columnNames: [] }],
            refusals: [],
            dismissed: new Set(),
            conflicts: { worksheetKey: 'People', items: pending.snapshot().conflicts, columnValuesLost: 0 },
        });
        expect(notice.sentences).toContain('The saved worksheet suffix changed.');
        const cancel = notice.actions.find((action) => action.label === 'Cancel affected row removals')?.intent;
        if (cancel?.kind !== 'cancelTailRemovals') throw new Error('Missing cancellation action');
        expect(pending.replace_tail_removals('webview', tail_removals_after_cancellation(
            pending.snapshot().tailRemovals,
            new Set(cancel.tailRemovalIds),
        )!)).toBe(true);
        expect(pending.snapshot()).toMatchObject({ tailRemovals: [], conflicts: [] });
        const keep_session = await request_edit_session_when_available(panel, 'kind-keep-edit');
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(keep_session, 'kind-keep', save_worksheet({
                structuralChanges: pending.snapshot(),
            })),
        });
        await wait_for_observable(() => save_results(panel).some(
            (result) => result.lifecycle?.operation?.saveRequestId === 'kind-keep',
        ));
        expect(save_results(panel).find(
            (result) => result.lifecycle?.operation?.saveRequestId === 'kind-keep',
        )?.success).toBe(true);
        const kept = Buffer.from(ZipPackage.open(bytes).read(sheet_part)!).toString('utf8');
        expect(kept).toContain('Alicia');
        expect(kept.slice(kept.lastIndexOf('<row '))).toContain(replacement);
    });

    describe('Undo of a typed cell on a saved appended row', () => {
        /**
         * Append a row with 42 typed in A4, Save, let `rewrite` change the
         * stored row, then Undo the typing through the real replay path and
         * Save that Undo. Returns the Save's result and the bytes it left.
         */
        async function undo_saved_typing(rewrite: (row_xml: string) => string, after_sheet_data = '') {
            const { create_history_store } = await import('../webview/history-store');
            const { build_prepare_request, build_commit_request } = await import(
                '../webview/history-replay-request-model'
            );
            const { read_state_from_prepared_replay } = await import('../webview/history-replay-wire-model');
            const { plan_history_replay } = await import('../webview/history-replay-model');
            const panel = await open_ready_xlsx(file_path, versioned_state_store({}));
            const opened = latest_snapshot(panel).sourceGeneration;
            const assignment = await save_appended_row(panel, 'typed', '42');
            await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== opened);
            const people = { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') };
            const sheet_part = '/xl/worksheets/sheet1.xml';
            const saved = bytes;
            const zip = ZipPackage.open(bytes);
            const xml = Buffer.from(zip.read(sheet_part)!).toString('utf8');
            const start = xml.lastIndexOf('<row ');
            const end = xml.indexOf('</sheetData>');
            const changed = xml.slice(0, start) + rewrite(xml.slice(start, end))
                + xml.slice(end).replace('</sheetData>', `</sheetData>${after_sheet_data}`);
            zip.replace(sheet_part, Buffer.from(changed, 'utf8'));
            const before_change = latest_snapshot(panel).sourceGeneration;
            bytes = zip.write();
            await vscode_mock.__getActiveWatchers()[0].__fireChange();
            await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== before_change);

            // The two gestures the renderer recorded, rekeyed by the receipt.
            const history = create_history_store();
            const blank = { id: assignment.pendingRowId, cells: {}, formatTemplateId: 'format', createdOrder: 1 };
            const filled = { ...blank, cells: { 0: { value: '42', valueEditOrder: 1 } } };
            for (const [label, before, after] of [['Append row', null, blank], ['Edit cell', blank, filled]] as const) {
                history.stage_record({
                    label,
                    changes: [{
                        kind: 'rowAppend',
                        delta: {
                            worksheet: people,
                            pendingRowId: blank.id,
                            before,
                            after,
                            beforeIndex: before === null ? null : 0,
                            afterIndex: 0,
                            formatTemplates: [{ id: 'format', format: assignment.savedRow!.format }],
                        },
                    }],
                } as never)!.commit();
            }
            history.rekey_saved_rows([{ ...assignment, worksheet: people } as never]);
            const top = history.snapshot().undoStack.at(-1)!;
            const session = await request_edit_session_when_available(panel, 'undo-typing');
            const request = build_prepare_request(top, 'undo', {
                read_overlay: () => ({ kind: 'absent' }),
                next_id: (prefix: string) => `${prefix}-typing`,
            } as never)!;
            await panel.__receive({ type: 'prepareHistoryReplay', request });
            const prepared_reply = () => panel.__messages.find((message) => (
                (message as { type?: string }).type === 'historyReplayPrepared'
                || (message as { type?: string }).type === 'historyReplayPrepareRefused'
            )) as { type: string; prepared?: never } | undefined;
            await wait_for_observable(() => prepared_reply() !== undefined);
            const prepared = prepared_reply()!.prepared!;
            const plan = plan_history_replay(top.action, 'undo', read_state_from_prepared_replay(prepared));
            if (plan.kind !== 'plan') throw new Error(`Undo refused: ${plan.reason}`);
            const commit = build_commit_request(prepared, plan, 'mutation-typing', 0)!;
            await panel.__receive({ type: 'commitHistoryReplay', request: commit });
            const committed = () => panel.__messages.find((message) => (
                (message as { type?: string }).type === 'historyReplayCommitted'
                || (message as { type?: string }).type === 'historyReplayCommitRefused'
            )) as { type: string } | undefined;
            await wait_for_observable(() => committed() !== undefined);
            expect(committed()!.type).toBe('historyReplayCommitted');
            const entry = commit.cells[0].entry as { value: string };
            const save = async (id: string, dirty: Record<string, unknown>) => {
                await panel.__receive({
                    type: 'saveCsv',
                    operation: workbook_request(session, id, save_worksheet({
                        edits: { '3:0': dirty.value as string },
                        dirtyEdits: { '3:0': dirty },
                    })),
                });
                await wait_for_observable(() => save_results(panel).some(
                    (result) => result.lifecycle.operation.saveRequestId === id,
                ));
                return save_results(panel).find((result) => result.lifecycle.operation.saveRequestId === id)!;
            };
            const tail = () => {
                const sheet = Buffer.from(ZipPackage.open(bytes).read(sheet_part)!).toString('utf8');
                return sheet.slice(sheet.lastIndexOf('<row '), sheet.indexOf('</sheetData>'));
            };
            /** Another program's later save of the row: `from` becomes `to`. */
            const rewrite_again = async (from: string, to: string) => {
                const later = ZipPackage.open(bytes);
                const sheet = Buffer.from(later.read(sheet_part)!).toString('utf8');
                expect(sheet).toContain(from);
                later.replace(sheet_part, Buffer.from(sheet.replace(from, to), 'utf8'));
                const before = latest_snapshot(panel).sourceGeneration;
                bytes = later.write();
                await vscode_mock.__getActiveWatchers()[0].__fireChange();
                await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== before);
            };
            return { entry, save, tail, saved, rewrite_again, panel, session, people };
        }

        it('keeps a value another program re-stored as text with the same digits', async () => {
            const { entry, save, tail } = await undo_saved_typing(
                (row) => row.replace('><v>42</v></c>', ' t="inlineStr"><is><t>42</t></is></c>'),
            );
            // History knows the save stored a number there.
            expect(entry).toMatchObject({ value: '', base: '42', baseKind: 'n' });
            const restored = tail();
            const refused = await save('undo-typing-save', entry);
            expect(refused).toMatchObject({
                success: false,
                rejection: { reason: 'baseMismatch', keys: ['3:0'] },
            });
            expect(tail()).toBe(restored);
            expect(tail()).toContain('<is><t>42</t></is>');
            // The conflict names what the file holds now, so a Save the user
            // makes after seeing it is not refused again.
            const observed = (refused as unknown as {
                rejection: { observedBases: Record<string, unknown> };
            }).rejection.observedBases['3:0'];
            expect(observed).toEqual({ value: '42', kind: 't' });
            // Adopted by the renderer, it marks the cell conflicted (an
            // `observedBase` is what `conflicted_keys` collects) even though
            // the text did not change.
            const adopted = dirty_entry_with_observed_file_base(entry as never, observed as never);
            expect(adopted.observedBase).toEqual({ value: '42', kind: 't' });
            const confirmed = await save('undo-typing-confirmed', adopted as never);
            expect(confirmed.success).toBe(true);
            expect(tail()).not.toContain('<is><t>42</t></is>');
        });

        it('keeps an acknowledged kind conflict when Undo and Redo replay a retype over it', async () => {
            const { build_cell_history_delta, history_value, overlay_state_from_dirty_entry } = await import(
                '../webview/history-cell-state-model'
            );
            const { create_history_store } = await import('../webview/history-store');
            const { build_prepare_request, build_commit_request } = await import(
                '../webview/history-replay-request-model'
            );
            const { read_state_from_prepared_replay } = await import('../webview/history-replay-wire-model');
            const { plan_history_replay } = await import('../webview/history-replay-model');
            const { entry, save, tail, rewrite_again, panel, session, people } = await undo_saved_typing(
                (row) => row.replace('><v>42</v></c>', ' t="inlineStr"><is><t>42</t></is></c>'),
            );
            // The user saw the number-to-text change and accepted it.
            const refused = await save('acknowledge-kind', entry);
            const observed = (refused as unknown as {
                rejection: { observedBases: Record<string, unknown> };
            }).rejection.observedBases['3:0'];
            expect(observed).toEqual({ value: '42', kind: 't' });
            const acknowledged = dirty_entry_with_observed_file_base(entry as never, observed as never);
            // Then typed 81 over the cell (the editor keeps both kinds), as one recorded gesture.
            const retyped = { ...acknowledged, value: '81' };
            await panel.__receive({
                type: 'pendingEditsChanged',
                editSessionId: session,
                sequence: 1,
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: people.worksheetId,
                edits: { '3:0': retyped },
            });
            await wait_for_observable(() => panel.__messages.some((message) => (
                (message as { type?: string }).type === 'pendingEditsAcknowledged'
            )));
            const history = create_history_store();
            history.stage_record({
                label: 'Edit cell',
                changes: [{
                    kind: 'cell',
                    delta: build_cell_history_delta({
                        worksheet: people,
                        sourceRow: 3,
                        sourceColumn: 0,
                        before: overlay_state_from_dirty_entry(acknowledged),
                        after: overlay_state_from_dirty_entry(retyped as never),
                        persistedValue: history_value('42'),
                        persistedHyperlink: null,
                    })!,
                }],
            })!.commit();
            let durable: Record<string, unknown> = retyped;
            const replay = async (direction: 'undo' | 'redo') => {
                const top = history.snapshot().undoStack.at(-1)!;
                const before = panel.__messages.length;
                const request = build_prepare_request(top, direction, {
                    read_overlay: () => overlay_state_from_dirty_entry(durable as never),
                    next_id: (prefix: string) => `${prefix}-retype-${direction}`,
                } as never)!;
                await panel.__receive({ type: 'prepareHistoryReplay', request });
                const reply = (...types: string[]) => () => panel.__messages.slice(before).find(
                    (message) => types.includes((message as { type?: string }).type ?? ''),
                ) as { type: string; prepared?: never; committed?: { cells: { entry: unknown }[] } } | undefined;
                const prepared_reply = reply('historyReplayPrepared', 'historyReplayPrepareRefused');
                await wait_for_observable(() => prepared_reply() !== undefined);
                expect(prepared_reply()!.type).toBe('historyReplayPrepared');
                const prepared = prepared_reply()!.prepared!;
                const plan = plan_history_replay(top.action, direction, read_state_from_prepared_replay(prepared));
                if (plan.kind !== 'plan') throw new Error(`${direction} refused: ${plan.reason}`);
                await panel.__receive({
                    type: 'commitHistoryReplay',
                    request: build_commit_request(prepared, plan, `mutation-retype-${direction}`, 0)!,
                });
                const committed = reply('historyReplayCommitted', 'historyReplayCommitRefused');
                await wait_for_observable(() => committed() !== undefined);
                expect(committed()!.type).toBe('historyReplayCommitted');
                // What the host stored is what the renderer installs.
                durable = committed()!.committed!.cells[0].entry as Record<string, unknown>;
                return durable;
            };
            expect(await replay('undo')).toMatchObject({
                value: '', base: '42', baseKind: 'n', observedBase: { value: '42', kind: 't' },
            });
            expect(await replay('redo')).toMatchObject({
                value: '81', base: '42', baseKind: 'n', observedBase: { value: '42', kind: 't' },
            });
            // Another program stores the number again: that is a change since
            // the user's acknowledgment, so Save must say so.
            await rewrite_again(
                '<c r="A4" t="inlineStr"><is><t>42</t></is></c>',
                '<c r="A4"><v>42</v></c>',
            );
            expect(await save('after-retype-replay', durable)).toMatchObject({
                success: false,
                rejection: { reason: 'baseMismatch', keys: ['3:0'], observedBases: { '3:0': { value: '42', kind: 'n' } } },
            });
            expect(tail()).toContain('<c r="A4"><v>42</v></c>');
        });

        it('reads the stored kind from the bytes Save verified, not an earlier read', async () => {
            const { entry, save, tail, saved } = await undo_saved_typing(
                (row) => row.replace('><v>42</v></c>', ' t="inlineStr"><is><t>42</t></is></c>'),
            );
            // The disk shows the number for one read, then the text this
            // session adopted again: a kind read separate from the verified
            // one would see the number and let Save overwrite the text.
            const adopted = bytes;
            let reads = 0;
            vscode_mock.__setReadFileImplementation(async () => (++reads === 1 ? saved : adopted));
            const result = await save('undo-typing-flicker', entry);
            expect(result.success).toBe(false);
            expect(tail()).toContain('<is><t>42</t></is>');
        });

        it('lets Save continue once a display-only link replacing the number is seen', async () => {
            // No stored value is a kind too: without it the conflict could
            // never record what the file holds, and Save would refuse forever.
            const { entry, save } = await undo_saved_typing(
                (row) => row.replace(/<c r="A4"[^>]*><v>42<\/v><\/c>/, ''),
                '<hyperlinks><hyperlink ref="A4" location="People!A1" display="42"/></hyperlinks>',
            );
            expect(entry).toMatchObject({ value: '', base: '42', baseKind: 'n' });
            const refused = await save('undo-typing-display', entry);
            expect(refused).toMatchObject({
                success: false,
                rejection: { reason: 'baseMismatch', observedBases: { '3:0': { value: '42', kind: 'x' } } },
            });
            const observed = (refused as unknown as {
                rejection: { observedBases: Record<string, unknown> };
            }).rejection.observedBases['3:0'];
            const adopted = dirty_entry_with_observed_file_base(entry as never, observed as never);
            expect(adopted.observedBase).toEqual({ value: '42', kind: 'x' });
            expect((await save('undo-typing-display-confirmed', adopted as never)).success).toBe(true);
        });

        it('checks the kind of a file value the Undo observed with no kind', async () => {
            // Replay records the file's 73 from text alone; another program
            // then re-stores it as the text "73".
            const { entry, save, tail, rewrite_again } = await undo_saved_typing(
                (row) => row.replace('><v>42</v></c>', '><v>73</v></c>'),
            );
            expect(entry).toMatchObject({ value: '', base: '42', baseKind: 'n', observedBase: { value: '73' } });
            await rewrite_again('<c r="A4"><v>73</v></c>', '<c r="A4" t="inlineStr"><is><t>73</t></is></c>');
            const refused = await save('undo-typing-later-kind', entry);
            expect(refused).toMatchObject({
                success: false,
                rejection: { reason: 'baseMismatch', observedBases: { '3:0': { value: '73', kind: 't' } } },
            });
            expect(tail()).toContain('<t>73</t>');
        });

        it('still saves the Undo when another program only re-stored the same number', async () => {
            const { entry, save, tail } = await undo_saved_typing(
                (row) => row.replace('><v>42</v></c>', '><v>42.0</v></c>'),
            );
            expect((await save('undo-typing-save', entry)).success).toBe(true);
            expect(tail()).not.toContain('<v>42');
        });

        it('still refuses the Undo when another program changed the digits', async () => {
            const { entry, save, tail } = await undo_saved_typing(
                (row) => row.replace('><v>42</v></c>', ' t="inlineStr"><is><t>73</t></is></c>'),
            );
            // As before: the prepared file side already names 73, so the
            // Undo lands as a visible conflict over it.
            expect(entry).toMatchObject({ value: '', base: '42', observedBase: { value: '73' } });
            const without_observation = { ...entry } as Record<string, unknown>;
            delete without_observation.observedBase;
            const refused = await save('undo-typing-save', without_observation);
            expect(refused).toMatchObject({ success: false, rejection: { reason: 'baseMismatch', keys: ['3:0'] } });
            expect(tail()).toContain('<t>73</t>');
        });
    });

    it('checks a saved row an older version recorded by what Save wrote its values as', async () => {
        // Receipts from before value kinds keep each value's text. Save writes
        // that text the way the writer classifies it, so most rows still
        // verify; one whose kind depended on the version that saved it can't.
        const people = { sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') };
        /** Save `value` as a new row, then Save its removal from a draft an older version left. */
        const remove_with_older_receipt = async (prefix: string, value: string, retype = false) => {
            const saving = await open_ready_xlsx(file_path, versioned_state_store({}));
            const assignment = await save_appended_row(saving, prefix, value);
            controller_of(saving).dispose();
            await controller_of(saving).drain();
            const { valueKinds: _, rowXmlDigest: _digest, ...older_row } = assignment.savedRow!;
            const removal = {
                appendHistoryId: assignment.pendingRowId,
                sourceRow: assignment.sourceRow,
                savedFingerprint: saved_row_snapshot_fingerprint(older_row),
                savedRow: older_row,
            };
            if (retype) {
                const zip = ZipPackage.open(bytes);
                const xml = Buffer.from(zip.read('/xl/worksheets/sheet1.xml')!).toString('utf8');
                const changed = xml.replace(
                    new RegExp(`(<c r="A${assignment.sourceRow + 1}"(?: s="\\d+")?)><v>${value}</v></c>`),
                    `$1 t="inlineStr"><is><t>${value}</t></is></c>`,
                );
                expect(changed).not.toBe(xml);
                zip.replace('/xl/worksheets/sheet1.xml', Buffer.from(changed, 'utf8'));
                bytes = zip.write();
            }
            const panel = await open_ready_xlsx(file_path, versioned_state_store({
                pendingEdits: [{
                    ...people,
                    cells: {},
                    formatTemplates: [],
                    appendedRows: [],
                    tailRemovals: [removal],
                }],
            }));
            const before = new Uint8Array(bytes);
            // What Undo asks first, with the authority the draft carried.
            const validation_session = await request_edit_session_when_available(panel, `${prefix}-validate-edit`);
            await panel.__receive({
                type: 'validateTailRemovalReplay',
                requestId: `${prefix}-validate`,
                editSessionId: validation_session,
                sourceGeneration: latest_snapshot(panel).sourceGeneration,
                worksheets: [{ sheetIndex: 0, ...people, removals: [{
                    appendHistoryId: removal.appendHistoryId,
                    sourceRow: removal.sourceRow,
                    savedFingerprint: removal.savedFingerprint,
                }] }],
            });
            await panel.__receive({ type: 'releaseEditSession', editSessionId: validation_session });
            const validation = panel.__messages.find((message) => (
                typeof message === 'object'
                && message !== null
                && (message as { type?: unknown }).type === 'tailRemovalReplayValidated'
                && (message as { requestId?: unknown }).requestId === `${prefix}-validate`
            )) as { valid?: boolean; reason?: string; tailRemovalId?: string } | undefined;
            const session = await request_edit_session_when_available(panel, `${prefix}-remove-edit`);
            await panel.__receive({
                type: 'saveCsv',
                operation: workbook_request(session, `${prefix}-remove`, save_worksheet({
                    edits: {},
                    dirtyEdits: {},
                    structuralChanges: {
                        formatTemplates: [],
                        appendedRows: [],
                        tailRemovals: [removal],
                        conflicts: [],
                    },
                })),
            });
            await wait_for_observable(() => save_results(panel).some(
                (result) => result.lifecycle?.operation?.saveRequestId === `${prefix}-remove`
                    || (result.lifecycle as { correlation?: { saveRequestId?: string } }).correlation
                        ?.saveRequestId === `${prefix}-remove`,
            ));
            const result = save_results(panel).at(-1)!;
            controller_of(panel).dispose();
            await controller_of(panel).drain();
            return {
                result,
                unchanged: Buffer.from(bytes).equals(before),
                validation: validation === undefined ? undefined : {
                    valid: validation.valid,
                    reason: validation.reason,
                    tailRemovalId: validation.tailRemovalId === removal.appendHistoryId ? 'this row' : validation.tailRemovalId,
                },
            };
        };

        const number = await remove_with_older_receipt('older-number', '42');
        expect(number.validation).toEqual({ valid: true, reason: undefined, tailRemovalId: undefined });
        expect(number.result).toMatchObject({ success: true });
        expect(number.unchanged).toBe(false);

        // A number another program stored again as text is still a change.
        const retyped = await remove_with_older_receipt('older-retyped', '42', true);
        expect(retyped.validation).toEqual({ valid: false, reason: 'changed', tailRemovalId: 'this row' });
        expect(retyped.result).toMatchObject({
            success: false,
            rejection: { reason: 'structuralConflict', structuralReason: 'savedSuffixChanged' },
        });
        expect(retyped.unchanged).toBe(true);

        // 10^18 has 19 digits counting its zeros, which versions before
        // 2026-11-14 wrote as text: what this one was can't be checked.
        const long = await remove_with_older_receipt('older-long', '1000000000000000000');
        expect(long.validation).toEqual({ valid: false, reason: 'olderReceipt', tailRemovalId: 'this row' });
        expect(long.result).toMatchObject({
            success: false,
            rejection: { reason: 'structuralConflict', structuralReason: 'savedRowUnverifiable' },
        });
        expect(long.unchanged).toBe(true);
    });

    it('checks a saved row by a receipt #479 recorded, and keeps it when that receipt cannot tell', async () => {
        // #479's receipts hold a bare digest of the row as it compared it.
        // Such a receipt never saw a range-spelled one-cell link: a Save
        // that appended into one and a link added after leave the same bytes.
        const people = { sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') };
        const remove_with_first_form_receipt = async (prefix: string, rewrite?: (xml: string) => string) => {
            const saving = await open_ready_xlsx(file_path, versioned_state_store({}));
            const assignment = await save_appended_row(saving, prefix, 'CO2');
            controller_of(saving).dispose();
            await controller_of(saving).drain();
            const digest = assignment.savedRow!.rowXmlDigest!;
            expect(digest.startsWith(ROW_DIGEST_PREFIX)).toBe(true);
            // This row has no height, flag or link either form reads apart,
            // so #479 recorded the same hash without the mark.
            const savedRow = { ...assignment.savedRow!, rowXmlDigest: digest.slice(ROW_DIGEST_PREFIX.length) };
            const removal = {
                appendHistoryId: assignment.pendingRowId,
                sourceRow: assignment.sourceRow,
                savedFingerprint: saved_row_snapshot_fingerprint(savedRow),
                savedRow,
            };
            if (rewrite !== undefined) {
                const zip = ZipPackage.open(bytes);
                const xml = Buffer.from(zip.read('/xl/worksheets/sheet1.xml')!).toString('utf8');
                zip.replace('/xl/worksheets/sheet1.xml', Buffer.from(rewrite(xml), 'utf8'));
                bytes = zip.write();
            }
            const panel = await open_ready_xlsx(file_path, versioned_state_store({
                pendingEdits: [{
                    ...people, cells: {}, formatTemplates: [], appendedRows: [], tailRemovals: [removal],
                }],
            }));
            const before = new Uint8Array(bytes);
            const session = await request_edit_session_when_available(panel, `${prefix}-remove-edit`);
            await panel.__receive({
                type: 'saveCsv',
                operation: workbook_request(session, `${prefix}-remove`, save_worksheet({
                    edits: {},
                    dirtyEdits: {},
                    structuralChanges: {
                        formatTemplates: [], appendedRows: [], tailRemovals: [removal], conflicts: [],
                    },
                })),
            });
            await wait_for_observable(() => save_results(panel).some(
                (result) => result.lifecycle?.operation?.saveRequestId === `${prefix}-remove`
                    || (result.lifecycle as { correlation?: { saveRequestId?: string } }).correlation
                        ?.saveRequestId === `${prefix}-remove`,
            ));
            const result = save_results(panel).at(-1)!;
            controller_of(panel).dispose();
            await controller_of(panel).drain();
            return { result, unchanged: Buffer.from(bytes).equals(before) };
        };

        const untouched = await remove_with_first_form_receipt('first-form');
        expect(untouched.result).toMatchObject({ success: true });
        expect(untouched.unchanged).toBe(false);

        const linked = await remove_with_first_form_receipt('first-form-linked', (xml) => xml.replace(
            '</sheetData>',
            '</sheetData><hyperlinks><hyperlink ref="A4:A4" location="People!A1"/></hyperlinks>',
        ));
        expect(linked.result).toMatchObject({
            success: false,
            rejection: { reason: 'structuralConflict', structuralReason: 'savedRowUnverifiable' },
        });
        expect(linked.unchanged).toBe(true);

        // The reader now shows a label-only one-cell range as the cell's text
        // and link. That form still can't tell, so the row is kept the same
        // way. (The row kept above holds row 4, so this one was appended at 5.)
        const labelled = await remove_with_first_form_receipt('first-form-labelled', (xml) => xml.replace(
            /<hyperlinks>.*<\/hyperlinks>/,
            '<hyperlinks><hyperlink ref="A4:A4" location="People!A1"/>'
                + '<hyperlink ref="B5:B5" location="People!A1" display="Label"/></hyperlinks>',
        ));
        expect(labelled.result).toMatchObject({
            success: false,
            rejection: { reason: 'structuralConflict', structuralReason: 'savedRowUnverifiable' },
        });
        expect(labelled.unchanged).toBe(true);
    });

    describe('a one-cell link just below the data', () => {
        const sheet_part = '/xl/worksheets/sheet1.xml';
        const sheet = () => Buffer.from(ZipPackage.open(bytes).read(sheet_part)!).toString('utf8');
        const link_element = () => /<hyperlink [^>]*\/>/.exec(sheet())?.[0];
        const add_link = (ref: string) => {
            const zip = ZipPackage.open(bytes);
            zip.replace(sheet_part, Buffer.from(sheet().replace(
                '</sheetData>',
                `</sheetData><hyperlinks><hyperlink ref="${ref}" location="Inventory!A1"`
                    + ' tooltip="Jump to inventory" display="Inventory"/></hyperlinks>',
            ), 'utf8'));
            bytes = zip.write();
        };
        const save = async (
            panel: Awaited<ReturnType<typeof open_ready_xlsx>>, id: string, structural: unknown, held?: string,
            cells: Record<string, unknown> = { edits: {}, dirtyEdits: {} },
        ) => {
            const session = held ?? await request_edit_session_when_available(panel, `${id}-edit`);
            await panel.__receive({
                type: 'saveCsv',
                operation: workbook_request(session, id, save_worksheet({
                    ...cells,
                    ...(structural === undefined ? {} : { structuralChanges: structural }),
                })),
            });
            const result = () => save_results(panel).find((r) => (
                r.lifecycle?.operation?.saveRequestId
                ?? (r.lifecycle as { correlation?: { saveRequestId?: string } }).correlation?.saveRequestId
            ) === id);
            await wait_for_observable(() => result() !== undefined);
            return result()!;
        };
        const save_blank_append = async (panel: Awaited<ReturnType<typeof open_ready_xlsx>>, prefix: string) => {
            const session = await request_edit_session_when_available(panel, `${prefix}-append-edit`);
            await panel.__receive({
                type: 'requestAppendRows',
                requestId: `${prefix}-append`,
                editSessionId: session,
                worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                sourceGeneration: latest_snapshot(panel).sourceGeneration,
                count: 1,
            });
            const admission = panel.__messages.find((message) => (
                typeof message === 'object'
                && message !== null
                && (message as { type?: unknown }).type === 'appendRowsResult'
                && (message as { requestId?: unknown }).requestId === `${prefix}-append`
            )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
            expect(admission.granted, admission.reason).toBe(true);
            await panel.__receive({
                type: 'settleRowAdmission', requestId: `${prefix}-append`, editSessionId: session, accepted: true,
            });
            const result = await save(panel, `${prefix}-save-append`, {
                formatTemplates: [admission.formatTemplate!],
                appendedRows: [{
                    id: admission.rowIds![0], cells: {}, formatTemplateId: admission.formatTemplate!.id, createdOrder: 1,
                }],
                tailRemovals: [],
                appendBasis: admission.appendBasis!,
                conflicts: [],
            }, session);
            expect(result.success).toBe(true);
            return result.receipt!.appendedRows[0];
        };

        // Excel reads `B4:B4` as the same one cell as `B4`. Taken as a range,
        // it left row 4 looking empty, so a blank append landed on the link;
        // after Save the row's receipt included the link, and Undo then Save
        // deleted it with the row.
        it.each(['B4:B4', 'A4:A4', ' B04 ', 'B4'])(
            'keeps a link spelled %s through a blank append, Save, Undo and Save',
            async (ref) => {
                add_link(ref);
                const linked = link_element();
                const panel = await open_ready_xlsx(file_path);
                const assignment = await save_blank_append(panel, 'below-link');
                const appended_below = sheet().includes('<row r="5"');
                expect(link_element()).toBe(linked);
                const undo = await save(panel, 'below-link-undo', {
                    formatTemplates: [], appendedRows: [], conflicts: [],
                    tailRemovals: [{
                        appendHistoryId: assignment.pendingRowId, sourceRow: assignment.sourceRow,
                        savedFingerprint: assignment.savedFingerprint, savedRow: assignment.savedRow!,
                    }],
                });
                expect(undo.success).toBe(true);
                expect(link_element()).toBe(linked);
                expect(appended_below).toBe(true);
                expect(sheet()).not.toContain('<row r="5"');
            },
        );

        it.each(['a 2:-marked digest', 'no digest'] as const)(
            'keeps a row an earlier version appended onto a range-spelled one-cell link (receipt with %s)',
            async (form) => {
                // Versions before this one appended onto such a link. A digest
                // they recorded includes it as part of the row, and an older
                // receipt never looked. The writer never spells a one-cell
                // link as a range, so the link was there first.
                const saving = await open_ready_xlsx(file_path, versioned_state_store({}));
                const assignment = await save_blank_append(saving, 'onto-link');
                controller_of(saving).dispose();
                await controller_of(saving).drain();
                expect(assignment.sourceRow).toBe(3);
                add_link('B4:B4');
                const { valueKinds: _kinds, rowXmlDigest: _digest, ...older_row } = assignment.savedRow!;
                let savedRow: typeof assignment.savedRow & object = older_row;
                if (form === 'a 2:-marked digest') {
                    const digest = xlsx_saved_append_row_reader(bytes, 0, [{ source_row_count: 4, column_count: 4 }])
                        .digest_at(0);
                    expect(digest?.startsWith(ROW_DIGEST_PREFIX)).toBe(true);
                    expect(digest).not.toBe(assignment.savedRow!.rowXmlDigest);
                    savedRow = { ...assignment.savedRow!, rowXmlDigest: digest! };
                }
                const removal = {
                    appendHistoryId: assignment.pendingRowId,
                    sourceRow: assignment.sourceRow,
                    savedFingerprint: saved_row_snapshot_fingerprint(savedRow),
                    savedRow,
                };
                const people = { sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') };
                const panel = await open_ready_xlsx(file_path, versioned_state_store({
                    pendingEdits: [{
                        ...people, cells: {}, formatTemplates: [], appendedRows: [], tailRemovals: [removal],
                    }],
                }));
                const before = new Uint8Array(bytes);
                // What Undo asks first, with the authority the draft carried.
                const validation_session = await request_edit_session_when_available(panel, 'onto-link-validate-edit');
                await panel.__receive({
                    type: 'validateTailRemovalReplay',
                    requestId: 'onto-link-validate',
                    editSessionId: validation_session,
                    sourceGeneration: latest_snapshot(panel).sourceGeneration,
                    worksheets: [{ sheetIndex: 0, ...people, removals: [{
                        appendHistoryId: removal.appendHistoryId,
                        sourceRow: removal.sourceRow,
                        savedFingerprint: removal.savedFingerprint,
                    }] }],
                });
                await panel.__receive({ type: 'releaseEditSession', editSessionId: validation_session });
                expect(panel.__messages.find((message) => (
                    typeof message === 'object'
                    && message !== null
                    && (message as { type?: unknown }).type === 'tailRemovalReplayValidated'
                    && (message as { requestId?: unknown }).requestId === 'onto-link-validate'
                ))).toMatchObject({ valid: false, reason: 'olderReceipt', tailRemovalId: removal.appendHistoryId });
                const result = await save(panel, 'onto-link-remove', {
                    formatTemplates: [], appendedRows: [], tailRemovals: [removal], conflicts: [],
                });
                expect(result).toMatchObject({
                    success: false,
                    rejection: { reason: 'structuralConflict', structuralReason: 'savedRowUnverifiable' },
                });
                expect(Buffer.from(bytes).equals(before)).toBe(true);
                expect(link_element()).toContain('ref="B4:B4"');

                // The conflict notice says why without blaming value types,
                // and cancelling the removal lets an ordinary edit save.
                const conflicts = [{
                    reason: 'savedRowUnverifiable' as const,
                    pendingRowIds: [],
                    tailRemovalIds: [removal.appendHistoryId],
                }];
                const pending = create_pending_row_store({ session_id: 'webview' });
                expect(commit_staged_transaction([pending.stage_replace('webview', pending.snapshot(), {
                    ...pending.snapshot(), tailRemovals: [removal], conflicts,
                })!])).toBe(true);
                const [notice] = pending_change_notices({
                    singleTable: false,
                    activeSheetIndex: 0,
                    worksheets: [{ name: 'People', columnNames: [] }],
                    refusals: [],
                    dismissed: new Set(),
                    conflicts: { worksheetKey: 'People', items: pending.snapshot().conflicts, columnValuesLost: 0 },
                });
                expect(notice.sentences).toEqual([
                    'A row to be removed was saved by an older version of Table Viewer, '
                        + "and what it recorded can't show that the row is safe to remove.",
                ]);
                const cancel = notice.actions.find((action) => action.label === 'Cancel affected row removals')?.intent;
                if (cancel?.kind !== 'cancelTailRemovals') throw new Error('Missing cancellation action');
                expect(pending.replace_tail_removals('webview', tail_removals_after_cancellation(
                    pending.snapshot().tailRemovals,
                    new Set(cancel.tailRemovalIds),
                )!)).toBe(true);
                expect(pending.snapshot()).toMatchObject({ tailRemovals: [], conflicts: [] });
                const keep_session = await request_edit_session_when_available(panel, 'onto-link-keep-edit');
                await panel.__receive({
                    type: 'saveCsv',
                    operation: workbook_request(keep_session, 'onto-link-keep', save_worksheet({
                        structuralChanges: pending.snapshot(),
                    })),
                });
                const kept = () => save_results(panel).find((r) => (
                    r.lifecycle?.operation?.saveRequestId
                    ?? (r.lifecycle as { correlation?: { saveRequestId?: string } }).correlation?.saveRequestId
                ) === 'onto-link-keep');
                await wait_for_observable(() => kept() !== undefined);
                expect(kept()?.success).toBe(true);
                expect(sheet()).toContain('Alicia');
                expect(sheet()).toContain('<row r="4"');
                expect(link_element()).toContain('ref="B4:B4"');
            },
        );

        // With no `<c r="B4">`, the link's display is B4's text however its
        // ref is spelled, and Save treats the link as B4's own.
        describe.each(['B4', 'B4:B4', 'b4:b4', '$B$4:$B$4', 'B04:B04'])('spelled %s, holding the cell\'s label', (ref) => {
            const shown_link = { kind: 'internal' as const, location: 'Inventory!A1', tooltip: 'Jump to inventory' };
            const link_elements = () => sheet().match(/<hyperlink [^>]*\/>/g) ?? [];
            const b4 = async () => (await parse_xlsx(bytes)).data.sheets[0].rows[3]?.[1];
            const save_b4 = async (id: string, entry: Record<string, unknown>, edits: Record<string, string> = {}) => {
                const panel = await open_ready_xlsx(file_path);
                return save(panel, id, undefined, undefined, { edits, dirtyEdits: { '3:1': entry } });
            };

            it('keeps the link and its spelling when another cell is saved', async () => {
                add_link(ref);
                const linked = link_element();
                const panel = await open_ready_xlsx(file_path);
                const result = await save(panel, 'other-cell', undefined, undefined, {});
                expect(result.success).toBe(true);
                expect(sheet()).toContain('Alicia');
                expect(link_elements()).toEqual([linked]);
                expect(sheet()).not.toContain('<c r="B4"');
                expect(await b4()).toMatchObject({ raw: 'Inventory', hyperlink: shown_link });
            });

            it('keeps the link and its spelling when its label is typed over', async () => {
                add_link(ref);
                const linked = link_element();
                const result = await save_b4('label', { value: 'Stock', base: 'Inventory' }, { '3:1': 'Stock' });
                expect(result.success).toBe(true);
                expect(link_elements()).toEqual([linked]);
                expect(await b4()).toMatchObject({ raw: 'Stock', hyperlink: shown_link });
            });

            it('replaces the link with one element that keeps the label', async () => {
                add_link(ref);
                const result = await save_b4('replace', {
                    value: 'Inventory', base: 'Inventory',
                    link: { kind: 'internal', location: 'People!A1' }, baseLink: shown_link,
                });
                expect(result.success).toBe(true);
                expect(link_elements()).toEqual(['<hyperlink ref="B4" location="People!A1" display="Inventory"/>']);
                expect(await b4()).toMatchObject({
                    raw: 'Inventory', hyperlink: { kind: 'internal', location: 'People!A1' },
                });
            });

            it('removes the link and keeps its label as the cell\'s value', async () => {
                add_link(ref);
                const result = await save_b4('remove', {
                    value: 'Inventory', base: 'Inventory', link: null, baseLink: shown_link,
                });
                expect(result.success).toBe(true);
                expect(link_elements()).toEqual([]);
                const cell = await b4();
                expect(cell?.raw).toBe('Inventory');
                expect(cell?.hyperlink).toBeUndefined();
            });
        });
    });

    it('refuses to remove a saved row with a range link when the worksheet relationships do not parse', async () => {
        const { panel, validate } = await rewrite_saved_row(
            'CO2', 0, '</sheetData>',
            '</sheetData><hyperlinks><hyperlink ref="A4:A4" r:id="rId9"/></hyperlinks>',
        );
        // The receipt saw no link; and now nothing can say where this one goes.
        const zip = ZipPackage.open(bytes);
        zip.add('/xl/worksheets/_rels/sheet1.xml.rels', Buffer.from('<broken/>'));
        const before_change = latest_snapshot(panel).sourceGeneration;
        bytes = zip.write();
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== before_change);
        expect(await validate('broken-rels')).toMatchObject({ valid: false });
    });

    it('keeps saved-row authority while its worksheet is temporarily absent', async () => {
        const panel = await open_ready_xlsx(file_path, versioned_state_store({}));
        const restoration = await prepare_saved_row_restoration(panel, 'missing-sheet');
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: restoration.restoreRequestId,
            editSessionId: restoration.restoreSession,
            accepted: false,
        });
        await panel.__receive({
            type: 'requestEditSession',
            requestId: 'missing-sheet-visit-inventory',
            sheetIndex: 1,
            sheetName: 'Inventory',
            worksheetId: worksheet_identity_key('2', 'Inventory'),
        });
        expect(latest_edit_session(panel)?.editSessionId).toBe(restoration.restoreSession);
        await panel.__receive({
            type: 'retainedSavedAppendAuthoritiesChanged',
            authorities: [{
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                appendHistoryIds: [restoration.assignment.pendingRowId],
                pendingRowIds: [],
            }],
        });

        const complete_workbook = bytes;
        bytes = drop_first_sheet(bytes);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => !sheet_names(panel).includes('People'));
        await panel.__receive({
            type: 'retainedSavedAppendAuthoritiesChanged',
            authorities: [],
        });

        bytes = swap_sheet_order(complete_workbook);
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => sheet_names(panel)[1] === 'People');
        await panel.__receive({
            type: 'requestRestoreSavedRows',
            requestId: 'missing-sheet-restore-retry',
            editSessionId: restoration.restoreSession,
            // The history target still carries People's old index. Its stable
            // worksheet ID is authoritative after the sheet returns at index 1.
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            appendHistoryIds: [restoration.assignment.pendingRowId],
            formatTemplateIds: [`restored-format:${restoration.assignment.pendingRowId}`],
        });
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'restoreSavedRowsResult',
            requestId: 'missing-sheet-restore-retry',
            granted: true,
        }));
    });

    it('rejects a partial publication of one accepted saved-row restoration batch', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'append-edit', sheetIndex: 0 });
        const append_session = latest_edit_session(panel)!.editSessionId!;
        const initial = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append-two-for-restore',
            editSessionId: append_session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: initial.sourceGeneration,
            count: 2,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'append-two-for-restore'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'append-two-for-restore',
            editSessionId: append_session,
            accepted: true,
        });
        const original_rows = admission.rowIds!.map((id, index) => ({
            id,
            cells: { 0: { value: `saved-${index}`, valueEditOrder: index + 1 } },
            formatTemplateId: admission.formatTemplate!.id,
            createdOrder: index + 1,
        }));
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(append_session, 'save-two-for-restore', save_worksheet({
                edits: {},
                dirtyEdits: {},
                structuralChanges: {
                    formatTemplates: [admission.formatTemplate!],
                    appendedRows: original_rows,
                    tailRemovals: [],
                    appendBasis: admission.appendBasis!,
                    conflicts: [],
                },
            })),
        });
        await wait_for_observable(() => save_results(panel).some(
            (result) => result.lifecycle.operation.saveRequestId === 'save-two-for-restore',
        ));
        const append_result = save_results(panel).find(
            (result) => result.lifecycle.operation.saveRequestId === 'save-two-for-restore',
        )!;
        expect(append_result.success).toBe(true);
        const assignments = append_result.receipt!.appendedRows;
        expect(assignments).toHaveLength(2);

        const remove_session = await request_edit_session_when_available(panel, 'remove-edit');
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(remove_session, 'remove-two-for-restore', save_worksheet({
                edits: {},
                dirtyEdits: {},
                structuralChanges: {
                    formatTemplates: [],
                    appendedRows: [],
                    tailRemovals: assignments.map((assignment) => ({
                        appendHistoryId: assignment.pendingRowId,
                        sourceRow: assignment.sourceRow,
                        savedFingerprint: assignment.savedFingerprint,
                        savedRow: assignment.savedRow!,
                    })),
                    conflicts: [],
                },
            })),
        });
        await wait_for_observable(() => save_results(panel).some(
            (result) => result.lifecycle.operation.saveRequestId === 'remove-two-for-restore',
        ));
        expect(save_results(panel).find(
            (result) => result.lifecycle.operation.saveRequestId === 'remove-two-for-restore',
        )?.success).toBe(true);

        const restore_session = await request_edit_session_when_available(panel, 'restore-edit');
        const restored_source = latest_snapshot(panel);
        // The window names each restored row's template, and the host labels
        // the format it owns with that name. A request without names, with a
        // name outside the restored-format namespace, or with one name for two
        // different formats is refused before anything is reserved.
        expect(JSON.stringify(assignments[0].savedRow!.format))
            .not.toBe(JSON.stringify(assignments[1].savedRow!.format));
        const refused_restoration = async (
            request_id: string,
            format_template_ids: unknown,
        ) => {
            await panel.__receive({
                type: 'requestRestoreSavedRows',
                requestId: request_id,
                editSessionId: restore_session,
                worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                sourceGeneration: restored_source.sourceGeneration,
                appendHistoryIds: admission.rowIds!,
                formatTemplateIds: format_template_ids,
            } as unknown as Extract<import('../types').WebviewMessage, { type: 'requestRestoreSavedRows' }>);
            await controller_of(panel).drain();
            return panel.__messages.find((message) => (
                typeof message === 'object'
                && message !== null
                && (message as { type?: unknown }).type === 'restoreSavedRowsResult'
                && (message as { requestId?: unknown }).requestId === request_id
            )) as Extract<import('../types').HostMessage, { type: 'restoreSavedRowsResult' }>;
        };
        expect((await refused_restoration('restore-without-template-ids', undefined)).granted)
            .toBe(false);
        expect((await refused_restoration(
            'restore-short-template-ids',
            [`restored-format:${admission.rowIds![0]}`],
        )).granted).toBe(false);
        expect((await refused_restoration(
            'restore-foreign-template-ids',
            admission.rowIds!.map(() => admission.formatTemplate!.id),
        )).granted).toBe(false);
        const shared = await refused_restoration(
            'restore-one-id-two-formats',
            admission.rowIds!.map(() => `restored-format:${admission.rowIds![0]}`),
        );
        expect(shared).toMatchObject({
            granted: false,
            reason: 'A saved row format identity conflicts with current pending work.',
        });
        await panel.__receive({
            type: 'requestRestoreSavedRows',
            requestId: 'restore-two-row-batch',
            editSessionId: restore_session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: restored_source.sourceGeneration,
            appendHistoryIds: admission.rowIds!,
            formatTemplateIds: admission.rowIds!.map((id) => `restored-format:${id}`),
        });
        const restoration = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'restoreSavedRowsResult'
            && (message as { requestId?: unknown }).requestId === 'restore-two-row-batch'
        )) as Extract<import('../types').HostMessage, { type: 'restoreSavedRowsResult' }>;
        expect(restoration.granted, restoration.reason).toBe(true);
        const basis_only = {
            formatTemplates: [],
            appendedRows: [],
            tailRemovals: [],
            appendBasis: restoration.appendBasis!,
            conflicts: [],
        };
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: restore_session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                ...basis_only,
            },
        });
        await controller_of(panel).drain();
        expect(panel.__messages).not.toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: restore_session,
            sequence: 1,
        });
        expect(state.get_state(file_path).pendingEdits).toBeUndefined();

        const basis_save_count = save_results(panel).length;
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(
                restore_session,
                'save-unsettled-restoration-basis',
                save_worksheet({
                    edits: {},
                    dirtyEdits: {},
                    structuralChanges: basis_only,
                }),
            ),
        });
        await wait_for_observable(() => save_results(panel).length > basis_save_count);
        expect(save_results(panel).at(-1)?.success).toBe(false);

        await panel.__receive({
            type: 'prepareHistoryReplay',
            request: {
                requestId: 'replay-unsettled-restoration-basis',
                replayId: 'replay-unsettled-restoration-basis',
                cells: [],
                highlights: [],
                structures: [{
                    ordinal: 0,
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    expected: {
                        formatTemplates: [],
                        appendedRows: [],
                        tailRemovals: [],
                        conflicts: [],
                    },
                    desired: basis_only,
                }],
                focus: {
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    sourceRowStart: 2,
                    sourceRowEnd: 2,
                    sourceColumnStart: 0,
                    sourceColumnEnd: 0,
                },
            },
        });
        // A slot with no Pending Rows holds no append basis, so replay drops the
        // one this request names instead of leasing it: nothing a replay
        // prepares can carry the unsettled restoration's authority.
        const basis_only_prepared = () => panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepared'
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'replay-unsettled-restoration-basis'
        )) as Extract<import('../types').HostMessage, { type: 'historyReplayPrepared' }> | undefined;
        await wait_for_observable(() => basis_only_prepared() !== undefined);
        const normalized = basis_only_prepared()!.prepared;
        expect(normalized.structures).toHaveLength(1);
        expect(normalized.structures![0].desired.appendBasis).toBeUndefined();
        expect(normalized.structures![0].desired.appendedRows).toEqual([]);
        await panel.__receive({
            type: 'abandonHistoryReplay',
            request: {
                requestId: normalized.requestId,
                replayId: normalized.replayId,
                leaseId: normalized.leaseId,
            },
        });
        const restored_templates = assignments.map((assignment) => {
            const format = assignment.savedRow!.format;
            return {
                id: `restored-format:${assignment.pendingRowId}`,
                format,
            };
        });
        const restored_rows = assignments.map((assignment, index) => ({
            id: assignment.pendingRowId,
            cells: assignment.savedRow!.cells,
            formatTemplateId: restored_templates[index].id,
            createdOrder: index + 1,
        }));
        const changes = {
            sheetIndex: 0,
            sheetName: 'People',
            worksheetId: worksheet_identity_key('1', 'People'),
            cells: {},
            formatTemplates: restored_templates,
            appendedRows: restored_rows,
            tailRemovals: [],
            appendBasis: restoration.appendBasis!,
            conflicts: [],
        };
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: restore_session,
            sequence: 1,
            changes,
        });
        await controller_of(panel).drain();
        expect(panel.__messages).not.toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: restore_session,
            sequence: 1,
        });
        expect(state.get_state(file_path).pendingEdits).toBeUndefined();
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'restore-two-row-batch',
            editSessionId: restore_session,
            accepted: false,
        });

        await panel.__receive({
            type: 'requestRestoreSavedRows',
            requestId: 'restore-two-row-batch-retry',
            editSessionId: restore_session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: restored_source.sourceGeneration,
            appendHistoryIds: admission.rowIds!,
            formatTemplateIds: admission.rowIds!.map((id) => `restored-format:${id}`),
        });
        const retry = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'restoreSavedRowsResult'
            && (message as { requestId?: unknown }).requestId === 'restore-two-row-batch-retry'
        )) as Extract<import('../types').HostMessage, { type: 'restoreSavedRowsResult' }>;
        expect(retry.granted, retry.reason).toBe(true);
        const accepted_changes = { ...changes, appendBasis: retry.appendBasis! };
        await panel.__receive({
            type: 'prepareHistoryReplay',
            request: {
                requestId: 'mixed-restoration-prepare',
                replayId: 'mixed-restoration-replay',
                rowAdmissionRequestIds: ['restore-two-row-batch-retry'],
                cells: [{
                    ordinal: 0,
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    sourceRow: 0,
                    sourceColumn: 0,
                    overlay: { kind: 'absent' },
                }],
                highlights: [],
                structures: [{
                    ordinal: 0,
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    expected: {
                        formatTemplates: [],
                        appendedRows: [],
                        tailRemovals: [],
                        conflicts: [],
                    },
                    desired: accepted_changes,
                }],
                focus: {
                    worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
                    sourceRowStart: 0,
                    sourceRowEnd: 0,
                    sourceColumnStart: 0,
                    sourceColumnEnd: 0,
                },
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepared'
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'mixed-restoration-replay'
        )));
        const mixed_prepared = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayPrepared'
            && (message as { prepared?: { replayId?: unknown } }).prepared?.replayId
                === 'mixed-restoration-replay'
        )) as Extract<import('../types').HostMessage, { type: 'historyReplayPrepared' }>;
        await panel.__receive({
            type: 'commitHistoryReplay',
            request: {
                requestId: mixed_prepared.prepared.requestId,
                replayId: mixed_prepared.prepared.replayId,
                leaseId: mixed_prepared.prepared.leaseId,
                mutationId: 'mixed-restoration-mutation',
                cells: [{ ordinal: 0, entry: null }],
                highlights: [],
                structures: [{ ordinal: 0 }],
            },
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'historyReplayCommitted'
            && (message as { committed?: { replayId?: unknown } }).committed?.replayId
                === 'mixed-restoration-replay'
        )));
        expect(state.get_state(file_path).pendingEdits?.[0]?.appendedRows)
            .toEqual(restored_rows);
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: restore_session,
            sequence: 1,
            changes: { ...accepted_changes, appendedRows: [restored_rows[0]] },
        });
        await controller_of(panel).drain();
        expect(panel.__messages).not.toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: restore_session,
            sequence: 1,
        });
        expect(state.get_state(file_path).pendingEdits?.[0]?.appendedRows)
            .toEqual(restored_rows);

        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: restore_session,
            sequence: 1,
            changes: accepted_changes,
        });
        await controller_of(panel).drain();
        expect(panel.__messages).toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: restore_session,
            sequence: 1,
        });
        expect(state.get_state(file_path).pendingEdits?.[0]?.appendedRows)
            .toEqual(restored_rows);

        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: restore_session,
            sequence: 2,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                formatTemplates: [],
                appendedRows: [],
                tailRemovals: [],
                conflicts: [],
            },
        });
        await controller_of(panel).drain();
        expect(panel.__messages).toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: restore_session,
            sequence: 2,
        });
        expect(state.get_state(file_path).pendingEdits).toBeUndefined();

        await panel.__receive({
            type: 'requestRestoreSavedRows',
            requestId: 'restore-two-row-batch-again',
            editSessionId: restore_session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            appendHistoryIds: admission.rowIds!,
            formatTemplateIds: admission.rowIds!.map((id) => `restored-format:${id}`),
        });
        const repeated = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'restoreSavedRowsResult'
            && (message as { requestId?: unknown }).requestId
                === 'restore-two-row-batch-again'
        )) as Extract<import('../types').HostMessage, { type: 'restoreSavedRowsResult' }>;
        expect(repeated.granted, repeated.reason).toBe(true);
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'restore-two-row-batch-again',
            editSessionId: restore_session,
            accepted: true,
        });
        const repeated_changes = {
            ...accepted_changes,
            appendBasis: repeated.appendBasis!,
        };
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: restore_session,
            sequence: 3,
            changes: { ...repeated_changes, appendedRows: [restored_rows[0]] },
        });
        await controller_of(panel).drain();
        expect(panel.__messages).not.toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: restore_session,
            sequence: 3,
        });
        expect(state.get_state(file_path).pendingEdits).toBeUndefined();

        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: restore_session,
            sequence: 3,
            changes: repeated_changes,
        });
        await controller_of(panel).drain();
        expect(panel.__messages).toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: restore_session,
            sequence: 3,
        });
        expect(state.get_state(file_path).pendingEdits?.[0]?.appendedRows)
            .toEqual(restored_rows);
    });

    it('readmits an unsaved pending row retained only by history in a new session', async () => {
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'first', sheetIndex: 0 });
        const first_session = latest_edit_session(panel)!.editSessionId!;
        const snapshot = latest_snapshot(panel);
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append-for-history',
            editSessionId: first_session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: snapshot.sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'append-for-history'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'append-for-history',
            editSessionId: first_session,
            accepted: true,
        });
        const row = {
            id: admission.rowIds![0],
            cells: { 0: { value: 'restored by undo', valueEditOrder: 2 } },
            formatTemplateId: admission.formatTemplate!.id,
            createdOrder: 1,
        };
        await panel.__receive({
            type: 'retainedSavedAppendAuthoritiesChanged',
            authorities: [{
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                appendHistoryIds: [],
                pendingRowIds: [row.id],
            }],
        });
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: first_session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                formatTemplates: [],
                appendedRows: [],
                tailRemovals: [],
                conflicts: [],
            },
        });
        await controller_of(panel).drain();
        expect(panel.__messages).toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: first_session,
            sequence: 1,
        });
        await panel.__receive({ type: 'releaseEditSession', editSessionId: first_session });
        await panel.__receive({ type: 'requestEditSession', requestId: 'second', sheetIndex: 0 });
        const second_session = latest_edit_session(panel)!.editSessionId!;
        expect(second_session).not.toBe(first_session);

        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: second_session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                formatTemplates: [admission.formatTemplate!],
                appendedRows: [row],
                tailRemovals: [],
                appendBasis: admission.appendBasis!,
                conflicts: [],
            },
        });
        await controller_of(panel).drain();
        expect(panel.__messages).toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: second_session,
            sequence: 1,
        });
        expect(state.get_state(file_path).pendingEdits?.[0]?.appendedRows)
            .toEqual([row]);
    });

    /**
     * The header receipt can't be applied in place, so the header change
     * settles on the reload's adoption. That reload sees `reshape`'s workbook,
     * where People (worksheet 1), whose header changed, is `moved`. Its ledger
     * must take the committed append basis, or the next publication of that
     * basis is refused as unauthorized.
     */
    async function header_change_through_reshaping_reload(
        reshape: (zip: Uint8Array) => Uint8Array,
        moved: { sheetIndex: number; sheetName: string; sheetNames: string[]; parked?: boolean },
        initial_state: PerFileState = {},
    ) {
        const state = versioned_state_store(initial_state);
        const base_profile = profile_for(file_path);
        let builds = 0;
        const panel = await open_ready_xlsx(file_path, state, {
            ...base_profile,
            async build_source(...args: Parameters<typeof base_profile.build_source>) {
                const built = await base_profile.build_source(...args);
                builds += 1;
                if (builds === 1) {
                    (built as unknown as { set_override(): boolean }).set_override = () => false;
                }
                return built;
            },
        });
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append-before-header',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'append-before-header'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        expect(admission.granted, admission.reason).toBe(true);
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'append-before-header',
            editSessionId: session,
            accepted: true,
        });
        const appended_row = {
            id: admission.rowIds![0],
            cells: {},
            formatTemplateId: admission.formatTemplate!.id,
            createdOrder: 1,
        };
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: {},
                formatTemplates: [admission.formatTemplate!],
                appendedRows: [appended_row],
                tailRemovals: [],
                appendBasis: admission.appendBasis!,
                conflicts: [],
            },
        });
        await controller_of(panel).drain();
        expect(panel.__messages).toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: session,
            sequence: 1,
        });
        const before_header = latest_snapshot(panel);
        await panel.__receive({
            type: 'snapshotApplied',
            identity: before_header.identity,
            disposition: 'applied',
        });
        expect(before_header.meta.sheets[0].excelFirstRowHeader?.active).toBe(true);

        bytes = reshape(bytes);
        await panel.__receive({
            type: 'setExcelFirstRowHeader',
            sheetIndex: 0,
            sheetName: 'People',
            enabled: false,
            requestId: 'header-off',
            generation: before_header.generation,
            sourceGeneration: before_header.sourceGeneration,
        });
        await wait_for_observable(() => panel.__messages.some((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'workbookSnapshot'
            && (message as { snapshot: { commandResult?: { requestId?: string; outcome?: string } } })
                .snapshot.commandResult?.requestId === 'header-off'
        )));
        const recovered = latest_snapshot(panel) as ReturnType<typeof latest_snapshot> & {
            commandResult?: { outcome?: string };
        };
        expect(recovered.commandResult?.outcome).toBe('recovered');
        expect(sheet_names(panel)).toEqual(moved.sheetNames);
        const committed = state.get_state(file_path).pendingEdits!
            .find((slot) => slot?.worksheetId === worksheet_identity_key('1', 'People'))!;
        expect(committed.appendBasis).toBeDefined();
        expect(committed.appendBasis!.schemaFingerprint)
            .not.toBe(admission.appendBasis!.schemaFingerprint);
        // The renderer publishes the basis the adopted snapshot gave it.
        const adopted = recovered.state!.pendingEdits!
            .find((slot) => slot?.worksheetId === worksheet_identity_key('1', 'People'))!;
        expect(adopted.appendBasis).toBeDefined();
        if (moved.parked) {
            // A renamed worksheet is a different worksheet now: the ledger stays
            // parked under People, durable, and no other sheet takes it.
            expect(JSON.stringify(committed)).toContain(appended_row.id);
            const durable = state.get_state(file_path).pendingEdits ?? [];
            expect(durable.some((slot) => slot?.sheetName === moved.sheetName)).toBe(false);
            const renamed_index = sheet_names(panel).indexOf(moved.sheetName);
            const renamed = recovered.meta.sheets[renamed_index];
            expect(pending_changes_for_sheet(
                recovered.state!.pendingEdits,
                renamed_index,
                renamed.name,
                renamed.worksheetId,
            )).toBeUndefined();
            return;
        }
        await panel.__receive({
            type: 'snapshotApplied',
            identity: recovered.identity,
            disposition: 'applied',
        });

        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: recovered.sourceGeneration,
            editSessionId: session,
            sequence: 2,
            changes: {
                sheetIndex: moved.sheetIndex,
                sheetName: moved.sheetName,
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: { '1:0': { value: 'Alicia', base: 'Alice' } },
                formatTemplates: [admission.formatTemplate!],
                appendedRows: [appended_row],
                tailRemovals: [],
                appendBasis: adopted.appendBasis!,
                conflicts: [],
            },
        });
        await controller_of(panel).drain();
        expect(panel.__messages).toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: session,
            sequence: 2,
        });
    }

    it('moves the append ledger of the worksheet whose header changed when a fallback reload reorders the workbook', async () => {
        await header_change_through_reshaping_reload(swap_sheet_order, {
            sheetIndex: 1,
            sheetName: 'People',
            sheetNames: ['Inventory', 'People'],
        });
    });

    it('parks the append ledger of the worksheet whose header changed when a fallback reload renames it', async () => {
        // Worksheet identity is the sheetId and the name together, because
        // another writer can hand the sheetId to a different sheet. A rename is
        // therefore a different worksheet, and the ledger waits under People.
        await header_change_through_reshaping_reload(
            (zip) => rewrite_workbook_xml(zip, (xml) => xml.replace('name="People"', 'name="Renamed"')),
            { sheetIndex: 0, sheetName: 'Renamed', sheetNames: ['Renamed', 'Inventory'], parked: true },
            { excelFirstRowHeaders: { Renamed: 'off' } },
        );
    });

    it('parks the append ledger when a fallback reload renames the sheet and its header comes back', async () => {
        await header_change_through_reshaping_reload(
            (zip) => rewrite_workbook_xml(zip, (xml) => xml.replace('name="People"', 'name="Renamed"')),
            { sheetIndex: 0, sheetName: 'Renamed', sheetNames: ['Renamed', 'Inventory'], parked: true },
        );
    });

    it('marks a header change refused mid-commit, because edit-session work began, as transient', async () => {
        // Entry admission passed. While the header write is in flight a discard
        // begins its cleanup, so the commit-time admission check refuses with
        // "Finishing edit-session work". That refusal is about timing, exactly
        // as it is at entry, so the renderer must be told it may retry.
        const state = versioned_state_store({});
        const base_store = state.store;
        let release_cleanup: (() => void) | undefined;
        let block_next_write: (() => void) | undefined;
        const gated_store: typeof base_store = {
            ...base_store,
            async compare_and_set(...args: Parameters<typeof base_store.compare_and_set>) {
                const started = block_next_write;
                if (started) {
                    block_next_write = undefined;
                    started();
                    await new Promise<void>((resolve) => { release_cleanup = resolve; });
                }
                return base_store.compare_and_set(...args);
            },
        };
        const authority_store = with_in_memory_authority_transactions(gated_store);
        let session = '';
        let discard_during_header: Promise<void> | undefined;
        const store: typeof authority_store = {
            ...authority_store,
            async stage_authority_transaction(file, transaction) {
                if (transaction.id.startsWith('projection:') && discard_during_header === undefined) {
                    discard_during_header = new Promise<void>((resolve) => {
                        block_next_write = resolve;
                    });
                    void panel.__receive({ type: 'discardEditSession', editSessionId: session });
                    await discard_during_header;
                    // The discard's cleanup write now holds the state lock, so a
                    // real stage would wait on it. The commit checks admission
                    // again before it reads the stage result; this result is
                    // never used.
                    return { type: 'staged' };
                }
                return authority_store.stage_authority_transaction(file, transaction);
            },
        };
        const panel = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'table');
        const controller = attach_viewer(
            panel as unknown as Parameters<typeof attach_viewer>[0],
            uri(file_path),
            store,
            profile_for(file_path),
            fake_viewer_host,
        );
        panel.onDidDispose(() => controller.dispose());
        await panel.__receive({ type: 'ready' });
        await wait_for_observable(() => has_snapshot(panel));
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        session = latest_edit_session(panel)!.editSessionId!;
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells: { '1:0': { value: 'Alicia', base: 'Alice' } },
                formatTemplates: [],
                appendedRows: [],
                tailRemovals: [],
                conflicts: [],
            },
        });
        await controller.drain();
        const before_header = latest_snapshot(panel);
        await panel.__receive({
            type: 'snapshotApplied',
            identity: before_header.identity,
            disposition: 'applied',
        });

        await panel.__receive({
            type: 'setExcelFirstRowHeader',
            sheetIndex: 0,
            sheetName: 'People',
            enabled: false,
            requestId: 'header-during-cleanup',
            generation: before_header.generation,
            sourceGeneration: before_header.sourceGeneration,
        });
        const header_result = () => panel.__messages.flatMap((message) => {
            const result = (message as {
                type?: string;
                snapshot?: { commandResult?: { requestId?: string } };
            }).type === 'workbookSnapshot'
                ? (message as { snapshot: { commandResult?: { requestId?: string } } })
                    .snapshot.commandResult
                : undefined;
            return result?.requestId === 'header-during-cleanup' ? [result] : [];
        }).at(-1);
        await wait_for_observable(() => header_result() !== undefined);
        release_cleanup?.();
        await controller.drain();
        expect(header_result()).toEqual({
            type: 'excelFirstRowHeader',
            requestId: 'header-during-cleanup',
            outcome: 'rejected',
            error: 'Finishing edit-session work; try again in a moment.',
            transient: true,
        });
    });
    it('stops a failed save from standing for the session once a header change moves its pending rows', async () => {
        // The failed save keeps the session, and every snapshot in that session
        // hydrates the failed operation's structure (csv-save-lifecycle.ts).
        // The header change writes the Pending Changes moved to the new body
        // start; the operation still holds the old append basis. Adopting the
        // header must not hand the renderer that operation as its truth.
        const state = versioned_state_store({});
        const panel = await open_ready_xlsx(file_path, state);
        await panel.__receive({ type: 'requestEditSession', requestId: 'edit', sheetIndex: 0 });
        const session = latest_edit_session(panel)!.editSessionId!;
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append-before-failed-save',
            editSessionId: session,
            worksheet: { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') },
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            count: 1,
        });
        const admission = panel.__messages.find((message) => (
            typeof message === 'object'
            && message !== null
            && (message as { type?: unknown }).type === 'appendRowsResult'
            && (message as { requestId?: unknown }).requestId === 'append-before-failed-save'
        )) as Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        expect(admission.granted, admission.reason).toBe(true);
        await panel.__receive({
            type: 'settleRowAdmission',
            requestId: 'append-before-failed-save',
            editSessionId: session,
            accepted: true,
        });
        // The base the renderer captured no longer matches the file, so the
        // save fails while the session goes on.
        const cells = { '1:0': { value: 'Alicia', base: 'Someone else' } };
        const structural = {
            formatTemplates: [admission.formatTemplate!],
            appendedRows: [{
                id: admission.rowIds![0],
                cells: {},
                formatTemplateId: admission.formatTemplate!.id,
                createdOrder: 1,
            }],
            tailRemovals: [],
            appendBasis: admission.appendBasis!,
            conflicts: [],
        };
        await panel.__receive({
            type: 'pendingChangesChanged',
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            editSessionId: session,
            sequence: 1,
            changes: {
                sheetIndex: 0,
                sheetName: 'People',
                worksheetId: worksheet_identity_key('1', 'People'),
                cells,
                ...structural,
            },
        });
        await controller_of(panel).drain();
        expect(panel.__messages).toContainEqual({
            type: 'pendingChangesAcknowledged',
            editSessionId: session,
            sequence: 1,
        });
        await panel.__receive({
            type: 'saveCsv',
            operation: workbook_request(session, 'failing-save', save_worksheet({
                edits: { '1:0': 'Alicia' },
                dirtyEdits: cells,
                structuralChanges: structural,
            })),
        });
        await wait_for_observable(() => save_results(panel).length > 0);
        expect(save_results(panel).at(-1)).toMatchObject({
            success: false,
            lifecycle: { state: 'failed', operation: { editSessionId: session } },
        });
        await controller_of(panel).drain();
        const before_header = latest_snapshot(panel);
        await panel.__receive({
            type: 'snapshotApplied',
            identity: before_header.identity,
            disposition: 'applied',
        });

        await panel.__receive({
            type: 'setExcelFirstRowHeader',
            sheetIndex: 0,
            sheetName: 'People',
            enabled: false,
            requestId: 'header-after-failed-save',
            generation: before_header.generation,
            sourceGeneration: before_header.sourceGeneration,
        });
        type HeaderSnapshot = ReturnType<typeof latest_snapshot> & {
            commandResult?: { requestId?: string; outcome?: string };
            capabilities: {
                csvEditSessionId?: string;
                csvSaveLifecycle?: { state: string };
            };
        };
        const adopted = (): HeaderSnapshot | undefined => panel.__messages.flatMap((message) => {
            if ((message as { type?: unknown }).type !== 'workbookSnapshot') return [];
            const snapshot = (message as { snapshot: HeaderSnapshot }).snapshot;
            return snapshot.commandResult?.requestId === 'header-after-failed-save' ? [snapshot] : [];
        }).at(-1);
        await wait_for_observable(() => adopted() !== undefined);
        const snapshot = adopted()!;
        expect(snapshot.commandResult?.outcome).toBe('applied');
        expect(snapshot.capabilities.csvEditSessionId).toBe(session);
        const committed = snapshot.state!.pendingEdits![0]!;
        expect(committed.appendBasis!.schemaFingerprint)
            .not.toBe(admission.appendBasis!.schemaFingerprint);
        // The failed operation, still holding the old append basis, no longer
        // stands for the session.
        expect(snapshot.capabilities.csvSaveLifecycle?.state).toBe('idle');
    });

    describe('undo and redo of added rows', () => {
        type Panel = Awaited<ReturnType<typeof open_ready_xlsx>>;
        type Slot = import('../pending-changes').PendingStructuralChanges;
        type Admission = Extract<import('../types').HostMessage, { type: 'appendRowsResult' }>;
        type Prepared = Extract<import('../types').HostMessage, { type: 'historyReplayPrepared' }>;
        type Committed = Extract<import('../types').HostMessage, { type: 'historyReplayCommitted' }>;
        const PEOPLE = { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') };
        const INVENTORY = { sheetIndex: 1, sheetName: 'Inventory', worksheetId: worksheet_identity_key('2', 'Inventory') };
        const EMPTY: Slot = { formatTemplates: [], appendedRows: [], tailRemovals: [], conflicts: [] };

        function reply<T extends { type: string }>(
            panel: Panel,
            type: T['type'],
            matches: (message: T) => boolean,
        ): T | undefined {
            return panel.__messages.find((message) => (
                typeof message === 'object'
                && message !== null
                && (message as { type?: unknown }).type === type
                && matches(message as T)
            )) as T | undefined;
        }

        /** Ask the host for one more row at the end of `worksheet`, and keep it. */
        async function admit_row(
            panel: Panel,
            session: string,
            worksheet: typeof PEOPLE,
            request_id: string,
        ): Promise<Admission> {
            await panel.__receive({
                type: 'requestAppendRows',
                requestId: request_id,
                editSessionId: session,
                worksheet,
                sourceGeneration: latest_snapshot(panel).sourceGeneration,
                count: 1,
            });
            const admission = reply<Admission>(panel, 'appendRowsResult',
                (message) => message.requestId === request_id)!;
            expect(admission.granted, admission.reason).toBe(true);
            await panel.__receive({
                type: 'settleRowAdmission',
                requestId: request_id,
                editSessionId: session,
                accepted: true,
            });
            return admission;
        }

        function appended_row(admission: Admission, created_order = 1) {
            return {
                id: admission.rowIds![0],
                cells: {},
                formatTemplateId: admission.formatTemplate!.id,
                createdOrder: created_order,
            };
        }

        /** Publish `slot` for `worksheet`; whether the host accepted it. */
        async function publish(
            panel: Panel,
            session: string,
            sequence: number,
            worksheet: typeof PEOPLE,
            slot: Slot,
            cells: Record<string, unknown> = {},
        ): Promise<boolean> {
            await panel.__receive({
                type: 'pendingChangesChanged',
                sourceGeneration: latest_snapshot(panel).sourceGeneration,
                editSessionId: session,
                sequence,
                changes: { ...worksheet, cells, ...slot },
            });
            await controller_of(panel).drain();
            return panel.__messages.some((message) => (
                typeof message === 'object'
                && message !== null
                && (message as { type?: unknown }).type === 'pendingChangesAcknowledged'
                && (message as { editSessionId?: unknown }).editSessionId === session
                && (message as { sequence?: unknown }).sequence === sequence
            ));
        }

        /** History still reaches these unsaved rows. */
        async function retain(panel: Panel, worksheet: typeof PEOPLE, row_ids: readonly string[]) {
            await panel.__receive({
                type: 'retainedSavedAppendAuthoritiesChanged',
                authorities: [{ ...worksheet, appendHistoryIds: [], pendingRowIds: row_ids }],
            });
        }

        async function prepare(
            panel: Panel,
            replay_id: string,
            worksheet: typeof PEOPLE,
            expected: Slot,
            desired: Slot,
        ): Promise<{ prepared?: Prepared['prepared']; refused?: string }> {
            await panel.__receive({
                type: 'prepareHistoryReplay',
                request: {
                    requestId: `${replay_id}-prepare`,
                    replayId: replay_id,
                    cells: [],
                    highlights: [],
                    structures: [{ ordinal: 0, worksheet, expected, desired }],
                    focus: {
                        worksheet,
                        sourceRowStart: 1,
                        sourceRowEnd: 1,
                        sourceColumnStart: 0,
                        sourceColumnEnd: 0,
                    },
                },
            });
            type Refused = Extract<import('../types').HostMessage, { type: 'historyReplayPrepareRefused' }>;
            const prepared = () => reply<Prepared>(panel, 'historyReplayPrepared',
                (message) => message.prepared.replayId === replay_id);
            const refused = () => reply<Refused>(panel, 'historyReplayPrepareRefused',
                (message) => message.refusal.replayId === replay_id);
            await wait_for_observable(() => prepared() !== undefined || refused() !== undefined);
            const granted = prepared();
            return granted === undefined
                ? { refused: refused()!.refusal.reason }
                : { prepared: granted.prepared };
        }

        async function commit(
            panel: Panel,
            prepared: Prepared['prepared'],
        ): Promise<{ committed?: Committed['committed']; refused?: string }> {
            await panel.__receive({
                type: 'commitHistoryReplay',
                request: {
                    requestId: prepared.requestId,
                    replayId: prepared.replayId,
                    leaseId: prepared.leaseId,
                    mutationId: `${prepared.replayId}-mutation`,
                    cells: [],
                    highlights: [],
                    structures: [{ ordinal: 0 }],
                },
            });
            type Refused = Extract<import('../types').HostMessage, { type: 'historyReplayCommitRefused' }>;
            const committed = () => reply<Committed>(panel, 'historyReplayCommitted',
                (message) => message.committed.replayId === prepared.replayId);
            const refused = () => reply<Refused>(panel, 'historyReplayCommitRefused',
                (message) => message.refusal.replayId === prepared.replayId);
            await wait_for_observable(() => committed() !== undefined || refused() !== undefined);
            const landed = committed();
            return landed === undefined
                ? { refused: refused()!.refusal.reason }
                : { committed: landed.committed };
        }

        /** Prepare and commit; the slot the host installed, or why it refused. */
        async function replay(
            panel: Panel,
            replay_id: string,
            worksheet: typeof PEOPLE,
            expected: Slot,
            desired: Slot,
        ): Promise<{ installed?: Slot; refused?: string }> {
            const prepared = await prepare(panel, replay_id, worksheet, expected, desired);
            if (prepared.prepared === undefined) return { refused: `prepare: ${prepared.refused}` };
            const committed = await commit(panel, prepared.prepared);
            if (committed.committed === undefined) return { refused: `commit: ${committed.refused}` };
            return { installed: prepared.prepared.structures![0].desired as Slot };
        }

        /** Undo everything, so the session is released clean; then acquire a new one on People. */
        async function release_and_reacquire(panel: Panel, session: string): Promise<string> {
            await panel.__receive({ type: 'releaseEditSession', editSessionId: session });
            const next = await request_edit_session_when_available(panel, 'again');
            expect(next).not.toBe(session);
            return next;
        }

        function slot_with(admissions: readonly Admission[], basis = admissions.at(-1)!.appendBasis!): Slot {
            return {
                formatTemplates: [admissions[0].formatTemplate!],
                appendedRows: admissions.map((admission, index) => appended_row(admission, index + 1)),
                tailRemovals: [],
                appendBasis: basis,
                conflicts: [],
            };
        }

        it('redoes a row added on another worksheet than the one the new session was acquired on', async () => {
            const state = versioned_state_store({});
            const panel = await open_ready_xlsx(file_path, state);
            const first = await request_edit_session_when_available(panel, 'first');
            const admission = await admit_row(panel, first, INVENTORY, 'append-inventory');
            const appended = slot_with([admission]);
            expect(await publish(panel, first, 1, INVENTORY, appended)).toBe(true);
            await retain(panel, INVENTORY, admission.rowIds!);
            expect((await replay(panel, 'undo-append', INVENTORY, appended, EMPTY)).installed).toEqual(EMPTY);
            expect(state.get_state(file_path).pendingEdits).toBeUndefined();

            // Everything is undone: the session ends, and redo acquires a new
            // one on the first worksheet. It holds nothing for Inventory.
            const second = await release_and_reacquire(panel, first);
            const redone = await replay(panel, 'redo-append', INVENTORY, EMPTY, appended);
            expect(redone.refused).toBeUndefined();
            expect(redone.installed).toEqual(appended);
            expect(state.get_state(file_path).pendingEdits?.[1]?.appendedRows)
                .toEqual(appended.appendedRows);
            // The session now answers for the row: publishing it is accepted,
            expect(await publish(panel, second, 1, INVENTORY, redone.installed!)).toBe(true);
            // and the next row asked for comes after it.
            const next = await admit_row(panel, second, INVENTORY, 'append-after-redo');
            expect(next.appendBasis!.provisionalRowCount).toBe(2);
        });

        it('leaves no row authority behind a replay that is refused or abandoned', async () => {
            const state = versioned_state_store({});
            const panel = await open_ready_xlsx(file_path, state);
            const first = await request_edit_session_when_available(panel, 'first');
            const admission = await admit_row(panel, first, INVENTORY, 'append-inventory');
            const appended = slot_with([admission]);
            expect(await publish(panel, first, 1, INVENTORY, appended)).toBe(true);
            await retain(panel, INVENTORY, admission.rowIds!);
            expect((await replay(panel, 'undo-append', INVENTORY, appended, EMPTY)).installed).toEqual(EMPTY);
            const second = await release_and_reacquire(panel, first);

            // A basis the host never accepted: another width, another row style.
            for (const [name, basis] of [
                ['width', { ...admission.appendBasis!, columnCount: admission.appendBasis!.columnCount + 1 }],
                ['style', { ...admission.appendBasis!, styleFingerprint: 'sha256:other' }],
                ['rows', {
                    ...admission.appendBasis!,
                    sourceRowCount: admission.appendBasis!.sourceRowCount + 1,
                    provisionalStartRow: admission.appendBasis!.provisionalStartRow! + 1,
                }],
            ] as const) {
                expect(
                    await replay(panel, `redo-wrong-${name}`, INVENTORY, EMPTY, slot_with([admission], basis)),
                    name,
                ).toEqual({ refused: 'prepare: conflict' });
            }
            // A replay prepared and then abandoned.
            const abandoned = await prepare(panel, 'redo-abandoned', INVENTORY, EMPTY, appended);
            await panel.__receive({
                type: 'abandonHistoryReplay',
                request: {
                    requestId: abandoned.prepared!.requestId,
                    replayId: abandoned.prepared!.replayId,
                    leaseId: abandoned.prepared!.leaseId,
                },
            });
            // Neither registered anything: the row cannot be published in a
            // session that never admitted it and never replayed it.
            expect(await publish(panel, second, 1, INVENTORY, appended)).toBe(false);
            expect(state.get_state(file_path).pendingEdits).toBeUndefined();
        });

        it('undoes the second of two rows added one after the other, then the first', async () => {
            const state = versioned_state_store({});
            const panel = await open_ready_xlsx(file_path, state);
            const session = await request_edit_session_when_available(panel, 'first');
            const first = await admit_row(panel, session, PEOPLE, 'append-one');
            const one = slot_with([first]);
            expect(await publish(panel, session, 1, PEOPLE, one)).toBe(true);
            const second = await admit_row(panel, session, PEOPLE, 'append-two');
            expect(second.appendBasis!.provisionalRowCount).toBe(2);
            const two = slot_with([first, second]);
            expect(await publish(panel, session, 2, PEOPLE, two)).toBe(true);
            await retain(panel, PEOPLE, [...first.rowIds!, ...second.rowIds!]);

            // History recorded the first row's slot when the host had admitted
            // one row. The host has admitted two since and never counts down.
            const undone = await replay(panel, 'undo-second', PEOPLE, two, one);
            expect(undone.refused).toBeUndefined();
            expect(undone.installed).toEqual({ ...one, appendBasis: second.appendBasis });
            expect(state.get_state(file_path).pendingEdits?.[0]?.appendBasis).toEqual(second.appendBasis);
            expect(await publish(panel, session, 3, PEOPLE, undone.installed!)).toBe(true);

            // Undoing the only row left leaves no basis at all.
            const cleared = await replay(panel, 'undo-first', PEOPLE, undone.installed!, EMPTY);
            expect(cleared.installed).toEqual(EMPTY);
            expect(state.get_state(file_path).pendingEdits).toBeUndefined();

            // And both come back, in order, in the same session.
            const redone_one = await replay(panel, 'redo-first', PEOPLE, EMPTY, one);
            expect(redone_one.installed).toEqual({ ...one, appendBasis: second.appendBasis });
            const redone_two = await replay(panel, 'redo-second', PEOPLE, redone_one.installed!, two);
            expect(redone_two.installed).toEqual(two);
            expect(await publish(panel, session, 4, PEOPLE, two)).toBe(true);
        });

        /** Change People's Header Row; the outcome the adopted snapshot reports. */
        async function set_header(panel: Panel, request_id: string, enabled: boolean): Promise<string | undefined> {
            const before = latest_snapshot(panel);
            await panel.__receive({
                type: 'setExcelFirstRowHeader',
                sheetIndex: 0,
                sheetName: 'People',
                enabled,
                requestId: request_id,
                generation: before.generation,
                sourceGeneration: before.sourceGeneration,
            });
            type Result = { commandResult?: { requestId?: string; outcome?: string } };
            const adopted = () => panel.__messages.flatMap((message) => {
                if ((message as { type?: unknown }).type !== 'workbookSnapshot') return [];
                const snapshot = (message as { snapshot: Result & { identity: unknown } }).snapshot;
                return snapshot.commandResult?.requestId === request_id ? [snapshot] : [];
            }).at(-1);
            await wait_for_observable(() => adopted() !== undefined);
            await panel.__receive({
                type: 'snapshotApplied',
                identity: adopted()!.identity,
                disposition: 'applied',
            });
            return adopted()!.commandResult?.outcome;
        }

        /** Add a row on People, undo it, and end the session: redo is all that is left. */
        async function undone_row_after_release(panel: Panel): Promise<{ appended: Slot; admission: Admission }> {
            const first = await request_edit_session_when_available(panel, 'first');
            const admission = await admit_row(panel, first, PEOPLE, 'append-people');
            const appended = slot_with([admission]);
            expect(await publish(panel, first, 1, PEOPLE, appended)).toBe(true);
            await retain(panel, PEOPLE, admission.rowIds!);
            expect((await replay(panel, 'undo-append', PEOPLE, appended, EMPTY)).installed).toEqual(EMPTY);
            await panel.__receive({ type: 'releaseEditSession', editSessionId: first });
            return { appended, admission };
        }

        /** Rename People's first column in the file, as another program would. */
        async function rename_first_column(panel: Panel): Promise<void> {
            const file = CFB.read(bytes, { type: 'buffer' });
            const strings = CFB.find(file, '/xl/sharedStrings.xml')!;
            const before = Buffer.from(strings.content as Uint8Array).toString('utf8');
            const header = latest_snapshot(panel).meta.sheets[0];
            const after = before.replace('<t>Name</t>', '<t>Full name</t>');
            expect(after, before).not.toBe(before);
            strings.content = Buffer.from(after, 'utf8');
            strings.size = strings.content.length;
            const written = CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true });
            bytes = written instanceof Uint8Array ? written : new Uint8Array(written as ArrayBufferLike);
            const generation = latest_snapshot(panel).sourceGeneration;
            await vscode_mock.__getActiveWatchers()[0].__fireChange();
            await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== generation);
            expect(header.name).toBe('People');
        }

        it('redoes an added row after the Header Row changed, under the column names there are now', async () => {
            const state = versioned_state_store({});
            const panel = await open_ready_xlsx(file_path, state);
            const { appended, admission } = await undone_row_after_release(panel);

            expect(await set_header(panel, 'header-off', false)).toBe('applied');
            const second = await request_edit_session_when_available(panel, 'again');
            // History still holds the basis it recorded, named for the old columns.
            const redone = await replay(panel, 'redo-append', PEOPLE, EMPTY, appended);
            expect(redone.refused).toBeUndefined();
            expect(redone.installed!.appendedRows).toEqual(appended.appendedRows);
            expect(redone.installed!.appendBasis).toEqual({
                ...admission.appendBasis!,
                schemaFingerprint: redone.installed!.appendBasis!.schemaFingerprint,
            });
            expect(redone.installed!.appendBasis!.schemaFingerprint)
                .not.toBe(admission.appendBasis!.schemaFingerprint);
            expect(await publish(panel, second, 1, PEOPLE, redone.installed!)).toBe(true);

            // And again after the header comes back, in the session that holds the row.
            const undone = await replay(panel, 'undo-again', PEOPLE, redone.installed!, EMPTY);
            expect(undone.installed).toEqual(EMPTY);
            expect(await set_header(panel, 'header-on', true)).toBe('applied');
            const again = await replay(panel, 'redo-again', PEOPLE, EMPTY, appended);
            expect(again.installed).toEqual(appended);
        });

        it('redoes an added row after a Header Row change that settled on a reload', async () => {
            const state = versioned_state_store({});
            const base_profile = profile_for(file_path);
            let builds = 0;
            const panel = await open_ready_xlsx(file_path, state, {
                ...base_profile,
                async build_source(...args: Parameters<typeof base_profile.build_source>) {
                    const built = await base_profile.build_source(...args);
                    builds += 1;
                    // The receipt cannot be applied in place: the change is
                    // adopted by the reload that follows.
                    if (builds === 1) {
                        (built as unknown as { set_override(): boolean }).set_override = () => false;
                    }
                    return built;
                },
            });
            const { appended, admission } = await undone_row_after_release(panel);

            expect(await set_header(panel, 'header-off', false)).toBe('recovered');
            await request_edit_session_when_available(panel, 'again');
            const redone = await replay(panel, 'redo-append', PEOPLE, EMPTY, appended);
            expect(redone.refused).toBeUndefined();
            expect(redone.installed!.appendBasis!.schemaFingerprint)
                .not.toBe(admission.appendBasis!.schemaFingerprint);
        });

        /** Wait for `panel` to show People's header off, and acknowledge that snapshot. */
        async function header_off_adopted(panel: Panel): Promise<void> {
            await wait_for_observable(() => (
                latest_snapshot(panel).meta.sheets[0].excelFirstRowHeader?.active === false
            ));
            await panel.__receive({
                type: 'snapshotApplied',
                identity: latest_snapshot(panel).identity,
                disposition: 'applied',
            });
        }

        it('redoes an added row when the Header Row change failed after the worksheet had already taken it', async () => {
            const state = versioned_state_store({});
            const base_profile = profile_for(file_path);
            let builds = 0;
            let reads_after_override: number | undefined;
            let failed_after_override = false;
            const panel = await open_ready_xlsx(file_path, state, {
                ...base_profile,
                async build_source(...args: Parameters<typeof base_profile.build_source>) {
                    const built = await base_profile.build_source(...args);
                    builds += 1;
                    if (builds === 1) {
                        // The override lands on the source. Its meta is then
                        // read once to move the row authority; the read after
                        // that, on the way to the adoption, throws.
                        const target = built as unknown as {
                            set_override(name: string, override: unknown): boolean;
                            meta(): unknown;
                        };
                        const set_override = target.set_override.bind(target);
                        const meta = target.meta.bind(target);
                        target.set_override = (name, override) => {
                            const applied = set_override(name, override);
                            if (applied) reads_after_override = 0;
                            return applied;
                        };
                        target.meta = () => {
                            if (reads_after_override !== undefined) {
                                reads_after_override += 1;
                                if (reads_after_override === 2) {
                                    reads_after_override = undefined;
                                    failed_after_override = true;
                                    throw new Error('failed after the override');
                                }
                            }
                            return meta();
                        };
                    }
                    return built;
                },
            });
            const { appended, admission } = await undone_row_after_release(panel);

            // The reload that recovers finds the worksheet already showing the
            // new header: nothing is left for it to compare, so the authority
            // has to have moved when the override did.
            expect(await set_header(panel, 'header-off', false)).toBe('recovered');
            expect(failed_after_override).toBe(true);
            expect(builds).toBeGreaterThan(1);
            const second = await request_edit_session_when_available(panel, 'again');
            const redone = await replay(panel, 'redo-append', PEOPLE, EMPTY, appended);
            expect(redone.refused).toBeUndefined();
            expect(redone.installed!.appendBasis!.schemaFingerprint)
                .not.toBe(admission.appendBasis!.schemaFingerprint);
            expect(await publish(panel, second, 1, PEOPLE, redone.installed!)).toBe(true);
        });

        it('redoes an added row after another window changed the Header Row', async () => {
            const state = versioned_state_store({});
            const origin = await open_ready_xlsx(file_path, state);
            const peer = await open_ready_xlsx(file_path, state);
            const { appended, admission } = await undone_row_after_release(peer);

            expect(await set_header(origin, 'header-off', false)).toBe('applied');
            await header_off_adopted(peer);
            const second = await request_edit_session_when_available(peer, 'again');
            const redone = await replay(peer, 'redo-append', PEOPLE, EMPTY, appended);
            expect(redone.refused).toBeUndefined();
            expect(redone.installed!.appendBasis!.schemaFingerprint)
                .not.toBe(admission.appendBasis!.schemaFingerprint);
            expect(await publish(peer, second, 1, PEOPLE, redone.installed!)).toBe(true);
        });

        it('redoes an added row after another window changed the Header Row and this one had to reload for it', async () => {
            const state = versioned_state_store({});
            const base_profile = profile_for(file_path);
            let peer_builds = 0;
            const origin = await open_ready_xlsx(file_path, state);
            const peer = await open_ready_xlsx(file_path, state, {
                ...base_profile,
                async build_source(...args: Parameters<typeof base_profile.build_source>) {
                    const built = await base_profile.build_source(...args);
                    peer_builds += 1;
                    if (peer_builds === 1) {
                        (built as unknown as { set_override(): boolean }).set_override = () => false;
                    }
                    return built;
                },
            });
            const { appended, admission } = await undone_row_after_release(peer);

            // No header request is waiting in this window: the reload alone
            // has to carry the row authority to the new column names.
            expect(await set_header(origin, 'header-off', false)).toBe('applied');
            await header_off_adopted(peer);
            expect(peer_builds).toBeGreaterThan(1);
            const second = await request_edit_session_when_available(peer, 'again');
            const redone = await replay(peer, 'redo-append', PEOPLE, EMPTY, appended);
            expect(redone.refused).toBeUndefined();
            expect(redone.installed!.appendBasis!.schemaFingerprint)
                .not.toBe(admission.appendBasis!.schemaFingerprint);
            expect(await publish(peer, second, 1, PEOPLE, redone.installed!)).toBe(true);
        });

        it('redoes an added row in a session that was still on the old Header Row when a reload brought the new one', async () => {
            const state = versioned_state_store({});
            const base_profile = profile_for(file_path);
            let peer_builds = 0;
            let finish_reload!: () => void;
            const reload_held = new Promise<void>((resolve) => { finish_reload = resolve; });
            const origin = await open_ready_xlsx(file_path, state);
            const peer = await open_ready_xlsx(file_path, state, {
                ...base_profile,
                async build_source(...args: Parameters<typeof base_profile.build_source>) {
                    peer_builds += 1;
                    const build = peer_builds;
                    // The reload for the header change waits here.
                    if (build === 2) await reload_held;
                    const built = await base_profile.build_source(...args);
                    if (build === 1) {
                        (built as unknown as { set_override(): boolean }).set_override = () => false;
                    }
                    return built;
                },
            });
            const names = () => latest_snapshot(peer).meta.sheets[0].excelFirstRowHeader?.active;

            // Another window turns the header off. This one cannot take the
            // change in place, and its reload is overtaken by a file event for
            // the same bytes, which keeps the view it has: it goes on showing
            // the old column names, with nothing waiting to correct it.
            expect(await set_header(origin, 'header-off', false)).toBe('applied');
            await wait_for_observable(() => peer_builds === 2);
            let reads = 0;
            vscode_mock.__setReadFileImplementation(async () => {
                reads += 1;
                return bytes;
            });
            await vscode_mock.__getActiveWatchers()[0].__fireChange();
            // Each window reads the file and keeps what it shows.
            await wait_for_observable(() => reads === 2);
            await controller_of(peer).drain();
            finish_reload();
            await controller_of(peer).drain();
            expect(names()).toBe(true);

            // A row is added and undone under those names. An edit on the
            // other worksheet keeps the session.
            const session = await request_edit_session_when_available(peer, 'first');
            const admission = await admit_row(peer, session, PEOPLE, 'append-people');
            const appended = slot_with([admission]);
            const kept = { '1:0': { value: 'kept', base: 'Widget' } };
            expect(await publish(peer, session, 1, PEOPLE, appended)).toBe(true);
            expect(await publish(peer, session, 2, INVENTORY, EMPTY, kept)).toBe(true);
            await retain(peer, PEOPLE, admission.rowIds!);
            expect((await replay(peer, 'undo-append', PEOPLE, appended, EMPTY)).installed).toEqual(EMPTY);

            // The renderer answers a delivery as stale, so the host rebuilds
            // this window's view. No header request is waiting on that reload.
            const auto = peer as unknown as { __autoAckSnapshots: boolean };
            auto.__autoAckSnapshots = false;
            const delivered = latest_snapshot(peer).identity;
            const kept_again = { '1:0': { value: 'kept again', base: 'Widget' } };
            expect(await publish(peer, session, 3, INVENTORY, EMPTY, kept_again)).toBe(true);
            await wait_for_observable(() => latest_snapshot(peer).identity !== delivered);
            await peer.__receive({
                type: 'snapshotApplied',
                identity: latest_snapshot(peer).identity,
                disposition: 'stale',
            });
            auto.__autoAckSnapshots = true;
            await header_off_adopted(peer);
            expect(latest_snapshot(peer).capabilities.csvEditSessionId).toBe(session);

            // The session's record of the row follows the column names, as
            // the record of a released session does.
            const redone = await replay(peer, 'redo-append', PEOPLE, EMPTY, appended);
            expect(redone.refused).toBeUndefined();
            expect(redone.installed!.appendedRows).toEqual(appended.appendedRows);
            expect(redone.installed!.appendBasis!.schemaFingerprint)
                .not.toBe(admission.appendBasis!.schemaFingerprint);
            expect(await publish(peer, session, 4, PEOPLE, redone.installed!)).toBe(true);
            // And the next row asked for comes after it.
            const next = await admit_row(peer, session, PEOPLE, 'append-after-redo');
            expect(next.appendBasis!.provisionalRowCount).toBe(2);
        });

        it('refuses the commit of a redo prepared before the Header Row moved', async () => {
            const state = versioned_state_store({});
            const panel = await open_ready_xlsx(file_path, state);
            const { appended } = await undone_row_after_release(panel);
            await request_edit_session_when_available(panel, 'again');
            const prepared = await prepare(panel, 'redo-append', PEOPLE, EMPTY, appended);
            expect(prepared.prepared).toBeDefined();

            // The lease was filled in for the column names there were then.
            expect(await set_header(panel, 'header-off', false)).toBe('applied');
            expect(await commit(panel, prepared.prepared!)).toEqual({ refused: 'conflict' });
            expect(state.get_state(file_path).pendingEdits).toBeUndefined();
            // Asked again, it is filled in for the names there are now, and lands.
            expect((await replay(panel, 'redo-again', PEOPLE, EMPTY, appended)).installed?.appendedRows)
                .toEqual(appended.appendedRows);
        });

        it('still refuses a row whose columns another program renamed, with or without a Header Row change after', async () => {
            const state = versioned_state_store({});
            const panel = await open_ready_xlsx(file_path, state);
            const { appended } = await undone_row_after_release(panel);
            await rename_first_column(panel);

            await request_edit_session_when_available(panel, 'again');
            expect(await replay(panel, 'redo-renamed', PEOPLE, EMPTY, appended))
                .toEqual({ refused: 'prepare: conflict' });
            // A Header Row change re-projects the same bytes. The authority
            // was already stale against them, so it does not follow.
            await panel.__receive({ type: 'releaseEditSession', editSessionId: latest_edit_session(panel)!.editSessionId! });
            expect(await set_header(panel, 'header-off', false)).toBe('applied');
            await request_edit_session_when_available(panel, 'once-more');
            expect(await replay(panel, 'redo-renamed-header-off', PEOPLE, EMPTY, appended))
                .toEqual({ refused: 'prepare: conflict' });
            expect(state.get_state(file_path).pendingEdits).toBeUndefined();
        });

        it('still refuses, in a session that continued, a row whose columns another program renamed before a Header Row change', async () => {
            const state = versioned_state_store({});
            const panel = await open_ready_xlsx(file_path, state);
            const session = await request_edit_session_when_available(panel, 'first');
            const admission = await admit_row(panel, session, PEOPLE, 'append-people');
            const appended = slot_with([admission]);
            // An edit on the other worksheet keeps the session once the row is undone.
            const kept = { '1:0': { value: 'kept', base: 'Widget' } };
            expect(await publish(panel, session, 1, PEOPLE, appended)).toBe(true);
            expect(await publish(panel, session, 2, INVENTORY, EMPTY, kept)).toBe(true);
            await retain(panel, PEOPLE, admission.rowIds!);
            expect((await replay(panel, 'undo-append', PEOPLE, appended, EMPTY)).installed).toEqual(EMPTY);

            await rename_first_column(panel);
            expect(latest_snapshot(panel).capabilities.csvEditSessionId).toBe(session);
            expect(await set_header(panel, 'header-off', false)).toBe('applied');
            expect(await replay(panel, 'redo-renamed', PEOPLE, EMPTY, appended))
                .toEqual({ refused: 'prepare: conflict' });
        });

        it('refuses a commit when the rows the host admitted moved on after the prepare', async () => {
            const state = versioned_state_store({});
            const panel = await open_ready_xlsx(file_path, state);
            const session = await request_edit_session_when_available(panel, 'first');
            const first = await admit_row(panel, session, PEOPLE, 'append-one');
            expect(await publish(panel, session, 1, PEOPLE, slot_with([first]))).toBe(true);
            const second = await admit_row(panel, session, PEOPLE, 'append-two');
            const one = slot_with([first], second.appendBasis!);
            const two = slot_with([first, second]);
            expect(await publish(panel, session, 2, PEOPLE, two)).toBe(true);
            await retain(panel, PEOPLE, [...first.rowIds!, ...second.rowIds!]);
            expect((await replay(panel, 'undo', PEOPLE, two, one)).installed).toEqual(one);

            const prepared = await prepare(panel, 'redo', PEOPLE, one, two);
            expect(prepared.prepared?.structures![0].desired.appendBasis).toEqual(second.appendBasis);
            // Rows are admitted while the lease is out, until the host's count
            // passes the one the lease was filled with.
            const leased = second.appendBasis!.provisionalRowCount!;
            let count = leased;
            for (let index = 0; index < 4 && count === leased; index += 1) {
                count = (await admit_row(panel, session, PEOPLE, `append-during-replay-${index}`))
                    .appendBasis!.provisionalRowCount!;
            }
            expect(count).toBeGreaterThan(leased);
            expect(await commit(panel, prepared.prepared!)).toEqual({ refused: 'conflict' });
            expect(state.get_state(file_path).pendingEdits?.[0]?.appendedRows).toEqual(one.appendedRows);
        });
    });
});

function rewrite_workbook_xml(
    zip: Uint8Array,
    transform: (xml: string) => string,
): Uint8Array {
    const file = CFB.read(zip, { type: 'buffer' });
    const entry = CFB.find(file, '/xl/workbook.xml')!;
    const rewritten = Buffer.from(
        transform(Buffer.from(entry.content as Uint8Array).toString('utf8')),
        'utf8',
    );
    entry.content = rewritten;
    entry.size = rewritten.length;
    const written = CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true });
    return written instanceof Uint8Array ? written : new Uint8Array(written as ArrayBufferLike);
}

/**
 * Swap the two `<sheet>` entries in the workbook part.
 *
 * The parts themselves are untouched, which is what an external reorder looks
 * like: the same worksheet XML, listed the other way round, so index 0 and index
 * 1 now name each other's sheet.
 */
function swap_sheet_order(zip: Uint8Array): Uint8Array {
    return rewrite_workbook_xml(zip, (xml) => {
        const sheets = [...xml.matchAll(/<sheet\b[^>]*\/>/g)].map((m) => m[0]);
        expect(sheets).toHaveLength(2);
        return xml.replace(sheets[0] + sheets[1], sheets[1] + sheets[0]);
    });
}

/** Drop the first `<sheet>` entry, as deleting that worksheet elsewhere would. */
function drop_first_sheet(zip: Uint8Array): Uint8Array {
    return rewrite_workbook_xml(zip, (xml) => {
        const sheets = [...xml.matchAll(/<sheet\b[^>]*\/>/g)].map((m) => m[0]);
        expect(sheets).toHaveLength(2);
        return xml.replace(sheets[0], '');
    });
}

/** Drop the second `<sheet>` entry, as deleting that worksheet elsewhere would. */
function drop_second_sheet(zip: Uint8Array): Uint8Array {
    return rewrite_workbook_xml(zip, (xml) => {
        const sheets = [...xml.matchAll(/<sheet\b[^>]*\/>/g)].map((m) => m[0]);
        expect(sheets).toHaveLength(2);
        return xml.replace(sheets[1], '');
    });
}

function read_part(zip: Uint8Array, part: string): Buffer | null {
    const entry = CFB.find(CFB.read(zip, { type: 'buffer' }), `/${part}`);
    return entry?.content ? Buffer.from(entry.content as Uint8Array) : null;
}
