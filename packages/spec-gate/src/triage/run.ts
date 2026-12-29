/**
 * The `triage` step: read `<spec-dir>/triage.json` through the format
 * parser, derive the class, write `class` and `rule_version` back, and
 * report what was derived. The derivation itself is pure and lives in
 * `rules.ts`; this module owns the file system. A run holds the spec
 * directory's lock (`../spec-dir-guard.ts`) from before the read until after
 * the rename, and a file changed by hand in between is refused and kept.
 */
import fs from "node:fs";
import path from "node:path";
import { MAX_FILE_BYTES, specDirState } from "../lint/files.js";
import {
  changedMessage,
  stillHolds,
  withSpecDirLock,
} from "../spec-dir-guard.js";
import {
  parseTriage,
  type FormatError,
  type TriageClass,
  type TriageFieldName,
} from "../formats/index.js";
import {
  deriveTriageClass,
  profileForClass,
  type TriageDerivation,
  type TriageProfile,
} from "./rules.js";

/** The report the verb prints on stdout. */
export interface TriageReport {
  class: TriageClass;
  rule_version: number;
  row: number;
  unknown_fields: TriageFieldName[];
  profile: TriageProfile | null;
}

export type TriageRunResult =
  | {
      ok: true;
      file: string;
      derivation: TriageDerivation;
      report: TriageReport;
    }
  | {
      ok: false;
      kind:
        | "missing-file"
        | "symlink"
        | "read-error"
        | "too-large"
        | "not-utf8"
        | "parse-error"
        | "locked"
        | "write-error";
      file: string;
      message: string;
      errors?: FormatError[];
    };

/**
 * The exit code of `spec-gate triage` for a failed run: 1 when the file was
 * read and its content is not a valid `triage.json` (the run's result with
 * errors, like a lint with findings), 2 when it could not be read or
 * written (a missing or unreadable file, a link, a file over the size limit
 * or not valid UTF-8, a refused write).
 */
export function triageExitCode(
  result: Extract<TriageRunResult, { ok: false }>,
): 1 | 2 {
  return result.kind === "parse-error" ? 1 : 2;
}

/** The file the verb reads and writes. */
export function triageFilePath(specDir: string): string {
  return path.join(specDir, "triage.json");
}

type TriageFailure = Extract<TriageRunResult, { ok: false }>;

/**
 * Reads `file` the way the lint reads a spec file: one descriptor opened
 * without following a link, the size checked on that descriptor before any
 * byte is read (at most `MAX_FILE_BYTES`), and a fatal UTF-8 decoding, so a
 * file the verb could not decode exactly is refused and never rewritten. A
 * byte order mark is kept as the character it decodes to, which the parser
 * then rejects as not JSON.
 */
function readTriageText(
  file: string,
  specDir: string,
):
  | { ok: true; text: string; bytes: Buffer }
  | { ok: false; failure: TriageFailure } {
  const fail = (
    kind: TriageFailure["kind"],
    message: string,
  ): { ok: false; failure: TriageFailure } => ({
    ok: false,
    failure: { ok: false, kind, file, message: `triage: ${message}` },
  });
  const unreadable = (code: string) =>
    fail("read-error", `cannot read ${file}: ${code}`);
  let fd: number;
  try {
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY |
        (fs.constants.O_NOFOLLOW ?? 0) |
        (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return fail("missing-file", `no triage.json in ${specDir}`);
    }
    return unreadable(code ?? (err as Error).message);
  }
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) {
      return unreadable(opened.isDirectory() ? "EISDIR" : "not a regular file");
    }
    if (opened.size > MAX_FILE_BYTES) {
      return fail(
        "too-large",
        `${file} is ${opened.size} bytes, the limit is ${MAX_FILE_BYTES}`,
      );
    }
    // One byte more than the size told: a file that grew since is caught.
    const bytes = Buffer.alloc(opened.size + 1);
    let filled = 0;
    while (filled < bytes.length) {
      const n = fs.readSync(fd, bytes, filled, bytes.length - filled, null);
      if (n === 0) break;
      filled += n;
    }
    if (filled > opened.size) {
      return unreadable("the file changed while it was being read");
    }
    try {
      const read = bytes.subarray(0, filled);
      return {
        ok: true,
        text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          read,
        ),
        bytes: read,
      };
    } catch {
      return fail("not-utf8", `${file} is not valid UTF-8`);
    }
  } catch (err) {
    return unreadable(
      (err as NodeJS.ErrnoException).code ?? (err as Error).message,
    );
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Runs the verb on `<specDir>/triage.json`. A missing or unreadable file, a
 * symlink, a file over the size limit or not valid UTF-8, or a parse error
 * returns a failure and never writes. The file is
 * rewritten only once the fields parse: the new text goes to a temporary
 * file in the same directory, which is renamed over `triage.json`; a failed
 * write removes the temporary file and leaves the original untouched. A held
 * lock refuses the run before the read.
 */
export function runTriage(specDir: string): TriageRunResult {
  const file = triageFilePath(specDir);
  if (specDirState(specDir) === "symlink") {
    return {
      ok: false,
      kind: "symlink",
      file,
      message: `triage: ${specDir} is a symlink, refusing to read it`,
    };
  }
  // A path that is no directory holds no file: the read names why, and no lock
  // file is left to be made beside it.
  if (specDirState(specDir) !== "directory") {
    const absent = readTriageText(file, specDir);
    if (!absent.ok) return absent.failure;
  }
  return withSpecDirLock(
    specDir,
    "triage.json",
    (held, message): TriageRunResult => ({
      ok: false,
      kind: held ? "locked" : "write-error",
      file,
      message: `triage: ${message}`,
    }),
    () => rewriteTriage(specDir),
  );
}

/** The read-change-write of `triage`, run while the lock is held. */
function rewriteTriage(specDir: string): TriageRunResult {
  const file = triageFilePath(specDir);
  try {
    if (fs.lstatSync(file).isSymbolicLink()) {
      return {
        ok: false,
        kind: "symlink",
        file,
        message: `triage: ${file} is a symlink, refusing to read it`,
      };
    }
  } catch {
    // lstat failed; the read below reports the missing or unreadable file.
  }
  const read = readTriageText(file, specDir);
  if (!read.ok) return read.failure;
  const text = read.text;

  const parsed = parseTriage(text);
  if (!parsed.ok) {
    return {
      ok: false,
      kind: "parse-error",
      file,
      message: `triage: ${file} is not a valid triage.json`,
      errors: parsed.errors,
    };
  }

  const derivation = deriveTriageClass(parsed.value);
  const doc = JSON.parse(text) as Record<string, unknown>;
  doc["class"] = derivation.class;
  doc["rule_version"] = derivation.rule_version;
  const written = `${JSON.stringify(doc, null, 2)}\n`;
  const temp = `${file}.tmp-${process.pid}`;
  // Carry the original permission bits onto the rewritten file; the default
  // mode of `writeFileSync` (0666 minus the umask) would widen a 0600 file.
  let mode: number;
  let created = false;
  try {
    // Only the permission bits: setuid, setgid and sticky are never carried
    // onto a data file.
    mode = fs.statSync(file).mode & 0o777;
    fs.accessSync(file, fs.constants.W_OK);
    // `wx`: never follow or reuse an existing path at the temporary name.
    fs.writeFileSync(temp, written, { flag: "wx", mode });
    created = true;
    // The umask applies to the `mode` option, so set the bits explicitly.
    fs.chmodSync(temp, mode);
    if (!stillHolds(file, read.bytes)) {
      fs.rmSync(temp, { force: true });
      return {
        ok: false,
        kind: "write-error",
        file,
        message: `triage: ${changedMessage("triage.json")}`,
      };
    }
    fs.renameSync(temp, file);
  } catch (err) {
    // Only delete the temporary path this run created; something else may
    // already sit at the temporary name (EEXIST) and must be left alone.
    if (created) {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // the temporary file stays; the named failure below is what callers see.
      }
    }
    const code = (err as NodeJS.ErrnoException).code;
    return {
      ok: false,
      kind: "write-error",
      file,
      message: `triage: cannot write ${file}: ${code ?? (err as Error).message}`,
    };
  }

  return {
    ok: true,
    file,
    derivation,
    report: {
      class: derivation.class,
      rule_version: derivation.rule_version,
      row: derivation.row,
      unknown_fields: derivation.unknown_fields,
      profile: profileForClass(derivation.class),
    },
  };
}
