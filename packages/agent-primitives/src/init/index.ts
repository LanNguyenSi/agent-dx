import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { UsageError } from "../envelope.js";
import { escapeLine } from "../terminal-text.js";
import {
  isPathContained,
  physicalRealpath,
  placeLinkSource,
  resolveDeepestExisting,
  resolveDeepestExistingLenient,
  UnresolvablePathError,
} from "../probe/containment.js";
import {
  findLedgerMatch,
  readSkillLedgerSafe,
  type SkillLedgerEntry,
} from "./ledger.js";

export type { SkillLedgerEntry } from "./ledger.js";

/** A harness whose skill directory `init` can write into. */
export type Harness = "claude" | "codex" | "opencode";

export const ALL_HARNESSES: readonly Harness[] = [
  "claude",
  "codex",
  "opencode",
];

/**
 * Path, relative to the target directory, of the skill file for each
 * harness. `init` never writes anywhere under `.claude/agents/`: that
 * directory is owned by a different installer (orchestrator-workflow) and
 * carries its own role prompts and manifest hashes.
 */
const HARNESS_REL_PATH: Record<Harness, string> = {
  claude: path.join(".claude", "skills", "agent-primitives", "SKILL.md"),
  codex: path.join(".agents", "skills", "agent-primitives", "SKILL.md"),
  opencode: path.join(".opencode", "skills", "agent-primitives", "SKILL.md"),
};

/** One target file's outcome. `outdated` is additive (added alongside the
 * original three, none of which changed meaning or exit code): the
 * existing target's bytes are byte-identical to a `assets/skill/SKILL.md`
 * this package released at an earlier version (per the checked-in ledger,
 * see `ledger.ts`), rather than to an unknown edit. `init` never writes an
 * `outdated` target by default; see the envelope-status-mapping note on
 * `InitResult.status` below and docs/init.md for why report-only was
 * chosen over an automatic upgrade. Values otherwise
 * match the status vocabulary the envelope already knows about
 * (`written`/`unchanged` -> ok, `conflicted`/`outdated` -> finding). */
export type InitTargetStatus =
  "written" | "unchanged" | "conflicted" | "outdated";

export interface InitTargetResult {
  harness: Harness;
  path: string;
  status: InitTargetStatus;
  /** Present only when `status` is `"outdated"`: the ledger version
   * (never the pending one, whose digest is the current asset's) whose
   * asset is byte-identical to
   * what is currently installed at this target, so a caller can decide
   * whether `--force` is safe without comparing bytes by hand. */
  matchedVersion?: string;
}

export interface InitOptions {
  /** Harnesses to install into. Defaults to `["claude"]`. */
  harnesses?: Harness[];
  /** Directory the harness-specific skill paths are resolved under.
   * Defaults to `process.cwd()`. */
  targetDir?: string;
  /** Overwrite a conflicting existing file instead of reporting
   * `conflicted`. Defaults to `false`. */
  force?: boolean;
  /** Test seam: skill content to install, in place of the packaged
   * `assets/skill/SKILL.md`. */
  content?: string;
  /** Test seam: digest ledger entries to check a differing existing
   * target's bytes against, in place of the checked-in
   * `assets/skill-ledger.json`. */
  ledger?: SkillLedgerEntry[];
}

export interface InitResult {
  /** Envelope-status mapping (the worst outcome across every requested
   * harness, most severe first): `conflicted` if any target conflicted;
   * else `outdated` if any target is outdated; else `written` if any
   * target was newly written or overwritten; else `unchanged`.
   * `conflicted` and `outdated` both map to the envelope's `finding`
   * class (exit `1`); `written`/`unchanged` map to `ok` (exit `0`), same
   * as before `outdated` existed. */
  status: InitTargetStatus;
  targets: InitTargetResult[];
  /** Non-fatal notes. Populated when the checked-in digest ledger
   * (`assets/skill-ledger.json`) could not be fully loaded (missing,
   * unparsable, wrong shape, or one or more malformed entries): `init`
   * degrades to treating the ledger as empty (or as missing just those
   * entries) rather than failing the run, and names the cause here. Also
   * populated with one entry per `outdated` target, naming
   * `agent-primitives init --force` and the matched version as the safe
   * way to replace that unmodified earlier copy. Empty otherwise. Kept so
   * `init`'s result shape matches every other subcommand's
   * envelope-facing fields. */
  warnings: string[];
}

/** The conditions `init` maps to a named usage-error reason instead of
 * letting a raw errno message (or a bare `Error`) through: `-t`, or a path
 * segment above the target, is a file (`ENOTDIR`); a directory sits at the
 * target file path itself (`EISDIR`); an entry that is neither a regular
 * file nor a directory (a FIFO, a socket, a device node) sits at the
 * target file path, which `init` refuses to read or write rather than
 * blocking on it; the target is not readable (`EACCES`, or another read
 * failure with no portable errno mapping); the target is not writable
 * (`EACCES`, e.g. a read-only file with `--force` whose content differs
 * from the skill being installed); a symlink sits at the target file path, whether caught by
 * pre-validation or, for one planted after pre-validation ran, by the
 * write's own `O_NOFOLLOW` open (`ELOOP`); the resolved target falls
 * outside `--target-dir`; the platform does not offer the `O_NOFOLLOW`
 * constant the write's symlink guard is built from; the directories on
 * the way to the target run through a procfs (`target_in_procfs`,
 * refused before anything is created); a directory on the way to the
 * target cannot be created because the level above it is missing or
 * takes no new entries (`target_directory_not_creatable`). A `--force`
 * replacement of a differing existing target is atomic (written to a
 * temporary file in the target's own directory and renamed over it), so
 * `target_not_writable` can also name a target that became unwritable
 * after pre-validation but before the replacement's own writability
 * check, and `target_write_failed` names a replacement whose write to the
 * temporary file made no progress, in which case the target still holds
 * its old bytes. */
export type InitFsErrorReason =
  | "target_in_procfs"
  | "target_directory_not_creatable"
  | "target_not_a_directory"
  | "target_path_is_a_directory"
  | "target_not_a_regular_file"
  | "target_not_readable"
  | "target_not_writable"
  | "target_write_failed"
  | "target_is_a_symlink"
  | "target_escapes_directory"
  | "platform_unsupported";

/** A `UsageError` carrying one of `InitFsErrorReason`, so the CLI action
 * can report it on the envelope's own `reason` field instead of the
 * generic `"usage_error"` every other usage error gets. `targets` is
 * filled in by `init()` itself with whatever harnesses were already
 * written or found unchanged before this error surfaced: the helpers that
 * construct this error (`resolveTargetPath`, `writeOne`) validate or write
 * one harness at a time and have no view of the others, so `init()` is the
 * only place that can attach that history. */
export class InitFsUsageError extends UsageError {
  public targets: InitTargetResult[] = [];
  /** Warnings the run had already collected when it failed (today: a
   * degraded skill digest ledger), so the usage-error envelope keeps
   * them. */
  public warnings: string[] = [];

  constructor(
    message: string,
    public readonly reason: InitFsErrorReason,
  ) {
    super(message);
  }
}

/** Maps an errno-bearing filesystem error to `InitFsUsageError`. Returns
 * the original error unchanged when its code is not one of the named
 * cases. */
function mapInitFsError(
  err: unknown,
  harness: Harness,
  filePath: string,
  operation: "read" | "write" = "write",
): unknown {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOTDIR") {
    return new InitFsUsageError(
      `init: a path segment above the target for harness "${harness}" is ` +
        `not a directory: ${filePath}`,
      "target_not_a_directory",
    );
  }
  if (code === "EISDIR") {
    return new InitFsUsageError(
      `init: the target for harness "${harness}" is a directory, not a ` +
        `file: ${filePath}`,
      "target_path_is_a_directory",
    );
  }
  if (code === "EACCES") {
    if (operation === "read") {
      return new InitFsUsageError(
        `init: the target for harness "${harness}" is not readable: ${filePath}`,
        "target_not_readable",
      );
    }
    return new InitFsUsageError(
      `init: the target for harness "${harness}" is not writable: ${filePath}`,
      "target_not_writable",
    );
  }
  if (code === "ELOOP") {
    return new InitFsUsageError(
      `init: a symbolic link was encountered resolving the target for ` +
        `harness "${harness}" and will not be followed: ${filePath}`,
      "target_is_a_symlink",
    );
  }
  return err;
}

/**
 * Reads the packaged skill file. Resolved relative to this module's own
 * compiled location (`dist/init/index.js` -> `../../assets/skill/SKILL.md`,
 * two levels up to the package root, the same depth `src/init/index.ts`
 * sits at under `src/`), so the same relative path resolves correctly
 * whether this file is running from `dist/` or, via `tsx`, from `src/`
 * directly.
 */
function readPackagedSkill(): string {
  const url = new URL("../../assets/skill/SKILL.md", import.meta.url);
  return fs.readFileSync(url, "utf8");
}

/**
 * `O_NOFOLLOW` gates `writeOne`'s own `open()` against a symlink planted
 * after pre-validation ran (see `resolveTargetPath`'s docblock). It is
 * combined into the open flags with a bitwise OR, which silently drops an
 * operand that turns out to be `0` or `undefined` instead of failing
 * loudly, so a platform without the constant is refused rather than
 * quietly written through a symlink from then on.
 *
 * Checked at the start of every `init()` call rather than at module load:
 * this module is imported unconditionally by the CLI and by the package's
 * barrel, so a module-scope throw would take `probe`, `verify`, and
 * `doctor` down with it on such a platform. As a call-time
 * `InitFsUsageError` the refusal instead reaches the caller through the
 * envelope contract every other `init` refusal uses, as `usage_error` with
 * reason `platform_unsupported`, exit `2`, and only for `init`.
 */
function assertNoFollowSupported(): void {
  const flag: unknown = fs.constants.O_NOFOLLOW;
  if (typeof flag !== "number" || flag <= 0) {
    throw new InitFsUsageError(
      "init: fs.constants.O_NOFOLLOW is not a positive number on this " +
        "platform; refusing to write a skill file whose symlink guard " +
        "would be silently dropped from the write's open flags",
      "platform_unsupported",
    );
  }
}

/** One requested harness after pre-validation: where its skill file goes,
 * and what is already there. */
interface ValidatedTarget {
  harness: Harness;
  filePath: string;
  /** Content of the regular file already sitting at `filePath`, or
   * `undefined` when nothing is there yet. Read once, during validation,
   * so the write phase never has to read an entry whose type it would
   * have to re-check first. */
  existing: string | undefined;
}

/**
 * Resolves `harness`'s target file under `absTargetDir` and refuses it
 * before anything is written when the refusal can be known without
 * writing anything.
 *
 * A symlink at the literal target path is refused outright, whether it
 * dangles, resolves inside `absTargetDir`, or escapes it, and whether or
 * not `--force` was given, since a target file is never written through a
 * symlink. A directory already sitting at the target file path is refused
 * the same way `EISDIR` from the write itself would be, but before any
 * write happens. Any other entry that is not a regular file (a FIFO, a
 * socket, a device node) is refused too, and refused here, before the
 * content read below: opening a FIFO for reading blocks until a writer
 * appears, so an entry of that kind must be rejected by its type rather
 * than discovered by reading it.
 *
 * An existing regular file is then read, once, and compared with the
 * content that would be installed. The comparison decides both the
 * outcome the write phase reports (identical content is `unchanged`, with
 * no write at all) and whether write access matters: `access(W_OK)` is
 * checked only when a write is actually due, so a read-only target that
 * already holds exactly the packaged skill is reported `unchanged` under
 * `--force` instead of being refused as unwritable.
 *
 * The final path is then resolved (walking up past any segment that does
 * not exist yet, such as the harness's own skill subdirectory on a first
 * run) and checked for containment, so a pre-existing symlink anywhere
 * further up the path (e.g. `.claude` itself pointing outside
 * `targetDir`) cannot redirect the write either.
 */
/**
 * Whether the directories on the way to `p` run through a procfs: `p`
 * or a directory above it lies in one (`/proc` by spelling on every
 * platform, or a filesystem `statfs` reports as procfs, which covers a
 * procfs mounted or bind-mounted elsewhere), or is reached through a
 * link of one, a symlink that points into one included. The walk is the
 * one `probe` refuses a `link` value by (`placeLinkSource`): every
 * directory component and every hop of `p`'s own symlink chain is
 * looked at where it physically sits.
 *
 * `init` refuses such a target before it creates anything. A link of a
 * procfs is followed by handle, not by the text `readlink` returns for
 * it, so `/proc/<pid>/fd/<n>` of a directory that was removed is a
 * directory that exists and takes no new entries: a `mkdir` below it
 * answers `ENOENT` while its parent answers `EEXIST`, the one pair of
 * answers a recursive `mkdir` never gets out of, and where the path
 * leads is not something the containment check can place either.
 *
 * Exported for its own unit tests, which run on every platform.
 */
export function runsThroughProcfs(p: string): boolean {
  const placement = placeLinkSource(p);
  return "refused" in placement && placement.refused === "proc magic link";
}

/** True when something is at `p`, a dangling symlink included. */
function lexists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates `dir` and every missing directory above it for `harness`'s
 * target `filePath`, one level per `mkdir` call and never with
 * `recursive`. The missing levels are found in one walk up from `dir`
 * to the first level that exists (a dangling symlink counts as
 * existing: `mkdir` cannot create there either), then created from the
 * outermost one down.
 *
 * Every failure ends the call; nothing is retried. That is the point:
 * `mkdirSync` with `recursive: true` answers `ENOENT` for a level by
 * creating its parent and trying again, and never returns when the
 * parent exists but takes no new entries (`/proc/<pid>/fd/<n>` of a
 * removed directory on Linux, which `runsThroughProcfs` refuses up
 * front; this is what bounds every shape that predicate does not
 * know). `ENOENT` here is `target_directory_not_creatable`; `EEXIST`
 * means the level appeared since the walk and goes on to the check
 * below; any other error (`ENOTDIR`, `EACCES`) is thrown as it is for
 * the caller to map.
 *
 * Each level is `lstat`-ed right after its `mkdir` and before the next
 * one is made inside it: it must be a directory of its own. A symlink
 * standing there was planted between the walk and the `mkdir`
 * (`target_is_a_symlink`: it is not followed, so nothing is created
 * through it), and anything else that is not a directory is
 * `target_not_a_directory`. Levels that existed before the walk are
 * not judged here, a symlink to a directory among them included: the
 * caller's containment re-check of the finished path covers those.
 *
 * Last, `dir` itself must resolve to a directory, which also covers a
 * `dir` that existed all along: a dangling symlink there is
 * `target_directory_not_creatable`, a file `target_not_a_directory`.
 *
 * Exported for its own unit tests.
 */
export function createDirLevels(
  dir: string,
  harness: Harness,
  filePath: string,
): void {
  const notCreatable = (level: string): InitFsUsageError =>
    new InitFsUsageError(
      `init: a directory on the way to the target for harness "${harness}" ` +
        `could not be created (${level}): the level above it is missing or ` +
        `takes no new entries: ${filePath}`,
      "target_directory_not_creatable",
    );
  const notADirectory = (): InitFsUsageError =>
    new InitFsUsageError(
      `init: a path segment above the target for harness "${harness}" is ` +
        `not a directory: ${filePath}`,
      "target_not_a_directory",
    );
  const missing: string[] = [];
  let cur = dir;
  while (!lexists(cur)) {
    missing.unshift(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break; // filesystem root
    cur = parent;
  }
  for (const level of missing) {
    try {
      fs.mkdirSync(level);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") throw notCreatable(level);
      if (code !== "EEXIST") throw err;
    }
    const made = fs.lstatSync(level);
    if (made.isSymbolicLink()) {
      throw new InitFsUsageError(
        `init: a symbolic link appeared at ${level} while the directories ` +
          `for the target for harness "${harness}" were created and will ` +
          `not be followed: ${filePath}`,
        "target_is_a_symlink",
      );
    }
    if (!made.isDirectory()) throw notADirectory();
  }
  let reached: fs.Stats;
  try {
    reached = fs.statSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      throw notCreatable(dir);
    }
    throw err;
  }
  if (!reached.isDirectory()) throw notADirectory();
}

function resolveTargetPath(
  absTargetDir: string,
  resolvedTargetDir: string,
  harness: Harness,
  force: boolean,
  content: string,
): ValidatedTarget {
  const filePath = path.join(absTargetDir, HARNESS_REL_PATH[harness]);

  // Before anything else looks at the path, and long before the write
  // phase creates a directory: see `runsThroughProcfs`.
  if (runsThroughProcfs(path.dirname(filePath))) {
    throw new InitFsUsageError(
      `init: the directories on the way to the target for harness ` +
        `"${harness}" run through a procfs, where a path can lead to a ` +
        `directory that takes no new entries; nothing was created ` +
        `(--target-dir ${absTargetDir}): ${filePath}`,
      "target_in_procfs",
    );
  }

  // `throwIfNoEntry: false` only suppresses ENOENT (nothing there yet, the
  // common case); an ancestor segment that is a file rather than a
  // directory (`-t` itself, most often) still throws ENOTDIR here, so that
  // case is mapped the same way writeOne's own filesystem calls are.
  let lst: fs.Stats | undefined;
  try {
    lst = fs.lstatSync(filePath, { throwIfNoEntry: false });
  } catch (err) {
    throw mapInitFsError(err, harness, filePath);
  }

  let existing: string | undefined;
  if (lst !== undefined) {
    if (lst.isSymbolicLink()) {
      throw new InitFsUsageError(
        `init: resolved target for harness "${harness}" is a symbolic link ` +
          `and will not be followed (--target-dir ${absTargetDir}): ${filePath}`,
        "target_is_a_symlink",
      );
    }

    if (lst.isDirectory()) {
      throw new InitFsUsageError(
        `init: the target for harness "${harness}" is a directory, not a ` +
          `file: ${filePath}`,
        "target_path_is_a_directory",
      );
    }

    if (!lst.isFile()) {
      throw new InitFsUsageError(
        `init: the target for harness "${harness}" is neither a regular ` +
          `file nor a directory (a FIFO, a socket, or a device node, say) ` +
          `and will be neither read nor written: ${filePath}`,
        "target_not_a_regular_file",
      );
    }

    try {
      existing = fs.readFileSync(filePath, "utf8");
    } catch (err) {
      const mapped = mapInitFsError(err, harness, filePath, "read");
      if (mapped instanceof InitFsUsageError) throw mapped;
      throw new InitFsUsageError(
        `init: the target for harness "${harness}" could not be read: ${filePath}`,
        "target_not_readable",
      );
    }

    // A target that already holds exactly this content is `unchanged`: no
    // write is due, so its write permissions are none of init's business.
    if (existing !== content && force) {
      try {
        fs.accessSync(filePath, fs.constants.W_OK);
      } catch (err) {
        throw mapInitFsError(err, harness, filePath);
      }
    }
  }

  let resolvedFile: string;
  try {
    resolvedFile = resolveDeepestExisting(filePath);
  } catch (err) {
    // A target this process cannot place (a symlink whose own mode is
    // 000, say) is never judged to sit inside the directory: refused the
    // same way a target resolving outside it is.
    if (!(err instanceof UnresolvablePathError)) throw err;
    throw new InitFsUsageError(
      `init: cannot resolve the target for harness "${harness}" to check ` +
        `it stays inside --target-dir (${absTargetDir}): ${filePath} ` +
        `(${err.reason})`,
      "target_escapes_directory",
    );
  }
  if (!isPathContained(resolvedTargetDir, resolvedFile)) {
    throw new InitFsUsageError(
      `init: resolved target for harness "${harness}" escapes --target-dir ` +
        `(${absTargetDir}): ${filePath}`,
      "target_escapes_directory",
    );
  }
  return { harness, filePath, existing };
}

/**
 * Writes `content` to `target.filePath`, mirroring the
 * write-if-new-or-identical / conflicted-otherwise semantics of
 * orchestrator-workflow's own `installFile` (not imported: that module is
 * internal to its own package): a path that does not exist yet, or exists
 * with byte-identical content, is written or reported unchanged with no
 * further action; a path that exists with different content is reported
 * `conflicted` (or, when its bytes match a released version in `ledger`,
 * `outdated`) unless `force` is set, in which case it is overwritten and
 * reported `written` either way (an outdated target is not distinguished
 * from a conflicted one once `--force` authorizes the overwrite: both are
 * being replaced the same way). What is already at the path comes from
 * `target.existing`, read once during pre-validation behind the type check
 * there, so nothing here reads an entry of unknown type.
 *
 * `dir` is created (`createDirLevels`: one `mkdir` per missing level,
 * never `recursive`, each level checked before the next is made inside
 * it) unconditionally before anything else, which is also documented
 * behavior: a missing `-t` directory (or any missing segment of the
 * harness's own skill subdirectory) is created rather than treated as an
 * error. Once created, its real path is re-checked for containment: a
 * level that already exists as a directory symlink is walked straight
 * through instead of refused, so a symlink introduced between
 * `resolveTargetPath`'s own check and this call (e.g. `.claude` created
 * by something else in the meantime) would otherwise still land the
 * write outside `resolvedTargetDir`.
 *
 * There are two shapes of write. A name that is not there yet is claimed
 * with an `O_CREAT | O_EXCL | O_NOFOLLOW` open and written in place: the
 * `O_NOFOLLOW` is the matching guard against a symlink planted in the
 * gap between `resolveTargetPath`'s own check (which already refused any
 * symlink present at pre-validation time) and this open, failing the
 * open with `ELOOP` (mapped to the same named reason,
 * `target_is_a_symlink`) instead of following it. A differing existing
 * target under `--force` is replaced atomically instead (see
 * `replaceExistingAtomically`): the new bytes go to a temporary file in
 * the same directory that is fsynced and then renamed over the target,
 * so a crash or a failed write leaves either the old or the new file at
 * the name, never a truncated one. The rename does not follow a symlink:
 * one planted at the target after the checks is replaced (its own link
 * is unlinked, the target name now holds the new regular file), which is
 * the same end state the `O_NOFOLLOW` guard aims at on the fresh path,
 * reached by relinking rather than by refusing.
 */
/** Classifies a target's differing existing bytes for the report-only
 * (`!force`) path: `outdated` when the bytes match a released version's
 * digest in the ledger `getLedger` resolves (a known earlier copy, not a
 * local edit), else the pre-existing `conflicted`. Never called when
 * `existing === content` (that path returns `unchanged` before reaching
 * this), so a match found here always names a version other than the one
 * about to be installed. `getLedger` is a thunk, not a resolved array, so
 * the checked-in `assets/skill-ledger.json` (or its `--force`-free
 * equivalent read cost) is paid only for a target that actually reaches
 * this branch, never for a target that writes cleanly or fails
 * pre-validation first. */
function classifyDiffering(
  existing: string,
  getLedger: () => readonly SkillLedgerEntry[],
): Pick<InitTargetResult, "status" | "matchedVersion"> {
  const match = findLedgerMatch(existing, getLedger());
  return match
    ? { status: "outdated", matchedVersion: match.version }
    : { status: "conflicted" };
}

/** Removes `tempPath` if it is still there, ignoring a removal failure:
 * the original target was never touched by the failed replacement, so a
 * leftover temporary file is a cleanup detail, not a corruption of the
 * skill file. Called with the exact path the replacement created. */
function removeInitTemp(tempPath: string): void {
  try {
    fs.rmSync(tempPath, { force: true });
  } catch {
    // A temporary file that outlives a failed replace is reported by the
    // next run's own checks; it is never written over the target.
  }
}

/** Best-effort `fsync` of the directory holding a renamed file, so the
 * rename itself (the directory entry change) is durable, not just the
 * file's contents. Every platform `init` supports can open its own target
 * directory this way, but a failure here is not a failure of the write
 * (the rename already landed) and the platform may simply not offer the
 * call, so it is swallowed. */
function fsyncDirectory(dir: string): void {
  let dirFd: number | undefined;
  try {
    dirFd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    fs.fsyncSync(dirFd);
  } catch {
    // Durability of the directory entry is a bonus, not a contract.
  } finally {
    if (dirFd !== undefined) {
      try {
        fs.closeSync(dirFd);
      } catch {
        // Already best effort.
      }
    }
  }
}

/** Replaces an existing, differing regular `filePath` (a target `--force`
 * has just authorized rewriting) with `content`, atomically: the new bytes
 * land in a fresh temporary file in the same directory, given the target's
 * own permission bits, fsynced, then renamed over the target, so a crash
 * or a failed write at any point leaves either the old or the new file at
 * the target name, never a truncated one. The temporary's name is random
 * (pid plus entropy), always starts with a dot, and never ends in
 * `SKILL.md`, so a stray one is never mistaken for a skill file.
 *
 * Writability is checked first: a rename moves the directory entry, not
 * the file's bytes, so a target that is not writable would otherwise be
 * replaced through its directory instead of being refused with
 * `target_not_writable`, the way the old `O_TRUNC` open refused it.
 * Pre-validation usually catches an unwritable target earlier, but a
 * target that turns read-only in the gap between that check and this one
 * is caught here, which is the point of checking again.
 *
 * On success `mode` (the target's `lstat` mode as last observed) is
 * restored on the renamed file so an overwrite neither widens nor narrows
 * the target's permissions. On any failure the temporary is removed by its
 * exact path and the target keeps its old bytes. */
function replaceExistingAtomically(
  harness: Harness,
  filePath: string,
  dir: string,
  content: string,
  mode: number,
): void {
  try {
    fs.accessSync(filePath, fs.constants.W_OK);
  } catch (err) {
    throw mapInitFsError(err, harness, filePath);
  }

  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString(
      "hex",
    )}.tmp`,
  );
  let tempFd: number;
  try {
    tempFd = fs.openSync(
      tempPath,
      fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        fs.constants.O_NOFOLLOW,
    );
  } catch (err) {
    throw mapInitFsError(err, harness, filePath);
  }

  try {
    try {
      // The temporary inherits the mode a fresh `open` would give it
      // filtered through the umask; `fchmod` sets the target's own bits
      // exactly so the replacement is not silently more permissive (or
      // more restrictive) than the file it replaces.
      fs.fchmodSync(tempFd, mode & 0o7777);
      const bytes = Buffer.from(content);
      let offset = 0;
      while (offset < bytes.length) {
        const written = fs.writeSync(
          tempFd,
          bytes,
          offset,
          bytes.length - offset,
        );
        if (written <= 0) {
          throw new InitFsUsageError(
            `init: writing the target for harness "${harness}" made no progress: ${filePath}`,
            "target_write_failed",
          );
        }
        offset += written;
      }
      // Durable before it becomes visible at the target name.
      fs.fsyncSync(tempFd);
    } finally {
      fs.closeSync(tempFd);
    }
  } catch (err) {
    removeInitTemp(tempPath);
    throw err;
  }

  try {
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    removeInitTemp(tempPath);
    throw mapInitFsError(err, harness, filePath);
  }
  fsyncDirectory(dir);
}

function writeOne(
  target: ValidatedTarget,
  content: string,
  force: boolean,
  absTargetDir: string,
  resolvedTargetDir: string,
  getLedger: () => readonly SkillLedgerEntry[],
): InitTargetResult {
  const { harness, filePath, existing } = target;
  const dir = path.dirname(filePath);
  try {
    createDirLevels(dir, harness, filePath);

    // Placed physically, as `resolveDeepestExisting` places the target:
    // the JavaScript `realpath` collapses a `..` in a symlinked
    // component's target lexically and would place `dir` elsewhere.
    const realDir = physicalRealpath(dir);
    if (!isPathContained(resolvedTargetDir, realDir)) {
      throw new InitFsUsageError(
        `init: resolved target for harness "${harness}" escapes ` +
          `--target-dir (${absTargetDir}) after directory creation: ${filePath}`,
        "target_escapes_directory",
      );
    }

    let liveExisting: string | undefined;
    let liveMode: number | undefined;
    if (existing !== undefined) {
      // Validation and writing are separate phases. Re-read an existing
      // regular target here so a remove or rewrite in that gap cannot turn
      // stale validation data into an incorrect `unchanged` result.
      const liveStat = fs.lstatSync(filePath, { throwIfNoEntry: false });
      if (liveStat !== undefined) {
        if (liveStat.isSymbolicLink()) {
          throw new InitFsUsageError(
            `init: resolved target for harness "${harness}" is a symbolic link ` +
              `and will not be followed: ${filePath}`,
            "target_is_a_symlink",
          );
        }
        if (liveStat.isDirectory()) {
          throw new InitFsUsageError(
            `init: the target for harness "${harness}" is a directory, not a ` +
              `file: ${filePath}`,
            "target_path_is_a_directory",
          );
        }
        if (!liveStat.isFile()) {
          throw new InitFsUsageError(
            `init: the target for harness "${harness}" is not a regular file: ${filePath}`,
            "target_not_a_regular_file",
          );
        }
        // Permission bits the atomic replace restores on the new file.
        liveMode = liveStat.mode;
        try {
          liveExisting = fs.readFileSync(filePath, "utf8");
        } catch (err) {
          const mapped = mapInitFsError(err, harness, filePath, "read");
          if (mapped instanceof InitFsUsageError) throw mapped;
          throw new InitFsUsageError(
            `init: the target for harness "${harness}" could not be read: ${filePath}`,
            "target_not_readable",
          );
        }
      }
      if (liveExisting === content) {
        return { harness, path: filePath, status: "unchanged" };
      }
      if (liveExisting !== undefined && !force) {
        return {
          harness,
          path: filePath,
          ...classifyDiffering(liveExisting, getLedger),
        };
      }
    }

    // A differing existing target with --force is the one intentional
    // overwrite, authorized by both the validation read and the fresh read
    // above. It is replaced through a temporary file renamed over the
    // target, so a crash or a failed write leaves the old or the new file,
    // never a truncated one.
    if (force && liveExisting !== undefined) {
      replaceExistingAtomically(
        harness,
        filePath,
        dir,
        content,
        liveMode as number,
      );
      return { harness, path: filePath, status: "written" };
    }

    let fd: number;
    try {
      // Claim an absent name atomically. Without O_EXCL, a regular file
      // planted after the final lstat would be silently truncated.
      fd = fs.openSync(
        filePath,
        fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          fs.constants.O_NOFOLLOW,
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") {
        throw err;
      }

      // A regular target won the absent-name race. Revalidate it and
      // apply the ordinary identical/conflict/--force semantics; never
      // truncate it merely because the earlier observation was absent.
      const racedStat = fs.lstatSync(filePath);
      if (racedStat.isSymbolicLink()) {
        throw new InitFsUsageError(
          `init: resolved target for harness "${harness}" is a symbolic link ` +
            `and will not be followed: ${filePath}`,
          "target_is_a_symlink",
        );
      }
      if (!racedStat.isFile()) {
        throw new InitFsUsageError(
          `init: the raced target for harness "${harness}" is not a regular file: ${filePath}`,
          racedStat.isDirectory()
            ? "target_path_is_a_directory"
            : "target_not_a_regular_file",
        );
      }
      let racedExisting: string;
      try {
        racedExisting = fs.readFileSync(filePath, "utf8");
      } catch (readErr) {
        const mapped = mapInitFsError(readErr, harness, filePath, "read");
        if (mapped instanceof InitFsUsageError) throw mapped;
        throw new InitFsUsageError(
          `init: the target for harness "${harness}" could not be read: ${filePath}`,
          "target_not_readable",
        );
      }
      if (racedExisting === content) {
        return { harness, path: filePath, status: "unchanged" };
      }
      if (!force) {
        return {
          harness,
          path: filePath,
          ...classifyDiffering(racedExisting, getLedger),
        };
      }
      // A regular target the earlier absent-name observation missed, now
      // replaced under --force through the same atomic path as the
      // non-race overwrite, so it too is never left half-written.
      replaceExistingAtomically(
        harness,
        filePath,
        dir,
        content,
        racedStat.mode,
      );
      return { harness, path: filePath, status: "written" };
    }

    // A fresh name, claimed with O_EXCL above: there is no earlier content
    // to corrupt, so it is written in place with no temporary.
    try {
      const bytes = Buffer.from(content);
      let offset = 0;
      while (offset < bytes.length) {
        const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
        if (written <= 0) {
          throw new InitFsUsageError(
            `init: writing the target for harness "${harness}" made no progress: ${filePath}`,
            "target_write_failed",
          );
        }
        offset += written;
      }
    } finally {
      fs.closeSync(fd);
    }
    return { harness, path: filePath, status: "written" };
  } catch (err) {
    if (err instanceof UsageError) throw err;
    throw mapInitFsError(err, harness, filePath);
  }
}

/**
 * Installs the packaged `assets/skill/SKILL.md` into one or more harnesses'
 * skill directories under `targetDir`. Every requested harness's target is
 * validated up front, before any file is written: containment, a symlink,
 * a directory or another non-regular entry already at the target path,
 * and, for a target whose content differs from the skill being installed
 * under `--force`, that target's write access are all conditions knowable
 * without writing anything, and all are checked before the first write, so
 * an escape or a pre-existing conflict of that kind on, say, the third of
 * three requested harnesses is refused without leaving the first two
 * written. A condition that only surfaces during the write itself (a race
 * between validation and the write, such as a symlink planted in that
 * gap) can still leave a prefix of the requested harnesses written; the
 * thrown `InitFsUsageError` then carries the already-completed `targets`
 * so a caller can see what was installed. The top-level `status` is the
 * worst of the per-target statuses (`conflicted` a finding, `outdated` a
 * finding one notch below it, `written`/`unchanged` ok), so a caller can
 * gate on the aggregate result alone. Synchronous throughout: every step
 * is a plain filesystem call, so there is nothing here for `async`/`await`
 * to buy.
 */
export function init(options: InitOptions = {}): InitResult {
  assertNoFollowSupported();

  const harnesses = options.harnesses ?? ["claude"];
  const absTargetDir = path.resolve(options.targetDir ?? process.cwd());
  const resolvedTargetDir = resolveDeepestExistingLenient(absTargetDir);
  const force = options.force ?? false;
  const content = options.content ?? readPackagedSkill();
  const warnings: string[] = [];
  // Lazy and memoized: `readSkillLedgerSafe()` (a real filesystem read,
  // absent a test-seam override) runs at most once per `init()` call, and
  // only if some target actually reaches the report-only
  // differing-content branch that needs it -- never for a target that
  // writes cleanly, is `unchanged`, or fails pre-validation first. It
  // never throws: a missing or broken ledger degrades to empty (and a
  // `warnings` entry) rather than failing the run.
  let cachedLedger: SkillLedgerEntry[] | undefined;
  const getLedger = (): readonly SkillLedgerEntry[] => {
    if (options.ledger) return options.ledger;
    if (cachedLedger === undefined) {
      const loaded = readSkillLedgerSafe();
      cachedLedger = loaded.entries;
      if (loaded.warning) warnings.push(loaded.warning);
    }
    return cachedLedger;
  };

  const validated = harnesses.map((harness) =>
    resolveTargetPath(absTargetDir, resolvedTargetDir, harness, force, content),
  );

  const targets: InitTargetResult[] = [];
  for (const target of validated) {
    try {
      targets.push(
        writeOne(
          target,
          content,
          force,
          absTargetDir,
          resolvedTargetDir,
          getLedger,
        ),
      );
    } catch (err) {
      if (err instanceof InitFsUsageError) {
        err.targets = targets.slice();
        err.warnings = warnings.slice();
      }
      throw err;
    }
  }

  // An `outdated` target is a known-safe overwrite candidate, so point the
  // operator at `--force` explicitly (the status alone does not spell out
  // the remedy). `conflicted`, `written` and `unchanged` targets get no
  // such hint: a conflicted copy is a local edit `--force` would clobber,
  // and the other two needed no action.
  for (const t of targets) {
    if (t.status === "outdated") {
      const which =
        t.matchedVersion === undefined
          ? "an unmodified copy of an earlier agent-primitives release"
          : `an unmodified copy of the agent-primitives ${t.matchedVersion} release`;
      // Scoped to this target's own harness: a bare `--force` re-run of a
      // multi-harness request would also overwrite a conflicted sibling.
      warnings.push(
        `${t.harness} skill at ${t.path} is ${which}, safe to replace: ` +
          `re-run \`agent-primitives init -H ${t.harness} --force\` ` +
          "(same -C/-t as this run) to update only this copy",
      );
    }
  }

  const status: InitTargetStatus = targets.some(
    (t) => t.status === "conflicted",
  )
    ? "conflicted"
    : targets.some((t) => t.status === "outdated")
      ? "outdated"
      : targets.some((t) => t.status === "written")
        ? "written"
        : "unchanged";

  return { status, targets, warnings };
}

export function renderInitText(result: InitResult): string {
  const lines: string[] = [];
  lines.push(`status: ${result.status}`);
  lines.push("");
  lines.push("targets:");
  for (const target of result.targets) {
    const suffix =
      target.status === "outdated" && target.matchedVersion
        ? ` (matches ledger version ${escapeLine(target.matchedVersion)})`
        : "";
    lines.push(
      `  [${target.status}] ${target.harness}: ${escapeLine(target.path)}${suffix}`,
    );
  }
  if (result.warnings.length > 0) {
    lines.push("");
    lines.push("warnings:");
    for (const warning of result.warnings) {
      lines.push(`  - ${escapeLine(warning)}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}
