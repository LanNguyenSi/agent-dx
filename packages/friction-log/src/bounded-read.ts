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
/**
 * The longest transcript line `scan` parses, in characters (UTF-16 code units,
 * the unit of a JavaScript string's length). The parsed form of a line takes
 * many times its length in memory, so the file limit alone does not bound it:
 * one dense line can run the process out of heap. This is far above the lines
 * real transcripts hold.
 */
export const TRANSCRIPT_MAX_LINE_CHARS = 16 * 1024 * 1024;

export type BoundedRead =
  /** The file is within the limit; `text` is its whole content, decoded UTF-8. */
  | { status: "ok"; text: string }
  /**
   * The file is larger than the limit given to {@link readCapped}. `exact` is
   * true when `size` is the size of the opened descriptor. It is false when
   * the read passed the limit (a file that grew, or a pipe that reported no
   * size): `size` is then the bytes read before the read stopped, and only
   * "more than the limit" is a fact about the input.
   */
  | { status: "too-large"; size: number; exact: boolean }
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
 * Memory follows the bytes actually read, never the source's chunking: each
 * chunk is filled to its end before the next one is allocated, so a source
 * that delivers little per read (a pipe with small writes) cannot pin one
 * allocation per read. The bytes of a file that did not grow are held once
 * until they are decoded; several chunks are held twice while they are joined.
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
    if (size > maxBytes) return { status: "too-large", size, exact: true };

    // Each chunk is filled to its end before the next one is allocated. A
    // source that delivers little per read (a pipe with small writes) would
    // otherwise pin one whole chunk allocation per short read, which made
    // memory follow the number of reads instead of the bytes read.
    const cap = maxBytes + 1;
    const chunks: Buffer[] = [];
    let total = 0;
    let want = size > 0 ? size + 1 : EXTRA_CHUNK_BYTES;
    let ended = false;
    while (total < cap) {
      const chunk = Buffer.allocUnsafe(Math.min(want, cap - total));
      let filled = 0;
      while (filled < chunk.length) {
        const n = fs.readSync(fd, chunk, filled, chunk.length - filled, null);
        if (n === 0) {
          ended = true;
          break;
        }
        filled += n;
      }
      total += filled;
      if (filled > 0) chunks.push(chunk.subarray(0, filled));
      want = EXTRA_CHUNK_BYTES;
      if (ended) break;
    }
    if (total > maxBytes) {
      // The read stopped at the limit, not at the end of the input.
      return { status: "too-large", size: total, exact: false };
    }
    // A file that did not grow is one chunk, so it is not copied to join it.
    const whole = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    return { status: "ok", text: whole.toString("utf8") };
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
 * both the size and the limit. When `exact` is false the read stopped at the
 * limit before the input ended (a pipe, or a file that grew), so no size of
 * the input is known and the message says it is more than the limit instead
 * of naming the bytes read as if that were its size.
 */
export function describeOverLimit(
  size: number,
  maxBytes: number,
  exact: boolean,
): string {
  const mib = maxBytes / (1024 * 1024);
  const mibLabel = Number.isInteger(mib) ? `${mib}` : mib.toFixed(1);
  const sizePart = exact
    ? `is ${size} bytes`
    : `is more than ${maxBytes} bytes`;
  return `${sizePart}, over the ${mibLabel} MiB (${maxBytes}-byte) limit`;
}
