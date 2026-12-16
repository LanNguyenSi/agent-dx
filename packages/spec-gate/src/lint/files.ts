/**
 * The only place lint touches the file system for reading: one hardened
 * reader for every file of a spec directory.
 *
 * A read refuses a link and anything that is not a regular file, caps the
 * size, and decodes UTF-8 fatally. It never throws and never puts an
 * absolute path into a message, because the report is machine-independent.
 * The open itself is the shared hardened read (`../hardened-file.ts`), the
 * one every other reader of these files uses too.
 */
import fs from "node:fs";
import path from "node:path";
import { MAX_SPEC_FILE_BYTES, readHardenedFile } from "../hardened-file.js";

/** More than the format layer accepts (1 MiB of characters, up to 3 bytes each); every reader of these files uses the same cap. */
export const MAX_FILE_BYTES = MAX_SPEC_FILE_BYTES;

export const FILE_ERROR_CODES = [
  "input-missing",
  "input-unreadable",
  "input-not-regular",
  "input-too-large",
  "input-not-utf8",
] as const;
export type FileErrorCode = (typeof FILE_ERROR_CODES)[number];

export type FileRead =
  | { ok: true; text: string }
  | { ok: false; code: FileErrorCode; message: string };

/** A `FileRead` that also keeps the bytes the text was decoded from. */
export type FileBytesRead =
  | { ok: true; text: string; bytes: Buffer }
  | { ok: false; code: FileErrorCode; message: string };

function errno(err: unknown): string {
  return (err as NodeJS.ErrnoException).code ?? "unknown error";
}

function fail(
  code: FileErrorCode,
  message: string,
): { ok: false; code: FileErrorCode; message: string } {
  return { ok: false, code, message };
}

/** What `<spec-dir>` itself is on disk; a link is reported, never followed. */
export type SpecDirState =
  "directory" | "symlink" | "missing" | "not-directory";

/**
 * Classifies the spec directory path without following a link at it. The
 * path is resolved first: the kernel follows a final link when the path ends
 * in `/` or `/.`, so `link/` would otherwise look like a directory.
 */
export function specDirState(specDir: string): SpecDirState {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(path.resolve(specDir));
  } catch {
    return "missing";
  }
  if (stat.isSymbolicLink()) return "symlink";
  return stat.isDirectory() ? "directory" : "not-directory";
}

/**
 * Reads `rel` (`/` separated, below `dir`) as text. Every directory above
 * the file must be a real directory, not a link.
 */
export function readSpecFile(dir: string, rel: string): FileRead {
  const read = readSpecFileBytes(dir, rel);
  return read.ok ? { ok: true, text: read.text } : read;
}

/** `readSpecFile`, and the bytes the text was decoded from. */
export function readSpecFileBytes(dir: string, rel: string): FileBytesRead {
  const parts = rel.split("/");
  let current = dir;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if (errno(err) === "ENOENT") {
        return fail("input-missing", `${rel} does not exist`);
      }
      return fail("input-unreadable", `${rel} cannot be read: ${errno(err)}`);
    }
    if (!stat.isDirectory()) {
      return fail(
        "input-not-regular",
        `${rel} must be below a real directory, not a link or a file`,
      );
    }
  }
  const file = path.join(current, parts[parts.length - 1]!);
  const read = readHardenedFile(file, MAX_FILE_BYTES);
  if (!read.ok) {
    switch (read.reason) {
      case "missing":
        return fail("input-missing", `${rel} does not exist`);
      case "not-regular":
        return fail(
          "input-not-regular",
          `${rel} must be a regular file, not a link or a directory`,
        );
      case "too-large":
        return fail(
          "input-too-large",
          `${rel} is ${read.size} bytes, the limit is ${MAX_FILE_BYTES}`,
        );
      case "unreadable":
        return fail(
          "input-unreadable",
          `${rel} cannot be read: ${errno(read.error)}`,
        );
    }
  }
  const bytes = read.bytes;
  try {
    // Fatal decoding: invalid bytes must not collapse to U+FFFD.
    return {
      ok: true,
      text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      bytes,
    };
  } catch {
    return fail("input-not-utf8", `${rel} is not valid UTF-8`);
  }
}
