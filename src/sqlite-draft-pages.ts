import { constants } from 'node:buffer';
import { createHash } from 'node:crypto';
import { is_plain_record } from './plain-record';
import { sqlite_file_state_malformed_error } from './sqlite-file-state-errors';
import type { SqliteWriteTransactionContext } from './sqlite-runtime';

/**
 * The optional table lives only while reader 3 is required. Each entry owns
 * its pages, so deletion, copying and canonicalization need no reference counts.
 * Authority stages remain self-contained and use the ordinary v3 codec.
 */
export const DRAFT_PAGES_SQL = `CREATE TABLE draft_pages (
    entry_path TEXT NOT NULL COLLATE BINARY,
    digest TEXT NOT NULL COLLATE BINARY CHECK (length(digest) = 43),
    payload TEXT NOT NULL CHECK (length(CAST(payload AS BLOB)) BETWEEN 1 AND 524288),
    PRIMARY KEY (entry_path, digest),
    FOREIGN KEY (entry_path) REFERENCES entries(path) ON UPDATE CASCADE ON DELETE CASCADE
) STRICT, WITHOUT ROWID`;

export const PAGE_DRAFT_AT_BYTES = 512 * 1024;
// Avoid changing the schema on every edit near the threshold.
export const KEEP_PAGED_AT_BYTES = PAGE_DRAFT_AT_BYTES / 2;
const MIN_UNITS = 32 * 1024;
const MAX_UNITS = 128 * 1024;
const MAX_PAGES = Math.ceil(constants.MAX_STRING_LENGTH / MIN_UNITS);

function digest(text: string): string {
    return createHash('sha256').update(text).digest('base64url');
}

// A Gear rolling hash picks cuts from the content. Inserting a cell near
// the start otherwise changes every subsequent fixed-width page. Each
// step shifts one bit, so only the preceding 32 UTF-16 units matter.
// The choice of cuts affects reuse only. SHA-256 verifies the actual bytes.
const gear = new Uint32Array(256);
let seed = 0x6d2b79f5;
for (let i = 0; i < gear.length; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    gear[i] = seed;
}

function page_end(text: string, start: number): number {
    const end = Math.min(text.length, start + MAX_UNITS);
    let cut = end;
    let best = 0xffffffff;
    let hash = 0;
    // Prefer a low hash. For repetitive content without such an anchor,
    // the minimum still gives the following pages a chance to line up.
    for (let i = start + MIN_UNITS - 32; i < end; i++) {
        hash = ((hash << 1) + gear[text.charCodeAt(i) & 255]!) >>> 0;
        if (i < start + MIN_UNITS - 1 || hash >= best) continue;
        best = hash;
        cut = i + 1;
        if (hash < 0x20000) break;
    }
    // A page is written as UTF-8. Keep surrogate pairs together.
    return (text.charCodeAt(cut) & 0xfc00) === 0xdc00 ? cut + 1 : cut;
}

export function split_draft(json: string) {
    const contents = new Map<string, string>();
    const pages: string[] = [];
    // Hash each part so Node only needs to encode one page as UTF-8 at a time.
    const hash = createHash('sha256');
    let bytes = 0;
    for (let start = 0; start < json.length;) {
        const end = page_end(json, start);
        const part = json.slice(start, end);
        const id = digest(part);
        contents.set(id, part);
        pages.push(id);
        hash.update(part);
        bytes += Buffer.byteLength(part);
        start = end;
    }
    const checksum = hash.digest('base64url');
    const manifest = JSON.stringify({
        pendingEdits: { version: 4, bytes, digest: checksum, pages },
    });
    return { manifest, contents, digest: checksum };
}

/** Diff only the ids. INSERT OR IGNORE would still bind every large payload. */
export function replace_draft_pages(
    tx: SqliteWriteTransactionContext, path: string, contents: ReadonlyMap<string, string>,
): void {
    const previous = tx.prepare('SELECT digest FROM draft_pages WHERE entry_path = ?').all(path);
    const keep = new Set<string>();
    const remove = tx.prepare('DELETE FROM draft_pages WHERE entry_path = ? AND digest = ?');
    for (const row of previous) {
        const id = row.digest;
        if (typeof id !== 'string') throw sqlite_file_state_malformed_error();
        if (contents.has(id)) keep.add(id);
        else remove.run(path, id);
    }
    const add = tx.prepare('INSERT INTO draft_pages (entry_path, digest, payload) VALUES (?, ?, ?)');
    for (const [id, payload] of contents) if (!keep.has(id)) add.run(path, id, payload);
}

interface PageReader {
    prepare(sql: string): { get(...parameters: string[]): Record<string, unknown> | undefined };
}

function malformed(): never {
    throw sqlite_file_state_malformed_error();
}

/** Before returning any v3 bytes, check membership, individual pages and order. */
export function read_draft_pages(db: PageReader, path: string, json: string, checked?: ReadonlySet<string>) {
    const count = Number(db.prepare('SELECT count(*) AS n FROM draft_pages WHERE entry_path = ?').get(path)?.n);
    if (!count) return undefined; // Inline. The ordinary decoder rejects a manifest with no pages.
    if (count > MAX_PAGES || json.length > 256 + MAX_PAGES * 46) malformed();
    let root: unknown;
    try { root = JSON.parse(json); } catch { return malformed(); }
    if (!is_plain_record(root) || Object.keys(root).length !== 1 || !is_plain_record(root.pendingEdits)) malformed();
    const manifest = root.pendingEdits;
    const { version, bytes, digest: expected, pages } = manifest;
    if (version !== 4 || Object.keys(manifest).length !== 4
        || typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 1
        || !Array.isArray(pages) || !pages.length || pages.length > MAX_PAGES
        || new Set(pages).size !== count || typeof expected !== 'string') malformed();
    const read = db.prepare('SELECT payload FROM draft_pages WHERE entry_path = ? AND digest = ?');
    // A state replacement only needs to verify its old input. Stream
    // the checks even for a known digest, but don't retain the payload.
    const parts: string[] | undefined = checked?.has(expected) ? undefined : [];
    const hash = createHash('sha256');
    let units = 0;
    let total = 0;
    for (const id of pages) {
        if (typeof id !== 'string' || id.length !== 43) malformed();
        const page = read.get(path, id)?.payload;
        if (typeof page !== 'string' || page.length > MAX_UNITS + 1 || digest(page) !== id) malformed();
        units += page.length;
        total += Buffer.byteLength(page);
        if (units > constants.MAX_STRING_LENGTH || total > bytes) malformed();
        hash.update(page);
        parts?.push(page);
    }
    if (total !== bytes || hash.digest('base64url') !== expected) malformed();
    return { json: parts?.join(''), digest: expected };
}
