/**
 * Reading one file of the work tree: a regular file at the name itself (a
 * symbolic link is refused, so a spec pull request cannot point a name at
 * content it did not commit as that name), bounded; the bytes are compared
 * as bytes and decoded fatally only for parsing, so two different byte
 * sequences never pass as one. The open itself is the shared hardened read
 * (`../hardened-file.ts`), the one every other reader of these files uses
 * too.
 */
import { MAX_SPEC_FILE_BYTES, readHardenedFile } from "../hardened-file.js";
import { ExportError } from "./errors.js";
import type { ExportErrorCode } from "./errors.js";

/** The cap of the other readers of these files (`canonical/load.ts`). */
export const MAX_WORKTREE_BYTES = MAX_SPEC_FILE_BYTES;

/** The text of bytes read by `readWorktreeBytes`, decoded fatally. */
export function decodeWorktreeText(bytes: Buffer, what: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ExportError("not-utf8", `${what} is not valid UTF-8`);
  }
}

/**
 * The bytes of one work tree file: a regular file at the name itself (a
 * symbolic link is refused, so a spec pull request cannot point a name at
 * content it did not commit as that name), bounded, and never decoded, so
 * a comparison of two reads sees every byte, a byte order mark included.
 */
export function readWorktreeBytes(
  file: string,
  what: string,
  missingCode: ExportErrorCode,
): Buffer {
  const read = readHardenedFile(file, MAX_WORKTREE_BYTES);
  if (!read.ok) {
    switch (read.reason) {
      case "missing":
        throw new ExportError(missingCode, `${what} does not exist`);
      case "not-regular":
        throw new ExportError(
          "not-regular",
          `${what} must be a regular file, not a link or a directory`,
        );
      case "too-large":
        throw new ExportError(
          "input-too-large",
          `${what} is ${read.size} bytes, the limit is ${MAX_WORKTREE_BYTES}`,
        );
      case "unreadable":
        throw new ExportError(missingCode, `${what} cannot be read`);
    }
  }
  return read.bytes;
}

/** The text of one work tree file: the bytes, decoded fatally. */
export function readWorktreeText(
  file: string,
  what: string,
  missingCode: ExportErrorCode,
): string {
  return decodeWorktreeText(readWorktreeBytes(file, what, missingCode), what);
}
