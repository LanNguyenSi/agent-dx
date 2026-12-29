import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isPidAlive } from "../lock.js";
import {
  isPathContained,
  isRelContained,
  resolveDeepestExisting,
  resolveDeepestExistingLenient,
  UnresolvablePathError,
  placeLinkSource,
  absoluteSpelling,
  physicalRealpath,
} from "./containment.js";
import {
  canonicalDestRelPath,
  entryRelationTo,
  hasOperatorLatitude,
  linkRelPath,
  linkTargetRelPath,
  planLinks,
  relContains,
  skippedLinkWarning,
  type LinkCandidate,
} from "./link-policy.js";
import {
  DIFF_OUTPUT_ARGS,
  gitChildCwd,
  gitDirArgs,
  withoutDiffOptsEnv,
  withoutRepoSelectionEnv,
} from "../git-env.js";
import { probeGitArgv } from "./git.js";
import { GIT_CONTENT_WRITE_CONFIG_ARGS } from "./mutant.js";
import { runArgv, type RunArgvResult } from "./run.js";
import { ensurePrivateDir, PRIVATE_FILE_MODE } from "../private-dir.js";

/** The oldest git whose `git apply --allow-empty` the worktree sync
 * relies on. An older release rejects the option, so `beginWorktree`
 * reports `worktree_sync_failed` on it; `doctor` warns below this. */
export const GIT_MIN_VERSION_WORKTREE_SYNC = "2.35";

/** The oldest git whose `git worktree list --porcelain -z` the registry
 * listing relies on. An older release rejects `-z`, and
 * `listRegisteredWorktrees` then falls back to the newline-separated
 * form (see `parseWorktreeListLines`); `doctor` warns below this. */
export const GIT_MIN_VERSION_WORKTREE_LIST_Z = "2.36";

export interface InplaceSession {
  backupPath: string;
  targetPath: string;
  /** The target's permission bits when the backup was taken, recorded in
   * the in-flight marker so a later recovery can put them back (the
   * backup itself is private, mode 0600). */
  targetMode?: number;
  /**
   * Restores `targetPath` from the backup made at `beginInplace` time.
   * Synchronous and exception-safe (returns `false` instead of
   * throwing) so it can run from a signal handler as well as from the
   * normal async control flow. This is the single mutation-probed
   * function for the whole restore guarantee: a no-op here must fail
   * both the SIGTERM test and every post-run hash assertion.
   *
   * `true` means the CONTENT is back: the file exists again at
   * `targetPath` with the backup's bytes. Putting the modes back (the
   * target's own, and those of any directory this restore had to
   * recreate) is attempted afterwards and reported through
   * `takeRestoreWarnings`, never through this return value -- see
   * `restoreModes`.
   */
  restore(): boolean;
  /**
   * Drains and returns the mode-correction warnings produced by the
   * `restore()` calls made since the last drain (see `restoreModes`);
   * empty for every restore that put every mode back, which is the
   * normal case. Drained rather than read so a plan's later mutant on
   * the same target never re-reports an earlier mutant's warning.
   */
  takeRestoreWarnings(): string[];
}

/** Test seam: lets a test inject an `open` that makes the backup name
 * appear on disk exactly in the window between choosing that name and
 * opening it, which is the race the `O_EXCL` create below exists to
 * close and which cannot be produced reliably from outside. Defaults to
 * the genuine `fs.openSync`. */
export interface InplaceDeps {
  open?: (filePath: string, flags: string, mode?: number) => number;
}

/** One directory in `targetPath`'s ancestor chain whose mode was
 * captured at `beginInplace` time because a deletion mutant's `git
 * apply` could remove it along with the file (see `captureAncestorModes`
 * below). Captured for every level of the chain; written back only for
 * the levels a restore actually had to recreate (see `restoreModes`). */
interface AncestorMode {
  dir: string;
  mode: number;
}

/**
 * Captures the mode of every directory from `targetPath`'s own parent
 * upwards, as far as `boundRoot`. A deletion mutant's real `git apply`
 * can remove more than one of them along with the file: git never
 * tracks an empty directory, so deleting the only tracked file in
 * `a/b/` removes `b/` too, and `a/` with it when `b/` was `a/`'s only
 * entry, and so on up the chain. `restore()`'s `mkdirSync` recreates
 * every such level at the process's default mode rather than the one it
 * actually had, so the mode of every level has to be known here for
 * `restoreModes` to put it back.
 *
 * `boundRoot` is the tree the mutation happens in (the worktree copy
 * under `-i worktree`, the containment root otherwise). The walk stops
 * there because nothing `git apply` does inside that tree can remove a
 * directory above it: a level outside the tree is never recreated, so
 * its mode is never at risk, and walking past the tree would reach
 * shared system directories this process has no business recording (or
 * writing back) at all.
 *
 * The immediate parent is captured unconditionally, before the bound is
 * consulted at all: it always exists whenever `targetPath` does (the
 * precondition `beginInplace` already relies on to read `targetPath`'s
 * own content), and it is the one level at risk even when `boundRoot`
 * is spelled differently from `targetPath`'s own prefix. Every further
 * level is captured only while it is still provably inside `boundRoot`,
 * with both sides passed through `resolveDeepestExisting` the way
 * `containment.ts` requires of every `isPathContained` comparison.
 */
function captureAncestorModes(
  targetPath: string,
  boundRoot: string,
): AncestorMode[] {
  const resolvedRoot = resolveDeepestExistingLenient(path.resolve(boundRoot));
  const modes: AncestorMode[] = [];
  let dir = path.dirname(targetPath);
  for (;;) {
    try {
      modes.push({ dir, mode: fs.statSync(dir).mode });
    } catch {
      // An ancestor this process cannot stat has no mode to put back;
      // nothing above it can be recorded either, since the walk reads
      // each level through the one below it.
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break; // filesystem root
    if (!isPathContained(resolvedRoot, resolveDeepestExistingLenient(parent)))
      break;
    dir = parent;
  }
  return modes;
}

/**
 * The directories a single `fs.mkdirSync(deepest, { recursive: true })`
 * call actually created, deepest first: `deepest` itself down to (and
 * including) `shallowestCreated`, which is what that call returns -- the
 * FIRST directory it had to create, or `undefined` when every level was
 * already there.
 *
 * `undefined` therefore means "this restore created nothing", and the
 * answer is the empty list: a directory that was already on disk was
 * never at risk of losing its mode, so a restore must not touch it.
 * That is the whole difference between correcting what this restore
 * disturbed and chmod-ing an existing parent directory on every restore
 * of every mutant -- the latter fails outright (`EPERM`) whenever the
 * parent is simply not this process's to chmod (`/tmp`, `$TMPDIR`,
 * `/usr/local`, a foreign-owned mount), turning a fully successful
 * restore into a reported failure.
 */
function directoriesRecreatedBy(
  shallowestCreated: string | undefined,
  deepest: string,
): string[] {
  if (shallowestCreated === undefined) return [];
  // Both are absolute and normalised (`shallowestCreated` is a prefix
  // of the very path `deepest` was passed in as), so a `deepest` that
  // does not sit under it means the two came from different calls and
  // nothing can be attributed to this restore.
  if (!isPathContained(shallowestCreated, deepest)) return [];
  const dirs: string[] = [];
  let dir = deepest;
  for (;;) {
    dirs.push(dir);
    if (dir === shallowestCreated) break;
    const parent = path.dirname(dir);
    if (parent === dir) break; // filesystem root; unreachable past the check
    dir = parent;
  }
  return dirs;
}

/** A mode as an operator would read it in a warning: the permission
 * bits only, zero-padded octal with the leading `0o` a Node caller
 * would type. */
function formatMode(mode: number): string {
  return `0o${(mode & 0o7777).toString(8).padStart(4, "0")}`;
}

/** An errno code for a warning, or the error's own message when it
 * carries no code. */
function errnoLabel(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === "string") return code;
  return err instanceof Error ? err.message : String(err);
}

/**
 * Puts `p`'s mode back to `mode`, and ONLY when it is not already
 * there: a `chmod` that would change nothing is still a `chmod`, and it
 * still fails with `EPERM` on a path this process does not own, so
 * issuing one unconditionally turns "the mode is already right" into a
 * reported problem. The comparison is on the permission bits alone
 * (`& 0o7777`), since `statSync().mode` also carries the file-type bits
 * that `chmodSync` has no business being handed.
 *
 * A failure here is a warning, never a restore failure: the content is
 * what `restore()` promises and what `restored_verified` attests by
 * hash, and a file that is back byte-for-byte under a mode this process
 * could not correct is a metadata problem to report, not a mutation
 * left on disk.
 *
 * `kind` picks the warning's opening clause: a `directory` was never
 * mutated in place, it was recreated by `restore()`'s own `mkdirSync`,
 * so "restored its content" would misdescribe what happened to it. The
 * target `file` keeps the original "restored ...'s content" wording.
 */
function chmodBackTo(
  p: string,
  mode: number,
  warn: (message: string) => void,
  kind: "file" | "directory" = "file",
): void {
  const wanted = mode & 0o7777;
  const lead =
    kind === "directory" ? `recreated ${p}` : `restored ${p}'s content`;
  let current: number;
  try {
    current = fs.statSync(p).mode & 0o7777;
  } catch (err) {
    warn(
      `${lead}, but could not read its mode back to ` +
        `compare it against the ${formatMode(wanted)} it had before the ` +
        `mutation (${errnoLabel(err)}); the content restore itself is ` +
        `unaffected`,
    );
    return;
  }
  if (current === wanted) return;
  try {
    fs.chmodSync(p, wanted);
  } catch (err) {
    warn(
      `${lead}, but could not put its mode back to ` +
        `${formatMode(wanted)} from ${formatMode(current)} ` +
        `(${errnoLabel(err)}); the content restore itself is unaffected ` +
        `and is what restored_verified attests`,
    );
  }
}

/**
 * Corrects the modes a single `restore()` is responsible for, and
 * nothing else: every directory THAT restore's own `mkdirSync`
 * recreated (`shallowestCreated` is its return value), plus the target
 * file itself.
 *
 * The target is always a candidate because `copyFileSync` on Darwin
 * copies the BACKUP file's own metadata onto the destination even when
 * the destination already exists, and the backup was created under
 * `logDir` with the ordinary default mode -- so an ordinary text
 * mutant's restore, too, can land a non-default target mode back at
 * `0644`. A candidate is only ever chmod-ed when its mode actually
 * differs (`chmodBackTo`), so the common case issues no `chmod` at all.
 *
 * Only the MODE is corrected. Whatever else `copyFileSync` carries over
 * from the backup -- on Darwin, the destination's group among it -- is
 * left as the copy made it, exactly as it was before any of this
 * existed: a probe restores the target's content and its permission
 * bits, and has never claimed to restore its ownership.
 *
 * Deliberately outside `restore()`'s own content try/catch: every
 * failure in here is reported through `warn` and leaves `restore()`
 * returning `true`, because the content is already back on disk by the
 * time this runs.
 */
function restoreModes(
  targetPath: string,
  targetMode: number,
  ancestorModes: readonly AncestorMode[],
  shallowestCreated: string | undefined,
  warn: (message: string) => void,
): void {
  for (const dir of directoriesRecreatedBy(
    shallowestCreated,
    path.dirname(targetPath),
  )) {
    const captured = ancestorModes.find((ancestor) => ancestor.dir === dir);
    // A recreated level with no captured mode is one the capture walk
    // stopped short of (outside `boundRoot`, or unstattable then):
    // there is no recorded mode to put back, so it keeps whatever
    // `mkdirSync` gave it rather than being chmod-ed to a guess.
    if (captured === undefined) continue;
    chmodBackTo(dir, captured.mode, warn, "directory");
  }
  chmodBackTo(targetPath, targetMode, warn);
}

/**
 * Begins an `inplace` probe session: copies the target file to a backup
 * path under `logDir` before anything mutates it. The backup name
 * includes the original basename (for a human skimming the log dir) and
 * a counter to stay unique across repeated calls with the same target
 * inside one log dir (e.g. the stale-marker recovery path re-uses the
 * same log dir as the probe that recovers it). The name itself is
 * claimed atomically via an `O_EXCL` create (`wx`): a check-then-copy
 * (`existsSync` then `copyFileSync`) would leave a window for two
 * concurrent sessions in the same log dir to both observe a name as free
 * and both write to it, silently clobbering one session's backup with
 * the other's. The atomicity is the create's own, not a check before it:
 * an `EEXIST` here means somebody else won the name, whether they took
 * it an hour ago or between this line and the previous one.
 *
 * `boundRoot` bounds the ancestor-mode capture (`captureAncestorModes`):
 * the tree the mutation happens in, i.e. the worktree copy under
 * `-i worktree` and the containment root otherwise.
 */
export function beginInplace(
  targetPath: string,
  logDir: string,
  boundRoot: string,
  deps: InplaceDeps = {},
): InplaceSession {
  const open = deps.open ?? fs.openSync;
  ensurePrivateDir(logDir);
  const base = path.basename(targetPath);
  let backupPath = path.join(logDir, `backup-${base}`);
  let n = 0;
  let fd: number;
  for (;;) {
    try {
      fd = open(backupPath, "wx", PRIVATE_FILE_MODE);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      n += 1;
      backupPath = path.join(logDir, `backup-${n}-${base}`);
    }
  }
  const data = fs.readFileSync(targetPath);
  fs.writeSync(fd, data);
  fs.closeSync(fd);
  const targetMode = fs.statSync(targetPath).mode;
  const ancestorModes = captureAncestorModes(targetPath, boundRoot);
  const modeWarnings: string[] = [];
  return {
    backupPath,
    targetPath,
    targetMode: targetMode & 0o7777,
    takeRestoreWarnings(): string[] {
      return modeWarnings.splice(0, modeWarnings.length);
    },
    restore(): boolean {
      let shallowestCreated: string | undefined;
      try {
        // A deletion mutant's real `git apply` can remove `targetPath`'s
        // own parent directory along with the file, and every further
        // level the file's removal left empty: `copyFileSync` alone
        // would then fail with `ENOENT` on a directory that is simply
        // gone, not on the file itself. Recreating them first is a no-op
        // (and no additional failure surface) for every other mutant
        // kind, whose parent directory was never touched -- and the
        // return value says exactly which levels, if any, this restore
        // had to put back, which is what keeps the mode correction below
        // off directories it never disturbed.
        shallowestCreated = fs.mkdirSync(path.dirname(targetPath), {
          recursive: true,
        });
        fs.copyFileSync(backupPath, targetPath);
      } catch {
        return false;
      }
      // Past this point the content is back on disk, so nothing below
      // may turn into a failed restore: `restoreModes` reports through
      // `modeWarnings` instead, and this returns `true` either way.
      restoreModes(
        targetPath,
        targetMode,
        ancestorModes,
        shallowestCreated,
        (message) => modeWarnings.push(message),
      );
      return true;
    },
  };
}

/** How many path segments below `root` a `node_modules` directory may sit
 * at and still be linked (`root/node_modules` is depth 1,
 * `root/a/b/node_modules` is depth 3), and how many segments below `root`
 * a `composer.json` may sit at and still have its `vendor-dir`/`bin-dir`
 * linked (`root` itself is depth 0, so a composer.json at the repository
 * root -- by far the common case -- is always in range). This is the
 * single mutation-probed constant for the whole depth cutoff, shared by
 * both matchers: raising it must make a previously-excluded deeper
 * `node_modules` or `composer.json` start showing up in `linked`. */
const NODE_MODULES_LINK_DEPTH = 3;

/** The default `config.vendor-dir`/`config.bin-dir` a composer project
 * uses when its `composer.json` names neither: composer's own defaults. */
const COMPOSER_DEFAULT_VENDOR_DIR = "vendor";
const COMPOSER_DEFAULT_BIN_DIR = "vendor/bin";

/** Whether `p` points at a directory, following a symlink exactly once
 * when `p` is one. A dangling symlink (or one this process cannot stat)
 * is never linkable. Used both for a `node_modules` entry already known
 * to be a symlink, and for a composer `vendor-dir`/`bin-dir` path built
 * from `composer.json`'s own config, which is never itself an entry this
 * walk has classified yet. */
function isDirectoryFollowingLink(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Whether `p` points at a regular file, following a symlink exactly
 * once when `p` is one: the same shape as `isDirectoryFollowingLink`,
 * for classifying a `composer.json` entry that is itself a symlink. */
function isFileFollowingLink(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads one `config.vendor-dir`/`config.bin-dir` string from an
 * already-parsed `composer.json`, falling back to composer's own default
 * when the key is absent, not a string, or empty. */
function readComposerDirOption(
  config: Record<string, unknown>,
  key: string,
  fallback: string,
): string {
  const raw = config[key];
  return typeof raw === "string" && raw.length > 0 ? raw : fallback;
}

/**
 * The `vendor-dir` and `bin-dir` a `composer.json` at `dir` declares (or
 * composer's own defaults), each resolved to an absolute path and kept
 * only when it exists as a directory (or a symlink to one) on disk: a
 * value that names nothing yet (the common, harmless case of a project
 * that has not run `composer install`) is not a directory this walk
 * found, so it is dropped here and silently -- there is no candidate to
 * decide about. Malformed JSON, or a `composer.json` that is not a JSON
 * object, yields no directories rather than failing the whole probe: a
 * broken `composer.json` is the project's own problem, not a reason to
 * refuse isolation for the rest of the tree. Deduplicated by exact path
 * so a `bin-dir` configured to the very same path as `vendor-dir` is
 * not listed twice.
 *
 * This function DISCOVERS candidates; it does not decide about them.
 * Whether a value that escapes the repository root, names the root
 * itself, names a directory git tracks, or nests inside another linked
 * directory (composer's own defaults, `vendor` and `vendor/bin`, are
 * exactly that last shape) may be linked is `link-policy.ts`'s single
 * decision for every candidate from every source, warned about in one
 * format -- never a second containment rule here that would skip a
 * value before the policy ever sees it. Each candidate carries the
 * `composer.json` that named it and the raw value, since a refusal has
 * to name both.
 */
function composerLinkDirsFor(dir: string): LinkCandidate[] {
  const composerJsonPath = path.join(dir, "composer.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(composerJsonPath, "utf8"));
  } catch {
    return [];
  }
  const config =
    isPlainRecord(parsed) && isPlainRecord(parsed.config) ? parsed.config : {};
  const vendorDir = readComposerDirOption(
    config,
    "vendor-dir",
    COMPOSER_DEFAULT_VENDOR_DIR,
  );
  const binDir = readComposerDirOption(
    config,
    "bin-dir",
    COMPOSER_DEFAULT_BIN_DIR,
  );
  const found: LinkCandidate[] = [];
  const seen = new Set<string>();
  for (const [rel, key] of [
    [vendorDir, "vendor-dir"],
    [binDir, "bin-dir"],
  ] as const) {
    const abs = path.resolve(dir, rel);
    if (seen.has(abs)) continue;
    seen.add(abs);
    if (!isDirectoryFollowingLink(abs)) continue;
    found.push({
      absDir: abs,
      namedBy: `"${rel}" named in "${key}" of ${composerJsonPath}`,
    });
  }
  return found;
}

/**
 * Every `node_modules` directory or directory symlink under `root`, at or
 * above `NODE_MODULES_LINK_DEPTH` segments deep, plus every composer
 * project's `vendor-dir`/`bin-dir` (`composerLinkDirsFor`) for a
 * `composer.json` at or above the same depth cutoff -- one shared walk,
 * `composer.json` a second matcher inside it rather than a parallel
 * directory traversal. Neither a matched `node_modules` entry nor a
 * matched composer directory is ever itself recursed into (whether a
 * real directory or a symlink to one): for `node_modules` that is what
 * keeps a nested `node_modules` (or, now, a vendored package's own
 * `composer.json`) from being found a second time inside it; for a
 * composer directory the same reasoning applies, and additionally avoids
 * walking a vendor tree that can be arbitrarily large for no directory
 * this function could ever want. For every OTHER entry, a symlink is not
 * followed (`Dirent` from `readdirSync` reports the entry's own type,
 * not its target's): this is what keeps the general walk itself from
 * following a symlinked directory into a cycle. `.git` is skipped
 * outright: descending into it would walk a large, irrelevant tree for
 * no directory this function could ever want. The walk itself goes one
 * level past the cutoff (never further), which is exactly enough to
 * prove a directory (or a `composer.json`) at the next depth is excluded
 * rather than simply unvisited.
 */
function walkAutoLinkDirs(root: string): {
  nodeModules: string[];
  composer: LinkCandidate[];
} {
  const nodeModules: string[] = [];
  const composer: LinkCandidate[] = [];
  // Every composer directory matched ANYWHERE in this walk so far, not
  // just in the directory currently being listed: a directory whose
  // `composer.json` names a nested `vendor-dir` (e.g. `deps/vendor`) is
  // matched while walking `root` itself, several directories above where
  // the walk would otherwise descend into it, so a per-directory set
  // (checked only against that directory's own immediate children) never
  // sees it and still walks straight into it -- exactly how a vendored
  // package's own `composer.json`, one level under that nested
  // `vendor-dir`, used to surface as a second, spurious match. Checked
  // by containment (`isInsideMatchedComposerDir`), not exact-path
  // membership, so this also catches a candidate several levels below a
  // matched directory, not only a direct child of it.
  const matchedComposerDirs: string[] = [];
  function isInsideMatchedComposerDir(p: string): boolean {
    return matchedComposerDirs.some((matched) => isPathContained(matched, p));
  }
  function walk(dir: string, depth: number): void {
    if (depth > NODE_MODULES_LINK_DEPTH + 1) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (depth <= NODE_MODULES_LINK_DEPTH) {
      const composerEntry = entries.find((e) => e.name === "composer.json");
      const composerJsonPath = path.join(dir, "composer.json");
      const isComposerFile =
        composerEntry !== undefined &&
        (composerEntry.isFile() ||
          (composerEntry.isSymbolicLink() &&
            isFileFollowingLink(composerJsonPath)));
      if (isComposerFile) {
        for (const candidate of composerLinkDirsFor(dir)) {
          composer.push(candidate);
          matchedComposerDirs.push(candidate.absDir);
        }
      }
    }
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const childPath = path.join(dir, entry.name);
      const childDepth = depth + 1;
      if (entry.name === "node_modules") {
        const isLinkableDir =
          entry.isDirectory() ||
          (entry.isSymbolicLink() && isDirectoryFollowingLink(childPath));
        if (isLinkableDir && childDepth <= NODE_MODULES_LINK_DEPTH) {
          nodeModules.push(childPath);
        }
        continue;
      }
      if (!entry.isDirectory()) continue;
      if (isInsideMatchedComposerDir(childPath)) continue;
      walk(childPath, childDepth);
    }
  }
  walk(root, 0);
  return { nodeModules, composer };
}

/**
 * The root-relative form of every written path that sits inside the root;
 * a path outside the root cannot be shadowed by an in-root link and is
 * left out. A directory merely NAMED `..foo` is inside the root.
 */
export function writtenRelPathsInRoot(
  rootReal: string,
  writtenPaths: readonly string[],
): string[] {
  return writtenPaths
    .map((written) => path.relative(rootReal, written))
    .filter((rel) => isRelContained(rel));
}

/** Every `node_modules` directory or directory symlink `walkAutoLinkDirs`
 * finds; see that function's own docblock for the depth and cycle rules.
 * Exported (and kept to this exact behaviour) for the existing unit
 * tests and for any caller that wants node_modules alone. */
export function findNodeModulesDirs(root: string): string[] {
  return walkAutoLinkDirs(root).nodeModules;
}

/** Every composer `vendor-dir`/`bin-dir` `walkAutoLinkDirs` finds for a
 * `composer.json` in range, as paths; see that function's own docblock.
 * Exported for direct unit testing of the composer matcher in isolation
 * from `node_modules`. Discovery only: whether each may actually be
 * linked is the link policy's decision (`planLinks`), never this
 * function's. */
export function findComposerLinkDirs(root: string): string[] {
  return walkAutoLinkDirs(root).composer.map((c) => c.absDir);
}

/** Every candidate `beginWorktree` auto-links into the isolation copy
 * without an explicit `--link`: `node_modules` directories first (the
 * pre-existing order), then composer `vendor-dir`/`bin-dir`s -- one
 * shared walk (`walkAutoLinkDirs`) rather than two separate traversals
 * of the same tree. A `node_modules` carries no `namedBy` but is marked
 * `discovered`: the walk found the directory itself on disk, rather than
 * repository content naming a path (see `LinkCandidate`). A composer
 * candidate carries `namedBy` instead, since a `composer.json` value is
 * what named it. Neither is an operator's own `--link`, which is the one
 * source rule 3 leaves its latitude to. */
export function findAutoLinkDirs(root: string): LinkCandidate[] {
  const { nodeModules, composer } = walkAutoLinkDirs(root);
  return [
    ...nodeModules.map((absDir) => ({ absDir, discovered: true as const })),
    ...composer,
  ];
}

/** Number of file records in a `git diff --numstat -z` listing. Parsed
 * from the NUL-delimited token stream rather than from the diff's own
 * content: a normal record is one token (`<added>\t<removed>\t<path>`,
 * `-` for binary counts); a rename record is a token whose path field is
 * empty (`<added>\t<removed>\t`) followed by two further tokens (the old
 * and new path), still counted as one file. This is the single source
 * of truth for `syncedTrackedFiles`; nothing about the diff's own text
 * (which can contain a line that merely looks like a numstat record, or
 * arbitrary non-UTF-8 bytes for a binary hunk) is ever scanned for the
 * count. */
export function countNumstatFiles(numstatZOutput: string): number {
  const tokens = numstatZOutput
    .split("\0")
    .filter((t, i, all) => t !== "" || i !== all.length - 1);
  let count = 0;
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    const parts = token.split("\t");
    if (parts.length >= 3 && parts[2] === "") {
      // Rename: this token's path field is empty; the old and new paths
      // are the next two tokens. Still one file.
      i += 3;
    } else {
      i += 1;
    }
    count += 1;
  }
  return count;
}

export interface WorktreeSyncSuccess {
  ok: true;
  /** The copy as `--log-dir` as given spells it: what the envelope
   * reports, and nothing else. Never a path this run creates, writes,
   * restores or removes anything through. */
  worktreePath: string;
  /** The copy's root as placed physically, once, BEFORE `git worktree
   * add` ran: the path git was handed, and the one the cleanup is
   * handed. `mappedCwd`, `mutatedCopyPaths` and a `patch` mutant's
   * apply root are spelled from it. */
  copyRoot: string;
  /** This run's own scratch directory as placed physically
   * (`<physical log dir>/wt-<uuid>`): `copyRoot`'s parent. The owner
   * record, the tracked diff and the sync's logs sit in it, and the
   * backup of every target this run mutates is taken there, so a
   * restore never reads through `--log-dir` as given. */
  runDir: string;
  /** The physical `cwd`, re-based onto `copyRoot` at the relative path
   * the postcondition judged: the offset the PHYSICAL cwd has from the
   * physical repository root, not the offset its spelling has. */
  mappedCwd: string;
  /** For each `mutatedPaths` entry that lies in the repository root,
   * the path of its copy: `copyRoot` joined with the relative path the
   * postcondition judged for it. The mutant is written to this path. */
  mutatedCopyPaths: ReadonlyMap<string, string>;
  /** Absolute source-tree paths of every directory the copy resolves
   * through a symlink (linked `node_modules` directories, composer
   * `vendor-dir`/`bin-dir`s, plus `--link` extras). Almost always a
   * link this step created; the one other entry is a destination the
   * untracked sync had already recreated as the very same symlink the
   * source tree carries, which this step leaves alone rather than
   * deleting and recreating. Both mean the same thing to a reader: the
   * copy reaches that directory. A candidate the link policy refused is
   * absent, and the warning says why. */
  linked: string[];
  /** One entry per ACCEPTED link that repository content named (a
   * composer `config` value, a `--plan` file's `link`, the repo
   * defaults file's `link`), carrying the same provenance phrase a
   * refusal of that candidate would have carried. A link an operator's
   * own `--link` asked for is absent: the person running the probe
   * already knows they asked for it, while a link the repository asked
   * for is worth reading back off the envelope. Never a second listing
   * of `linked`: every path here appears there too. */
  linkedNamedBy: { path: string; namedBy: string }[];
  /** The provenance refusals (a directory repository content named that
   * resolves outside the root) an accepted candidate for the same
   * destination -- typically the operator's own `--link` -- superseded,
   * with the warning text they would have carried. Not warnings: the
   * destination IS linked, which is exactly why the refusal's advice no
   * longer stands. Empty when nothing was superseded; never silently
   * dropped from the run's record either. */
  supersededRefusals: string[];
  /** Number of `git diff HEAD --numstat -z` records synced into the
   * worktree (0 for a clean tree); NOT necessarily the number of bytes
   * or hunks, and unrelated to `syncedUntrackedFiles` below. */
  syncedTrackedFiles: number;
  /** Number of `git ls-files --others --exclude-standard` ENTRIES this
   * sync acted on (attempted to copy, recreate as a symlink, or skip
   * with a warning) -- not the number of files that ended up on disk in
   * the worktree. A nested-repository entry counts as one here even
   * though it is skipped entirely (0 files copied), the same as any
   * other skipped entry (see `warnings`). Entries inside `logDir` itself
   * (this probe's own scratch space) are excluded from this count
   * entirely, the same as they are excluded from the sync. */
  syncedUntrackedFiles: number;
  /** Non-fatal notes from the untracked-file sync: a nested repository
   * directory skipped, or an untracked entry that was neither a regular
   * file, a symlink, nor a nested repository. Empty on a sync with
   * nothing to report. */
  warnings: string[];
  logPaths: string[];
}

export interface WorktreeSyncFailure {
  ok: false;
  /** `aborted` when the caller's `signal` stopped the sync (a
   * SIGINT/SIGTERM this probe is handling, or a library caller's own
   * abort): a run that was stopped, never a sync that failed, and never
   * a verdict. `worktree_sync_failed` is every other non-zero git exit
   * or filesystem failure. */
  reason: "worktree_sync_failed" | "aborted";
  detail: string;
  logPaths: string[];
  /** Set once `git worktree add` itself succeeded: the copy as
   * `--log-dir` as given spells it, for the record only. A caller
   * cleans up the physical path `onWorktreeAttempt` announced before
   * the add, never this one. */
  worktreePath?: string;
  /** Set only by the check that follows `git worktree add`, when the
   * copy was NOT created at the placed path (a link stood there, or in
   * a directory above it, by the time git ran): the physical path git
   * created and registered the copy at instead, found from the path
   * itself or, when that no longer resolves, from the one worktree that
   * appeared in git's registry under the copy's name. A cleanup of the
   * placed path does not reach it. */
  landedAt?: string;
}

export type BeginWorktreeResult = WorktreeSyncSuccess | WorktreeSyncFailure;

/** Registers one started child run, together with a promise of when its
 * stdio has truly closed, as the caller's one in-flight run. The same
 * hook `probe/session.ts`'s `createRunController` produces and
 * `probe/step.ts`/`probe/setup.ts` pass along to its own `--pre`, `-t`,
 * and `git apply` calls, so a signal handler can wait for whatever this
 * function has running before it acts. */
export type TrackGitCall = <T>(
  started: Promise<T>,
  closed: Promise<void>,
) => Promise<T>;

export interface BeginWorktreeOptions {
  /** The repository root (display path, not necessarily a realpath). */
  root: string;
  /** The invocation cwd; must be `root` or a descendant of it. */
  cwd: string;
  /** Scratch space: this run's own subdirectory (see the docblock below)
   * is created under here. */
  logDir: string;
  /** Extra directories to symlink into the worktree in addition to the
   * ones this function discovers on its own (`findAutoLinkDirs`), each
   * carrying its provenance: an operator's `--link` has no `namedBy`, a
   * `--plan` file's or the repo defaults file's `link` entry names
   * itself and its file. Every one of them goes through the same link
   * policy as a discovered candidate (`planLinks`); none is linked
   * because a caller already checked it. */
  links: LinkCandidate[];
  /** Absolute, realpath'd path of every file this run mutates. Their
   * directories are what the isolation copy must keep as real
   * directories of its own: a link created over one of them (or over
   * any ancestor of one) sends this run's own mutant write into the
   * operator's source tree. Required, not optional: a caller that
   * knows its targets and forgets to pass them here is exactly how
   * that hole reopens. */
  mutatedPaths: string[];
  /** The caller's abort signal, threaded into every git call this
   * function makes and checked between batches of the untracked-file
   * copy. Without it a SIGINT/SIGTERM landing mid-sync would leave the
   * git child running (and this function copying) while the caller has
   * already decided to stop. Omitted, the sync is uninterruptible. */
  signal?: AbortSignal;
  /** Registers every git call this function makes as the caller's one
   * in-flight run (see `TrackGitCall`). Omitted, the calls run
   * untracked. */
  track?: TrackGitCall;
  /** Called synchronously with the path `git worktree add` is about to
   * create, BEFORE it runs: the physical path (`copyRoot`), never the
   * spelling through `--log-dir` as given, so the cleanup and the
   * marker name the copy where it is whatever that spelling leads to
   * later. The caller records it, and writes its
   * leftover-recovery marker, at this point rather than once the add
   * has succeeded: git registers the worktree (`locked` for the
   * duration of the checkout) before the add returns, so a signal, a
   * `SIGKILL`, or a crash from here on always has either a cleanup that
   * knows the path or a marker for `doctor` and the next probe to act
   * on. A marker for an add that never registered anything is cleared
   * harmlessly by that same recovery. */
  onWorktreeAttempt?: (worktreePath: string) => void;
}

/** A regular file, copied byte for byte. */
function copyRegularFile(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

/**
 * A symlink, recreated (dangling or not) rather than followed: the
 * worktree's copy must carry the SAME link target the source tree has,
 * not whatever that target currently resolves to (which may not even
 * exist). `fs.rmSync(dest, { force: true })` is defensive rather than
 * exercised: nothing has written `dest` before this call reaches it, on
 * any volume this package's fixtures run on.
 *
 * The copy therefore carries the SAME symlink the source tree does,
 * absolute or relative: an absolute target, or a relative one that
 * escapes through `..`, resolves outside the copy exactly as it did in
 * the source tree, so a `--pre`/`-t` writing through it reaches the
 * real tree rather than the isolated one. The check runs on the link's
 * OWN chain -- `placeLinkSource` on the recreated link, which
 * follows every hop the same way the filesystem would (a `..` through a
 * symlinked component climbs from where that component points) and
 * places a dangling far end under its real parent -- rather than on a
 * realpath of `dest` itself: `dest` always sits inside the copy (that
 * is where this function just created it), so realpathing `dest` for a
 * DANGLING target throws, falls back to `dest`'s own contained path,
 * and reads back as trivially contained no matter where the target
 * actually points. `warnings` names the symlink and where it resolves
 * rather than refusing the sync outright, since a copy that carries
 * every symlink the source tree has is the isolation this function
 * promises, and a symlink escaping the copy is a property of the SOURCE
 * tree, not a mistake this sync made. This tool's own mutant write and
 * the directory its commands run in do not go through such a link:
 * both are the copy's physical root joined with the offset the PHYSICAL
 * target or cwd has from the physical repository root (`mutatedCopyPaths`
 * and `mappedCwd`), never a `--file` or cwd spelling that names the
 * link, and the postcondition at the end of the sync fails the run when
 * one of those paths resolves out of the copy. What can leave the copy
 * through the link is `--pre` or the test command itself, which is the
 * operator's own command and what the warning is for.
 */
function copySymlink(
  src: string,
  dest: string,
  displayRelPath: string,
): { dest: string; displayRelPath: string } {
  const linkTarget = fs.readlinkSync(src);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.rmSync(dest, { force: true });
  fs.symlinkSync(linkTarget, dest);
  return { dest, displayRelPath };
}

/** Check a recreated symlink only after the full untracked sync has
 * completed: a first hop can look contained until a later copied hop is
 * recreated as the escaping link. */
function warnIfCopiedSymlinkEscapes(
  copied: { dest: string; displayRelPath: string },
  worktreeRootReal: string,
  warnings: string[],
): void {
  // Placed physically, by the same chain walk the link refusal uses
  // (`placeLinkSource`: every hop through `resolvePhysicalLocation`,
  // never a lexical `path.resolve` or the JavaScript `fs.realpathSync`),
  // so a target that climbs with `..` through a symlinked component of
  // its own (`sub/../name`, `sub` itself a link to somewhere outside the
  // copy) is reported where the OS would take it, which a lexical
  // collapse spells as an in-copy path that does not exist and so reads
  // back as contained.
  const placement = placeLinkSource(copied.dest);
  if ("refused" in placement) {
    // A chain that cannot be placed (a cycle among its hops or ancestor
    // components, a `..` climbing from a component the filesystem could
    // not resolve, or a link through a procfs) is warned about
    // unconditionally rather than judged on a lexical stand-in, which
    // for exactly these shapes is what would read back as contained.
    // The warning names the cause the walk gave.
    warnings.push(
      `untracked symlink ${copied.displayRelPath} could not be resolved ` +
        `(${placement.refused}), ` +
        "so whether it escapes the isolation copy is unknown: the copy " +
        "carries the same symlink the source tree does, so a write through " +
        "it is not isolated",
    );
    return;
  }
  const resolved = placement.target;
  if (!isPathContained(worktreeRootReal, resolved)) {
    warnings.push(
      `untracked symlink ${copied.displayRelPath} resolves to ${resolved}, outside ` +
        "the isolation copy: the copy carries the same symlink the source " +
        "tree does, so a write through it is not isolated",
    );
  }
}

/**
 * Copies one untracked entry (`relPath`, relative to `root`) into the
 * worktree, dispatching on the entry's own type rather than assuming a
 * regular file:
 *
 * - a regular file is copied byte for byte;
 * - a symlink (dangling or not) is recreated as a symlink pointing at
 *   the same target, never followed;
 * - a directory containing its own `.git` is a nested repository (this
 *   is the only way `git ls-files --others` ever reports a directory
 *   path at all: it refuses to descend across a `.git` boundary) --
 *   skipped outright, named in `warnings`, rather than copying an
 *   unrelated repository's checkout (and its own `.git`) into this one's
 *   worktree;
 * - anything else (a plain directory, a FIFO, a socket, a device node
 *   -- none of which `git ls-files --others --exclude-standard` reports)
 *   is skipped, named in `warnings`, rather than failing the whole sync
 *   over content that was never a file to begin with. A plain directory
 *   is deliberately not walked: recursing would be an unbounded descent
 *   for a shape this listing does not produce.
 *
 * A missing entry (reported by `git ls-files` a moment ago, gone by the
 * time this runs) is silently skipped: a best-effort sync over a race,
 * not a bug. Only a genuine I/O failure on an entry this function DID
 * decide to copy (a regular file it cannot read, or a destination it
 * cannot write) propagates, and is exactly what should still fail the
 * whole sync as `worktree_sync_failed`.
 */
function copyUntrackedEntry(
  srcAbs: string,
  destAbs: string,
  displayRelPath: string,
  warnings: string[],
): { dest: string; displayRelPath: string } | undefined {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(srcAbs);
  } catch {
    return undefined;
  }
  if (st.isSymbolicLink()) {
    return copySymlink(srcAbs, destAbs, displayRelPath);
  }
  if (st.isDirectory() && hasGitBoundary(srcAbs)) {
    warnings.push(
      `skipped a nested repository directory in the untracked sync: ${displayRelPath}`,
    );
    return undefined;
  }
  if (!st.isFile()) {
    warnings.push(
      `skipped an untracked entry that is neither a regular file, a symlink, nor a nested repository: ${displayRelPath}`,
    );
    return undefined;
  }
  copyRegularFile(srcAbs, destAbs);
  return undefined;
}

/** A nested repository boundary is an entry named `.git`, including a
 * dangling file or symlink. lstat deliberately does not follow it. */
function hasGitBoundary(dir: string): boolean {
  try {
    fs.lstatSync(path.join(dir, ".git"));
  } catch {
    return false;
  }
  return true;
}

/** The first ancestor below root carrying any `.git` directory entry.
 * Git lists descendant files of a dangling boundary, so checking only the
 * listed entry itself is fail-open. */
function untrackedNestedBoundary(
  root: string,
  relPath: string,
): string | undefined {
  const segments = relPath.split("/").filter(Boolean);
  let current = root;
  let rel = "";
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    rel = rel === "" ? segment : path.join(rel, segment);
    if (hasGitBoundary(current)) return rel;
  }
  return undefined;
}

/** Runs `git argv...` on the repository at `cwd` (`-C`; the child itself
 * starts beside the node binary, see `gitChildCwd`), logging into `runDir`
 * under `logFileName`, under `signal` when one is given. */
function gitArgv(
  args: string[],
  runDir: string,
  logFileName: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<RunArgvResult> {
  // No program named in `core.fsmonitor` is started. The `-c` also reaches
  // the git children of these calls (`worktree add` checks out through one).
  const argv = probeGitArgv(["-c", "core.fsmonitor=false", ...args]);
  return runArgv("git", gitDirArgs(cwd, argv), {
    cwd: gitChildCwd(),
    logDir: runDir,
    logFileName,
    timeoutMs: 30_000,
    // The repository is the one `-C` names: an ambient `GIT_DIR` or
    // `GIT_INDEX_FILE` would move these calls (`worktree add` and `remove`
    // among them) to another one. Several pass pathspecs
    // (`ls-files -- :(literal)<dir>`, `add -- <paths>`); an ambient
    // GIT_*_PATHSPECS switch would change how git reads them, and an empty
    // `ls-files` listing reads as "untracked".
    env: withoutDiffOptsEnv(withoutRepoSelectionEnv()),
    ...(signal ? { signal } : {}),
  });
}

/** Registers one already-started git call with the caller's tracking
 * hook. `run.ts` settles only on `close`, so the call's own settling
 * already IS true stdio closure and `closed` just mirrors it (the same
 * reasoning `probe/session.ts`'s `startRunArgvTracked` states for the
 * `git apply` calls). */
function trackGit(
  track: TrackGitCall,
  started: Promise<RunArgvResult>,
): Promise<RunArgvResult> {
  return track(
    started,
    started.then(
      () => undefined,
      () => undefined,
    ),
  );
}

/** `relPath`'s own resolved location under `root`: the parent directory
 * through realpath, the entry's basename re-appended verbatim. Unlike
 * resolving the whole path, this never follows the entry itself when it
 * is a symlink, so the answer is about where the entry sits, not where
 * it points. */
function entryOwnPath(root: string, relPath: string): string {
  const abs = path.join(root, relPath);
  return path.join(
    resolveDeepestExisting(path.dirname(abs)),
    path.basename(abs),
  );
}

/** How many untracked entries are copied between two yields back to the
 * event loop. The copy itself is synchronous, and a synchronous loop
 * over thousands of entries blocks the event loop, and with it this
 * process's own SIGINT/SIGTERM handler: the abort would only be seen
 * once the whole phase had finished, which is exactly the window a
 * probe interrupted mid-sync must not have. */
const UNTRACKED_COPY_YIELD_EVERY = 32;

/** Yields to the event loop, giving a pending signal handler (and the
 * abort it triggers) a turn to run before the next batch. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * Begins a `worktree` probe session: `git worktree add --detach` at a
 * fresh subdirectory of `logDir`, then syncs the current working tree's
 * state into it so the worktree is a faithful copy of what the operator
 * sees, not just `HEAD`.
 *
 * Every git call goes through `run.ts`'s `runArgv` (an explicit argv
 * array, no shell): `--log-dir` and every synced path reach `git` as
 * opaque arguments, never interpolated into a shell string, so neither
 * can execute anything regardless of what characters they contain.
 *
 * This run's own scratch state -- the worktree itself, the tracked-diff
 * file, the owner record (`owner.json`: this process's pid, written
 * before the add so a probe under another lock directory can tell a
 * worktree in use from a leftover), and the sync's own logs -- lives at
 * `<logDir>/wt-<random>/`, a fresh, never-before-seen subdirectory
 * rather than a fixed name
 * directly under `logDir`. `logDir` is placed physically ONCE, before
 * that subdirectory exists, and the subdirectory is created under the
 * placed path: `git worktree add`, the tracked diff, the owner record
 * and the sync's logs are all spelled from it, so a symlinked ancestor
 * of `--log-dir` that is re-pointed from then on moves none of them.
 * Right after the add, the copy must BE at the path git was handed (no
 * link at it or above it): otherwise git created and registered the
 * copy somewhere else, and the sync is refused naming that place
 * (`landedAt`). A caller commonly passes the SAME `--log-dir`
 * across separate probe invocations (the CLI's own default is one fixed
 * directory unless `--log-dir` is given per run); a fixed diff-file name
 * plus a previous run's leftover content there is exactly how a stale
 * diff gets replayed into a fresh, clean-tree worktree and silently
 * changes the verdict.
 *
 * Tracked modifications are synced via `git diff HEAD --binary
 * --output=<path>` (git writes the diff to that file directly -- never
 * through this process's own stdout capture, which decodes as UTF-8 and
 * would corrupt a binary hunk) followed by `git apply --allow-empty`
 * against that file in the worktree, run unconditionally so an empty
 * diff still exercises `--allow-empty` rather than being skipped. The
 * file count synced (`syncedTrackedFiles`) comes from a SEPARATE `git
 * diff HEAD --numstat -z`, never from scanning the diff's own text.
 *
 * Untracked, non-ignored files (`git ls-files --others --exclude-standard
 * -z`) are copied by relative path via `copyUntrackedEntry` (regular
 * files, symlinks, and nested repositories each handled by type, any
 * other entry skipped with a warning; see its own docblock), except any
 * entry that falls inside `logDir` itself -- this probe's own scratch
 * space, including the worktree this call just created -- which is never
 * a source file to sync into the very worktree it is scratch space for.
 * Every `node_modules` directory (or directory symlink) up to
 * `NODE_MODULES_LINK_DEPTH`, every composer project's `vendor-dir`/
 * `bin-dir` at the same depth (`findAutoLinkDirs`), plus every extra
 * the caller passes in `links` (`--link` merged with a `--plan` file's
 * own `link` and the repo defaults file, each carrying its provenance),
 * is a link CANDIDATE. Which of them are actually symlinked is
 * `link-policy.ts`'s single decision, taken for all of them before the
 * first link is created and reported in `warnings` for each one it
 * refuses; nothing below performs a link the policy did not return.
 *
 * The policy decides about path strings, so two more guards sit around
 * the loop that acts on its decisions. Immediately before each link's
 * `mkdirSync`/`rmSync`/`symlinkSync`, the destination's parent must
 * still RESOLVE inside the copy: the links this same loop created
 * earlier are part of the path those syscalls walk, and on a
 * case-insensitive filesystem a destination that compares as a
 * different string (`VENDOR/bin` against a linked `vendor`) resolves
 * straight through one of them into the source tree. A candidate that
 * fails there is refused with a warning, like any other. And once the
 * loop is done, the mapped cwd and every path in `mutatedPaths` must
 * still resolve inside the copy; that one fails the sync
 * (`worktree_sync_failed`), since the run's next act is to write there.
 * The paths judged are the ones handed back (`mappedCwd`,
 * `mutatedCopyPaths`), so the caller writes and runs where the check
 * looked. Last of all, `--log-dir` as given must still lead to the
 * copy's physical root; otherwise the sync fails the same way. Nothing
 * in the sync went through that spelling, so this last refusal is
 * about the run's record (the reported path, the logs the baseline and
 * the mutant runs write next), not about where the copy is.
 *
 * Any non-zero git exit, or a genuine I/O failure while copying, is
 * `worktree_sync_failed` too; the caller (`probe/session.ts`'s
 * `prepareWorktreeSession`) never treats a sync failure as a verdict.
 *
 * The whole sync runs under the caller's `signal` and through its
 * `track` hook: every git call below is killed when the signal fires
 * and is the caller's registered in-flight run while it lasts, and the
 * untracked-file copy checks the same signal between batches. A sync
 * stopped that way returns `aborted`, never `worktree_sync_failed`: it
 * is a run that was stopped, not a sync that failed. The caller learns
 * the worktree path through `onWorktreeAttempt` before `git worktree
 * add` runs, so no moment from the add onward is one where an
 * interrupted run has nothing to clean up and nothing to report.
 */
export async function beginWorktree(
  opts: BeginWorktreeOptions,
): Promise<BeginWorktreeResult> {
  const { root, cwd, logDir, links, signal } = opts;
  const track: TrackGitCall = opts.track ?? ((started) => started);
  const logPaths: string[] = [];
  const runName = `wt-${randomUUID()}`;
  // The log dir, placed physically and ONCE, before anything of this
  // run exists in it. Whatever `--log-dir` as given leads to at this
  // moment IS the log dir of this run: the run directory is created
  // under the placed path, and git, the tracked diff, the owner record,
  // the sync's logs, the backups and the cleanup are spelled from it.
  // A symlinked ancestor of `--log-dir` re-pointed after this line
  // therefore moves none of them; one re-pointed before it only picks
  // which directory the fresh run directory is created in, exactly as
  // a different `--log-dir` would have.
  ensurePrivateDir(logDir);
  let logDirReal: string;
  try {
    logDirReal = physicalRealpath(path.resolve(logDir));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      reason: "worktree_sync_failed",
      detail: `placing the log dir ${logDir} failed: ${message}`,
      logPaths,
    };
  }
  // Created under the placed path, one level, by this process: a
  // directory of the invoking user's own that did not exist a moment
  // ago (`ensurePrivateDir` checks the level it creates, and refuses a
  // link or another user's directory standing there).
  const runDir = path.join(logDirReal, runName);
  ensurePrivateDir(runDir);
  // The copy's own root, spelled from the placed log dir before git is
  // asked to create it. Everything below that creates the copy, writes
  // into it, judges a path in it, or hands one on, spells the copy from
  // THIS path: `git worktree add`, the tracked-diff apply, the
  // untracked-file copy, the escape check of the recreated untracked
  // symlinks, the link policy's canonical spelling, every link
  // destination and its checks, the non-directory-ancestor check, the
  // postcondition, the mapped cwd, the paths the caller writes its
  // mutants to and the path it cleans up. One spelling for all of them
  // means one answer about one tree: a symlinked ancestor of the log
  // dir is neither one more link in a lookup that is already at the
  // kernel's limit, nor a second route that could lead somewhere else
  // than the route the checks took.
  const wtReal = path.join(runDir, "wt");
  // The copy as `--log-dir` as given spells it: reported, and asked
  // about once more as the sync's last step. Nothing is created,
  // written or removed through it.
  const worktreePath = path.join(logDir, runName, "wt");
  // Written before anything is registered with git: from the add
  // onward, a probe under another lock directory that finds this
  // worktree in the registry reads this record and leaves the worktree
  // alone while this process is alive and the record is within its
  // bound (see `liveForeignOwner`).
  try {
    writeScratchOwner(runDir, logDir);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      reason: "worktree_sync_failed",
      detail: `writing the scratch owner record failed: ${message}`,
      logPaths,
    };
  }
  const runGit = (
    args: string[],
    logFileName: string,
    gitCwd: string,
  ): Promise<RunArgvResult> =>
    trackGit(track, gitArgv(args, runDir, logFileName, gitCwd, signal));
  const abortedResult = (step: string): WorktreeSyncFailure => ({
    ok: false,
    reason: "aborted",
    detail: `the worktree sync was aborted during ${step}`,
    logPaths,
    ...(fs.existsSync(wtReal) ? { worktreePath } : {}),
  });

  // The one worktree, other than the placed path itself, that appeared
  // in git's registry under the name git was handed (`wt`) since the
  // listing before the add; undefined when there is none, more than
  // one, or either listing could not run.
  const findNewRegisteredCopy = async (): Promise<string | undefined> => {
    if (registeredBefore === undefined || !registeredBefore.ok) {
      return undefined;
    }
    const after = await listRegisteredWorktrees(root, runDir, {
      track,
      signal,
    }).catch(() => undefined);
    if (after === undefined || !after.ok) return undefined;
    const known = new Set(registeredBefore.paths);
    const appeared = after.paths.filter(
      (p) =>
        !known.has(p) &&
        p !== wtReal &&
        path.basename(p) === path.basename(wtReal),
    );
    return appeared.length === 1 ? appeared[0] : undefined;
  };

  opts.onWorktreeAttempt?.(wtReal);
  // What git has registered before it is asked to create the copy: the
  // one thing that tells a copy it registered somewhere else apart from
  // the worktrees that were already there, if the check after the add
  // finds nothing at the placed path. A listing that cannot run leaves
  // that case named without a path.
  const registeredBefore = await listRegisteredWorktrees(root, runDir, {
    track,
    signal,
  }).catch(() => undefined);
  const addResult = await runGit(
    [
      ...GIT_CONTENT_WRITE_CONFIG_ARGS,
      "worktree",
      "add",
      "--detach",
      "--",
      wtReal,
      "HEAD",
    ],
    "worktree-add.log",
    root,
  );
  logPaths.push(addResult.logPath);
  if (addResult.aborted) return abortedResult("git worktree add");
  if (addResult.exitCode !== 0) {
    return {
      ok: false,
      reason: "worktree_sync_failed",
      detail: `git worktree add failed; see ${addResult.logPath}`,
      logPaths,
    };
  }

  // The copy must BE where it was placed. `git worktree add` follows a
  // link standing at the path it is handed (a link to an empty
  // directory is a destination it accepts) and one standing in a
  // directory above it, and then creates and registers the copy at
  // whatever that leads to. The placed path had no link in it when the
  // log dir was placed and the run directory was created; this asks
  // again now that git has acted on it, before anything is written
  // into the copy. A copy that landed elsewhere is not synced, not
  // mutated and not run in: the sync is refused, naming where git put
  // it, since the caller's cleanup of the placed path does not reach
  // it.
  let landed: string | undefined;
  try {
    landed = physicalRealpath(wtReal);
  } catch {
    landed = undefined;
  }
  if (landed !== wtReal) {
    // Nothing at the placed path: the directory above it was swapped for
    // a link around the add and swapped back before this check, so the
    // copy git registered stands somewhere this process cannot resolve
    // from the placed path. Ask git where it registered one that was not
    // listed before the add.
    if (landed === undefined) landed = await findNewRegisteredCopy();
    return {
      ok: false,
      reason: "worktree_sync_failed",
      detail:
        landed === undefined
          ? `the isolation copy is not at ${wtReal}, where git worktree add ` +
            "was asked to create it; if it was created somewhere else, " +
            `\`git -C ${root} worktree list\` shows where`
          : `git worktree add created the isolation copy at ${landed}, not at ` +
            `${wtReal}, where it was asked to: a link stood at that path ` +
            "or in a directory above it",
      logPaths,
      worktreePath,
      ...(landed === undefined ? {} : { landedAt: landed }),
    };
  }

  const diffPath = path.join(runDir, "tracked.diff");
  // `runDir` was just created fresh, above, so this can only fire on a
  // genuine bug (a `randomUUID` collision, or something else writing
  // into this run's own scratch directory before this point) -- refused
  // outright rather than risking exactly the stale-diff replay this
  // fresh-directory scheme exists to prevent.
  if (fs.existsSync(diffPath)) {
    return {
      ok: false,
      reason: "worktree_sync_failed",
      detail: `refusing to reuse a pre-existing tracked-diff scratch file at ${diffPath}`,
      logPaths,
      worktreePath,
    };
  }
  // `DIFF_OUTPUT_ARGS` keeps the file a patch `git apply` can read, whatever
  // the settings are: a diff program's output, colour codes (which `git
  // apply --allow-empty` reads as an empty patch) or headers without the
  // `a/` and `b/` prefixes (which apply a subdirectory's change to the file
  // of the same name above it) would not be one. `--unified=3` is stated
  // because `git apply` refuses a patch without context lines.
  const diffResult = await runGit(
    [
      "diff",
      "HEAD",
      "--binary",
      ...DIFF_OUTPUT_ARGS,
      "--unified=3",
      `--output=${diffPath}`,
    ],
    "tracked-diff.log",
    root,
  );
  logPaths.push(diffResult.logPath);
  if (diffResult.aborted) return abortedResult("the tracked-diff capture");
  if (diffResult.exitCode !== 0) {
    return {
      ok: false,
      reason: "worktree_sync_failed",
      detail: `git diff HEAD --binary failed; see ${diffResult.logPath}`,
      logPaths,
      worktreePath,
    };
  }

  const numstatResult = await runGit(
    ["diff", "HEAD", ...DIFF_OUTPUT_ARGS, "--numstat", "-z"],
    "tracked-diff-numstat.log",
    root,
  );
  logPaths.push(numstatResult.logPath);
  if (numstatResult.aborted)
    return abortedResult("the tracked-diff file count");
  if (numstatResult.exitCode !== 0) {
    return {
      ok: false,
      reason: "worktree_sync_failed",
      detail: `git diff HEAD --numstat failed; see ${numstatResult.logPath}`,
      logPaths,
      worktreePath,
    };
  }
  const syncedTrackedFiles = countNumstatFiles(numstatResult.stdout);

  // Run unconditionally, even against an empty `tracked.diff`: that is
  // exactly the case `--allow-empty` exists for (a bare `git apply`
  // exits 128 on empty input), and the clean-tree path has to exercise
  // the same exec call as every other tree state.
  const applyResult = await runGit(
    [
      ...GIT_CONTENT_WRITE_CONFIG_ARGS,
      "-C",
      wtReal,
      "apply",
      "--allow-empty",
      "--",
      diffPath,
    ],
    "worktree-apply.log",
    root,
  );
  logPaths.push(applyResult.logPath);
  if (applyResult.aborted) return abortedResult("the tracked-diff apply");
  if (applyResult.exitCode !== 0) {
    return {
      ok: false,
      reason: "worktree_sync_failed",
      detail: `git apply --allow-empty failed against the worktree; see ${applyResult.logPath}`,
      logPaths,
      worktreePath,
    };
  }

  const untrackedResult = await runGit(
    ["ls-files", "--others", "--exclude-standard", "-z"],
    "untracked-files.log",
    root,
  );
  logPaths.push(untrackedResult.logPath);
  if (untrackedResult.aborted) {
    return abortedResult("the untracked-file listing");
  }
  if (untrackedResult.exitCode !== 0) {
    return {
      ok: false,
      reason: "worktree_sync_failed",
      detail: `git ls-files --others --exclude-standard failed; see ${untrackedResult.logPath}`,
      logPaths,
      worktreePath,
    };
  }
  const untrackedRelPaths = untrackedResult.stdout
    .split("\0")
    .filter((p) => p.length > 0);

  const syncWarnings: string[] = [];
  const copiedSymlinks: { dest: string; displayRelPath: string }[] = [];
  // From here on the copy is written into and judged through `wtReal`,
  // the path it was placed at before the add and found at right after
  // it (see both above); `worktreePath`, the spelling through
  // `--log-dir` as given, is only reported, and the last step below
  // refuses the sync when it no longer leads here. The scratch space
  // excluded from the untracked sync just below is the log dir as it
  // was placed too (`logDirReal`), never where its spelling leads by
  // now.
  const syncableRelPaths = untrackedRelPaths.filter((relPath) => {
    // The probe's own scratch space (this run's worktree, its
    // tracked-diff file, or a leftover from a previous run sharing this
    // --log-dir): never itself a source to sync into the very worktree
    // it is scratch space for. Decided on the entry's OWN location, not
    // on where a symlink entry points: an untracked symlink whose
    // target resolves inside `logDir` is still a link that lives in the
    // source tree, and `copyUntrackedEntry` recreates it as a link
    // (never following it) the same as any other symlink.
    if (isPathContained(logDirReal, entryOwnPath(root, relPath))) return false;
    const boundary = untrackedNestedBoundary(root, relPath);
    if (boundary !== undefined) {
      syncWarnings.push(
        `skipped an untracked entry below a nested repository boundary in the untracked sync: ${relPath} (boundary: ${boundary})`,
      );
      return false;
    }
    return true;
  });
  try {
    for (let i = 0; i < syncableRelPaths.length; i += 1) {
      // Checked before the first entry and once per batch (never per
      // entry: the yield, not the check, is what costs). The signal can
      // only ever have fired during a yield, so a check anywhere else
      // in the batch, or after the last batch (which no yield follows),
      // would read the same value this one does.
      if (i % UNTRACKED_COPY_YIELD_EVERY === 0) {
        if (i > 0) await yieldToEventLoop();
        if (signal?.aborted) return abortedResult("the untracked-file copy");
      }
      const relPath = syncableRelPaths[i];
      const copiedSymlink = copyUntrackedEntry(
        path.join(root, relPath),
        path.join(wtReal, relPath),
        relPath,
        syncWarnings,
      );
      if (copiedSymlink !== undefined) copiedSymlinks.push(copiedSymlink);
    }
    for (const copiedSymlink of copiedSymlinks) {
      warnIfCopiedSymlinkEscapes(copiedSymlink, wtReal, syncWarnings);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      reason: "worktree_sync_failed",
      detail: `copying an untracked file into the worktree failed: ${message}`,
      logPaths,
      worktreePath,
    };
  }

  // `root` is a display path, never realpath'd by any caller, so it is
  // resolved once here and every candidate is judged against THIS
  // spelling of the root (see `linkRelPath` for the matching care taken
  // on the candidate's own side). Comparing an unresolved `root`
  // against a resolved candidate makes `path.relative` return a bogus
  // `..`-prefixed path whenever `root` sits under a symlinked ancestor
  // (macOS's `/tmp` -> `/private/tmp`, or any symlinked checkout path),
  // silently dropping perfectly valid links.
  const rootReal = resolveDeepestExisting(path.resolve(root));
  const gitMetadataRoots: string[] = [];
  // Query separately: each result is one pathname plus Git's final LF,
  // not a list to split or trim (a pathname may itself contain whitespace).
  // Resolve relative output against the same cwd that Git used, including
  // when `.git` is a linked worktree's file rather than a directory.
  for (const flag of ["--git-dir", "--git-common-dir"]) {
    const metadataResult = await runGit(
      ["rev-parse", flag],
      `git-metadata${flag}.log`,
      root,
    );
    logPaths.push(metadataResult.logPath);
    if (metadataResult.aborted) return abortedResult("the git metadata lookup");
    const metadataPath = metadataResult.stdout.replace(/\n$/, "");
    let metadataRoot: string | undefined;
    if (
      metadataResult.exitCode === 0 &&
      !metadataResult.outputTruncated &&
      metadataPath.length > 0
    ) {
      try {
        const resolved = fs.realpathSync(path.resolve(root, metadataPath));
        if (fs.statSync(resolved).isDirectory()) metadataRoot = resolved;
      } catch {
        // Missing or unreadable metadata cannot establish a safe link policy.
      }
    }
    if (metadataRoot === undefined) {
      return {
        ok: false,
        reason: "worktree_sync_failed",
        detail: `git rev-parse could not resolve git metadata; see ${metadataResult.logPath}`,
        logPaths,
        worktreePath,
      };
    }
    gitMetadataRoots.push(metadataRoot);
  }
  // Every containment judgement below (the policy's canonical spelling,
  // each syscall's own check, and the postcondition) compares against
  // `wtReal`, the copy's own root as placed above, for the same reason
  // `rootReal` exists on the source side.
  // What the copy calls a destination, which is not always what the
  // source tree calls it (see `canonicalDestRelPath`). Asked BEFORE the
  // link loop runs, which is what makes the answer stable: no link this
  // run creates exists yet, so nothing has been re-aliased. Every link
  // target is a directory of the SOURCE tree outside the copy (the walk
  // stays inside the root, `setup.ts` refuses a `--link`/plan/defaults
  // value that resolves outside it, and the loop below refuses a target
  // that resolves INSIDE the copy), so a link created here can only ever
  // move a later destination out of the copy, never re-alias it to a
  // different path within it.
  const canonicalRelPath = (relPath: string): string =>
    canonicalDestRelPath(wtReal, relPath);
  const candidates: LinkCandidate[] = [...findAutoLinkDirs(root), ...links];
  // What the copy must keep as real directories of its own: the
  // directory each mutant is written into, and the cwd `--pre`/`-t`
  // will run in. The repository root itself is never listed (nothing
  // can contain it, and the policy refuses a candidate that IS the
  // root outright), and a path that does not sit under the root cannot
  // be shadowed by an in-root link either.
  const protectedRelPaths = [
    ...opts.mutatedPaths.map((p) => path.dirname(p)),
    resolveDeepestExisting(path.resolve(cwd)),
  ]
    .map((p) => path.relative(rootReal, p))
    .filter((rel) => rel !== "" && isRelContained(rel));
  // The SOURCE tree's own spelling of an in-root path, the mirror of
  // `canonicalRelPath` above: `canonicalDestRelPath` is anchored at
  // whichever directory it is given, and the tracked-TARGET half of rule
  // 3 asks about paths in the source tree rather than in the copy.
  const canonicalRootRelPath = (relPath: string): string =>
    canonicalDestRelPath(rootReal, relPath);
  // Rule 3 of the link policy, both halves: a directory named by
  // repository content (a composer config value, a `--plan` file's or
  // the repo defaults file's `link`) may only be linked when git does
  // not track that DESTINATION, and no candidate but an operator's own
  // `--link` may be linked when git tracks what it POINTS AT. Asked
  // once, for every path either half will be asked about, rather than
  // per candidate: one `git ls-files` listing restricted to those paths,
  // whose output is any tracked path under any of them. The set is built
  // from `hasOperatorLatitude` and `linkTargetRelPath`, the very
  // functions the policy decides with, because a path the policy asks
  // about that this listing never covered comes back untracked for want
  // of a pathspec -- a fail-open in the one direction that reaches the
  // source tree. Each destination is the COPY's own spelling of it and
  // each target the SOURCE tree's, the same two the policy uses: git's
  // index is case-sensitive, so a `vendor-dir` of `SRC` asked about
  // under that spelling comes back untracked while naming the tracked
  // `src` either tree really carries. The repository root itself (an
  // empty relative path) is dropped rather than sent as a pathspec
  // matching the entire index; the policy refuses that candidate
  // outright anyway.
  const askedRelPaths = new Set<string>();
  for (const candidate of candidates) {
    if (hasOperatorLatitude(candidate)) continue;
    if (candidate.namedBy !== undefined) {
      const destRel = linkRelPath(candidate.absDir, rootReal);
      if (destRel !== undefined && destRel !== "") {
        askedRelPaths.add(canonicalRelPath(destRel));
      }
    }
    let candidateTarget: string;
    try {
      candidateTarget = resolveDeepestExisting(candidate.absDir);
    } catch (err) {
      // A candidate whose target cannot be placed names no destination
      // to reserve; the link policy skips it with a warning.
      if (!(err instanceof UnresolvablePathError)) throw err;
      continue;
    }
    const targetRel = linkTargetRelPath(candidateTarget, rootReal);
    if (targetRel !== undefined && targetRel !== "") {
      askedRelPaths.add(canonicalRootRelPath(targetRel));
    }
  }
  const trackedRelPaths: string[] = [];
  // Fail closed: a listing that could not run leaves every candidate the
  // policy would have asked about treated as tracked (so none of them is
  // linked) rather than treated as untracked, which is the direction
  // that reaches the source tree.
  let trackedUnknown = false;
  if (askedRelPaths.size > 0) {
    const lsFilesResult = await runGit(
      [
        "ls-files",
        "-z",
        "--",
        // `:(literal)` so a path containing a glob character is matched
        // as the literal directory it is, never as a pattern.
        ...[...askedRelPaths].map((relPath) => `:(literal)${relPath}`),
      ],
      "link-tracked-files.log",
      root,
    );
    logPaths.push(lsFilesResult.logPath);
    if (lsFilesResult.aborted) {
      return abortedResult("the link-policy tracked-file listing");
    }
    if (lsFilesResult.exitCode !== 0) {
      trackedUnknown = true;
      syncWarnings.push(
        `git ls-files could not check which link candidates git tracks (see ${lsFilesResult.logPath}); ` +
          "every candidate but an operator's own --link is treated as tracked",
      );
    } else {
      trackedRelPaths.push(
        ...lsFilesResult.stdout.split("\0").filter((p) => p.length > 0),
      );
    }
  }
  const isTrackedPath = (relPath: string): boolean => {
    if (trackedUnknown) return true;
    const prefix = relPath + path.sep;
    return trackedRelPaths.some(
      (tracked) => tracked === relPath || tracked.startsWith(prefix),
    );
  };

  // One decision per candidate, for every source, BEFORE any of the
  // `rmSync`/`symlinkSync` pairs below runs: see `planLinks` for why
  // the order matters rather than being a matter of taste.
  const plan = planLinks(candidates, {
    rootReal,
    protectedRelPaths,
    isTrackedPath,
    trackedUnknown,
    gitMetadataRoots,
    copyRootReal: wtReal,
    canonicalRootRelPath,
    canonicalRelPath,
  });
  syncWarnings.push(...plan.warnings);
  const supersededRefusals = plan.supersededRefusals;
  const linked: string[] = [];
  const linkedNamedBy: { path: string; namedBy: string }[] = [];
  // Every link this loop has actually CREATED, which is not the same
  // list as the one the plan accepted: a candidate refused below never
  // covers a later one, and never explains where a later destination
  // resolves to.
  const created: {
    /** The copy's own spelling of where the link was created. */
    relPath: string;
    /** Where it points, resolved: always outside the copy. */
    targetReal: string;
    absDir: string;
  }[] = [];
  /** Why a destination that no longer sits inside the copy is refused,
   * naming the destination, where it actually resolves to, and the link
   * this run created that it resolves through when one explains it. */
  const outsideCopy = (relPath: string, resolvedParent: string): string => {
    const through = created.find((c) =>
      isPathContained(c.targetReal, resolvedParent),
    );
    const via =
      through === undefined
        ? ""
        : `, through ${through.relPath} -> ${through.absDir}, linked earlier in this run`;
    return (
      `its destination ${relPath} in the isolation copy resolves to ` +
      `${resolvedParent}, outside the copy${via}`
    );
  };
  try {
    for (const { candidate, relPath } of plan.links) {
      // Spelled from the copy's physical root, not from the `--log-dir`
      // as given: the strict resolver asks the kernel about the very
      // spelling it is handed, and a symlinked ancestor of the log dir
      // (macOS's `/var` -> `/private/var`) is one more link in that
      // lookup, enough to push a destination the copy already carries as
      // a chain of exactly the kernel's own limit past it. The resolves
      // of this destination and of its parent in this loop, and the
      // `mkdirSync`, `rmSync` and `symlinkSync` on it, use this one
      // spelling, and so do `nonDirectoryAncestor` below, the
      // postcondition after the loop and the mapped cwd.
      const dest = path.join(wtReal, relPath);
      // The target first, and once: a link may only ever point at the
      // source tree. A target inside the copy would make the copy refer
      // to itself (the `bin-dir` that resolves back through a `vendor`
      // link this loop just created is exactly that, and so is a
      // `--log-dir` placed inside the repository, whose scratch
      // worktree the auto-discovery walk can otherwise find and offer
      // back). It is also the invariant the pre-loop canonical spelling
      // relies on: with every target outside the copy, a created link
      // can only move a later destination OUT of the copy, never
      // re-alias it to another path inside it.
      const targetReal = resolveDeepestExisting(candidate.absDir);
      if (isPathContained(wtReal, targetReal)) {
        syncWarnings.push(
          skippedLinkWarning(
            candidate,
            `its target resolves to ${targetReal}, inside the isolation ` +
              "copy itself; a link may only point at the source tree",
          ),
        );
        continue;
      }
      // The mirror of the check above, and the same invariant seen from
      // the other side: a target that CONTAINS the copy makes the copy
      // refer to itself just as surely as one inside it, only through a
      // longer path. A `--log-dir` placed inside the repository is the
      // shape that reaches it -- the copy lives under that directory, so
      // a committed defaults file naming that same directory offers back
      // a target the copy sits in. Decided by filesystem identity, for
      // the reason `entryRelationTo` gives: a case-variant or NFD
      // spelling of an ancestor is the same directory under a name no
      // string comparison catches.
      // The `"contains"` arm is the one this shape reaches; the `"same"`
      // arm below is defensive rather than exercised, and stays for the
      // same reason `sameEntry`'s `dev` half does. Its exact spelling is
      // already caught by the string containment check above (a target
      // equal to `wtReal` is contained in it), so reaching it would take
      // an alias of the copy's OWN path -- and the copy sits in a
      // per-run scratch directory named after a fresh uuid, which no
      // committed file and no operator can name in advance. It is
      // written out anyway rather than folded into the `"contains"`
      // wording, so that a target which IS the copy is never reported as
      // one that merely contains it.
      const copyRelation = entryRelationTo(targetReal, wtReal);
      if (copyRelation !== undefined) {
        syncWarnings.push(
          skippedLinkWarning(
            candidate,
            copyRelation === "same"
              ? `its target resolves to ${targetReal}, the isolation copy ` +
                  "itself; a link may only point at the source tree"
              : `its target resolves to ${targetReal}, which contains the ` +
                  "isolation copy; a link may only point at the source tree",
          ),
        );
        continue;
      }
      // Immediately before the `mkdirSync` below, never once per
      // candidate: `mkdirSync`, `rmSync` and `symlinkSync` all resolve
      // symlinks in the path they are given, and the links this same
      // loop created earlier are part of that path now. Measured on
      // APFS: with `vendor` linked, `mkdirSync('<copy>/VENDOR/deep',
      // {recursive: true})` creates the directory in the operator's
      // real `vendor/`, and `rmSync('<copy>/VENDOR/bin', {recursive:
      // true})` deletes the operator's real `vendor/bin`. The policy
      // above compares path STRINGS and cannot see either: on a
      // case-insensitive filesystem `VENDOR` and `vendor` are one
      // directory that compares as two different paths. Refusing the
      // candidate (a warning, never a failed run) is the answer: the
      // link is what cannot be created, not the run that cannot go on.
      const parentBefore = resolveDeepestExisting(path.dirname(dest));
      if (!isPathContained(wtReal, parentBefore)) {
        syncWarnings.push(
          skippedLinkWarning(candidate, outsideCopy(relPath, parentBefore)),
        );
        continue;
      }
      // Rule 4 again, now against what this run actually created and in
      // the copy's own spelling. The check above is what catches the
      // case-variant nesting shape in practice, since a destination
      // under a created link resolves out of the copy by definition;
      // this one is the rule stated in its own terms, and the guard
      // that would still hold if a future link source could ever point
      // inside the copy (the target check above is what keeps one from
      // doing so today).
      const canonicalRel = canonicalRelPath(relPath);
      const covering = created.find((c) =>
        relContains(c.relPath, canonicalRel),
      );
      if (covering !== undefined) {
        syncWarnings.push(
          skippedLinkWarning(
            candidate,
            `it is already covered by ${covering.relPath}, linked earlier in this run`,
          ),
        );
        continue;
      }
      // Rule 4's other direction, and the reason `linked` can be read as
      // what the copy actually carries: this destination does not sit
      // under an earlier link, it CONTAINS one. The `rmSync` below
      // deletes recursively, so creating this link would destroy a link
      // this same run created -- a defaults file naming `CACHE/inner`
      // and then `cache` is exactly that shape, the first link's own
      // parent directory being what the second one's delete removes.
      // Refused rather than reported afterwards: nothing this run
      // created should be destroyed by this run.
      const destroyed = created.find((c) =>
        relContains(canonicalRel, c.relPath),
      );
      if (destroyed !== undefined) {
        syncWarnings.push(
          skippedLinkWarning(
            candidate,
            `its destination ${canonicalRel} in the isolation copy contains ` +
              `${destroyed.relPath} -> ${destroyed.absDir}, linked earlier ` +
              "in this run, which the delete at that destination would remove",
          ),
        );
        continue;
      }
      // A candidate whose destination has a FILE (or anything else that
      // is not a directory) as an existing ancestor segment: the
      // `mkdirSync` below cannot create a directory under it and throws
      // EEXIST/ENOTDIR, which the `catch` around this whole loop would
      // turn into `worktree_sync_failed` for the entire run. One
      // candidate's impossible destination is a warning and a skipped
      // link instead, the same as every other refusal in this loop --
      // never a failed run. Defensive rather than exercised as of
      // issue #242's fix: every candidate that reaches this point (an
      // auto-discovered one, which the walk only ever finds by already
      // existing on disk; an explicit `--link`/`--plan` file's/defaults
      // file's value, refused up front in `index.ts` when its own
      // source is not an existing directory) now has a SOURCE that is
      // itself an existing directory, and this loop's destination is
      // the same relative path as that source, so the shape this guard
      // existed for (repository content naming `SRC/FILE.TXT/x` over a
      // tracked `src/file.txt`, whose source is `src/file.txt/x`, not a
      // directory) can no longer reach here at all -- it is refused
      // earlier, by that same existence check, before this loop ever
      // runs. Kept for the same reason the `"same"` arm above is: a
      // future link source that skips the earlier check (or one this
      // loop reaches through some path not yet found) would otherwise
      // corrupt the sync's own `mkdirSync`/`rmSync` sequence instead of
      // being skipped with a warning.
      const blockingAncestor = nonDirectoryAncestor(wtReal, relPath);
      if (blockingAncestor !== undefined) {
        syncWarnings.push(
          skippedLinkWarning(
            candidate,
            `its destination ${relPath} in the isolation copy sits under ` +
              `${blockingAncestor}, which is not a directory in the copy; ` +
              "a link cannot be created below it",
          ),
        );
        continue;
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      // Re-checked after the `mkdirSync`, which is itself a filesystem
      // change, and before the two calls that DELETE and then create:
      // the parent again, plus the destination itself when something is
      // already there. The destination is judged by its PARENT, so a
      // link is still replaceable by a link; what this catches is a
      // destination that already resolves out of the copy, which the
      // untracked sync produces when the source tree carries a
      // non-ignored symlink at that path and recreates it in the copy.
      // Nothing between this check and the `symlinkSync` needs a third
      // one: `rmSync` only ever removes, and removing an entry cannot
      // make a path resolve somewhere it did not already.
      const parentAfter = resolveDeepestExisting(path.dirname(dest));
      const destResolved = existingDestResolved(dest);
      const stillInsideCopy =
        isPathContained(wtReal, parentAfter) &&
        (destResolved === undefined ||
          isPathContained(wtReal, path.dirname(destResolved)));
      if (!stillInsideCopy) {
        // One shape reaching out of the copy is not a danger at all and
        // does not read as one either: the destination is ALREADY a
        // symlink resolving exactly where this link would point. The
        // untracked sync leaves that behind whenever the source tree
        // carries a non-ignored symlink at the path (a `node_modules`
        // symlinked to a sibling checkout's install is the common one),
        // recreating it in the copy as the same link. There is nothing
        // to protect (`rmSync` on a symlink unlinks the link and leaves
        // its target alone, measured) and nothing to gain, so it is left
        // as synced -- and recorded in `linked`, because the copy really
        // does resolve that directory through it, which a reader of the
        // envelope otherwise could not tell from a directory that never
        // reached the copy at all.
        // Both halves are load-bearing, and the second is defense in
        // depth: a destination that merely RESOLVES to the candidate's
        // target through a symlinked ancestor is a real directory of the
        // source tree, and deleting it would be exactly the data loss
        // the checks above exist to prevent. That shape is already
        // refused by the parent check before the `mkdirSync` (its parent
        // resolves out of the copy by definition), so no fixture can
        // reach here with it; the check states the condition anyway
        // rather than relying on another guard's reach.
        if (
          destResolved !== undefined &&
          destResolved === targetReal &&
          isSymlinkPath(dest)
        ) {
          syncWarnings.push(
            skippedLinkWarning(
              candidate,
              `the isolation copy already carries the same symlink the ` +
                `source tree does at ${relPath}, resolving to ` +
                `${targetReal}; it is left as synced rather than deleted ` +
                "and recreated",
            ),
          );
          linked.push(candidate.absDir);
          if (candidate.namedBy !== undefined) {
            linkedNamedBy.push({
              path: candidate.absDir,
              namedBy: candidate.namedBy,
            });
          }
          continue;
        }
        syncWarnings.push(
          skippedLinkWarning(
            candidate,
            outsideCopy(relPath, destResolved ?? parentAfter),
          ),
        );
        continue;
      }
      // A sync step above (or the checkout itself) may already have
      // created something at this path; clear it first so the symlink
      // create is never blocked by EEXIST.
      fs.rmSync(dest, { recursive: true, force: true });
      fs.symlinkSync(candidate.absDir, dest, "dir");
      linked.push(candidate.absDir);
      if (candidate.namedBy !== undefined) {
        linkedNamedBy.push({
          path: candidate.absDir,
          namedBy: candidate.namedBy,
        });
      }
      created.push({
        relPath: canonicalRelPath(relPath),
        targetReal,
        absDir: candidate.absDir,
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      reason: "worktree_sync_failed",
      detail: `linking a directory into the worktree failed: ${message}`,
      logPaths,
      worktreePath,
    };
  }

  // The postcondition, once every link exists: the paths this run
  // WRITES to must still resolve inside the copy. The rules above
  // decide about each candidate on its own, and this asserts the
  // property all of them exist for, against the filesystem rather than
  // against a path string. A miss fails the sync outright instead of
  // warning: a warning would leave the run going, and the very next
  // thing it does is write a mutant into a path that has just been
  // shown to reach the operator's own tree.
  const cwdReal = resolveDeepestExisting(path.resolve(cwd));
  // Where a physical path of the source tree sits in the copy: the
  // copy's physical root joined with the path's offset from the
  // physical repository root. The postcondition judges this path, the
  // mutant is written to it and the commands run in it, so the route
  // that was judged is the route that is used.
  const copyPathOf = (written: string): string | undefined => {
    const rels = writtenRelPathsInRoot(rootReal, [written]);
    return rels.length === 1 ? path.join(wtReal, rels[0]) : undefined;
  };
  const mappedCwd = copyPathOf(cwdReal);
  const mutatedCopyPaths = new Map<string, string>();
  for (const mutated of opts.mutatedPaths) {
    const inCopy = copyPathOf(mutated);
    if (inCopy !== undefined) mutatedCopyPaths.set(mutated, inCopy);
  }
  for (const inCopy of [
    ...(mappedCwd === undefined ? [] : [mappedCwd]),
    ...mutatedCopyPaths.values(),
  ]) {
    const resolved = resolveDeepestExisting(inCopy);
    if (isPathContained(wtReal, resolved)) continue;
    const rel = path.relative(wtReal, inCopy);
    const through = created.find((c) =>
      isPathContained(c.targetReal, resolved),
    );
    return {
      ok: false,
      reason: "worktree_sync_failed",
      detail:
        `${rel} in the isolation copy resolves to ${resolved}, outside the ` +
        `copy` +
        (through === undefined
          ? ""
          : `, through the link at ${through.relPath} -> ${through.absDir}`) +
        "; this run writes to that path, so it would have written to the " +
        "source tree",
      logPaths,
      worktreePath,
    };
  }

  // The directory `--pre` and the test command run in: the path the
  // postcondition just judged for the physical cwd. Never the offset
  // the cwd's SPELLING has from the root: a cwd reached through a
  // symlink of the source tree would be re-based onto that symlink's
  // copy, and the copy of a symlink leads wherever the original does.
  if (mappedCwd === undefined) {
    return {
      ok: false,
      reason: "worktree_sync_failed",
      detail:
        `the invocation cwd ${cwd} resolves to ${cwdReal}, outside the ` +
        `repository root ${rootReal}, so it has no place in the isolation copy`,
      logPaths,
      worktreePath,
    };
  }

  // Asked last, once nothing else is left to do: `worktreePath` is what
  // the caller reports, and a symlinked ancestor of the log dir that
  // was re-pointed while the sync ran makes it name some other tree.
  // Nothing above went through that spelling (the copy, the tracked
  // diff and the sync's own logs are all spelled from the placed log
  // dir), and the cleanup is handed `wtReal`; the run is refused all
  // the same, since its record would name a tree that is not the copy
  // and the logs it writes next would land beside that other tree. A
  // link that has appeared in the placed path itself since the check
  // after the add fails this comparison as well: the walk then ends
  // somewhere else than `wtReal`.
  let wtNow: string | undefined;
  try {
    wtNow = physicalRealpath(worktreePath);
  } catch {
    wtNow = undefined;
  }
  if (wtNow !== wtReal) {
    return {
      ok: false,
      reason: "worktree_sync_failed",
      detail:
        `${worktreePath} no longer leads to the isolation copy at ${wtReal}; ` +
        "an ancestor of the log dir changed while the sync ran",
      logPaths,
      worktreePath,
    };
  }

  return {
    ok: true,
    worktreePath,
    copyRoot: wtReal,
    runDir,
    mappedCwd,
    mutatedCopyPaths,
    linked,
    linkedNamedBy,
    supersededRefusals,
    syncedTrackedFiles,
    syncedUntrackedFiles: syncableRelPaths.length,
    warnings: syncWarnings,
    logPaths,
  };
}

/**
 * The first existing ancestor segment of `base`/`relPath` that is not a
 * directory, as a path relative to `base`, or `undefined` when every
 * existing one is (which includes the ordinary case of nothing being
 * there yet). The destination's own last segment is not examined: what
 * is already at the destination is deleted before the link is created,
 * so a file there is replaceable; what cannot be replaced is a file
 * standing where a PARENT directory has to be.
 *
 * A segment that resolves to nothing at all ends the walk: `mkdirSync`
 * creates the rest. A segment that does not resolve while something IS
 * there (a dangling symlink) is reported as blocking, because
 * `mkdirSync` cannot create through it either.
 *
 * Exported for its own direct unit tests: the two `return rel` branches
 * (a file ancestor, a dangling-symlink ancestor) used to be exercised
 * only through a defaults-file `link` naming such a path, but the
 * existence check `probe/link-list.ts` added for issue #242 now refuses
 * those sources before the worktree sync (and this function) is ever
 * reached, so calling it directly is the only way left to reach either
 * branch.
 */
export function nonDirectoryAncestor(
  base: string,
  relPath: string,
): string | undefined {
  const segments = relPath.split(path.sep).filter((s) => s.length > 0);
  let current = base;
  let rel = "";
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    rel = rel === "" ? segment : path.join(rel, segment);
    try {
      if (!fs.statSync(current).isDirectory()) return rel;
    } catch {
      try {
        fs.lstatSync(current);
      } catch {
        return undefined; // nothing there; the recursive mkdir creates it
      }
      return rel; // something is there but resolves nowhere
    }
  }
  return undefined;
}

/** What `dest` actually resolves to, or `undefined` when nothing is
 * there at all. A dangling symlink counts as something being there
 * (`rmSync` still has a link to unlink) and resolves through
 * `resolveDeepestExisting`, so it reports the path it sits at rather
 * than nothing. */
function existingDestResolved(dest: string): string | undefined {
  try {
    fs.lstatSync(dest);
  } catch {
    return undefined;
  }
  return resolveDeepestExisting(dest);
}

/** Whether `p` is itself a symlink (never whether it points at one).
 * What separates "the copy already carries the very symlink this link
 * would create" from a real directory of the copy's that merely
 * RESOLVES to the same place through a symlinked ancestor: only the
 * first is safe to leave alone and report as carried. */
function isSymlinkPath(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The shape of every worktree this module creates: a directory named
 * `wt` inside a per-run scratch directory `wt-<uuid>` (see
 * `beginWorktree`), the uuid in its 8-4-4-4-12 lowercase hex layout and
 * nothing looser. The one shape `cleanupWorktree` is ever willing to
 * delete: an operator's own worktree, whatever it is called, never
 * matches it. Exported for `doctor` and the tests. */
export function isScratchWorktreePath(p: string): boolean {
  const normalized = path.resolve(p);
  return (
    path.basename(normalized) === "wt" &&
    /^wt-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      path.basename(path.dirname(normalized)),
    )
  );
}

/** The file `beginWorktree` writes into the per-run scratch directory,
 * next to `wt`, recording which process the worktree belongs to. */
export const SCRATCH_OWNER_FILE = "owner.json";

export interface ScratchOwner {
  pid: number;
  /** When the record was written (ISO 8601): what `scratchOwnerState`
   * measures `SCRATCH_OWNER_MAX_AGE_HOURS` against. */
  timestamp: string;
  /** The resolved `--log-dir` the scratch directory was created under: a
   * breadcrumb for a human reading `owner.json`, never read by the gate,
   * which checks containment against the recovering run's own log dir. */
  logDir: string;
}

/** Where the owner record of the scratch directory holding
 * `worktreePath` sits: `<log-dir>/wt-<uuid>/owner.json`. */
export function scratchOwnerPath(worktreePath: string): string {
  return path.join(
    path.dirname(path.resolve(worktreePath)),
    SCRATCH_OWNER_FILE,
  );
}

function writeScratchOwner(runDir: string, logDir: string): void {
  const owner: ScratchOwner = {
    pid: process.pid,
    timestamp: new Date().toISOString(),
    logDir: path.resolve(logDir),
  };
  fs.writeFileSync(
    path.join(runDir, SCRATCH_OWNER_FILE),
    JSON.stringify(owner),
  );
}

/** The owner record of the scratch directory holding `worktreePath`, or
 * undefined when there is none or it does not parse. */
export function readScratchOwner(
  worktreePath: string,
): ScratchOwner | undefined {
  try {
    const raw = fs.readFileSync(scratchOwnerPath(worktreePath), "utf8");
    const parsed = JSON.parse(raw) as Partial<ScratchOwner>;
    if (typeof parsed.pid !== "number") return undefined;
    return {
      pid: parsed.pid,
      timestamp: String(parsed.timestamp ?? ""),
      logDir: String(parsed.logDir ?? ""),
    };
  } catch {
    return undefined;
  }
}

/** How long a timestamped record vouches for what it names, measured
 * from the record's own timestamp: the scratch owner record below, and
 * a probe marker's own `timestamp` field (`doctor`'s `stale-worktree`
 * check; see `isTimestampPastBound`). A probe's worktree lives for one
 * run, so a record or marker older than this names a run that is long
 * over: the pid it carries is either recycled or some unrelated
 * process, and reading it as a probe in flight would park the leftover
 * for as long as that pid happens to stay alive. Past the bound the
 * worktree is a leftover whatever the pid says. Exported for `doctor`'s
 * hint and the tests. */
export const SCRATCH_OWNER_MAX_AGE_HOURS = 24;

const SCRATCH_OWNER_MAX_AGE_MS = SCRATCH_OWNER_MAX_AGE_HOURS * 60 * 60 * 1000;

/** What the owner record of a scratch directory says about the process
 * behind it: `none` when there is no record (or it does not parse),
 * `self` for this process's own, `dead` when the pid is gone, `expired`
 * when the pid is alive but the record's timestamp does not parse or
 * lies more than `SCRATCH_OWNER_MAX_AGE_HOURS` from the clock in either
 * direction, and `live` only for an alive pid under a record within
 * that bound. Only `live` is a probe in flight. */
export type ScratchOwnerState = "none" | "self" | "dead" | "expired" | "live";

/** True when `timestamp` (the record's own, never the file's mtime) does
 * not parse or lies more than `SCRATCH_OWNER_MAX_AGE_HOURS` away from
 * `now`. A future-dated record is as untrustworthy as a stale one, and
 * so is a record with no `timestamp` field at all -- an older marker
 * shape predating this field, `undefined` here rather than a string
 * despite the field's declared type, since a hand-parsed JSON file is
 * never guaranteed to carry every field its type says it must -- which
 * is stale by definition, an explicit branch rather than a value that
 * merely happens to make `Date.parse` return `NaN`. The one bound this
 * package applies to a record's own age, shared by the scratch owner
 * record's classification below and by `doctor`'s `stale-worktree`
 * check, which applies it to a probe marker's `timestamp` field (never
 * the marker file's mtime, the same choice made here) the same way: a
 * marker whose pid happens to still resolve to *something* must not be
 * read as vouching for a run forever. */
export function isTimestampPastBound(
  timestamp: string | undefined,
  now: number,
): boolean {
  if (timestamp === undefined) return true;
  const written = Date.parse(timestamp);
  return (
    !Number.isFinite(written) ||
    Math.abs(now - written) > SCRATCH_OWNER_MAX_AGE_MS
  );
}

function classifyScratchOwner(
  owner: ScratchOwner,
  now: number,
): ScratchOwnerState {
  if (owner.pid === process.pid) return "self";
  if (!isPidAlive(owner.pid)) return "dead";
  if (isTimestampPastBound(owner.timestamp, now)) return "expired";
  return "live";
}

/** The `ScratchOwnerState` of the scratch directory holding
 * `worktreePath`, read against the clock now. Exported for the tests;
 * `liveForeignOwner` is what the gate, the recovery, and `doctor` ask. */
export function scratchOwnerState(worktreePath: string): ScratchOwnerState {
  const owner = readScratchOwner(worktreePath);
  return owner === undefined ? "none" : classifyScratchOwner(owner, Date.now());
}

/** The pid of a process other than this one that owns the scratch
 * directory holding `worktreePath` and is a probe still in flight (the
 * record classifies as `live`: an alive pid, by the same liveness check
 * the lock and marker files use, under a record within
 * `SCRATCH_OWNER_MAX_AGE_HOURS`), or undefined for every other state:
 * no owner record, this process itself, a dead owner, or a record past
 * the bound. The lock serializes probes only within one lock directory,
 * so a probe under another `AGENT_PRIMITIVES_LOCK_DIR` finds this one's
 * worktree in git's registry while it is still in use; this record is
 * what tells the two apart, for as long as the bound lets it. Exported
 * for `doctor` and the recovery path. */
export function liveForeignOwner(worktreePath: string): number | undefined {
  const owner = readScratchOwner(worktreePath);
  if (owner === undefined) return undefined;
  return classifyScratchOwner(owner, Date.now()) === "live"
    ? owner.pid
    : undefined;
}

/** The `worktree <path>` records of a `git worktree list --porcelain
 * -z` listing, in order (the main worktree first). `-z` ends every
 * record with NUL (and every block with a second one), so a path with a
 * newline in it still parses. Exported for `doctor`, which runs the
 * same listing through its own synchronous spawn. */
export function parseWorktreeListZ(stdout: string): string[] {
  const paths: string[] = [];
  for (const record of stdout.split("\0")) {
    if (record.startsWith("worktree ")) {
      paths.push(record.slice("worktree ".length));
    }
  }
  return paths;
}

/** The attribute lines one block of `git worktree list --porcelain`
 * (without `-z`) can carry, each keyed by its first word and placed in
 * the order git prints them: `worktree` first, then `bare` or `HEAD`,
 * then `branch` or `detached`, then `locked`, then `prunable`. Lock and
 * prune reasons are quoted onto one line in this form; only the
 * worktree path is printed raw. */
const PORCELAIN_LINE_ORDER: Record<string, number> = {
  worktree: 0,
  bare: 1,
  HEAD: 1,
  branch: 2,
  detached: 2,
  locked: 3,
  prunable: 4,
};

export type ParsedWorktreeList =
  { ok: true; paths: string[] } | { ok: false; detail: string };

/** Parses the newline-separated `git worktree list --porcelain` output
 * (the form every release since `worktree list` itself has, and the
 * fallback for a git that rejects `-z`) into the worktree paths, in
 * order, the main worktree first. A worktree path containing a newline
 * is the one thing this form cannot represent: its continuation shows
 * up as a line that is not an attribute, as an attribute out of the
 * fixed order (git always prints `bare` or `HEAD` right after
 * `worktree`, so a continuation line can never sit between the two
 * without breaking the order), or as a block boundary, when what
 * follows the newline is an empty line or the end of the listing. That
 * last shape is caught by the block rule: every block git prints
 * carries a second line (`bare` or `HEAD`), so a block that ends after
 * its `worktree` line alone is a path cut short, never a worktree.
 * Each of these refuses the WHOLE listing, naming the line, rather
 * than reading it as two paths, as a shorter one, or as a path plus a
 * phantom block that a later line then starts. Exported for `doctor`,
 * which runs the same fallback through its own synchronous spawn. */
export function parseWorktreeListLines(stdout: string): ParsedWorktreeList {
  const paths: string[] = [];
  const lines = stdout.split("\n");
  // -1 between blocks: the next line must be a `worktree` line.
  let lastOrder = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length === 0) {
      if (lastOrder === 0) {
        return {
          ok: false,
          detail: `line ${i} is a worktree path with nothing after it in its block`,
        };
      }
      lastOrder = -1;
      continue;
    }
    const space = line.indexOf(" ");
    const key = space === -1 ? line : line.slice(0, space);
    const order = PORCELAIN_LINE_ORDER[key];
    if (order === undefined) {
      return {
        ok: false,
        detail: `line ${i + 1} is not a porcelain attribute`,
      };
    }
    if (lastOrder === -1 && order !== 0) {
      return {
        ok: false,
        detail: `line ${i + 1} starts a block with ${key} instead of a worktree path`,
      };
    }
    if (lastOrder !== -1 && order <= lastOrder) {
      return {
        ok: false,
        detail: `line ${i + 1} carries ${key} out of the porcelain attribute order`,
      };
    }
    lastOrder = order;
    if (key === "worktree") paths.push(line.slice("worktree ".length));
  }
  if (lastOrder === 0) {
    return {
      ok: false,
      detail: `line ${lines.length} is a worktree path with nothing after it in its block`,
    };
  }
  return { ok: true, paths };
}

/** What `rejectsOption` reads of a finished git call: the exit status
 * (`null` when the call never ran to an exit) and the captured stderr.
 * `RunArgvResult` fits it, and so does the synchronous spawn `doctor`
 * runs its own listing through. */
export interface GitCallOutcome {
  exitCode: number | null;
  stderr: string;
}

/** True when git rejected an option this call passed, which is how a
 * release older than the one the option first appeared in answers:
 * exit status 129 (git's usage-error status, the same in every locale)
 * or the untranslated `unknown switch`/`unknown option` text. Either
 * signal alone is enough. Any other non-zero exit is a listing that
 * failed for a reason of its own, never one to fall back from: the
 * fallback form would answer for a git that could not list at all. The
 * one copy of this predicate; `doctor` calls it through this export
 * rather than carrying its own. */
export function rejectsOption(result: GitCallOutcome): boolean {
  return (
    result.exitCode !== 0 &&
    (result.exitCode === 129 || /unknown (switch|option)/.test(result.stderr))
  );
}

export interface RegisteredWorktrees {
  /** True when a listing ran and paths were determined, through
   * `git worktree list` (`ok: true` with exit 0, captured whole, and
   * parsed) or, when neither form of that could run to a parse,
   * through the `gitdir-files` fallback below. `paths` is empty (and
   * says nothing) otherwise. A false here means the registry is
   * UNKNOWN, never known to be empty, and `detail` says why. */
  ok: boolean;
  /** Every registered worktree the listing found, the main one first
   * for `nul`/`newline`, each through `resolveDeepestExisting` so a
   * caller can compare it with a path of its own spelling. For
   * `gitdir-files` this never includes the main worktree (see `form`)
   * and never an entry whose target no longer exists on disk (see
   * `goneTargets`): a stale admin entry naming a removed directory
   * must not read as "still registered" to `cleanupWorktree`'s
   * assertion. */
  paths: string[];
  /** Which listing produced `paths`: `nul` for `--porcelain -z`,
   * `newline` for the fallback a git older than
   * `GIT_MIN_VERSION_WORKTREE_LIST_Z` gets, `gitdir-files` for the
   * third source (see `listRegisteredWorktreesViaGitdirFiles`) used
   * when neither `git worktree list` form ran to a parse. Absent when
   * nothing ran to a parse at all. */
  form?: "nul" | "newline" | "gitdir-files";
  /** For `form: "gitdir-files"` when `ok` is true only: every admin
   * entry whose target directory no longer exists on disk, resolved
   * through `resolveDeepestExisting` like `paths`. Kept apart from
   * `paths` rather than folded into it, so a leftover admin entry for a
   * worktree `cleanupWorktree` just removed reads as "gone", not as
   * "still registered". Absent for `nul`/`newline`, when `ok` is
   * false, and when the gitdir-files listing found no such entry. */
  goneTargets?: string[];
  /** For an `ok` `gitdir-files` listing, the admin directory belonging
   * to each gone target. `cleanupWorktree` uses this only to avoid a
   * retry for an entry git explicitly keeps locked. */
  goneTargetEntryDirs?: Map<string, string>;
  /** Why `ok` is false; for a `gitdir-files` listing, also names any
   * admin entry in `goneTargets` even when that leaves `ok` true (a
   * gone target is fully known, not an error). An admin entry whose
   * `gitdir` file could not be read, was missing, or was empty (a
   * relative path is resolved, never one of these -- see
   * `worktreeDirFromGitdirFile`) makes the WHOLE gitdir-files listing
   * `ok: false`, named here by id and reason: `ok: true` for this form
   * means every entry was read to a parse, so a caller can trust an
   * entry's absence from `paths` to mean it really is gone, never that
   * this source merely could not read it. */
  detail?: string;
  /** The log of the last listing attempted. */
  logPath: string;
  /** The logs of every listing attempted, the rejected `-z` form first
   * when the fallback ran, and the `git rev-parse --git-common-dir`
   * log when the `gitdir-files` fallback ran. */
  logPaths: string[];
}

/** `git worktree list --porcelain -z` for the repository at `root`,
 * logged under `logDir` and registered through `track`, never under an
 * abort signal: this is the cleanup and recovery side (see
 * `cleanupWorktree` for why). When git rejects `-z` (a release older
 * than `GIT_MIN_VERSION_WORKTREE_LIST_Z`), the newline-separated
 * `--porcelain` listing runs instead and is parsed by
 * `parseWorktreeListLines`. A listing that fails for any other reason,
 * or whose fallback fails or does not parse, is reported as not ok:
 * unknown, which the callers treat as "could not check", never as
 * "nothing registered" and never as "still registered". */
async function listRegisteredWorktreesViaGit(
  root: string,
  logDir: string,
  track: TrackGitCall,
  signal?: AbortSignal,
): Promise<RegisteredWorktrees> {
  const list = (args: string[]): Promise<RunArgvResult> =>
    trackGit(
      track,
      gitArgv(args, logDir, `worktree-list-${randomUUID()}.log`, root, signal),
    );
  const resolveAll = (paths: string[]): string[] =>
    paths.map((p) => resolveDeepestExistingLenient(path.resolve(p)));
  const logPaths: string[] = [];

  const nul = await list(["worktree", "list", "--porcelain", "-z"]);
  logPaths.push(nul.logPath);
  // An aborted call is never a listing, even when git got to exit 0
  // before the kill landed.
  if (!nul.aborted && nul.exitCode === 0 && !nul.outputTruncated) {
    return {
      ok: true,
      paths: resolveAll(parseWorktreeListZ(nul.stdout)),
      form: "nul",
      logPath: nul.logPath,
      logPaths,
    };
  }
  if (!rejectsOption(nul)) {
    return {
      ok: false,
      paths: [],
      detail: nul.aborted
        ? "the listing was aborted"
        : nul.outputTruncated
          ? "the listing was cut short"
          : `git worktree list --porcelain -z exited ${String(nul.exitCode)}`,
      logPath: nul.logPath,
      logPaths,
    };
  }

  const newline = await list(["worktree", "list", "--porcelain"]);
  logPaths.push(newline.logPath);
  if (newline.exitCode !== 0 || newline.outputTruncated) {
    return {
      ok: false,
      paths: [],
      detail: newline.outputTruncated
        ? "git rejected -z and the newline-separated listing was cut short"
        : `git rejected -z and git worktree list --porcelain exited ${String(newline.exitCode)}`,
      logPath: newline.logPath,
      logPaths,
    };
  }
  const parsed = parseWorktreeListLines(newline.stdout);
  if (!parsed.ok) {
    return {
      ok: false,
      paths: [],
      form: "newline",
      detail: `git rejected -z and the newline-separated listing could not be parsed (${parsed.detail})`,
      logPath: newline.logPath,
      logPaths,
    };
  }
  return {
    ok: true,
    paths: resolveAll(parsed.paths),
    form: "newline",
    logPath: newline.logPath,
    logPaths,
  };
}

/** Resolves one admin entry's `gitdir` file content (`raw`, as read
 * from disk, untrimmed) to the worktree directory it names. `gitdir`
 * names the linked worktree's own `.git` FILE, one level below the
 * worktree itself, so the worktree directory is that file's own
 * `path.dirname`. Git writes this file as an ABSOLUTE path by default;
 * under `worktree.useRelativePaths` (git >= 2.48) it writes every
 * `gitdir` file relative to the admin entry's OWN directory instead
 * (`adminEntryDir`, e.g. `<git-common-dir>/worktrees/<id>`) -- git's
 * own resolution semantics for this file, never the calling process's
 * `cwd`, which a plain `path.resolve` would otherwise pick up by
 * accident. Shared by `listRegisteredWorktreesViaGitdirFiles` and
 * `removeHalfWrittenAdminEntry`, which both read this same file, so
 * relative content is resolved the same way in both places (before
 * this helper existed, `removeHalfWrittenAdminEntry` also assumed an
 * absolute path and so never matched an entry written under that
 * config). Returns `undefined` for empty or whitespace-only content --
 * nothing to resolve -- never a throw. Also `undefined` when the
 * resolved content does not actually name a `.git` FILE: git always
 * writes this file as `<worktree>/.git`, so a resolved path whose
 * basename is not `.git`, or whose directory resolves back to
 * `adminEntryDir` itself (the shape junk content like a stray word
 * takes once resolved relative to the admin entry's own directory --
 * `path.dirname` of `<adminEntryDir>/<junk>` is `adminEntryDir`), is
 * never a real worktree, so the caller must treat it the same as an
 * unreadable entry rather than list it as a registered one. This is
 * stricter than git's own reader, which also accepts content without
 * the `/.git` suffix and takes it as the worktree path itself; such a
 * hand-written entry makes this source report the listing as not ok
 * (the fallback errs toward "unverified", never toward guessing a
 * worktree path). Every git release writes `<worktree>/.git`. */
function worktreeDirFromGitdirFile(
  adminEntryDir: string,
  raw: string,
): string | undefined {
  const gitdir = raw.trim();
  if (gitdir.length === 0) return undefined;
  const absoluteGitdir = path.isAbsolute(gitdir)
    ? gitdir
    : path.resolve(adminEntryDir, gitdir);
  if (path.basename(absoluteGitdir) !== ".git") return undefined;
  const worktreeDir = path.dirname(absoluteGitdir);
  if (worktreeDir === adminEntryDir) return undefined;
  return worktreeDir;
}

/** The third listing source: `<git-common-dir>/worktrees/<id>/gitdir`
 * read directly, with no `git worktree list` invocation at all, so it
 * still answers when that command is broken outright (any exit status,
 * any option) rather than only when it rejects `-z`. `gitdir` names the
 * linked worktree's own `.git` FILE, resolved to the worktree directory
 * through `worktreeDirFromGitdirFile` (which also handles a relative
 * `gitdir` file -- see that function). Two things this source cannot do
 * that `git worktree list` can: it never names the MAIN worktree (git's
 * admin directory carries no entry for it -- only a linked worktree
 * gets one), and it does not know whether an entry is locked or
 * prunable, so an admin entry `git worktree prune` would clear is
 * listed the same as a live one, UNLESS its target directory is
 * already gone, in which case it is reported apart, in `goneTargets`,
 * rather than folded into `paths` as though it were still there: a
 * stale entry naming a target `cleanupWorktree` just removed must read
 * as "not registered", never as "still registered".
 *
 * An entry whose `gitdir` file is missing, unreadable, empty, or
 * otherwise fails to resolve to a worktree directory makes the WHOLE
 * listing `ok: false` (never a silent drop from an otherwise `ok: true`
 * result): `ok: true` for this form means every admin entry was read,
 * so a caller can trust an entry's ABSENCE from `paths` to mean it
 * really is gone, not merely that this source could not read it. Such
 * an entry is still named, by id and reason, in `detail`, so a caller
 * that only logs the failure still has something concrete to report. A
 * RELATIVE `gitdir` file is no longer one of these odd cases -- it is
 * resolved (see `worktreeDirFromGitdirFile`), not rejected.
 *
 * Returns `undefined` when even this cannot run: `git rev-parse
 * --git-common-dir` itself failed (see `worktreeAdminDir`), or the
 * resulting directory cannot be read at all. The registry is then
 * truly unknown, and the caller (`listRegisteredWorktrees`) reports
 * its own `git worktree list` failure instead of this one. */
async function listRegisteredWorktreesViaGitdirFiles(
  root: string,
  logDir: string,
  track: TrackGitCall,
  signal?: AbortSignal,
): Promise<RegisteredWorktrees | undefined> {
  const admin = await worktreeAdminDir(root, logDir, track, signal);
  const logPaths = [admin.logPath];
  if (admin.dir === undefined) return undefined;
  let ids: string[];
  try {
    ids = fs.readdirSync(admin.dir);
  } catch {
    return undefined;
  }
  const paths: string[] = [];
  const goneTargets: string[] = [];
  const goneTargetEntryDirs = new Map<string, string>();
  const odd: string[] = [];
  for (const id of ids) {
    const entryDir = path.join(admin.dir, id);
    const gitdirFile = path.join(entryDir, "gitdir");
    let raw: string;
    try {
      raw = fs.readFileSync(gitdirFile, "utf8");
    } catch (err) {
      odd.push(
        `${id}: gitdir file could not be read (${err instanceof Error ? err.message : String(err)})`,
      );
      continue;
    }
    const worktreeDir = worktreeDirFromGitdirFile(entryDir, raw);
    if (worktreeDir === undefined) {
      odd.push(
        raw.trim().length === 0
          ? `${id}: gitdir file is empty`
          : `${id}: gitdir file does not name a .git file`,
      );
      continue;
    }
    const resolved = resolveDeepestExistingLenient(worktreeDir);
    if (fs.existsSync(worktreeDir)) {
      paths.push(resolved);
    } else {
      goneTargets.push(resolved);
      goneTargetEntryDirs.set(resolved, entryDir);
    }
  }
  const detailParts: string[] = [];
  if (odd.length > 0) {
    detailParts.push(
      `${String(odd.length)} admin ${odd.length === 1 ? "entry" : "entries"} ` +
        `could not be read as a gitdir file: ${odd.join("; ")}`,
    );
  }
  if (goneTargets.length > 0) {
    detailParts.push(
      `${String(goneTargets.length)} admin ${goneTargets.length === 1 ? "entry names" : "entries name"} ` +
        `a target that no longer exists on disk: ${goneTargets.join(", ")}`,
    );
  }
  // `ok: true` for this form means every admin entry was read to a
  // parse: any entry this source could not read at all (`odd`) leaves
  // the registry only PARTIALLY known, which must not be reported the
  // same as a fully known, merely smaller, one -- a caller (notably
  // `cleanupWorktree`'s post-removal assertion) that took an empty or
  // short `paths` at face value here would misread a leftover admin
  // entry this source simply could not read as "not registered". A
  // `goneTargets` entry is not one of these: its target is fully known
  // (resolved and confirmed gone), just reported apart from `paths`.
  const ok = odd.length === 0;
  return {
    ok,
    paths: ok ? paths : [],
    form: "gitdir-files",
    ...(ok && goneTargets.length > 0
      ? { goneTargets, goneTargetEntryDirs }
      : {}),
    ...(detailParts.length > 0 ? { detail: detailParts.join("; ") } : {}),
    logPath: admin.logPath,
    logPaths,
  };
}

/**
 * Every registered worktree of the repository at `root`: `git worktree
 * list --porcelain -z` (falling back to the newline-separated form on a
 * git older than `GIT_MIN_VERSION_WORKTREE_LIST_Z`, see
 * `listRegisteredWorktreesViaGit`), and, only when NEITHER of those ran
 * to a parse, the `gitdir-files` third source (see
 * `listRegisteredWorktreesViaGitdirFiles`): a dead listing -- git
 * itself broken, not merely an option it rejects -- no longer leaves a
 * caller with nothing but the disk to judge a leftover by. The
 * fallback lists linked worktrees only: the main worktree carries no
 * admin entry, so a caller comparing `paths` against the repository
 * root itself must not read its absence as "not registered" (see
 * `cleanupWorktree`, which is already gated against the main worktree
 * by its own `mainWorktree` check on the `nul`/`newline` forms and
 * never relies on this form for that). When the fallback cannot run
 * either, the original `git worktree list` failure is what `ok`,
 * `form`, and `detail` report; the fallback's own inability to help is
 * not itself surfaced as a separate error.
 */
export async function listRegisteredWorktrees(
  root: string,
  logDir: string,
  opts: { track?: TrackGitCall; signal?: AbortSignal } = {},
): Promise<RegisteredWorktrees> {
  const track: TrackGitCall = opts.track ?? ((started) => started);
  const viaGit = await listRegisteredWorktreesViaGit(
    root,
    logDir,
    track,
    opts.signal,
  );
  if (viaGit.ok) return viaGit;
  // An aborted listing stays unknown: the gitdir-file fallback must not
  // answer in its place.
  if (opts.signal?.aborted) return viaGit;
  const viaGitdir = await listRegisteredWorktreesViaGitdirFiles(
    root,
    logDir,
    track,
    opts.signal,
  );
  if (viaGitdir === undefined) return viaGit;
  return {
    ...viaGitdir,
    logPaths: [...viaGit.logPaths, ...viaGitdir.logPaths],
  };
}

/** The `worktrees/` administrative directory of the repository at
 * `root`: under the common git dir, which is `.git` for a main worktree
 * and the main repository's `.git` for a linked one. `git rev-parse`
 * does not enumerate worktrees, so it still answers when `git worktree
 * list` cannot. */
async function worktreeAdminDir(
  root: string,
  logDir: string,
  track: TrackGitCall,
  signal?: AbortSignal,
): Promise<{ dir?: string; logPath: string }> {
  const result = await trackGit(
    track,
    gitArgv(
      ["rev-parse", "--git-common-dir"],
      logDir,
      `git-common-dir-${randomUUID()}.log`,
      root,
      signal,
    ),
  );
  const out = result.stdout.trim();
  if (result.exitCode !== 0 || out.length === 0) {
    return { logPath: result.logPath };
  }
  return {
    dir: path.join(path.resolve(root, out), "worktrees"),
    logPath: result.logPath,
  };
}

/** Removes the administrative entry a `git worktree add` killed in its
 * first moments leaves half-written: `gitdir` already names `target`'s
 * own `.git` file and `locked` is present, but `commondir` exists and
 * is empty (git creates the file before it writes the content). An
 * absent `commondir` is harmless, since git then falls back to the
 * main repository; only an existing empty one breaks git: `list`,
 * `remove`, and `unlock` all die reading it, and `locked` is what keeps
 * `prune` from clearing the entry, so every `git worktree` command in
 * the repository fails until the entry is gone, and nothing short of
 * deleting it clears it. Only an entry naming the already-gated
 * `target` is ever touched: `gitdir` is resolved through the same
 * `worktreeDirFromGitdirFile` the listing above uses, so an entry
 * written under `worktree.useRelativePaths` (a relative `gitdir` file)
 * matches here too, not only an absolute one. Returns true when one
 * was removed. */
function removeHalfWrittenAdminEntry(
  adminDir: string,
  target: string,
): boolean {
  let ids: string[];
  try {
    ids = fs.readdirSync(adminDir);
  } catch {
    return false;
  }
  let removed = false;
  for (const id of ids) {
    const entry = path.join(adminDir, id);
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(entry, "gitdir"), "utf8");
    } catch {
      continue;
    }
    const worktreeDir = worktreeDirFromGitdirFile(entry, raw);
    if (worktreeDir === undefined) continue;
    if (!fs.existsSync(path.join(entry, "locked"))) continue;
    let commondirBytes: number;
    try {
      commondirBytes = fs.statSync(path.join(entry, "commondir")).size;
    } catch {
      continue;
    }
    if (commondirBytes > 0) continue;
    if (resolveDeepestExistingLenient(worktreeDir) !== target) continue;
    try {
      fs.rmSync(entry, { recursive: true, force: true });
      removed = true;
    } catch {
      // Best-effort: reported through the assertion that follows.
    }
  }
  return removed;
}

export interface CleanupWorktreeOptions {
  track?: TrackGitCall;
  /** The CURRENT run's own `--log-dir`, never a directory read from a
   * marker: a marker names both the path and, if it were trusted for
   * this, the root that path is to be checked against, which would let
   * the marker certify itself. A path git does not report as a
   * registered worktree of the repository is deleted only when it is of
   * the scratch shape AND sits under this directory; omitted, only a
   * registered scratch worktree can be removed. */
  scratchRoot?: string;
}

export interface CleanupWorktreeResult {
  /** True only when the path is gone: with `verified`, `git worktree
   * list` no longer reports it AND nothing is left of it on disk, an
   * assertion of the outcome rather than an inference from a git exit
   * code; without `verified`, nothing is left on disk, judged by the
   * disk alone, the one check left when the listing cannot run at all.
   * `git worktree remove`'s exit status decides nothing either way: it
   * is non-zero for a path that was never registered, which is exactly
   * the leftover an add killed early leaves. */
  ok: boolean;
  /** True when the listing ran after the removal, so `ok` was asserted
   * against git's own registry. False when it could not run in any form
   * and `ok` rests on the disk check alone; `detail` then says so even
   * for an `ok` result, for the caller's warning. */
  verified: boolean;
  /** True when the path failed the gate below and nothing at all was
   * run against it. */
  refused: boolean;
  /** Why `ok` is false, or why an `ok` result is unverified; also set
   * on an `ok: true`, `verified: true` result when the `gitdir-files`
   * listing found the target's admin entry still on disk in
   * `goneTargets` (the target itself is gone, but `git worktree prune`
   * has not cleared its registration yet), so a caller can still surface
   * that survivor even though the removal itself is a clean success. */
  detail?: string;
  logPaths: string[];
}

/**
 * Removes one worktree of this module's own making and asserts that it
 * is gone. The directory is deleted first, then `git worktree remove
 * --force --force` runs, then `git worktree prune`. The directory goes
 * first because `remove` validates it as a worktree before acting, and
 * an add killed before it had written the worktree's own `.git` file
 * leaves a directory that fails that validation, while a missing
 * directory is accepted; the second `--force` is what then clears the
 * `locked` registration an interrupted add leaves behind, which a
 * single `--force` refuses and `prune` skips. `prune` covers a
 * registration that was never locked. `ok` is then asserted by
 * re-running `git worktree list` and checking the path itself, never
 * read off an exit code: `remove` exits non-zero for a path that was
 * never registered, and `prune` exits 0 while skipping a locked entry.
 * When that listing itself fails, the one state git cannot recover
 * from on its own is handled here: an entry the add left half-written
 * (see `removeHalfWrittenAdminEntry`) is removed when it names this
 * same path, and the prune and the assertion run again. When the
 * listing still cannot run in any form (see `listRegisteredWorktrees`),
 * the registry is unknown rather than "still registered": `ok` then
 * rests on the disk check alone (never on `remove`'s exit status,
 * which is non-zero for a path git never registered), `verified` is
 * false, and `detail` says so, so the caller can report the outcome as
 * unverified instead of reporting a removal that took as one that did
 * not.
 *
 * A recorded path that is itself a symlink is unlinked first, and only
 * when the LINK's own location is of the scratch shape and sits under
 * this run's `scratchRoot`: the gate below judges a link by what it
 * points at, so such a leftover would otherwise be refused (correctly,
 * since nothing may delete the tree at the other end) and then kept
 * alive by its own marker for every later run. Unlinking a symlink
 * never reaches its target.
 *
 * Nothing is run against the path before it passes a gate, because the
 * path can come from a marker file, not only from this process's own
 * `beginWorktree`: it must be of the scratch shape (see
 * `isScratchWorktreePath`), never the repository root or its main
 * worktree, not owned by another live process (see
 * `liveForeignOwner`), and either reported by `git worktree list` as a
 * worktree of this repository before the removal, or contained
 * (through realpath) in `scratchRoot`, the current run's own log dir.
 * A recorded path with a `.` or `..` component is refused outright (the
 * scratch shape never has one), every other one is judged at its
 * physical location (`resolveDeepestExisting`), and the delete and
 * `git worktree remove` both act on exactly that judged location,
 * never on the recorded spelling. Any other path is refused, and so is one whose registration could
 * not be checked and that is not under that log dir: neither git nor
 * the recursive delete touches it, and the result says so, so the
 * caller can keep its marker and name the path.
 *
 * The caller's abort signal is deliberately NOT threaded into these git
 * calls, unlike every call in `beginWorktree`: this is the cleanup a
 * SIGINT/SIGTERM asks for, so running it under the very signal that
 * triggered it would kill the removal at spawn time and leave behind
 * exactly the worktree it exists to remove. `track` still applies, so a
 * signal arriving while a normal-path cleanup is in flight waits for
 * the removal instead of exiting through the middle of it.
 */
export async function cleanupWorktree(
  root: string,
  worktreePath: string,
  logDir: string,
  opts: CleanupWorktreeOptions = {},
): Promise<CleanupWorktreeResult> {
  const track: TrackGitCall = opts.track ?? ((started) => started);
  const logPaths: string[] = [];
  // The scratch shape `<log-dir>/wt-<uuid>/wt` is built by joining
  // plain names and never carries a `.` or `..` component, so a recorded
  // path that does (only a marker file can supply one) is not this
  // module's own and is refused before anything looks it up.
  const dotComponent = worktreePath
    .split(path.sep)
    .find((component) => component === "." || component === "..");
  if (dotComponent !== undefined) {
    return {
      ok: false,
      verified: false,
      refused: true,
      detail:
        `refusing to remove ${worktreePath}: it carries a "${dotComponent}" ` +
        `component, which the probe's own scratch shape ` +
        `(<log-dir>/wt-<uuid>/wt) never has`,
      logPaths,
    };
  }
  // A recorded worktree path that is itself a SYMLINK is never a
  // worktree this module created: `beginWorktree` has git create a
  // DIRECTORY there and nothing in it ever replaces that with a link.
  // It is unlinked here, before the gate below, because that gate
  // judges the path through realpath -- which for a link means judging
  // the tree it points AT, so a link pointing at the operator's own
  // repository is refused (rightly: nothing may `rmSync` that) and then
  // left behind together with its marker, forever. Unlinking a symlink
  // can never reach what it points at, so this is the one removal that
  // needs no gate of its own beyond the two the gate would apply
  // anyway, judged on the LINK's own location rather than its target:
  // the probe's own scratch shape, under this run's own log dir.
  let ownStat: fs.Stats | undefined;
  try {
    ownStat = fs.lstatSync(worktreePath);
  } catch {
    ownStat = undefined;
  }
  if (ownStat?.isSymbolicLink() === true && opts.scratchRoot !== undefined) {
    const own = absoluteSpelling(worktreePath);
    let location: string | undefined;
    let inScratchRoot = false;
    try {
      location = `${resolveDeepestExisting(path.dirname(own))}${path.sep}${path.basename(own)}`;
      inScratchRoot = isPathContained(
        resolveDeepestExisting(path.resolve(opts.scratchRoot)),
        location,
      );
    } catch (err) {
      // A location that cannot be placed is not shown to be the probe's
      // own scratch link: it is left alone here, and the gate below
      // refuses the path for the same reason.
      if (!(err instanceof UnresolvablePathError)) throw err;
    }
    if (
      location !== undefined &&
      isScratchWorktreePath(location) &&
      inScratchRoot
    ) {
      try {
        fs.unlinkSync(location);
      } catch {
        // Best-effort: whatever is still there fails the gate or the
        // assertion below, and is reported the same as any other
        // leftover.
      }
    }
  }
  // Every judgement below decides what `rmSync` may delete, so a path
  // this process cannot place physically (a component that is a symlink
  // whose own mode is 000, say, which the kernel still follows) is
  // refused instead of being read as the spelling it has in the log dir:
  // the lenient fallback would call `<outside>/wt` reached through such
  // a link `<log-dir>/wt-<uuid>/wt` and delete it.
  let target: string;
  let rootReal: string;
  let scratchRootReal: string | undefined;
  try {
    target = resolveDeepestExisting(absoluteSpelling(worktreePath));
    rootReal = resolveDeepestExisting(path.resolve(root));
    scratchRootReal =
      opts.scratchRoot !== undefined
        ? resolveDeepestExisting(path.resolve(opts.scratchRoot))
        : undefined;
  } catch (err) {
    if (!(err instanceof UnresolvablePathError)) throw err;
    return {
      ok: false,
      verified: false,
      refused: true,
      detail:
        `refusing to remove ${worktreePath}: it cannot be placed ` +
        `physically (${err.path}, ${err.reason}), so ` +
        `whether it lies in the probe's scratch area is not established`,
      logPaths,
    };
  }

  const before = await listRegisteredWorktrees(root, logDir, { track });
  logPaths.push(...before.logPaths);
  const registeredBefore = before.ok && before.paths.includes(target);
  // `paths[0]` is the main worktree only for `nul`/`newline`, which list
  // it first; `gitdir-files` never carries an entry for the main
  // worktree at all (see `RegisteredWorktrees.form`), so its first
  // entry is just some linked worktree, never one to compare `target`
  // against as "the main worktree". `rootReal` below is what actually
  // gates the repository root either way.
  const mainWorktree =
    before.ok && before.form !== "gitdir-files" ? before.paths[0] : undefined;
  const contained =
    scratchRootReal !== undefined && isPathContained(scratchRootReal, target);
  const foreignOwner = liveForeignOwner(target);
  let refusal: string | undefined;
  if (!isScratchWorktreePath(target)) {
    refusal =
      "it is not of the probe's own scratch shape (<log-dir>/wt-<uuid>/wt)";
  } else if (target === rootReal || target === mainWorktree) {
    refusal = "it is the repository itself";
  } else if (foreignOwner !== undefined) {
    refusal = `a live probe (pid ${foreignOwner}) owns it`;
  } else if (!registeredBefore && !contained) {
    const registration = before.ok
      ? "git does not report it as a worktree of this repository"
      : `git worktree list could not run (${before.detail ?? "unknown"}), so its registration could not be checked`;
    refusal =
      opts.scratchRoot === undefined
        ? registration
        : `${registration}, and it is not under this run's log dir ${opts.scratchRoot}`;
  }
  if (refusal !== undefined) {
    return {
      ok: false,
      verified: false,
      refused: true,
      detail: `refusing to remove ${worktreePath}: ${refusal}`,
      logPaths,
    };
  }

  // Reached only for a path the gate above admitted. Both removals act
  // on `target`, the location the gate judged, never on the recorded
  // spelling: a symlinked component of that spelling could be
  // re-pointed between the judgement and the removal (the listing above
  // runs git in between), and the delete would then follow it. That
  // holds for a path that fully resolves, whose `target` carries no
  // link. Known open: a `wt-<uuid>` that is a dangling link at the
  // judgement is judged where it sits, and a target that appears for it
  // before the removal is followed.
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // Best-effort: whatever is still there fails the assertion below.
  }
  const removeResult = await trackGit(
    track,
    gitArgv(
      ["worktree", "remove", "--force", "--force", "--", target],
      logDir,
      `worktree-remove-${randomUUID()}.log`,
      root,
    ),
  );
  logPaths.push(removeResult.logPath);
  const pruneResult = await trackGit(
    track,
    gitArgv(
      ["worktree", "prune"],
      logDir,
      `worktree-prune-${randomUUID()}.log`,
      root,
    ),
  );
  logPaths.push(pruneResult.logPath);

  let afterGit = await listRegisteredWorktreesViaGit(root, logDir, track);
  logPaths.push(...afterGit.logPaths);
  if (!afterGit.ok) {
    const admin = await worktreeAdminDir(root, logDir, track);
    logPaths.push(admin.logPath);
    if (
      admin.dir !== undefined &&
      removeHalfWrittenAdminEntry(admin.dir, target)
    ) {
      const pruneAgain = await trackGit(
        track,
        gitArgv(
          ["worktree", "prune"],
          logDir,
          `worktree-prune-${randomUUID()}.log`,
          root,
        ),
      );
      logPaths.push(pruneAgain.logPath);
      afterGit = await listRegisteredWorktreesViaGit(root, logDir, track);
      logPaths.push(...afterGit.logPaths);
    }
  }
  // The half-written-entry repair above always gets its chance against
  // the real `git worktree list` failure first, whether or not the
  // gitdir-files fallback below could also verify the outcome: the
  // repair fixes git's own admin state for every future listing on
  // this repository, which the fallback (a read, never a write) cannot
  // do. Only a listing still broken after that falls further back to
  // the third source.
  let after: RegisteredWorktrees = afterGit;
  if (!afterGit.ok) {
    const viaGitdir = await listRegisteredWorktreesViaGitdirFiles(
      root,
      logDir,
      track,
    );
    if (viaGitdir !== undefined) {
      logPaths.push(...viaGitdir.logPaths);
      after = viaGitdir;
    }
  }
  const stillOnDisk = fs.existsSync(target);
  if (after.ok) {
    const stillRegistered = after.paths.includes(target);
    const ok = !stillRegistered && !stillOnDisk;
    // A `gitdir-files` listing keeps a gone target apart from `paths`
    // (see `RegisteredWorktrees.goneTargets`), so `stillRegistered` is
    // false for it and `ok` above reads as a clean removal; but the
    // ADMIN ENTRY itself can survive because the first, unconditional
    // prune did not reach git. Retry exactly once only when this target's
    // own entry is not locked: `prune` is repository-wide, so the retry
    // may also clear another concurrent probe's stale admin entry. A
    // locked entry retains the existing warning and creates no process.
    let staleAdminEntry =
      ok &&
      after.form === "gitdir-files" &&
      (after.goneTargets?.includes(target) ?? false);
    const staleEntryDir = after.goneTargetEntryDirs?.get(target);
    if (
      staleAdminEntry &&
      staleEntryDir !== undefined &&
      !fs.existsSync(path.join(staleEntryDir, "locked"))
    ) {
      const retryPrune = await trackGit(
        track,
        gitArgv(
          ["worktree", "prune"],
          logDir,
          `worktree-prune-retry-${randomUUID()}.log`,
          root,
        ),
      );
      logPaths.push(retryPrune.logPath);
      staleAdminEntry = fs.existsSync(staleEntryDir);
    }
    const detail = ok
      ? staleAdminEntry
        ? `its admin entry under this repository's worktrees directory ` +
          `still exists (git worktree prune could not clear it); a future ` +
          `git worktree prune on this repository clears it`
        : undefined
      : stillRegistered
        ? `git still reports it as a worktree after the removal; see ${removeResult.logPath}`
        : "something is still on disk at the path after the removal";
    return {
      ok,
      verified: true,
      refused: false,
      ...(detail !== undefined ? { detail } : {}),
      logPaths,
    };
  }
  // The registry is unknown, not "still registered": the outcome rests
  // on the disk alone, the one check left, and is reported as
  // unverified either way so the caller never presents it as asserted.
  // `remove`'s exit status is not consulted: it is non-zero for a path
  // git never registered (an add killed before it registered anything,
  // or a marker naming such a path), and demanding 0 here would report
  // that leftover as not removed after its directory is gone, with no
  // command left that could remove it any further.
  const listingFailed = `git worktree list could not run after the removal (${after.detail ?? "unknown"}; see ${after.logPath})`;
  const ok = !stillOnDisk;
  const detail = ok
    ? `${listingFailed}, so the removal is unverified: the directory is gone; the registration could not be checked`
    : `${listingFailed}, and something is still on disk at the path`;
  return {
    ok,
    verified: false,
    refused: false,
    detail,
    logPaths,
  };
}
