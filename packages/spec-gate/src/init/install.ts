/**
 * The file-system half of `spec-gate init`. Every rule here fails closed:
 *
 * - A file is written only at a path below the target directory in which no
 *   entry is a link, and whose real location lies inside the target. The
 *   containment test comes first, so a link that leaves the target is named
 *   as an escape and a link that stays inside as a link.
 * - A file is never opened through a link (`O_NOFOLLOW`), never read when it
 *   is not a regular file (a FIFO would block), and never replaced when its
 *   bytes differ unless `force` says so.
 * - A file whose bytes differ is hashed (a regular file reached without
 *   following a link, at most `MAX_HASHED_BYTES`) and looked up in the ledger
 *   (`ledger.ts`): the bytes of an earlier release make it `outdated`, anything
 *   else `conflicted`. Neither is written without `force`.
 * - `AGENTS.md`, with `--agents-md`, is the one file that is not planted
 *   whole: it belongs to the user, so it is read in full (at most
 *   `MAX_AGENTS_MD_BYTES`, valid UTF-8, a regular file reached through the
 *   same checks as every other path), and the text to write is computed by
 *   `planSection` (`section.ts`) from those bytes and nowhere else. It is
 *   inspected before the first write like the rest and read again right
 *   before its own write, so an edit made in between is not lost; it goes
 *   through the same write and read-back as every other file. The text to
 *   write is held to the same size bound as the text read. What stays: an edit
 *   made after that second read and before the rename that replaces the file
 *   is lost, because the new file is built from the bytes of the second read.
 * - Every file is inspected before the first one is written, so a refusal
 *   leaves the tree as it was. Each file is inspected again right before its
 *   own write; a path that turns into a link between the two is still
 *   refused, but the files written before it stay.
 * - Two limits remain. The writes go through paths and `node:fs` has no
 *   directory-descriptor-relative open, so a directory replaced by a link
 *   after its last check is followed and the write can land outside the
 *   target. After each write the file is checked by three path lookups: the
 *   path is resolved to its real location, then the device and inode of what
 *   the resolved path names are taken, and the file is read back at its path
 *   (its own name never followed as a link). The read-back must have that
 *   device and inode, the planned size and the planned bytes. A file that lies
 *   outside the target, that cannot be read back (a link at its own name
 *   included), that is another file or that differs ends the run with
 *   `write_failed` (the file outside may exist by then); a swap that falls
 *   after the identity is taken is caught this way. `O_NOFOLLOW` covers the
 *   file's own name only, a link at a directory above it is followed. What
 *   stays unnoticed: a directory that becomes a link between the resolution
 *   and the taking of the identity and stays one for the read-back (the run
 *   can then report `written` with any bytes at the path inside); and the
 *   planned bytes put at the checked path (planted, or hard-linked to the
 *   file written outside) by the same party. The run then reports `written`
 *   for a file that also landed outside. A directory replaced by a link to
 *   another place inside the target is followed and not reported either. A
 *   hard link at a target path is not detected: without `force` the file is
 *   `conflicted`, with `force` the name is replaced by a rename and the other
 *   name keeps the old content.
 */
import fs from "node:fs";
import path from "node:path";
import { createFile, replaceFile } from "../state/write.js";
import { InitError } from "./errors.js";
import {
  releaseOfDigest,
  releaseOfSectionDigest,
  sha256Hex,
  type Ledger,
} from "./ledger.js";
import type { Harness, PlannedFile, PlannedSection } from "./plan.js";
import { MAX_AGENTS_MD_BYTES, planSection } from "./section.js";

export type TargetStatus = "written" | "unchanged" | "outdated" | "conflicted";

export interface TargetResult {
  /** Relative to the target directory, with `/` as the separator. */
  path: string;
  /** Absent on a target that belongs to no harness: `AGENTS.md`. */
  harness?: Harness;
  status: TargetStatus;
  /**
   * Only on `outdated`: the first release in the ledger that rendered exactly
   * these bytes for this path.
   */
  from_version?: string;
}

/**
 * A file that differs from the planned text is hashed only up to this size:
 * the files `init` plants are a few kilobytes, and a larger one is not one of
 * them.
 */
export const MAX_HASHED_BYTES = 1024 * 1024;

type Action = "create" | "replace" | "unchanged" | "conflicted" | "outdated";

interface Inspection {
  action: Action;
  /** With `outdated`: the release the ledger names. */
  from?: string;
  /** With `create` and `replace`: the whole text the file is to hold. */
  content?: string;
}

/** What is installed: a file in whole, or the section of `AGENTS.md`. */
type Target =
  ({ section: false } & PlannedFile) | ({ section: true } & PlannedSection);

function display(file: { segments: string[] }): string {
  return file.segments.join("/");
}

function errnoOf(err: unknown): string {
  return (err as NodeJS.ErrnoException).code ?? "unknown error";
}

/** The check the read below depends on, made before anything else. */
function assertNoFollowSupported(): number {
  const flag: unknown = fs.constants.O_NOFOLLOW;
  if (typeof flag !== "number" || flag <= 0) {
    throw new InitError(
      "platform_unsupported",
      "this platform has no O_NOFOLLOW; init would not be able to refuse a link when it opens a file",
    );
  }
  return flag;
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

/** The real location of the target directory, which must exist and be a directory. */
export function resolveRoot(targetDir: string): string {
  let real: string;
  try {
    real = fs.realpathSync.native(targetDir);
  } catch (err) {
    const code = errnoOf(err);
    throw new InitError(
      code === "ENOENT" || code === "ENOTDIR"
        ? "target_not_found"
        : "path_not_readable",
      code === "ENOENT" || code === "ENOTDIR"
        ? "the target directory does not exist"
        : `the target directory cannot be resolved: ${code}`,
    );
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(real);
  } catch (err) {
    throw new InitError(
      "path_not_readable",
      `the target directory cannot be read: ${errnoOf(err)}`,
    );
  }
  if (!stat.isDirectory()) {
    throw new InitError(
      "target_not_a_directory",
      "the target directory is not a directory",
    );
  }
  return real;
}

function lstatOrUndefined(p: string, shown: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p, { throwIfNoEntry: false });
  } catch (err) {
    throw new InitError(
      "path_not_readable",
      `cannot look at ${shown}: ${errnoOf(err)}`,
    );
  }
}

/** Refuses an entry that leaves the target or is a link. */
function checkEntry(
  root: string,
  p: string,
  stat: fs.Stats,
  shown: string,
): void {
  let real: string | undefined;
  try {
    real = fs.realpathSync.native(p);
  } catch (err) {
    // A link that leads nowhere has no real location; it is refused as a link below.
    if (!stat.isSymbolicLink()) {
      throw new InitError(
        "path_not_readable",
        `cannot resolve ${shown}: ${errnoOf(err)}`,
      );
    }
  }
  if (real !== undefined && !isInside(root, real)) {
    throw new InitError(
      "path_escapes_target",
      `${shown} resolves to a place outside the target directory`,
    );
  }
  if (stat.isSymbolicLink()) {
    throw new InitError(
      "path_is_a_symlink",
      `${shown} is a symbolic link and is never followed`,
    );
  }
}

/** `shown` is empty for the target directory itself. */
function writable(p: string, shown: string): void {
  try {
    fs.accessSync(p, fs.constants.W_OK | fs.constants.X_OK);
  } catch (err) {
    throw new InitError(
      "path_not_writable",
      `${shown === "" ? "the target directory" : shown} is not writable: ${errnoOf(err)}`,
    );
  }
}

/**
 * Reads a regular file without following a link and without blocking on a
 * FIFO. Exported for the tests: the inspection has looked at the entry
 * already, so the checks here are what holds when it changed since.
 * `beforeRead` sees the status of the opened descriptor, after the regular
 * file check and before a byte is read; what it throws ends the read.
 */
export function readRegular(
  p: string,
  shown: string,
  noFollow: number,
  // eslint-disable-next-line no-unused-vars
  beforeRead?: (status: fs.Stats) => void,
): Buffer | undefined {
  let fd: number;
  try {
    fd = fs.openSync(
      p,
      fs.constants.O_RDONLY | noFollow | fs.constants.O_NONBLOCK,
    );
  } catch (err) {
    const code = errnoOf(err);
    if (code === "ELOOP") {
      throw new InitError(
        "path_is_a_symlink",
        `${shown} is a symbolic link and is never followed`,
      );
    }
    throw new InitError("path_not_readable", `cannot read ${shown}: ${code}`);
  }
  try {
    const status = fs.fstatSync(fd);
    if (!status.isFile()) {
      throw new InitError(
        "path_not_a_regular_file",
        `${shown} is not a regular file`,
      );
    }
    beforeRead?.(status);
    return fs.readFileSync(fd);
  } catch (err) {
    if (err instanceof InitError) throw err;
    throw new InitError(
      "path_not_readable",
      `cannot read ${shown}: ${errnoOf(err)}`,
    );
  } finally {
    fs.closeSync(fd);
  }
}

/** Where the entry for a path is: not there yet, or a regular file that was checked. */
type Located =
  | { found: false }
  | {
      found: true;
      dir: string;
      shownDir: string;
      target: string;
      shown: string;
      stat: fs.Stats;
    };

/**
 * Walks the path below `root`, refusing a link, an escape and a file where a
 * directory belongs, and checks that the entry at the end, when there is one,
 * is a regular file. A missing directory or file must be creatable in the
 * nearest directory that exists. Reads nothing; creates nothing.
 */
function locate(
  root: string,
  segments: readonly string[],
  shown: string,
): Located {
  const dirSegments = segments.slice(0, -1);
  const name = segments[segments.length - 1] ?? "";
  let dir = root;
  let shownDir = "";
  for (const segment of dirSegments) {
    const next = path.join(dir, segment);
    const nextShown = shownDir === "" ? segment : `${shownDir}/${segment}`;
    const stat = lstatOrUndefined(next, nextShown);
    if (stat === undefined) {
      writable(dir, shownDir);
      return { found: false };
    }
    checkEntry(root, next, stat, nextShown);
    if (!stat.isDirectory()) {
      throw new InitError(
        "path_not_a_directory",
        `${nextShown} is not a directory`,
      );
    }
    dir = next;
    shownDir = nextShown;
  }
  const target = path.join(dir, name);
  const stat = lstatOrUndefined(target, shown);
  if (stat === undefined) {
    writable(dir, shownDir);
    return { found: false };
  }
  checkEntry(root, target, stat, shown);
  if (!stat.isFile()) {
    throw new InitError(
      "path_not_a_regular_file",
      `${shown} is not a regular file`,
    );
  }
  return { found: true, dir, shownDir, target, shown, stat };
}

/** The file may be replaced: it and its directory are writable. */
function assertReplaceable(found: Extract<Located, { found: true }>): void {
  try {
    fs.accessSync(found.target, fs.constants.W_OK);
  } catch (err) {
    throw new InitError(
      "path_not_writable",
      `${found.shown} is not writable: ${errnoOf(err)}`,
    );
  }
  writable(found.dir, found.shownDir);
}

/**
 * Decides what a write of `file` would do, and refuses what must not be
 * written to. Reads and checks only; it creates nothing.
 */
function inspect(
  root: string,
  file: PlannedFile,
  force: boolean,
  noFollow: number,
  ledger: Ledger | undefined,
): Inspection {
  const shown = display(file);
  const found = locate(root, file.segments, shown);
  if (!found.found) return { action: "create", content: file.content };
  const { target, stat } = found;
  const want = Buffer.from(file.content, "utf8");
  // A file of another size cannot be identical: it is not read to find that out.
  let have: Buffer | undefined;
  if (stat.size === want.length) {
    have = readRegular(target, shown, noFollow);
    if (have !== undefined && have.equals(want)) return { action: "unchanged" };
  }
  if (!force) {
    return classify(file, shown, target, have, noFollow, ledger);
  }
  assertReplaceable(found);
  return { action: "replace", content: file.content };
}

/**
 * Decides what a write of the section into `AGENTS.md` would do. The file is
 * read in full, whatever its size relative to the text, because the text
 * comes from `planSection` and not from the file's bytes. A file over the
 * bound or that is not UTF-8 is refused (exit 2); a fence that is not
 * well-formed is `conflicted` and never written, with or without `force`.
 */
function inspectSection(
  root: string,
  section: PlannedSection,
  force: boolean,
  noFollow: number,
  ledger: Ledger | undefined,
): Inspection {
  const shown = display(section);
  const found = locate(root, section.segments, shown);
  const tooLarge = (): InitError =>
    new InitError("file_too_large", `${shown} is larger than init reads`);
  // The text to write is bound like the text read, so a file that fits is not
  // grown past what the next run reads.
  const grown = (content: string): string => {
    if (Buffer.byteLength(content, "utf8") > MAX_AGENTS_MD_BYTES) {
      throw new InitError(
        "file_too_large",
        `${shown} would be larger than init reads once the section is in it`,
      );
    }
    return content;
  };
  let existing: string | undefined;
  if (found.found) {
    const bytes = readRegular(found.target, shown, noFollow, (status) => {
      if (status.size > MAX_AGENTS_MD_BYTES) throw tooLarge();
    });
    if (bytes === undefined || bytes.length > MAX_AGENTS_MD_BYTES) {
      throw tooLarge();
    }
    try {
      existing = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes);
    } catch {
      throw new InitError("file_not_utf8", `${shown} is not valid UTF-8`);
    }
  }
  const plan = planSection(existing, section.content);
  switch (plan.state) {
    case "unchanged":
      return { action: "unchanged" };
    case "malformed":
      return { action: "conflicted" };
    case "create":
      return { action: "create", content: grown(plan.content) };
    case "append":
      if (found.found) assertReplaceable(found);
      return { action: "replace", content: grown(plan.content) };
    case "differs": {
      if (!force) {
        const from =
          ledger === undefined
            ? undefined
            : releaseOfSectionDigest(ledger, shown, sha256Hex(plan.found));
        return from === undefined
          ? { action: "conflicted" }
          : { action: "outdated", from };
      }
      if (found.found) assertReplaceable(found);
      return { action: "replace", content: grown(plan.content) };
    }
  }
}

/**
 * A file that is not the planned text and is not to be replaced: `outdated`
 * when the ledger knows its bytes as the output of an earlier release,
 * `conflicted` otherwise. Anything that keeps the bytes from being hashed (no
 * ledger, a file above the bound, a read that fails) is `conflicted`: the
 * answer before the ledger existed, and the one that never writes.
 */
function classify(
  file: PlannedFile,
  shown: string,
  target: string,
  already: Buffer | undefined,
  noFollow: number,
  ledger: Ledger | undefined,
): Inspection {
  if (ledger === undefined) return { action: "conflicted" };
  let have = already;
  if (have === undefined) {
    try {
      have = readRegular(target, shown, noFollow, (status) => {
        if (status.size > MAX_HASHED_BYTES) {
          throw new InitError(
            "path_not_readable",
            `${shown} is larger than init hashes`,
          );
        }
      });
    } catch (err) {
      if (err instanceof InitError) return { action: "conflicted" };
      throw err;
    }
  }
  if (have === undefined) return { action: "conflicted" };
  const from = releaseOfDigest(ledger, file.harness, shown, sha256Hex(have));
  return from === undefined
    ? { action: "conflicted" }
    : { action: "outdated", from };
}

/**
 * Creates the missing directories of `file`, one by one, and checks each right
 * after it exists. A parent replaced by a link in between is followed by the
 * `mkdir`; the check then refuses it, but the directory outside stays.
 */
function ensureDirs(root: string, file: { segments: string[] }): string {
  let dir = root;
  let shownDir = "";
  for (const segment of file.segments.slice(0, -1)) {
    const next = path.join(dir, segment);
    const nextShown = shownDir === "" ? segment : `${shownDir}/${segment}`;
    let stat = lstatOrUndefined(next, nextShown);
    if (stat === undefined) {
      try {
        fs.mkdirSync(next);
      } catch (err) {
        if (errnoOf(err) !== "EEXIST") {
          throw new InitError(
            "write_failed",
            `cannot create ${nextShown}: ${errnoOf(err)}`,
          );
        }
      }
      stat = lstatOrUndefined(next, nextShown);
    }
    if (stat === undefined) {
      throw new InitError("write_failed", `cannot create ${nextShown}`);
    }
    checkEntry(root, next, stat, nextShown);
    if (!stat.isDirectory()) {
      throw new InitError(
        "path_not_a_directory",
        `${nextShown} is not a directory`,
      );
    }
    dir = next;
    shownDir = nextShown;
  }
  return dir;
}

/** Which file the location check looked at: device and inode. */
interface FileIdentity {
  dev: number;
  ino: number;
}

/**
 * After a write: the file must really lie below the root. A directory that was
 * replaced by a link after its last check leads the write elsewhere, and the
 * run must not report `written` for it. Returns the identity of the file the
 * resolved location names, so the read-back can be tied to it.
 */
function assertWrittenInside(
  root: string,
  dir: string,
  name: string,
  shown: string,
): FileIdentity {
  let real: string;
  let identity: FileIdentity;
  try {
    real = fs.realpathSync.native(path.join(dir, name));
    const status = fs.lstatSync(real);
    identity = { dev: status.dev, ino: status.ino };
  } catch (err) {
    throw new InitError(
      "write_failed",
      `${shown}: its location cannot be checked after the write: ${errnoOf(err)}`,
    );
  }
  if (!isInside(root, real)) {
    throw new InitError(
      "write_failed",
      `${shown}: a directory on its path was replaced by a link and the file was written outside the target directory`,
    );
  }
  return identity;
}

/**
 * After a write: the file at its path inside the target is read back, without
 * following a link at its own name, and must have the device and inode the
 * location check took from the resolved path, the planned size and exactly the
 * planned bytes. The size is compared on the descriptor before a byte is read.
 * A write that was led elsewhere by a swapped directory leaves nothing, other
 * bytes or another file here. Whatever fails, the run says `write_failed` for
 * the relative path only.
 */
function assertReadBack(
  dir: string,
  name: string,
  shown: string,
  expected: string,
  noFollow: number,
  checked: FileIdentity,
): void {
  const planned = Buffer.from(expected, "utf8");
  let actual: Buffer | undefined;
  try {
    actual = readRegular(path.join(dir, name), shown, noFollow, (status) => {
      if (status.dev !== checked.dev || status.ino !== checked.ino) {
        throw new InitError(
          "write_failed",
          `${shown}: the file read back is not the file whose location was checked (not_the_checked_file)`,
        );
      }
      if (status.size !== planned.length) {
        throw new InitError(
          "write_failed",
          `${shown}: its content after the write is not the planned content`,
        );
      }
    });
  } catch (err) {
    if (err instanceof InitError && err.code === "write_failed") throw err;
    const why = err instanceof InitError ? err.code : errnoOf(err);
    throw new InitError(
      "write_failed",
      `${shown}: it cannot be read back after the write (${why})`,
    );
  }
  if (actual === undefined || !actual.equals(planned)) {
    throw new InitError(
      "write_failed",
      `${shown}: its content after the write is not the planned content`,
    );
  }
}

/**
 * What a hook sees of the target it runs for: its path, and the text the file
 * is to hold (for `AGENTS.md`, the section before the inspection and the whole
 * file after it).
 */
export interface HookTarget {
  segments: string[];
  content: string;
}

/**
 * Test seams: they run in the gaps of one file's inspection and write. The
 * base no-unused-vars rule reads the names in a signature as variables.
 */
export interface InstallHooks {
  /** Before the inspection that precedes each write, after the first pass. */
  // eslint-disable-next-line no-unused-vars
  beforeReinspect?: (file: HookTarget) => void;
  /** Between that inspection and the creation of the directories. */
  // eslint-disable-next-line no-unused-vars
  afterInspect?: (file: HookTarget) => void;
  /** After the directories exist, right before the file is written. */
  // eslint-disable-next-line no-unused-vars
  afterEnsureDirs?: (file: HookTarget) => void;
  /** After the file is written, before the checks that follow the write. */
  // eslint-disable-next-line no-unused-vars
  afterWrite?: (file: HookTarget) => void;
}

/**
 * Installs `files` below `targetDir`, and with `section` the fenced section of
 * `AGENTS.md` after them. Returns one result per target; throws an `InitError`
 * on the first refusal, before any write when the refusal is known up front.
 */
export function installFiles(
  targetDir: string,
  files: readonly PlannedFile[],
  force: boolean,
  hooks: InstallHooks = {},
  ledger?: Ledger,
  section?: PlannedSection,
): TargetResult[] {
  const noFollow = assertNoFollowSupported();
  const root = resolveRoot(targetDir);
  const targets: Target[] = [
    ...files.map((file): Target => ({ ...file, section: false })),
    ...(section !== undefined
      ? [{ ...section, section: true } satisfies Target]
      : []),
  ];
  const look = (target: Target): Inspection =>
    target.section
      ? inspectSection(root, target, force, noFollow, ledger)
      : inspect(root, target, force, noFollow, ledger);
  for (const target of targets) look(target);

  const results: TargetResult[] = [];
  for (const target of targets) {
    const shown = display(target);
    const done = (status: TargetStatus, from?: string): void => {
      results.push({
        path: shown,
        ...(!target.section ? { harness: target.harness } : {}),
        status,
        ...(from !== undefined ? { from_version: from } : {}),
      });
    };
    try {
      hooks.beforeReinspect?.(target);
      const { action, from, content = target.content } = look(target);
      if (
        action === "unchanged" ||
        action === "conflicted" ||
        action === "outdated"
      ) {
        done(action, from);
        continue;
      }
      const planned = { segments: target.segments, content };
      hooks.afterInspect?.(planned);
      const dir = ensureDirs(root, target);
      hooks.afterEnsureDirs?.(planned);
      const name = target.segments[target.segments.length - 1] ?? "";
      const written =
        action === "create"
          ? createFile(dir, name, content)
          : replaceFile(dir, name, content);
      if (!written.ok) {
        throw new InitError("write_failed", `${shown}: ${written.message}`);
      }
      hooks.afterWrite?.(planned);
      const checked = assertWrittenInside(root, dir, name, shown);
      assertReadBack(dir, name, shown, content, noFollow, checked);
      done("written");
    } catch (err) {
      if (err instanceof InitError && results.length > 0) {
        const so = results
          .filter((r) => r.status === "written")
          .map((r) => r.path);
        if (so.length > 0) {
          throw new InitError(
            err.code,
            `${err.message} (already written: ${so.join(", ")})`,
          );
        }
      }
      throw err;
    }
  }
  return results;
}
