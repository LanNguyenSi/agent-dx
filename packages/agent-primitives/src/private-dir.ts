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

/** Every directory `mkdirSync(dir, { recursive: true })` would have to
 * create on top of what already exists, from the outermost missing level
 * down to `dir` itself, in creation order. Returns just `[dir]` when
 * `dir` (or, for a nested path, its lowest missing ancestor) already
 * exists, so the leaf is still always checked. */
export function levelsToCreate(dir: string): string[] {
  const missing: string[] = [];
  let cur = dir;
  for (;;) {
    if (lexists(cur)) break;
    missing.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break; // filesystem root
    cur = parent;
  }
  missing.reverse();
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

/** `<os tmpdir>/agent-primitives`: the shared parent of every default log
 * directory (`<parent>/<run id>`). */
export function defaultLogParent(deps: PrivateDirDeps = {}): string {
  return path.join((deps.tmpdir ?? os.tmpdir)(), "agent-primitives");
}

function isUnder(dir: string, root: string): boolean {
  return dir === root || dir.startsWith(root + path.sep);
}

/**
 * Creates `dir` and every missing level above it with mode `0700`, and
 * returns `dir`.
 *
 * On the default location (`dir` is `<tmpdir>/agent-primitives` or below
 * it) the parent sits under a tmpdir that other users can write to, so
 * every level from `<tmpdir>/agent-primitives` down to `dir`, existing or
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
  // On the default location, what exists is checked BEFORE anything is
  // created inside it: nothing may be made under a directory that
  // another user can write to.
  const existing: string[] = [];
  if (isDefault) {
    for (let cur = abs; isUnder(cur, parent); cur = path.dirname(cur)) {
      if (lexists(cur)) existing.push(cur);
    }
    checkAll(existing);
  }
  const planned = levelsToCreate(abs).filter((level) => !lexists(level));
  if (planned.length === 0) {
    // `abs` exists. A path that is not a directory still throws here, as
    // it always did; a directory is a no-op.
    fs.mkdirSync(abs, { recursive: true, mode: PRIVATE_DIR_MODE });
  }
  const untrusted = createLevelsChecked(planned, { stat, mkdir: deps.mkdir });
  if (untrusted !== undefined) refuse(untrusted);
  // No level is trusted between its check and the return: every level of
  // the path is looked at once more now that the whole path exists.
  checkAll([...existing, ...planned]);
  return abs;
}
