/**
 * The two guards of a verb that changes a spec directory (`answer`, `bind`,
 * `lint-ack`, `triage`, `propose` and `coldread archive`).
 *
 * The lock (`withSpecDirLock`): each of them holds it from before its first
 * read of the directory until after its last write, so of two such runs on one
 * directory one works and the other is refused. It is the file
 * `.<name>.spec-gate-lock` beside the spec directory `<name>`, not inside it:
 * a file more in the directory makes it differ from the commit for
 * `approve-check` and `closure`. It is created exclusively (`wx`, so nothing
 * is followed or reused) and names the process, host and time of its holder. A
 * held lock is refused, never waited for; only a file without its record, or
 * gone again, is read again for a moment before the refusal is worded. No run
 * removes the lock of another process, however old (`release` names the one
 * window): a killed run leaves its lock until a person deletes it. It holds
 * back spec-gate on one machine only.
 *
 * The compare (`stillHolds`): an editor takes no lock, so right before a verb
 * replaces or removes a file it has read, it compares the file with the bytes
 * it read and leaves a changed one as it is. An edit saved between the compare
 * and the rename is not seen.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { findForbiddenCharacter } from "./formats/chars.js";
import {
  MAX_SPEC_FILE_BYTES,
  readHardenedFile,
  type HardenedRead,
} from "./hardened-file.js";

/** More than any record this module writes. */
const MAX_LOCK_BYTES = 4096;

/** How often and how long a lock without a record is read again: 250 ms. */
const RECORD_STEP_MS = 10;
const RECORD_READS = 25;

const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** The name of the lock file of the spec directory `dir`, in its parent. */
export function specDirLockName(dir: string): string {
  return `.${path.basename(path.resolve(dir))}.spec-gate-lock`;
}

/** Blocks for `ms`: the verbs are synchronous from end to end. */
function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Who holds the lock, as its file says. The file is input like any other: only
 * a record of the expected shape is echoed, never the file's own text.
 */
function holder(read: HardenedRead): string {
  const unnamed = "a process its lock file does not name";
  if (!read.ok) return unnamed;
  let record: unknown;
  try {
    record = JSON.parse(read.bytes.toString("utf8"));
  } catch {
    return unnamed;
  }
  const { pid, host, time } = (record ?? {}) as Record<string, unknown>;
  if (
    typeof pid !== "number" ||
    !Number.isSafeInteger(pid) ||
    typeof host !== "string" ||
    host.length > 255 ||
    findForbiddenCharacter(host, { allowTab: false }) !== null ||
    typeof time !== "string" ||
    !TIME_RE.test(time)
  ) {
    return unnamed;
  }
  return `process ${pid} on host ${host} since ${time}`;
}

/**
 * The refusal of a lock that exists. Its holder writes the record after it has
 * created the file, and removes the file when it ends, so an empty or missing
 * file is read again before anything is said about it. Only a file that stays
 * empty or unreadable, or names no process, is said to be deletable.
 */
function heldMessage(name: string, lock: string): string {
  const unwritten = (read: HardenedRead) =>
    read.ok ? read.bytes.length === 0 : read.reason === "missing";
  let read = readHardenedFile(lock, MAX_LOCK_BYTES);
  for (let i = 0; i < RECORD_READS && unwritten(read); i++) {
    sleep(RECORD_STEP_MS);
    read = readHardenedFile(lock, MAX_LOCK_BYTES);
  }
  if (!read.ok && read.reason === "missing") {
    return `the lock file ${name} beside the spec directory was just released; run the command again; nothing was written`;
  }
  return `the lock file ${name} beside the spec directory is held by ${holder(read)}; when no such process runs, delete the file; nothing was written`;
}

/**
 * Removes the lock this run created, and no other file that took its name. One
 * window is left: the look and the removal are two calls, so when a person
 * deletes this lock and another run creates its own between them, that lock is
 * removed.
 */
function release(lock: string, fd: number): void {
  try {
    // The descriptor stays open until here, so no new file has its inode.
    const own = fs.fstatSync(fd, { bigint: true });
    const now = fs.lstatSync(lock, { bigint: true });
    if (own.dev === now.dev && own.ino === now.ino) fs.unlinkSync(lock);
  } catch {
    // gone or not removable: a lock that stays is named by the next run
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Runs `run` while holding the lock of the spec directory `dir`, and releases
 * the lock on every way out, a throw included. When the lock cannot be taken,
 * `run` does not start and `refused` makes the caller's result: `held` says
 * whether another run holds it, else the lock file could not be created, which
 * is the refused write of `target`, the file the caller writes. No message
 * holds an absolute path.
 */
export function withSpecDirLock<T>(
  dir: string,
  target: string,
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  refused: (held: boolean, message: string) => T,
  run: () => T,
): T {
  const name = specDirLockName(dir);
  const lock = path.join(path.dirname(path.resolve(dir)), name);
  const cannot = (err: unknown): T => {
    const code = (err as NodeJS.ErrnoException).code ?? "unknown error";
    return refused(
      false,
      `cannot write ${target}: ${code} (the lock file ${name} cannot be created beside the spec directory); nothing was written`,
    );
  };
  let fd: number;
  try {
    fd = fs.openSync(lock, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") return cannot(err);
    return refused(true, heldMessage(name, lock));
  }
  try {
    try {
      const record = {
        pid: process.pid,
        host: os.hostname(),
        time: new Date().toISOString(),
      };
      fs.writeFileSync(fd, `${JSON.stringify(record)}\n`);
    } catch (err) {
      return cannot(err);
    }
    return run();
  } finally {
    release(lock, fd);
  }
}

/**
 * Whether `file` still holds the bytes `expected` that were read from it;
 * with `null`, whether there is still no entry at the name.
 */
export function stillHolds(file: string, expected: Buffer | null): boolean {
  if (expected === null) {
    try {
      fs.lstatSync(file);
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT";
    }
  }
  const read = readHardenedFile(file, MAX_SPEC_FILE_BYTES);
  return read.ok && read.bytes.equals(expected);
}

/** The refusal of a file that `stillHolds` says was changed. */
export function changedMessage(name: string): string {
  return `${name} changed since it was read and was left as it is; run the command again`;
}
