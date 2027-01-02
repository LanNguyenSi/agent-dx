/**
 * One hardened read of one file, shared by these readers of the files of a
 * spec directory and of other files the commands take from a repository: the
 * lint (`lint/files.ts`), the digest (`canonical/load.ts`), the export work
 * tree check (`exporters/worktree.ts`), `propose` (`state/propose.ts`),
 * the source and `--check` of `intake file` (`adapters/file.ts`), the `.git` entry
 * (`canonical/git-hardening.ts`), the init ledger (`init/ledger.ts`) and the
 * lock and compare of the verbs that change a spec directory
 * (`spec-dir-guard.ts`).
 *
 * The file is opened once, with `O_RDONLY`, `O_NOFOLLOW` and `O_NONBLOCK`:
 * a link at the name is refused by the open itself and never followed, so
 * there is no check that a swapped path could slip between. A platform
 * without `O_NOFOLLOW` (Windows, for one) is the exception: there the name is
 * looked at before the open, so a link put in place between the two is
 * followed. `O_NONBLOCK` keeps a FIFO from blocking the open. Being a regular
 * file and being at most the given size are decided on the descriptor, before
 * any byte is read, and the bytes are read through that same descriptor. A
 * successful read also names the file it read by the device and inode numbers
 * of that descriptor, so that a caller can tell whether a name still leads to
 * that file without opening it again.
 * The reader never throws: every outcome is returned, and each caller
 * names it in its own error code and message.
 */
import fs from "node:fs";

/** The cap of every reader of the files of a spec directory (over 1 MiB of characters, up to 3 bytes each). */
export const MAX_SPEC_FILE_BYTES = 4 * 1024 * 1024;

/** Which file a descriptor or a name leads to. Bigint, so that no number is rounded. */
export interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

/**
 * `missing`: no file at the name. `not-regular`: a link at the name, or a
 * descriptor that is not a regular file. `too-large`: the size on the
 * descriptor is over the limit. `unreadable`: the read could not be made.
 */
export type HardenedRead =
  | { ok: true; bytes: Buffer; identity: FileIdentity }
  | { ok: false; reason: "missing" }
  | { ok: false; reason: "not-regular" }
  | { ok: false; reason: "too-large"; size: number }
  | { ok: false; reason: "unreadable"; error: unknown };

/**
 * What a look at the name itself says against reading it: something else than
 * a regular file, or a size over the limit. Null when it says nothing, which
 * includes a name that cannot be looked at.
 */
function refusedByName(file: string, maxBytes: number): HardenedRead | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return null;
  }
  return refusedByStat(stat, maxBytes);
}

function refusedByStat(stat: fs.Stats, maxBytes: number): HardenedRead | null {
  if (!stat.isFile()) return { ok: false, reason: "not-regular" };
  if (stat.size > maxBytes) {
    return { ok: false, reason: "too-large", size: stat.size };
  }
  return null;
}

/**
 * The bytes of `file`: at most `maxBytes`, a regular file at the name
 * itself, never read through a link at that name. See the header.
 */
export function readHardenedFile(file: string, maxBytes: number): HardenedRead {
  // Undefined where the platform has no such flag, whatever the types say.
  const noFollow = (fs.constants.O_NOFOLLOW as number | undefined) ?? 0;
  if (noFollow === 0) {
    const refused = refusedByName(file, maxBytes);
    if (refused !== null) return refused;
  }
  let fd: number;
  try {
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | noFollow | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: false, reason: "missing" };
    }
    // The open refuses a link, a socket and a file without read permission
    // alike; the name says which of them it is. A link loop in a parent
    // directory gives the same error code as a link at the name, so the code
    // alone does not decide.
    return (
      refusedByName(file, maxBytes) ?? {
        ok: false,
        reason: "unreadable",
        error: err,
      }
    );
  }
  try {
    const opened = fs.fstatSync(fd);
    const refused = refusedByStat(opened, maxBytes);
    if (refused !== null) return refused;
    const { dev, ino } = fs.fstatSync(fd, { bigint: true });
    // No more than the size that was checked, also when the file grows now.
    const bytes = Buffer.alloc(opened.size);
    let filled = 0;
    while (filled < bytes.length) {
      const n = fs.readSync(fd, bytes, filled, bytes.length - filled, null);
      if (n === 0) break;
      filled += n;
    }
    return {
      ok: true,
      bytes: bytes.subarray(0, filled),
      identity: { dev, ino },
    };
  } catch (err) {
    return { ok: false, reason: "unreadable", error: err };
  } finally {
    fs.closeSync(fd);
  }
}
