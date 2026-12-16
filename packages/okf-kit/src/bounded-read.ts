import fs from "node:fs";
import { MAX_GIT_OUTPUT_BYTES } from "./git.js";

/**
 * The most bytes `okf-kit` reads from one repository-controlled file: a
 * bundle document, a citation target, a prose-reference target, a file whose
 * lines `citation-drift` compares. The value is `MAX_GIT_OUTPUT_BYTES`, the
 * cap on a blob read through `git show`, so a file and a blob are judged by
 * one limit. A checked-out repository is untrusted input, and a multi-GiB
 * file named by a citation would otherwise be read whole into the heap.
 */
export const MAX_FILE_BYTES = MAX_GIT_OUTPUT_BYTES;

/** `code` of a `FileTooLargeError`. Internal: `citations-resolve` routes a target to `target-too-large` by it, and no finding carries it. */
export const FILE_TOO_LARGE_CODE = "FILE_TOO_LARGE";

/** A file over `MAX_FILE_BYTES`: `size` is what was seen, at least the limit plus one. */
export class FileTooLargeError extends Error {
  readonly code = FILE_TOO_LARGE_CODE;
  constructor(
    readonly size: number,
    readonly limit: number = MAX_FILE_BYTES,
  ) {
    super(`file is ${size} bytes, over the ${limit} byte limit`);
    this.name = "FileTooLargeError";
  }
}

/** `16 MiB`-style rendering of the limit, for messages. */
export function describeLimit(limit: number = MAX_FILE_BYTES): string {
  return `${limit / (1024 * 1024)} MiB`;
}

/**
 * Reads `file` as UTF-8 text, never holding more than `limit` bytes. The size
 * is checked on the opened descriptor (`fstat`), and the read itself stops one
 * byte past the limit, so a file that grows after the check still cannot
 * exceed it: it throws `FileTooLargeError` instead. Every other failure (a
 * missing file, a permission error, a directory) is thrown unchanged, as
 * `fs.readFileSync` would.
 */
export function readFileBounded(
  file: string,
  limit: number = MAX_FILE_BYTES,
): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY);
  try {
    const size = fs.fstatSync(fd).size;
    if (size > limit) throw new FileTooLargeError(size, limit);
    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.allocUnsafe(Math.min(limit + 1, 64 * 1024));
    for (;;) {
      const room = Math.min(chunk.length, limit + 1 - total);
      const n = fs.readSync(fd, chunk, 0, room, null);
      if (n === 0) break;
      total += n;
      if (total > limit) throw new FileTooLargeError(total, limit);
      chunks.push(Buffer.from(chunk.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}
