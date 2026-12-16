/**
 * One hardened read of one file, shared by every reader of the files of a
 * spec directory and of the other files these commands take from a
 * repository: the lint (`lint/files.ts`), the digest (`canonical/load.ts`),
 * the export work tree check (`exporters/worktree.ts`), `propose`
 * (`state/propose.ts`), `intake file --check` (`adapters/file.ts`), the
 * `.git` entry (`canonical/git-hardening.ts`) and the init ledger
 * (`init/ledger.ts`).
 *
 * The file is opened once, with `O_RDONLY`, `O_NOFOLLOW` and `O_NONBLOCK`:
 * a link at the name is refused by the open itself (ELOOP) and never
 * followed, so there is no check that a swapped path could slip between.
 * A platform without `O_NOFOLLOW` (Windows, for one) is the exception:
 * there the name is looked at before the open, so a link put in place
 * between the two is followed.
 * `O_NONBLOCK` keeps a FIFO from blocking the open. Being a regular file
 * and being at most the given size are decided on the descriptor, before
 * any byte is read, and the bytes are read through that same descriptor.
 * The reader never throws: every outcome is returned, and each caller
 * names it in its own error code and message.
 */
import fs from "node:fs";

/** The cap of every reader of the files of a spec directory (over 1 MiB of characters, up to 3 bytes each). */
export const MAX_SPEC_FILE_BYTES = 4 * 1024 * 1024;

/**
 * `missing`: no file at the name. `not-regular`: a link at the name, or a
 * descriptor that is not a regular file. `too-large`: the size on the
 * descriptor is over the limit. `unreadable`: the read could not be made.
 */
export type HardenedRead =
  | { ok: true; bytes: Buffer }
  | { ok: false; reason: "missing" }
  | { ok: false; reason: "not-regular" }
  | { ok: false; reason: "too-large"; size: number }
  | { ok: false; reason: "unreadable"; error: unknown };

/** Whether the name itself is there and is something else than a regular file. */
function isOtherKind(file: string): boolean {
  try {
    return !fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The bytes of `file`: at most `maxBytes`, a regular file at the name
 * itself, never read through a link. See the header.
 */
export function readHardenedFile(file: string, maxBytes: number): HardenedRead {
  // Undefined where the platform has no such flag, whatever the types say.
  const noFollow = (fs.constants.O_NOFOLLOW as number | undefined) ?? 0;
  if (noFollow === 0 && isOtherKind(file)) {
    return { ok: false, reason: "not-regular" };
  }
  let fd: number;
  try {
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | noFollow | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, reason: "missing" };
    // A link at the name: the kernel refused the open. It is refused as
    // what it is, the same as one found by any earlier look.
    if (code === "ELOOP") return { ok: false, reason: "not-regular" };
    // A directory without read permission or a socket fails the open too;
    // it is named as what it is, not as a file that cannot be read.
    if (isOtherKind(file)) return { ok: false, reason: "not-regular" };
    return { ok: false, reason: "unreadable", error: err };
  }
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) return { ok: false, reason: "not-regular" };
    if (opened.size > maxBytes) {
      return { ok: false, reason: "too-large", size: opened.size };
    }
    return { ok: true, bytes: fs.readFileSync(fd) };
  } catch (err) {
    return { ok: false, reason: "unreadable", error: err };
  } finally {
    fs.closeSync(fd);
  }
}
