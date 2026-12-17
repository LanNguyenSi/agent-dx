/**
 * Probe mode: `--probe-commands <path>` of `digest` and `lint` reads the
 * command set from a work tree file instead of `.spec-gate/commands.yaml` at
 * `commands_ref`, so that a command set can be tried before it is
 * committed. What probe mode prints is never an input of `propose`,
 * `approve-check`, `export` or `closure`: none of them takes the option.
 *
 * The file is read through the hardened spec-directory reader: it must lie
 * inside the work tree of the repository, every path component from the
 * top level of that work tree down to the file must be a real directory or
 * the regular file itself (a link anywhere below the top level is refused),
 * it is capped at the reader's size limit and decoded as strict UTF-8.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readSpecFileBytes, type FileErrorCode } from "./files.js";

/** The cold read of a probe digest; outside probe mode it is never read. */
export const COLDREAD_PROBE_FILE = "review/coldread.probe.md";

/** The code of a probe file that does not lie inside the work tree. */
export const PROBE_OUTSIDE_CODE = "probe-outside-work-tree";

export interface ProbeCommands {
  /** The path of the file relative to the work tree top level, `/` separated. */
  file: string;
  /** The text, decoded strictly. */
  text: string;
  /** `sha256:<64 hex>` of the file's bytes. */
  sha256: string;
}

export type ProbeRead =
  | ({ ok: true } & ProbeCommands)
  | {
      ok: false;
      code: FileErrorCode | typeof PROBE_OUTSIDE_CODE;
      message: string;
    };

function realpath(p: string): string | null {
  try {
    // The native form, as the layout check of `git-hardening.ts` takes it, so
    // a spelling in another case is compared with the case on disk: on a
    // volume that folds case the two spellings of one directory are the one
    // path, and on a volume that does not the spelling that is not on disk is
    // no path at all.
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

/**
 * Reads the probe command set `file` (absolute, or relative to the current
 * directory) inside the work tree whose top level is `top`. The top level is
 * found as the highest directory on the path of `file` that is the top
 * level, so a link below it that points back at it is still a component
 * the reader refuses. Two paths are the same directory when their real paths
 * are, and a real path is the one the file system gives, so a spelling of the
 * path in another case is inside the work tree on a volume that folds case and
 * outside it on a volume that does not. A message never holds an absolute
 * path, and the path the result and the stamp carry is the one that was given.
 */
export function readProbeCommands(file: string, top: string): ProbeRead {
  const abs = path.resolve(file);
  const root = realpath(top);
  let anchor: string | undefined;
  if (root !== null) {
    let current = path.dirname(abs);
    for (;;) {
      if (realpath(current) === root) anchor = current;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  if (anchor === undefined) {
    return {
      ok: false,
      code: PROBE_OUTSIDE_CODE,
      message:
        "the --probe-commands file does not lie inside the work tree of the repository",
    };
  }
  const rel = path.relative(anchor, abs).split(path.sep).join("/");
  const read = readSpecFileBytes(anchor, rel);
  if (!read.ok) {
    return {
      ok: false,
      code: read.code,
      message: `--probe-commands: ${read.message}`,
    };
  }
  return {
    ok: true,
    file: rel,
    text: read.text,
    sha256: `sha256:${createHash("sha256").update(read.bytes).digest("hex")}`,
  };
}
