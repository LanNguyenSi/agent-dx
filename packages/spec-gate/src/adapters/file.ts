/**
 * The file adapter of intake.
 *
 * `spec-gate intake file <path> --id <spec-id>` creates
 * `<root>/<id>/source/` in the target repository from a local file, `<root>`
 * being the spec root (`specs`, or the `specs_root` of the settings at the
 * commit the intake fetches): the raw
 * request (`ticket.md`, unless `--no-raw`) and the record of where it came
 * from (`meta.json`, shape documented in `docs/formats.md`). This module
 * reads the local file and its attachments; everything that does not depend
 * on the adapter (the secret scan, the meta model, the remote head, the
 * drift diff, the writing) lives in `src/intake/`.
 *
 * Two rules govern the whole command:
 * - Ticket content is data. It is never interpreted, no link in it is
 *   followed, nothing it names is downloaded, and the bytes are written
 *   unedited. A secret scan of the bytes before anything is written refuses
 *   files that hold credentials; the scan names the pattern and the line and
 *   never prints the value.
 * - `base_commit` and `commands_ref` are set by code only: they are the head
 *   of the remote default branch after a fetch, or, with `--branch <name>`,
 *   the head of that branch. No option and no input file sets a commit:
 *   `--branch` only names which branch of the remote is fetched.
 *
 * With `--carry-from <old-id>` the command also copies the translation files
 * of the greenfield draft spec `<root>/<old-id>/` of the same repository into
 * `<root>/<id>/` (see `src/intake/carry.ts`). Nothing carried sets a ref:
 * `spec.md` gets the `base_commit` and `commands_ref` of the new
 * `meta.json`.
 *
 * Every failure path writes nothing: the file checks, the secret scan, the
 * existing-directory refusal, the attachment reads and the fetch all happen
 * before the first byte is written, and a write that fails half way is
 * removed again.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { reportJson } from "../gate-version.js";
import {
  DEFAULT_SPECS_ROOT,
  isSpecId,
  MAX_SPEC_ID_LENGTH,
  splitSourceLines,
} from "../formats/index.js";
import { readHardenedFile } from "../hardened-file.js";
import type { FileIdentity } from "../hardened-file.js";
import { withGitTimeoutMs } from "../git/timeout.js";
import { MAX_FILE_BYTES } from "../lint/files.js";
import { specsRootAt } from "../lint/git/config.js";
import { specsRootInWorkTree } from "../lint/work-tree-root.js";
import {
  assertScannableText,
  diffSourceLines,
  errnoCode,
  findSecret,
  gitToplevel,
  IntakeError,
  parseRecordedMeta,
  remoteBaseCommit,
  resolveGitTimeoutMs,
  serializeMeta,
  sha256Hex,
  writeSource,
  assertSameSource,
  CARRY_FILES,
  carriedFiles,
  readCarrySource,
  assertCarryId,
} from "../intake/index.js";
import { requireCheckedRepo } from "../intake/git.js";
import type {
  CarrySource,
  SourceAttachment,
  SourceLineRef,
  SourceMeta,
  WriteHooks,
} from "../intake/index.js";

/** Small fixed table; an extension outside it is `application/octet-stream`. */
export const TYPE_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".csv": "text/csv",
  ".html": "text/html",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
};

export const UNKNOWN_ATTACHMENT_TYPE = "application/octet-stream";

function attachmentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return TYPE_BY_EXTENSION[ext] ?? UNKNOWN_ATTACHMENT_TYPE;
}

/**
 * The bytes of the source: one hardened read, so a link at the name is never
 * followed, and the type, the size and the content come from one descriptor.
 * The `origin` of the file is taken while that descriptor is still open, so
 * that no other file can have its inode number at the comparison, and what
 * happens to the name afterwards does not change it. This function looks at
 * the name again only to word a refusal.
 */
function readSourceFile(
  sourcePath: string,
  repoDir: string,
): { bytes: Buffer; origin: string } {
  const shown = JSON.stringify(sourcePath);
  let origin = path.basename(sourcePath);
  const read = readHardenedFile(sourcePath, MAX_FILE_BYTES, (identity) => {
    origin = recordedOrigin(sourcePath, repoDir, identity);
  });
  if (read.ok) return { bytes: read.bytes, origin };
  if (read.reason === "too-large") {
    throw new IntakeError(
      "source-too-large",
      `${shown} is ${read.size} bytes, the limit is ${MAX_FILE_BYTES}`,
    );
  }
  let link: boolean;
  try {
    link = fs.lstatSync(sourcePath).isSymbolicLink();
  } catch {
    throw new IntakeError("source-missing", `${shown} does not exist`);
  }
  if (read.reason === "not-regular") {
    throw new IntakeError(
      "source-not-a-file",
      link
        ? `${shown} is a symlink; a regular file is required`
        : `${shown} is not a regular file`,
    );
  }
  // A file that appeared after the open found none reads as missing too.
  if (read.reason === "missing") {
    throw new IntakeError("source-missing", `${shown} does not exist`);
  }
  throw new IntakeError(
    "source-unreadable",
    `${shown} cannot be read (${errnoCode(read.error)})`,
  );
}

/** True when something (also a dangling symlink) is at `p`. */
function pathTaken(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** The largest attachment that is recorded. */
export const MAX_ATTACHMENT_BYTES = 256 * 1024 * 1024;

const ATTACHMENT_CHUNK_BYTES = 1024 * 1024;

/**
 * Hash and size of one attachment. A link is followed, because the operator
 * names the file. The file is opened once, with `O_NONBLOCK` so that a FIFO
 * cannot block the open, and has to be a regular file by its descriptor. It
 * is read in chunks through that descriptor, and the limit counts the bytes
 * that arrive, whatever size the file reports.
 */
function hashAttachment(filePath: string): { sha256: string; size: number } {
  const shown = JSON.stringify(filePath);
  let fd: number | undefined;
  try {
    fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0),
    );
    if (!fs.fstatSync(fd).isFile()) {
      throw new IntakeError(
        "attachment-missing",
        `attachment ${shown} is not a regular file`,
      );
    }
    const hash = createHash("sha256");
    const chunk = Buffer.alloc(ATTACHMENT_CHUNK_BYTES);
    let size = 0;
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      size += n;
      if (size > MAX_ATTACHMENT_BYTES) {
        throw new IntakeError(
          "attachment-too-large",
          `attachment ${shown} is over the limit of ${MAX_ATTACHMENT_BYTES} bytes (256 MiB)`,
        );
      }
      hash.update(chunk.subarray(0, n));
    }
    return { sha256: hash.digest("hex"), size };
  } catch (err) {
    if (err instanceof IntakeError) throw err;
    throw new IntakeError(
      "attachment-missing",
      `attachment ${shown} cannot be read (${errnoCode(err)})`,
    );
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** An attachment is never copied; only its name, hash, size and type are recorded. */
function collectAttachments(paths: readonly string[]): SourceAttachment[] {
  return paths.map((p) => ({
    name: path.basename(p),
    ...hashAttachment(p),
    type: attachmentType(p),
  }));
}

/**
 * The `origin` recorded in `meta.json`: the source file's path relative to
 * the target repository, with forward slashes, or its file name alone when
 * it is outside the repository. Nothing a user typed is published: the
 * recorded value is the same for an absolute argument and for a relative one
 * from any directory, and it holds no `..` segment and no absolute path.
 * Both sides are compared by their real paths: git reports the resolved
 * toplevel, a `--repo` path or the source's directories may run through a
 * link, and a plain comparison would call a file reached through a link an
 * outside one. A file below the repository path whose real directory is
 * outside counts as outside. A directory above the file may be a link, the
 * name itself may not (`readSourceFile` refuses that). A climb out of
 * the repository is the segment `..`, not two leading dots: a file named
 * `..notes.md` inside the repository keeps its name. Error messages still
 * show the path as given; they are not committed.
 *
 * The names are resolved again after the read and may lead elsewhere by then.
 * The resolved path is recorded only while it names the file that was read
 * (`source`, the identity of its descriptor, which the caller still holds
 * open) and the name given is still no link; otherwise the name given is recorded, its file name alone. The second
 * condition covers a link put at the name that leads back to the same file
 * under another name. No file is opened here. The path is resolved as it was
 * given to the open: a `..` after a linked directory climbs from the place the
 * link leads to, so it is not removed from the text first.
 */
function recordedOrigin(
  sourcePath: string,
  repoDir: string,
  source: FileIdentity,
): string {
  const name = path.basename(sourcePath);
  let realSource: string;
  let realRepo: string;
  try {
    realSource = fs.realpathSync.native(sourcePath);
    realRepo = fs.realpathSync.native(repoDir);
    if (fs.lstatSync(sourcePath).isSymbolicLink()) return name;
    const found = fs.lstatSync(realSource, { bigint: true });
    if (found.dev !== source.dev || found.ino !== source.ino) return name;
  } catch {
    return name;
  }
  const rel = path.relative(realRepo, realSource);
  const segments = rel.split(path.sep);
  if (rel === "" || path.isAbsolute(rel) || segments[0] === "..") {
    return name;
  }
  return segments.join("/");
}

async function resolveRepoDir(
  repo: string | undefined,
  timeoutMs: number,
): Promise<string> {
  if (repo === undefined) return gitToplevel(process.cwd(), timeoutMs);
  try {
    if (!fs.statSync(repo).isDirectory()) {
      throw new IntakeError("bad-repo", "not a directory");
    }
  } catch (err) {
    throw new IntakeError(
      "bad-repo",
      `--repo ${JSON.stringify(repo)} is not a directory${err instanceof IntakeError ? "" : ` (${errnoCode(err)})`}`,
    );
  }
  await requireCheckedRepo(repo, timeoutMs);
  return path.resolve(repo);
}

/**
 * Refuses a link at any directory between the repository and the recorded
 * `meta.json`: the directories of the spec root, the spec directory and
 * `source/`. The open of the file refuses a link at the file name only, so a
 * link above it would be followed to a `meta.json` somewhere else. Only the
 * levels below the repository are looked at, the repository path itself may
 * be behind a link. A directory that is missing, or is a file, is left to the
 * read, which reports it as `meta-missing`.
 */
function assertRecordedDirsNotLinks(repoDir: string, shownDir: string): void {
  let current = repoDir;
  const parts: string[] = [];
  for (const part of shownDir.split("/")) {
    current = path.join(current, part);
    parts.push(part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return;
    }
    if (stat.isSymbolicLink()) {
      throw new IntakeError(
        "meta-unusable",
        `${parts.join("/")} is a link; the recorded source must be below real directories, not links`,
      );
    }
  }
}

/**
 * The recorded `meta.json` of `--check`, read by the shared hardened
 * reader: a link at the name is refused at the open and a file over the
 * size limit is refused, so a checked-out `meta.json` that is itself a link
 * is never followed, and none is read without a bound. A file that is no file
 * to read at all stays `meta-missing`; one that is there but unusable as
 * recorded meta is `meta-unusable`.
 */
function readRecordedMetaFile(
  metaPath: string,
  shown: string,
): ReturnType<typeof parseRecordedMeta> {
  const read = readHardenedFile(metaPath, MAX_FILE_BYTES);
  if (!read.ok) {
    if (read.reason === "not-regular") {
      throw new IntakeError(
        "meta-unusable",
        `${shown} must be a regular file, not a link or a directory`,
      );
    }
    if (read.reason === "too-large") {
      throw new IntakeError(
        "meta-unusable",
        `${shown} is ${read.size} bytes, the limit is ${MAX_FILE_BYTES}`,
      );
    }
    throw new IntakeError(
      "meta-missing",
      `${shown} cannot be read; run intake file first`,
    );
  }
  return parseRecordedMeta(read.bytes.toString("utf8"), shown);
}

export interface FileIntakeOptions {
  sourcePath: string;
  id: string;
  repo?: string | undefined;
  remote: string;
  /**
   * The remote branch whose head sets `base_commit` and `commands_ref`
   * (`--branch`); undefined reads the remote's default branch, as before.
   */
  branch?: string | undefined;
  author?: string | undefined;
  attach: readonly string[];
  raw: boolean;
  check: boolean;
  /** The raw `--git-timeout` value, in seconds; undefined when not given. */
  gitTimeout?: string | undefined;
  /** Where `SPEC_GATE_GIT_TIMEOUT` is read from; defaults to the process environment. */
  env?: NodeJS.ProcessEnv | undefined;
  /**
   * The spec ID of a greenfield draft spec of the same repository whose
   * translation files are carried over to `id` (`--carry-from`).
   */
  carryFrom?: string | undefined;
  /** A test seam passed to the writer; never set by the CLI. */
  writeHooks?: WriteHooks | undefined;
}

/** What `prepare` hands on: the root it checked and what it read under it. */
interface Prepared {
  root: string;
  /** `<root>/<id>/source`, as shown in a message. */
  shown: string;
  carry: CarrySource | null;
}

export interface IntakeRun {
  /** Text written to stdout, empty when there is nothing to say. */
  stdout: string;
  exitCode: number;
}

/**
 * The limit of every git call of this run is resolved once, and the calls that
 * go through the lint's git reads (the spec root at the fetched commit) take
 * it from the scope set here, so no call of the run has another limit.
 */
export async function intakeFile(
  options: FileIntakeOptions,
): Promise<IntakeRun> {
  const timeoutMs = resolveGitTimeoutMs(
    options.gitTimeout,
    options.env ?? process.env,
  );
  return withGitTimeoutMs(timeoutMs, () => runIntakeFile(options, timeoutMs));
}

async function runIntakeFile(
  options: FileIntakeOptions,
  timeoutMs: number,
): Promise<IntakeRun> {
  if (!isSpecId(options.id)) {
    throw new IntakeError(
      "invalid-spec-id",
      `${JSON.stringify(options.id)} is not a spec ID: expected lower-case letters and digits in hyphen-separated groups, at most ${MAX_SPEC_ID_LENGTH} characters`,
    );
  }
  const carryFrom = options.carryFrom;
  if (carryFrom !== undefined) {
    if (options.check) {
      throw new IntakeError(
        "usage",
        "--carry-from cannot be combined with --check",
      );
    }
    if (carryFrom === options.id) {
      throw new IntakeError(
        "carry-same-id",
        "--carry-from names the spec ID being created; a carry-over needs a new spec ID",
      );
    }
  }
  const repoDir = await resolveRepoDir(options.repo, timeoutMs);
  const { bytes, origin } = readSourceFile(options.sourcePath, repoDir);
  assertScannableText(bytes, options.sourcePath);
  const text = bytes.toString("utf8");
  const secret = findSecret(text);
  if (secret) {
    throw new IntakeError(
      "secret-scan",
      `line ${secret.line} of ${JSON.stringify(options.sourcePath)} matches the ${secret.pattern} pattern; the value is not printed and nothing is written`,
    );
  }
  const split = splitSourceLines(text);
  if (!split.ok) {
    throw new IntakeError(
      split.errors[0]?.code ?? "invalid-source",
      split.errors[0]?.message ?? "the source cannot be split into lines",
    );
  }
  const lines: SourceLineRef[] = split.value.map((l) => ({
    id: l.id,
    kind: l.kind,
  }));
  if (options.check) {
    // `--check` neither writes nor fetches, so there is no commit to read the
    // settings at: the root comes from the working tree, for the place to
    // look only. It decides nothing about trust.
    const rooted = specsRootInWorkTree(repoDir);
    if (!rooted.ok)
      throw new IntakeError("specs-root-unusable", rooted.message);
    const shownDir = path.posix.join(rooted.root, options.id, "source");
    assertRecordedDirsNotLinks(repoDir, shownDir);
    const metaPath = path.join(repoDir, ...shownDir.split("/"), "meta.json");
    const recorded = readRecordedMetaFile(metaPath, `${shownDir}/meta.json`);
    if (sha256Hex(bytes) === recorded.sha256) {
      return { stdout: reportJson({ status: "ok" }), exitCode: 0 };
    }
    const drift = diffSourceLines(recorded.lines, lines);
    return { stdout: reportJson(drift), exitCode: 1 };
  }

  const sha256 = sha256Hex(bytes);
  const sections = [{ name: "body", author: options.author ?? null, sha256 }];
  // The refusals that do not depend on the spec root are made first, before
  // the remote is contacted: an attachment that cannot be used and an old
  // spec ID that is no spec ID.
  const attachments = collectAttachments(options.attach);
  if (carryFrom !== undefined) assertCarryId(carryFrom);
  // The refusals that depend on the spec root and need no remote, for the
  // spec root `root`: the existing directory and the carry-over.
  const prepare = (root: string): Prepared => {
    const rootParts = root.split("/");
    const shownSource = path.posix.join(root, options.id, "source");
    if (fs.existsSync(path.join(repoDir, ...rootParts, options.id, "source"))) {
      throw new IntakeError(
        "source-exists",
        `${shownSource} already exists; nothing was overwritten`,
      );
    }
    let carried: CarrySource | null = null;
    if (carryFrom !== undefined) {
      for (const name of CARRY_FILES) {
        if (pathTaken(path.join(repoDir, ...rootParts, options.id, name))) {
          throw new IntakeError(
            "source-exists",
            `${path.posix.join(root, options.id, name)} already exists; nothing was overwritten`,
          );
        }
      }
      carried = readCarrySource(repoDir, carryFrom, root);
      assertSameSource(carried, {
        bytes,
        sha256,
        raw: options.raw,
        sections,
        attachments,
        lines,
      });
    }
    return { root, shown: shownSource, carry: carried };
  };
  // The spec root is a setting of the commit the intake fetches, which is
  // known only after the fetch. The refusals that depend on the root are
  // made first under the default root and held: a broken remote shows them
  // instead of its own error. The fetch still happens, because the fetched
  // settings may name another root under which the directory is free; when
  // they do, the checks are made again under that root.
  let early: IntakeError | null = null;
  let prepared: Prepared | null = null;
  try {
    prepared = prepare(DEFAULT_SPECS_ROOT);
  } catch (err) {
    if (!(err instanceof IntakeError)) throw err;
    early = err;
  }
  let commit: string;
  try {
    commit = await remoteBaseCommit(
      repoDir,
      options.remote,
      timeoutMs,
      options.branch,
    );
  } catch (err) {
    throw early ?? err;
  }
  const root = specsRootAt(repoDir, commit);
  if (root !== DEFAULT_SPECS_ROOT) prepared = prepare(root);
  else if (early !== null) throw early;
  const { shown, carry } = prepared!;
  const carried =
    carry === null ? undefined : carriedFiles(carry, options.id, commit);

  const meta: SourceMeta = {
    adapter: "file",
    origin,
    fetched_at: new Date().toISOString(),
    sha256,
    trust: "untrusted",
    sections,
    attachments,
    raw: options.raw,
    lines,
    base_commit: commit,
    commands_ref: commit,
  };
  if (carryFrom !== undefined) meta.carried_from = carryFrom;
  writeSource(
    repoDir,
    options.id,
    shown,
    {
      ticket: options.raw ? bytes : null,
      meta: serializeMeta(meta),
      ...(carried === undefined ? {} : { carried }),
    },
    { ...options.writeHooks, root },
  );
  return { stdout: "", exitCode: 0 };
}
