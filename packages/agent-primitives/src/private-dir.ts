import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Mode of every directory this tool creates for logs, backups and
 * scratch: readable and traversable by the invoking user only. */
export const PRIVATE_DIR_MODE = 0o700;

/** Mode of every file this tool creates in those directories. It applies
 * when a file is created; an existing file that is appended to keeps the
 * mode it already has. */
export const PRIVATE_FILE_MODE = 0o600;

/** Test seams: a fake `lstatSync` (a level owned by another uid cannot be
 * produced for real without root), a fake temp directory, and a
 * replacement for the single-level `mkdir` (a test plants or swaps a
 * level between two steps of the creation). */
export interface PrivateDirDeps {
  stat?: (path: string) => fs.Stats;
  tmpdir?: () => string;
  /** The uid that names the per-user level of the default location; the
   * ownership checks always compare against the real `process.getuid`. */
  uid?: () => number;
  mkdir?: (path: string, mode: number) => void;
}

/** Thrown when an existing directory on the default log location is not
 * one this process can trust. The message names `-l` as the way out. */
export class PrivateDirError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrivateDirError";
  }
}

/** True when something (a file, a directory, or a link even if dangling)
 * is at `p`. `fs.existsSync` follows links and is false for a dangling
 * one, which `mkdir` would still refuse with `EEXIST`. */
function lexists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** True when `dir` is `root` or lies below it. */
export function isUnder(dir: string, root: string): boolean {
  return dir === root || dir.startsWith(root + path.sep);
}

/** What one walk from `dir` upward found. */
export interface LevelPlan {
  /** Levels that existed when the walk looked, innermost first. Only
   * filled when a `boundary` is given: every level from `dir` up to and
   * including `boundary`. */
  existing: string[];
  /** Levels that did not exist when the walk looked, in creation order
   * (outermost first). A level that appears after the walk is therefore
   * still one this call tries to create, and `mkdir` reports it as
   * `EEXIST`. */
  missing: string[];
}

/**
 * Looks at every level of `dir` exactly once, from `dir` upward, and sorts
 * each into `existing` or `missing`: a level is never judged in two
 * separate looks, so none can fall between two lists. With a `boundary`
 * the walk goes up to and including it; without one it stops at the first
 * level that exists (that level and everything above it is not ours to
 * check) and `existing` stays empty.
 */
export function planLevels(dir: string, boundary?: string): LevelPlan {
  const existing: string[] = [];
  const missing: string[] = [];
  let cur = dir;
  for (;;) {
    if (lexists(cur)) {
      if (boundary === undefined) break;
      existing.push(cur);
    } else {
      missing.push(cur);
    }
    const parent = path.dirname(cur);
    if (parent === cur) break; // filesystem root
    if (boundary !== undefined && !isUnder(parent, boundary)) break;
    cur = parent;
  }
  missing.reverse();
  return { existing, missing };
}

/** Every directory `mkdirSync(dir, { recursive: true })` would have to
 * create on top of what already exists, from the outermost missing level
 * down to `dir` itself, in creation order. Returns just `[dir]` when
 * `dir` (or, for a nested path, its lowest missing ancestor) already
 * exists, so the leaf is still always checked. */
export function levelsToCreate(dir: string): string[] {
  const { missing } = planLevels(dir);
  return missing.length > 0 ? missing : [dir];
}

/** Why `level` is not a directory this process can trust (a directory
 * that is not a symbolic link, owned by the current uid, without group
 * or other write), or `undefined` when it is one. The default `stat` is
 * `lstatSync`: a link is never followed, so a level that someone else
 * replaced by a link to a directory of ours is refused too. */
export function untrustedLevelDetail(
  level: string,
  stat: (path: string) => fs.Stats = fs.lstatSync,
): string | undefined {
  let levelStat: fs.Stats;
  try {
    levelStat = stat(level);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `could not stat ${level}: ${message}`;
  }
  if (levelStat.isSymbolicLink?.() === true) {
    return `${level} is a symbolic link`;
  }
  if (!levelStat.isDirectory()) {
    return `${level} exists and is not a directory`;
  }
  if (
    typeof process.getuid === "function" &&
    levelStat.uid !== process.getuid()
  ) {
    return `${level} is not owned by the current user`;
  }
  if ((levelStat.mode & 0o022) !== 0) {
    return `${level} is group- or world-writable (mode ${(levelStat.mode & 0o777).toString(8)})`;
  }
  return undefined;
}

/** The first of `levels` that is not a directory this process can trust,
 * as its `untrustedLevelDetail`, or `undefined` when all are. */
export function firstUntrustedLevel(
  levels: Iterable<string>,
  stat: (path: string) => fs.Stats = fs.lstatSync,
): string | undefined {
  for (const level of levels) {
    const detail = untrustedLevelDetail(level, stat);
    if (detail !== undefined) return detail;
  }
  return undefined;
}

/**
 * Creates `levels` (outermost first) one directory at a time, each with
 * mode `0700` and without `recursive`, and checks each level right after
 * its creation and before the next one is created inside it. A level
 * that appears between the caller's look and this create (`EEXIST`) was
 * made by someone else, so it goes through the same checks as a level
 * that existed all along. Returns the detail of the first level that is
 * not trusted, or `undefined`; any other `mkdir` error is thrown.
 *
 * The caller still validates every level once more when the whole path
 * is built (`firstUntrustedLevel`): a level can be swapped after its own
 * check.
 */
export function createLevelsChecked(
  levels: readonly string[],
  deps: Pick<PrivateDirDeps, "stat" | "mkdir"> = {},
): string | undefined {
  const mkdir =
    deps.mkdir ??
    ((p: string, m: number): void => {
      fs.mkdirSync(p, { mode: m });
    });
  for (const level of levels) {
    try {
      mkdir(level, PRIVATE_DIR_MODE);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const detail = untrustedLevelDetail(level, deps.stat);
    if (detail !== undefined) return detail;
  }
  return undefined;
}

/** The base name of the per-user level under the temp directory. */
const LOG_PARENT_NAME = "agent-primitives";

/** The current uid, or `0` on a platform without `process.getuid` (only
 * Windows; this package's tests and target platforms are POSIX). */
export function currentUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

/** `<os tmpdir>/agent-primitives-<uid>`: the per-user parent of every
 * default log directory (`<parent>/<run id>`) and of the default lock
 * directory (`<parent>/locks`). The uid keeps one user's level from
 * locking every other user out of a shared temp directory. */
export function defaultLogParent(deps: PrivateDirDeps = {}): string {
  return path.join(
    (deps.tmpdir ?? os.tmpdir)(),
    `${LOG_PARENT_NAME}-${String((deps.uid ?? currentUid)())}`,
  );
}

/** `<os tmpdir>/agent-primitives`: where earlier releases kept every
 * user's logs in one shared level. Nothing is written there any more;
 * `doctor` names it when it is still present. */
export function legacyLogParent(deps: PrivateDirDeps = {}): string {
  return path.join((deps.tmpdir ?? os.tmpdir)(), LOG_PARENT_NAME);
}

/**
 * Creates `dir` and every missing level above it with mode `0700`, and
 * returns `dir`.
 *
 * On the default location (`dir` is `<tmpdir>/agent-primitives-<uid>` or
 * below it) the parent sits under a tmpdir that other users can write to,
 * so every level from `<tmpdir>/agent-primitives-<uid>` down to `dir`, existing or
 * freshly created, must be a directory owned by the current uid without
 * group or other write; anything else throws a `PrivateDirError` that
 * names `-l`. An existing directory is never chmod-ed.
 *
 * A directory outside that location was named by the caller (`-l`,
 * `AGENT_PRIMITIVES_LOG_DIR`): when it already exists it is used as given,
 * with no check and no chmod. Only the levels created here are checked
 * (they are this process's own) and carry mode `0700`.
 */
export function ensurePrivateDir(
  dir: string,
  deps: PrivateDirDeps = {},
): string {
  const stat = deps.stat ?? fs.lstatSync;
  const abs = path.resolve(dir);
  const parent = defaultLogParent(deps);
  const isDefault = isUnder(abs, parent);
  const refuse = (detail: string): never => {
    throw new PrivateDirError(
      `refusing to write logs under ${abs}: ${detail}; pass -l <dir> (or set AGENT_PRIMITIVES_LOG_DIR) to use a directory of your own`,
    );
  };
  const checkAll = (levels: Iterable<string>): void => {
    const detail = firstUntrustedLevel(levels, stat);
    if (detail !== undefined) refuse(detail);
  };
  // One walk sorts every level into "existing" or "missing". On the
  // default location what exists is checked BEFORE anything is created
  // inside it: nothing may be made under a directory that another user can
  // write to. A level that shows up after the walk was missing for it, so
  // it is created (or found as `EEXIST`) and checked below.
  const plan = planLevels(abs, isDefault ? parent : undefined);
  if (isDefault) checkAll(plan.existing);
  if (plan.missing.length === 0) {
    // `abs` exists. A path that is not a directory still throws here, as
    // it always did; a directory is a no-op.
    fs.mkdirSync(abs, { recursive: true, mode: PRIVATE_DIR_MODE });
  }
  const untrusted = createLevelsChecked(plan.missing, {
    stat,
    mkdir: deps.mkdir,
  });
  if (untrusted !== undefined) refuse(untrusted);
  // No level is trusted between its check and the return: every level
  // of the path is looked at once more now that the whole path exists. The
  // single walk above put each level from `abs` up to the default parent
  // into one of the two lists, so none is missed; elsewhere only the levels
  // this call created are ours to check.
  checkAll(isDefault ? [...plan.existing, ...plan.missing] : plan.missing);
  return abs;
}
