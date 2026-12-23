import fs from "node:fs";

/**
 * The largest external file each command reads into memory, in bytes.
 *
 * `import`, `digest --include-peers` and `scan` all read a file the caller
 * does not control (a note, a peer's export, a session transcript) and load it
 * whole. Without a bound one oversized file decides whether the command
 * survives, or, in the Stop hook, silently crashes the scan. Each command has
 * its own limit because their real inputs differ in size: markdown notes are
 * small, a peer export is a full db dump, and a transcript of a long session
 * is the largest, so a scan must tolerate far more than an import without
 * dropping real sessions.
 *
 * There is deliberately no configuration for these: they are safety limits, not
 * preferences, so a hostile or accidental config cannot raise one.
 */
export const IMPORT_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const PEER_MAX_FILE_BYTES = 16 * 1024 * 1024;
export const TRANSCRIPT_MAX_FILE_BYTES = 128 * 1024 * 1024;

export type BoundedRead =
  /** The file is within the limit; `text` is its whole content, decoded UTF-8. */
  | { status: "ok"; text: string }
  /**
   * The file is larger than the limit given to {@link readCapped}. `size` is
   * its size on the opened descriptor, or the bytes read if that is more (a
   * file that grew, or a pipe that reported no size).
   */
  | { status: "too-large"; size: number }
  /**
   * The file could not be opened or read (missing, a directory, a permission
   * error, an I/O failure). `error` is the underlying error, for a caller that
   * rethrows it or names it.
   */
  | { status: "error"; error: unknown };

/** The step for a file that holds more than its size said (it grew, or a pipe). */
const EXTRA_CHUNK_BYTES = 64 * 1024;

/**
 * Read `filePath` as UTF-8 text unless it is over `maxBytes`.
 *
 * The size is checked with `fstat` on the opened descriptor, so it describes
 * the file this call holds. The read does not rely on it: it reads at most
 * `maxBytes + 1`, so a file that grows while it is being read, or a pipe that
 * reports no size, is reported as too large instead of being loaded whole.
 * Memory follows the limit, never the file: nothing over `maxBytes + 1` bytes
 * is ever buffered, so a caller refuses an oversized input without paying to
 * read it.
 *
 * A caller decides what each outcome means: `import` records a per-file error,
 * the peer digest degrades that one section to a warning, and `scan` throws so
 * the CLI reports the failure and stores nothing.
 */
export function readCapped(filePath: string, maxBytes: number): BoundedRead {
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch (error) {
    return { status: "error", error };
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size > maxBytes) return { status: "too-large", size };

    const chunks: Buffer[] = [];
    let total = 0;
    let want = size + 1;
    while (total <= maxBytes) {
      const room = maxBytes + 1 - total;
      const chunk = Buffer.allocUnsafe(Math.min(want, room));
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      chunks.push(chunk.subarray(0, n));
      total += n;
      want = EXTRA_CHUNK_BYTES;
    }
    if (total > maxBytes) {
      return {
        status: "too-large",
        size: Math.max(total, fs.fstatSync(fd).size),
      };
    }
    return { status: "ok", text: Buffer.concat(chunks).toString("utf8") };
  } catch (error) {
    return { status: "error", error };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * One-line description of a refused read, naming the bytes found and the limit.
 * Every caller's failure path (an import error line, a peer warning, a scan
 * error) puts this after the file it is about, so the message always states
 * both the size and the limit.
 */
export function describeOverLimit(size: number, maxBytes: number): string {
  const mib = maxBytes / (1024 * 1024);
  const mibLabel = Number.isInteger(mib) ? `${mib}` : mib.toFixed(1);
  return `is ${size} bytes, over the ${mibLabel} MiB (${maxBytes}-byte) limit`;
}
