/**
 * The `.ai/run` pointer: a strict reader and a guarded writer.
 *
 * A pointer is the file `<worktree-root>/.ai/run`; its first non-empty line is
 * the absolute real path of a run directory. The reader accepts what every
 * consumer accepts (the strictest of them): an absolute path that is its own
 * real path (no symbolic link on the way, no `.` or `..` segment), naming a
 * directory that holds a regular `00-goal.md`.
 *
 * The writer follows the same guards as `agent-primitives worktree create`:
 * the pointer must be ignored by git (`git check-ignore --no-index`), `.ai` and
 * `.ai/run` must not be symbolic links, the real path of `.ai` must be the
 * worktree's own, and the content is written to a temporary file in `.ai`
 * (created with `O_EXCL | O_NOFOLLOW`, mode `0600`) that is then renamed over
 * `.ai/run`, so a failure never leaves the old pointer removed. Node has no
 * `openat`, so a swap of `.ai` between the real-path check and the create is
 * not stopped; the window is the time between two system calls. It never
 * edits an ignore or exclude file.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";

export const POINTER_REL = ".ai/run";
const GOAL_FILE = "00-goal.md";
const POINTER_READ_LIMIT = 65536;
const GIT_TIMEOUT_MS = 30_000;

/** A refusal or a failure of a run command; `exitCode` is what the CLI exits with. */
export class RunCommandError extends Error {
  constructor(
    message: string,
    readonly exitCode: 1 | 2 = 1,
  ) {
    super(message);
  }
}

/**
 * Ambient variables that choose which repository, work tree, index, object
 * store or ref store a git child uses. A git call pointed at a repository by
 * `-C` must not inherit them, or it acts on another repository.
 */
const GIT_SELECTION_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_REF_STORAGE_FORMAT",
  "GIT_REFERENCE_BACKEND",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
  "GIT_LITERAL_PATHSPECS",
];

export interface GitResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

/**
 * Runs `git -C <repo> <args>`. The child starts in the directory of the node
 * binary, not in the repository, so a `git` executable a repository ships is
 * never picked up from the current directory.
 */
export function runGit(repo: string, args: readonly string[]): GitResult {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const name of GIT_SELECTION_ENV) delete env[name];
  const result = spawnSync("git", ["-C", resolve(repo), ...args], {
    cwd: dirname(process.execPath),
    env,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error !== undefined ? { error: result.error.message } : {}),
  };
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** True when `path` is a directory that holds a regular `00-goal.md`. */
export function holdsRun(path: string): boolean {
  try {
    if (!statSync(path).isDirectory()) return false;
  } catch {
    return false;
  }
  return lstatOrUndefined(join(path, GOAL_FILE))?.isFile() === true;
}

// ASCII whitespace only: a leading U+FEFF (a byte order mark) stays part of
// the line, so a BOM-prefixed pointer is not an absolute path, as in the other
// readers of the pointer.
const ASCII_SPACE = /^[ \t\r\n\f\v]+|[ \t\r\n\f\v]+$/g;

/** The first non-empty line of a pointer's text, trimmed of ASCII whitespace. */
export function pointerTarget(text: string): string | undefined {
  return text
    .split("\n")
    .map((line) => line.replace(ASCII_SPACE, ""))
    .find((line) => line !== "");
}

export type PointerRead =
  | { status: "missing"; file: string }
  | { status: "invalid"; file: string; reason: string }
  | { status: "ok"; file: string; runDir: string };

/** Reads at most the first 64 KiB of a regular pointer file, never through a link. */
function readPointerText(
  file: string,
): { text: string } | { reason: string } | null {
  const st = lstatOrUndefined(file);
  if (st === undefined) return null;
  if (st.isSymbolicLink()) return { reason: "is a symbolic link" };
  if (!st.isFile()) return { reason: "is not a regular file" };
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    return { reason: `cannot be read: ${message(error)}` };
  }
  try {
    const buffer = Buffer.alloc(POINTER_READ_LIMIT);
    let length = 0;
    for (;;) {
      const n = readSync(fd, buffer, length, POINTER_READ_LIMIT - length, null);
      if (n === 0) break;
      length += n;
      if (length >= POINTER_READ_LIMIT) break;
    }
    return { text: buffer.subarray(0, length).toString("utf8") };
  } catch (error) {
    return { reason: `cannot be read: ${message(error)}` };
  } finally {
    closeSync(fd);
  }
}

/**
 * The first non-empty line of `<dir>/.ai/run` as written, without judging it
 * (null when there is no pointer). Never reads through a symbolic link.
 */
export function readPointerLine(
  dir: string,
): { file: string; target?: string; reason?: string } | null {
  const file = join(dir, POINTER_REL);
  const read = readPointerText(file);
  if (read === null) return null;
  if ("reason" in read) return { file, reason: read.reason };
  const target = pointerTarget(read.text);
  return target === undefined ? { file, reason: "is empty" } : { file, target };
}

/**
 * The strict reader of `<dir>/.ai/run`: the run directory it names, or why it
 * names none. Reads only.
 */
export function readRunPointer(dir: string): PointerRead {
  const file = join(dir, POINTER_REL);
  const read = readPointerText(file);
  if (read === null) return { status: "missing", file };
  if ("reason" in read) return { status: "invalid", file, reason: read.reason };
  const target = pointerTarget(read.text);
  if (target === undefined) {
    return { status: "invalid", file, reason: "is empty" };
  }
  if (!isAbsolute(target)) {
    return {
      status: "invalid",
      file,
      reason: "does not hold an absolute path",
    };
  }
  if (normalize(target) !== target || target.split("/").includes("..")) {
    return {
      status: "invalid",
      file,
      reason: "does not hold a normalized path",
    };
  }
  let isDir = false;
  try {
    isDir = statSync(target).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    return {
      status: "invalid",
      file,
      reason: "does not name an existing directory",
    };
  }
  let real: string;
  try {
    real = realpathSync(target);
  } catch (error) {
    return {
      status: "invalid",
      file,
      reason: `names a path whose real path cannot be read: ${message(error)}`,
    };
  }
  if (real !== target) {
    return {
      status: "invalid",
      file,
      reason: `does not hold the real path of the run directory (a symbolic link on the way; the real path is ${real})`,
    };
  }
  if (lstatOrUndefined(join(target, GOAL_FILE))?.isFile() !== true) {
    return {
      status: "invalid",
      file,
      reason: `names a directory without a regular ${GOAL_FILE}`,
    };
  }
  return { status: "ok", file, runDir: target };
}

/** What writing the pointer in one worktree will do. */
export interface PointerPlan {
  worktree: string;
  file: string;
  action: "write" | "replace" | "unchanged";
  /** The run the replaced pointer named, for the report. */
  previous?: string;
  /** The replaced pointer's bytes and mode, to put back when a later step fails. */
  previousBytes?: Buffer;
  previousMode?: number;
  /** True when `.ai` did not exist at planning, so a rollback removes it again. */
  createsAi: boolean;
}

/**
 * Checks, without writing, that `<worktree>/.ai/run` may be set to `runDir`
 * (an absolute real path). Throws a `RunCommandError` (exit 1) for every
 * refusal: the pointer is not ignored, `.ai` or `.ai/run` is a symbolic link
 * or of the wrong type, or an existing pointer names a live run and `force`
 * is false. An existing pointer that names a run that is gone (no directory,
 * or no `00-goal.md` in it) is replaced.
 */
export function planPointer(
  worktree: string,
  runDir: string,
  force: boolean,
): PointerPlan {
  const file = join(worktree, POINTER_REL);
  const aiDir = join(worktree, ".ai");
  const aiStat = lstatOrUndefined(aiDir);
  if (aiStat?.isSymbolicLink() === true) {
    throw new RunCommandError(
      `${aiDir} is a symbolic link; not writing the pointer through it`,
    );
  }
  if (aiStat !== undefined && !aiStat.isDirectory()) {
    throw new RunCommandError(`${aiDir} is not a directory`);
  }
  const createsAi = aiStat === undefined;
  // Writing needs a new entry in `.ai`, or `.ai` itself in the worktree;
  // checked only when something will be written.
  const checkWritable = () => {
    const parent = createsAi ? worktree : aiDir;
    try {
      accessSync(parent, constants.W_OK | constants.X_OK);
    } catch (error) {
      throw new RunCommandError(
        `${parent} is not writable, so ${file} cannot be written: ${message(error)}`,
      );
    }
  };
  const ignored = runGit(worktree, [
    "check-ignore",
    "--no-index",
    "-q",
    "--",
    POINTER_REL,
  ]);
  if (ignored.error !== undefined || ignored.status !== 0) {
    throw new RunCommandError(
      ignored.error === undefined && ignored.status === 1
        ? `${POINTER_REL} is not ignored in ${worktree}; add the line \`/${POINTER_REL}\` to its .gitignore or .git/info/exclude, then run this again (the ignore files are never edited for you)`
        : `git could not tell whether ${POINTER_REL} is ignored in ${worktree}: ${ignored.error ?? (ignored.stderr.trim() || `git exited with status ${String(ignored.status)}`)}`,
    );
  }
  const st = lstatOrUndefined(file);
  if (st === undefined) {
    checkWritable();
    return { worktree, file, action: "write", createsAi };
  }
  if (st.isSymbolicLink()) {
    throw new RunCommandError(
      `${file} is a symbolic link; not writing the pointer through it`,
    );
  }
  if (!st.isFile()) {
    throw new RunCommandError(`${file} exists and is not a regular file`);
  }
  const read = readPointerText(file);
  if (read === null || "reason" in read) {
    throw new RunCommandError(
      `${file} ${read === null ? "vanished" : read.reason}`,
    );
  }
  const previous = pointerTarget(read.text);
  if (previous === runDir) {
    return { worktree, file, action: "unchanged", previous, createsAi };
  }
  checkWritable();
  const live = previous !== undefined && holdsRun(resolve(worktree, previous));
  if (live && !force) {
    throw new RunCommandError(
      `${file} already names the live run ${previous}; close that run first (orchestrator-workflow run close) or pass --force to replace the pointer`,
    );
  }
  let previousBytes: Buffer;
  try {
    previousBytes = readWholeFile(file);
  } catch (error) {
    throw new RunCommandError(`${file} cannot be read: ${message(error)}`);
  }
  return {
    worktree,
    file,
    action: "replace",
    ...(previous !== undefined ? { previous } : {}),
    previousBytes,
    previousMode: st.mode & 0o7777,
    createsAi,
  };
}

/** The whole content of a regular file, never through a symbolic link. */
function readWholeFile(file: string): Buffer {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const chunks: Buffer[] = [];
    const buffer = Buffer.alloc(POINTER_READ_LIMIT);
    for (;;) {
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (n === 0) break;
      chunks.push(Buffer.from(buffer.subarray(0, n)));
    }
    return Buffer.concat(chunks);
  } finally {
    closeSync(fd);
  }
}

/** Re-checks `.ai` right before a write: a real directory inside the worktree. */
function recheckAi(worktree: string): string {
  const aiDir = join(worktree, ".ai");
  const aiStat = lstatSync(aiDir);
  if (aiStat.isSymbolicLink() || !aiStat.isDirectory()) {
    throw new RunCommandError(
      `${aiDir} ${aiStat.isSymbolicLink() ? "became a symbolic link" : "is not a directory"}; not writing the pointer through it`,
    );
  }
  const realAi = realpathSync(aiDir);
  if (realAi !== join(realpathSync(worktree), ".ai")) {
    throw new RunCommandError(
      `${aiDir} resolves outside ${worktree} (${realAi}); not writing the pointer through it`,
    );
  }
  return aiDir;
}

/**
 * Writes `content` to a new temporary file in `aiDir` (`O_EXCL | O_NOFOLLOW`,
 * the given mode) and renames it over `file`. On a failure the temporary file
 * is removed and `file` is as it was.
 */
function replaceAtomically(
  aiDir: string,
  file: string,
  content: string | Buffer,
  mode: number,
): void {
  const temp = join(
    aiDir,
    `.run.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  let fd: number;
  try {
    fd = openSync(
      temp,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
  } catch (error) {
    throw new RunCommandError(`cannot create ${file}: ${message(error)}`);
  }
  try {
    try {
      fchmodSync(fd, mode);
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Already renamed or never there.
    }
    throw new RunCommandError(`cannot write ${file}: ${message(error)}`);
  }
}

/**
 * Writes the pointer a `planPointer` call approved: `runDir` and a newline,
 * mode `0600`, through a temporary file renamed over `.ai/run` after the
 * checks of `.ai` and `.ai/run` are repeated. Throws a `RunCommandError`
 * (exit 1) when a check fails now; the old pointer is then untouched.
 */
export function writePointer(plan: PointerPlan, runDir: string): void {
  if (plan.action === "unchanged") return;
  const aiDir = join(plan.worktree, ".ai");
  try {
    mkdirSync(aiDir, { recursive: true });
  } catch (error) {
    throw new RunCommandError(`cannot create ${aiDir}: ${message(error)}`);
  }
  try {
    recheckAi(plan.worktree);
    const st = lstatOrUndefined(plan.file);
    if (st !== undefined && (plan.action === "write" || !st.isFile())) {
      throw new RunCommandError(
        `${plan.file} changed since it was checked; not replacing it`,
      );
    }
    replaceAtomically(aiDir, plan.file, `${runDir}\n`, 0o600);
  } catch (error) {
    // Remove the `.ai` this write created, when it is still empty.
    if (plan.createsAi) {
      try {
        rmdirSync(aiDir);
      } catch {
        // Not empty, or not ours to remove.
      }
    }
    throw error;
  }
}

/**
 * Undoes a `writePointer` of `plan` after a later step failed: puts the
 * replaced pointer back, or removes the written one and the `.ai` directory
 * the write created when it is empty. Best effort; never throws.
 */
export function restorePointer(plan: PointerPlan): void {
  if (plan.action === "unchanged") return;
  try {
    const aiDir = recheckAi(plan.worktree);
    if (plan.action === "replace" && plan.previousBytes !== undefined) {
      replaceAtomically(
        aiDir,
        plan.file,
        plan.previousBytes,
        plan.previousMode ?? 0o600,
      );
      return;
    }
    if (lstatOrUndefined(plan.file)?.isFile() === true) unlinkSync(plan.file);
    if (plan.createsAi) rmdirSync(aiDir);
  } catch {
    // Nothing more to undo safely.
  }
}

/**
 * Removes `<dir>/.ai/run` when its first non-empty line is one of `targets`.
 * Compares text only; never reads the run directory. Returns the removed
 * path, or a reason it was kept (null when there is no pointer).
 */
export function removePointerIfMatches(
  dir: string,
  targets: ReadonlySet<string>,
): { removed: string } | { kept: string; reason: string } | null {
  const file = join(dir, POINTER_REL);
  const read = readPointerText(file);
  if (read === null) return null;
  if ("reason" in read) return { kept: file, reason: read.reason };
  const target = pointerTarget(read.text);
  if (target === undefined || !targets.has(target)) {
    return { kept: file, reason: "names another run" };
  }
  try {
    unlinkSync(file);
  } catch (error) {
    return { kept: file, reason: `cannot be removed: ${message(error)}` };
  }
  return { removed: file };
}
