import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import {
  createLevelsChecked,
  firstUntrustedLevel,
  isUnder,
  planLevels,
  PRIVATE_FILE_MODE,
} from "./private-dir.js";

/** The current uid, or `0` on a platform without `process.getuid` (only
 * Windows; this package's tests and target platforms are POSIX). */
function currentUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

/** `<tmpdir>/agent-primitives-<uid>`: the per-user level of the default
 * lock location, the one level that sits directly under the shared temp
 * directory. */
function defaultLockParent(): string {
  return path.join(os.tmpdir(), `agent-primitives-${currentUid()}`);
}

function defaultLockDir(): string {
  return path.join(defaultLockParent(), "locks");
}

/**
 * Stable, out-of-repo directory for probe locks and in-flight markers.
 * Never inside the working tree: a probe must be able to find its own
 * lock/marker regardless of what isolation mode mutated the tree, and a
 * lock file must never show up as an untracked file in `git status`.
 * Uid-scoped by default (`agent-primitives-<uid>/locks` under the OS
 * temp dir) so a shared, world-writable `/tmp` cannot let another user
 * plant a lock or marker file that this process would then trust.
 */
export function lockDir(): string {
  return process.env.AGENT_PRIMITIVES_LOCK_DIR ?? defaultLockDir();
}

interface LockDirState {
  ok: boolean;
  detail?: string;
}

/** Test seams: a fake `lstatSync` to exercise a branch (a created
 * ancestor level owned by a different uid) that cannot be reproduced for
 * real without root, and a replacement for the single-level `mkdir`
 * (a test plants or swaps a level between two steps). They default to
 * the genuine `fs.lstatSync` and `fs.mkdirSync`. */
export interface LockDirDeps {
  stat?: (path: string) => fs.Stats;
  mkdir?: (path: string, mode: number) => void;
}

/**
 * Creates `dir` (mode `0700`) if missing, one level at a time, and
 * confirms every level it had to create (plus the leaf itself) is a
 * directory this process owns that is not a symbolic link, with no
 * group/other write bit set. Each level is checked right after it is
 * created and before the next one is made inside it (a level that
 * someone else made in between is checked like one that existed), and
 * every level is checked once more when the whole path exists.
 *
 * On the default location (`dir` is `<tmpdir>/agent-primitives-<uid>` or
 * below it) the per-user level sits directly under a shared,
 * world-writable `/tmp`, so a level that already exists there is checked
 * too, before anything is created inside it: one owned by another uid (or
 * left group/other-writable) is exactly as untrustworthy as the leaf
 * itself would be, its lock and marker files would be read as if they were
 * this process's own, and its owner could rename the lock directory away.
 * An `AGENT_PRIMITIVES_LOCK_DIR` below that level gets the same checks; one
 * elsewhere was named by the caller, and its existing ancestors are used as
 * given (only the levels created here and the leaf are checked), as with
 * `-l` for the log directory.
 */
function ensureLockDir(dir: string, deps: LockDirDeps = {}): LockDirState {
  const abs = path.resolve(dir);
  const boundary = defaultLockParent();
  const guarded = isUnder(abs, boundary);
  const plan = planLevels(abs, guarded ? boundary : undefined);
  if (guarded) {
    const detail = firstUntrustedLevel(plan.existing, deps.stat);
    if (detail !== undefined) return { ok: false, detail };
  }
  // The leaf is always checked, also when it already existed.
  const levels = plan.missing.length > 0 ? plan.missing : [abs];
  try {
    const detail = createLevelsChecked(levels, deps);
    if (detail !== undefined) return { ok: false, detail };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, detail: `could not create ${abs}: ${message}` };
  }
  // Every level is looked at once more now that the whole path exists. On
  // the default location the single walk above put each level from `abs`
  // up to the per-user level into one of the two lists, so none is missed.
  const detail = firstUntrustedLevel(
    guarded ? [...plan.existing, ...plan.missing] : levels,
    deps.stat,
  );
  if (detail !== undefined) return { ok: false, detail };
  try {
    fs.accessSync(abs, fs.constants.W_OK);
  } catch {
    return { ok: false, detail: `${abs} is not writable` };
  }
  return { ok: true };
}

/** Lock and marker files are named by the sha256 of a key string, so two
 * callers sharing the same key always collide on the same file name and
 * two callers with different keys never do. A marker is always keyed by
 * the target file path (it records that one file's backup and hashes).
 * A lock is keyed by the repository root when the probe is inside a git
 * work tree (`inplace` and `worktree` probes on the same repository
 * share the one tree, or, once linked, the same node_modules caches, so
 * they are never independent even when their target files differ), and
 * by the target file path itself otherwise -- nothing here assumes the
 * key names a file. */
export function lockKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function lockFilePath(absLockIdentity: string): string {
  return path.join(lockDir(), `${lockKey(absLockIdentity)}.lock`);
}

function markerFilePath(absTargetPath: string): string {
  return path.join(lockDir(), `${lockKey(absTargetPath)}.marker.json`);
}

/** Public form of `markerFilePath`, for a caller that needs to name the
 * marker file itself (e.g. the manual-delete escape when its backup is
 * gone and automatic recovery is not possible). */
export function markerFilePathFor(absTargetPath: string): string {
  return markerFilePath(absTargetPath);
}

/**
 * True when `pid` names a live process this user can at least signal.
 * `ESRCH` (no such process) is the only case treated as dead; `EPERM`
 * (a process that exists but is owned by someone else) is treated as
 * alive, since we have no way to tell it apart from "still running" and
 * reclaiming a lock we cannot prove is dead would be unsafe.
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

interface LockFileData {
  pid: number;
  timestamp: string;
}

function readLockFile(lockPath: string): LockFileData | undefined {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockFileData>;
    if (typeof parsed.pid !== "number") return undefined;
    return { pid: parsed.pid, timestamp: String(parsed.timestamp ?? "") };
  } catch {
    return undefined;
  }
}

export type AcquireLockResult =
  | { ok: true; lockPath: string; reclaimed: boolean; release: () => void }
  | { ok: false; reason: "probe_in_progress"; lockPath: string }
  | { ok: false; reason: "lock_unavailable"; lockPath: string; detail: string };

/**
 * Acquires the lock named by `absLockIdentity` via an `O_EXCL` create
 * (`fs.openSync(..., "wx")`): the create itself either succeeds (nobody
 * else holds the lock) or fails with `EEXIST` (somebody does), with no
 * window in between for a second process to also observe "no lock" and
 * also create one. A lock whose recorded pid is no longer alive is
 * reclaimed (removed, then retried) instead of blocking forever on a
 * crashed probe. When the lock directory itself cannot be trusted (wrong
 * owner, unwritable, or simply fails to create), this returns
 * `lock_unavailable` instead of letting a raw `EACCES`/`EPERM` escape as
 * an uncaught error.
 *
 * `absLockIdentity` is whatever the caller wants serialized, not
 * necessarily a file being written: `probe` passes the repository root,
 * because an `inplace` probe mutates, builds, and tests the one working
 * tree that every other probe in the same repository shares, so two such
 * probes are not independent even when their target files differ.
 */
export function acquireLock(
  absLockIdentity: string,
  deps: LockDirDeps = {},
): AcquireLockResult {
  const dir = lockDir();
  const lockPath = lockFilePath(absLockIdentity);
  const dirState = ensureLockDir(dir, deps);
  if (!dirState.ok) {
    return {
      ok: false,
      reason: "lock_unavailable",
      lockPath,
      detail: dirState.detail ?? `${dir} is unusable`,
    };
  }
  let reclaimed = false;

  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number;
    try {
      fd = fs.openSync(lockPath, "wx");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const existing = readLockFile(lockPath);
      if (existing && !isPidAlive(existing.pid)) {
        try {
          fs.rmSync(lockPath, { force: true });
        } catch {
          // Another process may have reclaimed it first; the retry
          // below will surface whatever state wins the race.
        }
        reclaimed = true;
        continue;
      }
      return { ok: false, reason: "probe_in_progress", lockPath };
    }
    const data: LockFileData = {
      pid: process.pid,
      timestamp: new Date().toISOString(),
    };
    fs.writeSync(fd, JSON.stringify(data));
    fs.closeSync(fd);
    let released = false;
    return {
      ok: true,
      lockPath,
      reclaimed,
      release: () => {
        if (released) return;
        released = true;
        try {
          fs.rmSync(lockPath, { force: true });
        } catch {
          // Best-effort: a missing lock file at release time is not a
          // failure worth surfacing.
        }
      },
    };
  }
  return { ok: false, reason: "probe_in_progress", lockPath };
}

export interface MarkerData {
  targetPath: string;
  backupPath: string;
  preHash: string;
  mutatedHash: string;
  pid: number;
  timestamp: string;
  /** Permission bits (`mode & 0o7777`) the target had when its backup was
   * taken. Written by `inplace` probes so a stale-marker recovery can
   * restore them: the backup copy is private (0600), and a copy would
   * otherwise leave the recovered file 0600. Absent on markers written
   * by an older version. */
  targetMode?: number;
  /** Set on the repository-keyed `worktree` marker only: the `--log-dir`
   * the worktree named by `targetPath` was created under. Recorded for
   * whoever inspects the marker; never used to admit a deletion, since
   * a marker that supplied both the path and the root to check it
   * against would certify itself. The leftover removal checks a path
   * git does not report against the CURRENT run's own `--log-dir`
   * instead (see `cleanupWorktree`). */
  scratchRoot?: string;
}

/**
 * Writes the marker for `absTargetPath` privately (mode `0600`, whatever
 * the umask) into the validated lock directory: the JSON goes to a fresh
 * temp file created with `O_EXCL | O_NOFOLLOW`, which then replaces the
 * marker by `rename`. A link planted at the marker path is replaced, not
 * followed, and a reader sees the old marker or the new one, never half
 * of one. Throws when the lock directory cannot be trusted.
 *
 * Node has no `openat`, so the directory is checked by path and the
 * temp file is then created by path: someone who can swap a level of the
 * lock directory in that gap is not stopped by this function (the same
 * window the lock file has).
 */
export function writeMarker(
  absTargetPath: string,
  data: MarkerData,
  deps: LockDirDeps = {},
): void {
  const dir = lockDir();
  const dirState = ensureLockDir(dir, deps);
  if (!dirState.ok) {
    throw new Error(
      `cannot write the probe marker: ${dirState.detail ?? `${dir} is unusable`}`,
    );
  }
  const markerPath = markerFilePath(absTargetPath);
  // Not a `.marker.json` name: `listMarkers` must never read a temp file.
  const tmpPath = `${markerPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = fs.openSync(
    tmpPath,
    fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      (fs.constants.O_NOFOLLOW ?? 0),
    PRIVATE_FILE_MODE,
  );
  try {
    try {
      fs.fchmodSync(fd, PRIVATE_FILE_MODE);
      fs.writeSync(fd, JSON.stringify(data));
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, markerPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort: the original error is the one worth reporting.
    }
    throw err;
  }
}

export function readMarkerFor(absTargetPath: string): MarkerData | undefined {
  try {
    const raw = fs.readFileSync(markerFilePath(absTargetPath), "utf8");
    return JSON.parse(raw) as MarkerData;
  } catch {
    return undefined;
  }
}

export function removeMarkerFor(absTargetPath: string): void {
  try {
    fs.rmSync(markerFilePath(absTargetPath), { force: true });
  } catch {
    // Best-effort.
  }
}

/** A marker as `listMarkers` returns it: the parsed data plus the
 * marker file's own path on disk, so a caller (e.g. `doctor`'s hint, or
 * the manual-delete escape) can name exactly the file to act on without
 * re-deriving it from `targetPath` (which may not be the same value the
 * marker was originally keyed by, e.g. across a symlink). */
export interface MarkerEntry extends MarkerData {
  markerPath: string;
}

/** Every marker currently on disk in `lockDir()` (or `dirOverride`),
 * skipping any file that fails to parse as a marker (never lets a
 * corrupt file crash a caller that just wants to list what is there). */
export function listMarkers(dirOverride?: string): MarkerEntry[] {
  const dir = dirOverride ?? lockDir();
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const markers: MarkerEntry[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".marker.json")) continue;
    try {
      const markerPath = path.join(dir, entry);
      const raw = fs.readFileSync(markerPath, "utf8");
      markers.push({ ...(JSON.parse(raw) as MarkerData), markerPath });
    } catch {
      // Skip a corrupt or half-written marker file.
    }
  }
  return markers;
}
