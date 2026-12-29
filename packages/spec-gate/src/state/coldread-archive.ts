/**
 * `spec-gate coldread archive`: moves the cold read of a draft spec out of
 * the way before the next round saves a new one.
 *
 * `review/coldread.md` becomes `review/history/coldread.r<n>.md`, and the
 * probe artefact `review/coldread.probe.md` becomes
 * `review/history/coldread.probe.r<n>.md`. `n` is the file's own `round` key;
 * a file that records none takes one more than the highest archive number of
 * its kind already in `review/history/` (1 when there is none). Without
 * `--probe` the probe artefact is archived only when `review/coldread.md`
 * does not exist and the probe artefact does; with `--probe` it is always the
 * probe artefact.
 *
 * Nothing in `review/history/` is read by the lint, the digest, `status` or
 * the probe-artefact checks: they look at `review/coldread.md` and
 * `review/coldread.probe.md` by name, and the history is a directory below
 * `review/`. An archived file is a record for the next delta read, not an
 * input of the gate.
 *
 * The archive file is created through `createFile`, which never replaces a
 * name that exists; only then is the source removed, and only while it still
 * holds the bytes that were archived. The run holds the spec directory's lock
 * (`../spec-dir-guard.ts`) from before the first read until after the removal.
 * Every refusal is a
 * returned message, and a refusal leaves both files as they were. A
 * `review/history` this run created stays behind, empty, if the write or
 * the removal of the source then fails.
 */
import fs from "node:fs";
import path from "node:path";
import { COLDREAD_FILE, parseColdRead, parseSpec } from "../formats/index.js";
import { readSpecFile, readSpecFileBytes } from "../lint/files.js";
import { SPEC_FILE } from "../lint/load.js";
import { COLDREAD_PROBE_FILE } from "../lint/probe.js";
import { isSpecLayout, specsRootInWorkTree } from "../lint/work-tree-root.js";
import {
  changedMessage,
  stillHolds,
  withSpecDirLock,
} from "../spec-dir-guard.js";
import { createFile } from "./write.js";

/** The directory below a spec directory that holds the archived reads. */
export const COLDREAD_HISTORY_DIR = "review/history";

/** The named reason an archive was refused; every one maps to exit 2. */
export type ColdReadArchiveRefusalCode =
  | "spec-dir-not-a-directory"
  | "spec-dir-not-spec-layout"
  | "specs-root-unusable"
  | "spec-unreadable"
  | "spec-not-draft"
  | "source-missing"
  | "source-unreadable"
  | "source-invalid"
  | "history-not-a-directory"
  | "history-unreadable"
  | "archive-exists"
  | "spec-dir-locked"
  | "write-failed";

export interface ColdReadArchiveRequest {
  /** `--probe`: archive the probe artefact instead of the cold read. */
  probe?: boolean;
}

export type ColdReadArchiveResult =
  | {
      ok: true;
      /** The path archived, below the spec directory, `/` separated. */
      from: string;
      /** The archive path, below the spec directory, `/` separated. */
      to: string;
      /** The round number in the archive's name. */
      round: number;
    }
  | { ok: false; code: ColdReadArchiveRefusalCode; message: string };

function refuse(
  code: ColdReadArchiveRefusalCode,
  message: string,
): ColdReadArchiveResult {
  return { ok: false, code, message: `coldread archive: ${message}` };
}

function errnoOf(err: unknown): string {
  return (err as NodeJS.ErrnoException).code ?? "unknown error";
}

/** Whether an entry (of any type, a link included) exists at `file`. */
function entryExists(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch (err) {
    return errnoOf(err) !== "ENOENT";
  }
}

/** One more than the highest `<prefix>.r<n>.md` of `names`; 1 when none. */
function nextRound(names: string[], prefix: string): number {
  const re = new RegExp(
    `^${prefix.replace(/\./g, "\\.")}\\.r([1-9][0-9]*)\\.md$`,
  );
  let highest = 0;
  for (const name of names) {
    const m = re.exec(name);
    if (m !== null) highest = Math.max(highest, Number(m[1]));
  }
  return highest + 1;
}

/**
 * Archives the cold read (or the probe artefact) of the draft spec in
 * `specDir`. Any refusal writes and removes nothing.
 */
export function archiveColdRead(
  specDir: string,
  request: ColdReadArchiveRequest = {},
): ColdReadArchiveResult {
  const dir = path.resolve(specDir);

  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(dir);
  } catch {
    return refuse("spec-dir-not-a-directory", `${specDir} is not a directory`);
  }
  if (dirStat.isSymbolicLink()) {
    return refuse(
      "spec-dir-not-a-directory",
      `${specDir} is a symlink, refusing to write into it`,
    );
  }
  if (!dirStat.isDirectory()) {
    return refuse("spec-dir-not-a-directory", `${specDir} is not a directory`);
  }
  const rooted = specsRootInWorkTree(dir);
  if (!rooted.ok) {
    return refuse("specs-root-unusable", rooted.message);
  }
  if (!isSpecLayout(dir, rooted.root, rooted.top)) {
    return refuse(
      "spec-dir-not-spec-layout",
      `${specDir} must be a spec directory ${rooted.root}/<name>`,
    );
  }

  return withSpecDirLock(
    dir,
    COLDREAD_HISTORY_DIR,
    (held, message) =>
      refuse(held ? "spec-dir-locked" : "write-failed", message),
    () => moveColdRead(dir, request),
  );
}

/** The read and the move of `coldread archive`, run while the lock is held. */
function moveColdRead(
  dir: string,
  request: ColdReadArchiveRequest,
): ColdReadArchiveResult {
  const specRead = readSpecFile(dir, SPEC_FILE);
  if (!specRead.ok) {
    return refuse("spec-unreadable", `${SPEC_FILE} cannot be read`);
  }
  const spec = parseSpec(specRead.text);
  if (!spec.ok) {
    return refuse("spec-unreadable", `${SPEC_FILE} does not parse`);
  }
  if (spec.value.frontmatter.status !== "draft") {
    return refuse(
      "spec-not-draft",
      `the status is ${spec.value.frontmatter.status}; coldread archive moves the reads of a draft spec only`,
    );
  }

  const probe =
    request.probe === true ||
    (!entryExists(path.join(dir, COLDREAD_FILE)) &&
      entryExists(path.join(dir, COLDREAD_PROBE_FILE)));
  const source = probe ? COLDREAD_PROBE_FILE : COLDREAD_FILE;
  const prefix = path.posix.basename(source, ".md");

  const read = readSpecFileBytes(dir, source);
  if (!read.ok) {
    return read.code === "input-missing"
      ? refuse("source-missing", `${source} does not exist; nothing to archive`)
      : refuse("source-unreadable", read.message);
  }
  const parsed = parseColdRead(read.text);
  if (!parsed.ok) {
    const first = parsed.errors[0]!;
    return refuse(
      "source-invalid",
      `${source} is not a valid cold read (${first.code} at ${first.path}); fix or remove it first`,
    );
  }

  const historyDir = path.join(dir, COLDREAD_HISTORY_DIR);
  let existing: string[] = [];
  let historyExists = true;
  try {
    const stat = fs.lstatSync(historyDir);
    if (!stat.isDirectory()) {
      return refuse(
        "history-not-a-directory",
        `${COLDREAD_HISTORY_DIR} must be a real directory, not a link or a file`,
      );
    }
    existing = fs.readdirSync(historyDir);
  } catch (err) {
    if (errnoOf(err) !== "ENOENT") {
      return refuse(
        "history-unreadable",
        `${COLDREAD_HISTORY_DIR} cannot be read: ${errnoOf(err)}`,
      );
    }
    historyExists = false;
  }

  const round = parsed.value.round ?? nextRound(existing, prefix);
  const name = `${prefix}.r${round}.md`;
  const target = `${COLDREAD_HISTORY_DIR}/${name}`;
  if (!historyExists) {
    try {
      fs.mkdirSync(historyDir);
    } catch (err) {
      return refuse(
        "write-failed",
        `cannot create ${COLDREAD_HISTORY_DIR}: ${errnoOf(err)}`,
      );
    }
  }
  // A byte order mark is not part of the decoded text; keep it so the
  // archive is the file as it was.
  const bom =
    read.bytes[0] === 0xef && read.bytes[1] === 0xbb && read.bytes[2] === 0xbf;
  const wrote = createFile(historyDir, name, (bom ? "\uFEFF" : "") + read.text);
  if (!wrote.ok) {
    return wrote.code === "EEXIST"
      ? refuse(
          "archive-exists",
          `${target} already exists; an archived read is never replaced`,
        )
      : refuse("write-failed", wrote.message);
  }
  if (!stillHolds(path.join(dir, source), read.bytes)) {
    fs.rmSync(path.join(historyDir, name), { force: true });
    return refuse(
      "write-failed",
      `${changedMessage(source)}; nothing was archived`,
    );
  }
  try {
    fs.unlinkSync(path.join(dir, source));
  } catch (err) {
    // Leave one copy only: the source stays, the archive goes.
    fs.rmSync(path.join(historyDir, name), { force: true });
    return refuse(
      "write-failed",
      `cannot remove ${source}: ${errnoOf(err)}; nothing was archived`,
    );
  }
  return { ok: true, from: source, to: target, round };
}
