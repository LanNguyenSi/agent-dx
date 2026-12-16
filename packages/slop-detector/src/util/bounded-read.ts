import fs from "node:fs";

/**
 * The largest file, in bytes, a scan reads into memory: 5 MiB.
 *
 * A scan walks a repository-controlled tree, and a repository can hold a file
 * of any size: a generated artifact, a vendored blob, a log someone committed,
 * a file that grows while the scan reads it. Loading such a file whole makes
 * one file decide whether the scan survives, so every read of a repository-
 * controlled file goes through `readCapped` and this one limit. Five mebibytes
 * is far above any real source, instruction, config or manifest file, and low
 * enough that a scan's peak memory stays bounded whatever the tree contains.
 *
 * There is deliberately no configuration for it: the bound is a safety limit,
 * not a preference, so a hostile or accidental config cannot raise it.
 */
export const MAX_FILE_BYTES = 5 * 1024 * 1024;

export type BoundedRead =
  /** The file is within the limit; `text` is its whole content, decoded UTF-8. */
  | { status: "ok"; text: string }
  /**
   * The file is larger than {@link MAX_FILE_BYTES}. `size` is its size in
   * bytes on the opened descriptor, or the bytes read if that is more.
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
 * Read `filePath` as UTF-8 text unless it is over {@link MAX_FILE_BYTES}.
 *
 * The size is checked with `fstat` on the opened descriptor, so it describes
 * the file this call holds. The read does not rely on it: it stops one byte
 * past the limit, so a file that grows meanwhile, or a pipe that reports no
 * size, is reported as too large instead of being loaded whole. Memory follows
 * the size of the file, not the limit.
 *
 * A caller decides what each outcome means: the per-file scan warns and skips
 * a `too-large` file, the corpus pass records and skips it, and a failed read
 * keeps what the call site did with an unreadable file before.
 */
export function readCapped(filePath: string): BoundedRead {
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch (error) {
    return { status: "error", error };
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size > MAX_FILE_BYTES) return { status: "too-large", size };

    const chunks: Buffer[] = [];
    let total = 0;
    let want = size + 1;
    while (total <= MAX_FILE_BYTES) {
      const room = MAX_FILE_BYTES + 1 - total;
      const chunk = Buffer.allocUnsafe(Math.min(want, room));
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      chunks.push(chunk.subarray(0, n));
      total += n;
      want = EXTRA_CHUNK_BYTES;
    }
    if (total > MAX_FILE_BYTES) {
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
 * {@link readCapped} for a caller whose existing handling of an unreadable
 * file is to throw (a config load, a `JSON.parse` wrapped in a `try`). A
 * failed read rethrows the underlying error, exactly as an unbounded
 * `readFileSync` would; a file over the limit throws in its place. The
 * caller's own error handling is unchanged, the read is just capped.
 */
export function readCappedOrThrow(filePath: string): string {
  const result = readCapped(filePath);
  if (result.status === "ok") return result.text;
  if (result.status === "error") throw result.error;
  throw new Error(
    `${filePath} is ${result.size} bytes, over the ${MAX_FILE_BYTES}-byte read limit`,
  );
}
