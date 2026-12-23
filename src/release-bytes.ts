/** Below this the next garbage collection is soon enough. */
const MIN_RELEASED_BYTES = 1024 * 1024;
/** What an inflated part's buffer may hold past the part itself (see zip-package.ts). */
const SPARE_BYTES = 1;

/**
 * Free a large typed array's memory now rather than at a later garbage
 * collection. The collector counts such memory only loosely, and an idle app
 * may not run it for minutes, so the bytes of a worksheet read once at open
 * stayed allocated long after.
 *
 * The caller must be the array's only user: afterwards it, and every view of
 * its buffer, is empty. A view of part of a buffer is left alone, since the
 * rest of the buffer is someone else's.
 */
export function release_bytes(bytes: ArrayBufferView): void {
    const buffer = bytes.buffer as ArrayBuffer & { transfer?: (length: number) => ArrayBuffer };
    if (bytes.byteLength < MIN_RELEASED_BYTES || buffer.byteLength - bytes.byteLength > SPARE_BYTES) return;
    if (typeof buffer.transfer !== 'function') return;
    buffer.transfer(0);
}
