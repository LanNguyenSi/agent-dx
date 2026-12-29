/**
 * `spec-gate propose`: the step from `draft` to `proposed`.
 *
 * It refuses, writing nothing, unless all of this holds: git inputs are
 * given (`--repo` and `--default-ref`, `--base` optional, resolved as for
 * the lint), the spec directory is `<root>/<name>`, one level below the spec
 * root of the repository (`specs`, or the `specs_root` of the config at the
 * reference commit), the frontmatter status is `draft`, no
 * `bindings.log` exists, in the work tree or committed at `HEAD`, the spec
 * directory carries no probe artefact
 * (`review/coldread.probe.md`, an entry of any type: `probe-artefact-present`),
 * and every file the final lint reads from the work
 * tree is, at its exact path, byte for byte the file at `HEAD` (the propose
 * entry hashes the committed `bindings.yaml`, so the work tree must not hold
 * another one). The lint reads these (`loadInputs`, `loadAcks` and
 * `loadEvidence` in `lint/load.ts`): `spec.md`, `bindings.yaml` and
 * `testplan.yaml` always; `review/coldread.md`, `triage.json`,
 * `questions.json`, `source/meta.json` and `acks.yaml` when the work tree or
 * `HEAD` has them (a file at `HEAD` that the work tree lacks is a refusal, an
 * absent one in both is left to the lint); and the set of files in
 * `evidence/` (the same names at `HEAD` and in the work tree, each equal).
 * `review` and `evidence` must be real directories. Then it runs the lint as
 * `lint --final` with the same git inputs, in process: a report with an
 * error finding (a `rule-skipped` one included) is the result and nothing is
 * written. On a clean final lint it sets the frontmatter `status` to
 * `proposed`, changing that one line and no other byte, and creates
 * `bindings.log` with the propose entry for the commit at `HEAD`.
 *
 * Write order: `spec.md` first, then `bindings.log`. A run stopped between
 * the two leaves a spec that is `proposed` without a log, which the
 * bindings-log rule reports in every lint run; the other order would leave
 * a `draft` spec with a log, which a lint without `--final` does not look at.
 *
 * The run holds the spec directory's lock (`../spec-dir-guard.ts`) from before
 * its first look into the directory until after the last write, the final
 * lint included, and `spec.md` is replaced only while it still holds the
 * bytes the run judged.
 */
import fs from "node:fs";
import path from "node:path";
import {
  BINDINGS_LOG_FILE,
  COLDREAD_FILE,
  EVIDENCE_DIR,
  EVIDENCE_FILE_RE,
  isSpecLayoutPath,
  parseSpec,
  serializeProposeEntry,
  sha256Tag,
  type Spec,
} from "../formats/index.js";
import { readHardenedFile } from "../hardened-file.js";
import { withSpecDirLock } from "../spec-dir-guard.js";
import { MAX_FILE_BYTES } from "../lint/files.js";
import { LintGitError, checkIgnore, describeIgnore } from "../lint/git/exec.js";
import {
  PROBE_ARTEFACT_CODE,
  PROBE_ARTEFACT_MESSAGE,
  probeArtefactInWorkTree,
} from "../probe-artefact.js";
import { resolveHead } from "../lint/git/index.js";
import {
  hasGitInputs,
  resolveGitInputs,
  type GitRequest,
} from "../lint/git/resolve.js";
import { ACKS_FILE } from "../lint/acks.js";
import {
  BINDINGS_FILE,
  META_FILE,
  QUESTIONS_FILE,
  SPEC_FILE,
  TESTPLAN_FILE,
} from "../lint/load.js";
import { TRIAGE_FILE } from "../lint/profile.js";
import { specsRootAt } from "../lint/git/config.js";
import { lintSpecDir } from "../lint/run.js";
import { RULES } from "../lint/registry.js";
import type { GitInputs, LintReport, RuleDef } from "../lint/types.js";
import {
  dirEntriesAt,
  isRepoPath,
  readBlobBytes,
  repoPathOf,
  specPathIn,
} from "./git.js";
import { createFile, replaceFile } from "./write.js";

export type ProposeResult =
  | { kind: "written"; spec: string; commit: string }
  | { kind: "findings"; report: LintReport }
  | { kind: "refused"; message: string };

function refuse(message: string): ProposeResult {
  return { kind: "refused", message: `propose: ${message}` };
}

/** What the work tree holds at one path of the spec directory. */
type Work =
  | { kind: "bytes"; bytes: Buffer }
  | { kind: "absent" }
  | { kind: "not-regular" }
  | { kind: "unreadable" }
  | { kind: "too-large"; size: number };

/**
 * The bytes of a regular file of the spec directory, as the work tree holds
 * them, read by the shared hardened reader (a link at the name is refused
 * at the open, the size is checked on the descriptor). Only a missing entry
 * is `absent`; any other failure is not, so a file that cannot be looked at
 * is never taken for one that is not there.
 */
function workFile(dir: string, name: string): Work {
  const read = readHardenedFile(path.join(dir, name), MAX_FILE_BYTES);
  if (read.ok) return { kind: "bytes", bytes: read.bytes };
  switch (read.reason) {
    case "missing":
      return { kind: "absent" };
    case "not-regular":
      return { kind: "not-regular" };
    case "too-large":
      return { kind: "too-large", size: read.size };
    case "unreadable":
      return { kind: "unreadable" };
  }
}

/**
 * Whether the directory `rel` of the spec directory (`review`, `evidence`) is
 * absent or a real directory: a link or a file there is a refusal, whatever
 * it would lead to.
 */
function dirProblem(dir: string, rel: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(path.join(dir, rel));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? null
      : `${rel} cannot be checked`;
  }
  return stat.isDirectory()
    ? null
    : `${rel} must be a directory, not a link or a file`;
}

/** An optional file the work tree lacks: fine when HEAD has no entry there. */
function atHeadOnly(
  git: { repo: string; head: string },
  specPath: string,
  name: string,
): { ok: true; bytes: null } | { ok: false; message: string } {
  try {
    return readBlobBytes(git.repo, git.head, repoPathOf(specPath, name)) ===
      null
      ? { ok: true, bytes: null }
      : {
          ok: false,
          message: `${name} is committed at HEAD but not in the work tree`,
        };
  } catch (err) {
    if (!(err instanceof LintGitError)) throw err;
    return {
      ok: false,
      message: `${name} at HEAD could not be read (${err.code})`,
    };
  }
}

/**
 * Compares one file of the spec directory with the file at `HEAD` at its
 * exact path, byte for byte. `required` files must exist in the work tree.
 * An optional one that is absent there passes with no bytes when HEAD has no
 * entry at that path either, and the lint decides on its absence; a file at
 * HEAD that the work tree lacks is a refusal, because the lint would judge
 * the spec without it. A message never carries file content.
 */
function compareWithHead(
  dir: string,
  git: { repo: string; head: string },
  specPath: string,
  name: string,
  required: boolean,
): { ok: true; bytes: Buffer | null } | { ok: false; message: string } {
  const work = workFile(dir, name);
  if (work.kind === "absent") {
    if (required) return { ok: false, message: `${name} does not exist` };
    return atHeadOnly(git, specPath, name);
  }
  if (work.kind === "not-regular") {
    return {
      ok: false,
      message: `${name} must be a regular file, not a link or a directory`,
    };
  }
  if (work.kind === "too-large") {
    return {
      ok: false,
      message: `${name} is ${work.size} bytes, the limit is ${MAX_FILE_BYTES}`,
    };
  }
  if (work.kind === "unreadable") {
    return { ok: false, message: `${name} cannot be read` };
  }
  let head: Buffer | null;
  try {
    head = readBlobBytes(git.repo, git.head, repoPathOf(specPath, name));
  } catch (err) {
    if (!(err instanceof LintGitError)) throw err;
    return {
      ok: false,
      message: `${name} at HEAD could not be read (${err.code})`,
    };
  }
  if (head === null) {
    return { ok: false, message: `${name} is not committed at HEAD` };
  }
  if (!head.equals(work.bytes)) {
    return {
      ok: false,
      message: `${name} in the work tree differs from HEAD; commit it first, propose judges and hashes the committed files`,
    };
  }
  return { ok: true, bytes: head };
}

/** How a message names an evidence entry: a name outside the layout is not echoed. */
function evidenceLabel(name: string): string {
  return EVIDENCE_FILE_RE.test(name)
    ? `${EVIDENCE_DIR}/${name}`
    : `an entry of ${EVIDENCE_DIR}/ with another name`;
}

/**
 * `evidence/` as the lint reads it must be what HEAD holds: the same set of
 * names (a directory that exists on one side only, an empty one included, is
 * a difference, because the lint treats an absent directory and an empty one
 * differently) and each file byte for byte equal. Entries that are not
 * regular files are refused on either side.
 */
function compareEvidence(
  dir: string,
  git: { repo: string; head: string },
  specPath: string,
): string | null {
  const problem = dirProblem(dir, EVIDENCE_DIR);
  if (problem !== null) return problem;
  let head: ReturnType<typeof dirEntriesAt>;
  try {
    head = dirEntriesAt(git.repo, git.head, repoPathOf(specPath, EVIDENCE_DIR));
  } catch (err) {
    if (!(err instanceof LintGitError)) throw err;
    return `${EVIDENCE_DIR} at HEAD could not be read (${err.code})`;
  }
  if (head.kind === "not-directory") {
    return `${EVIDENCE_DIR} at HEAD is not a directory`;
  }
  let names: string[] | null = null;
  try {
    names = fs.readdirSync(path.join(dir, EVIDENCE_DIR));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      return `${EVIDENCE_DIR} cannot be listed`;
    }
  }
  if (head.kind === "absent") {
    return names === null ? null : `${EVIDENCE_DIR} is not committed at HEAD`;
  }
  if (names === null) {
    return `${EVIDENCE_DIR} is committed at HEAD but not in the work tree`;
  }
  const atHead = new Map(head.entries.map((e) => [e.name, e.regular]));
  for (const name of names) {
    if (!atHead.has(name)) {
      return `${evidenceLabel(name)} is not committed at HEAD`;
    }
  }
  const inWork = new Set(names);
  for (const [name, regular] of atHead) {
    if (!inWork.has(name)) {
      return `${evidenceLabel(name)} is committed at HEAD but not in the work tree`;
    }
    if (!regular || !EVIDENCE_FILE_RE.test(name)) {
      return `${evidenceLabel(name)} is not a regular TP-<n>.jsonl file at HEAD`;
    }
    const same = compareWithHead(
      dir,
      git,
      specPath,
      `${EVIDENCE_DIR}/${name}`,
      true,
    );
    if (!same.ok) return same.message;
  }
  return null;
}

const KEEP_BOM = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * `text` with the frontmatter `status` line replaced by `status: proposed`,
 * its line ending kept; every other byte stays. `null` when the frontmatter
 * does not hold exactly one `status:` line at column 0.
 */
export function withStatusProposed(text: string): string | null {
  const lines = text.split(/(?<=\n)/);
  // A byte order mark may open the first line, as the parser allows.
  const bare = (i: number) =>
    (i === 0 ? lines[i]!.replace(/^\uFEFF/, "") : lines[i]!).replace(
      /\r?\n$/,
      "",
    );
  if (lines.length === 0 || bare(0) !== "---") return null;
  let close = -1;
  for (let i = 1; i < lines.length; i++) {
    if (bare(i) === "---") {
      close = i;
      break;
    }
  }
  if (close < 0) return null;
  const at: number[] = [];
  for (let i = 1; i < close; i++) {
    if (lines[i]!.startsWith("status:")) at.push(i);
  }
  if (at.length !== 1) return null;
  const i = at[0]!;
  const ending = /\r?\n$/.exec(lines[i]!)?.[0] ?? "";
  const out = [...lines];
  out[i] = `status: proposed${ending}`;
  return out.join("");
}

/** Whether `after` is `before` with only the status changed to `proposed`. */
function onlyStatusChanged(before: Spec, after: Spec): boolean {
  const expected: Spec = {
    ...before,
    frontmatter: { ...before.frontmatter, status: "proposed" },
  };
  return JSON.stringify(expected) === JSON.stringify(after);
}

/**
 * Proposes one spec directory. `rules` is the rule list of the final lint;
 * it defaults to the registry, and a test passes its own.
 */
export function proposeSpecDir(
  specDir: string,
  request: GitRequest | undefined,
  rules: readonly RuleDef[] = RULES,
): ProposeResult {
  const dir = path.resolve(specDir);
  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(dir);
  } catch {
    return refuse(`${specDir} is not a directory`);
  }
  if (dirStat.isSymbolicLink()) {
    return refuse(`${specDir} is a symlink, refusing to write into it`);
  }
  if (!dirStat.isDirectory()) return refuse(`${specDir} is not a directory`);

  if (!hasGitInputs(request)) {
    return refuse(
      "needs git inputs: --repo <dir> and --default-ref <ref>; the final lint it runs does not pass without them",
    );
  }
  const resolved = resolveGitInputs(dir, request);
  if (!resolved.ok) return refuse(resolved.message);
  const git = resolved.git!;
  const specPath = specPathIn(git.repo, dir);
  if (specPath === null) {
    return refuse("the spec directory is not inside the repository");
  }
  // The spec root is a setting of the reference commit, never of the head.
  const root = specsRootAt(git.repo, git.reference);
  if (!isSpecLayoutPath(specPath, root)) {
    return refuse(
      `the spec directory must be ${root}/<name>, one level below the spec root ${root}/ of the repository`,
    );
  }
  if (
    !isRepoPath(repoPathOf(specPath, SPEC_FILE)) ||
    !isRepoPath(repoPathOf(specPath, BINDINGS_LOG_FILE))
  ) {
    return refuse(
      "the path of the spec directory holds a character the git reads do not accept",
    );
  }

  return withSpecDirLock(
    dir,
    SPEC_FILE,
    (_held, message) => refuse(message),
    () => writeProposal(dir, git, specPath, root, request, rules),
  );
}

/** The read-change-write of `propose`, run while the lock is held. */
function writeProposal(
  dir: string,
  git: GitInputs,
  specPath: string,
  root: string,
  request: GitRequest | undefined,
  rules: readonly RuleDef[],
): ProposeResult {
  try {
    fs.lstatSync(path.join(dir, BINDINGS_LOG_FILE));
    return refuse(
      `${BINDINGS_LOG_FILE} already exists; a spec is proposed once`,
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      return refuse(`${BINDINGS_LOG_FILE} cannot be checked`);
    }
  }
  // HEAD must not hold the log either: a committed log the work tree
  // deleted would otherwise let a second propose create a new one and drop
  // the committed entry from the spec's history.
  const logAtHead = atHeadOnly(git, specPath, BINDINGS_LOG_FILE);
  if (!logAtHead.ok) return refuse(logAtHead.message);

  // The log must reach the repository: an ignore rule that matches it (and
  // does not track it, the log not existing yet) would leave the spec
  // proposed with no log in any commit. The verdict is git's own, from the
  // exit status of a plain check, so an exception rule is honoured.
  try {
    const verdict = checkIgnore(
      git.repo,
      repoPathOf(specPath, BINDINGS_LOG_FILE),
    );
    if (verdict.ignored) {
      return refuse(
        `${repoPathOf(specPath, BINDINGS_LOG_FILE)} would be ignored by git: ${describeIgnore(verdict)}; the log must be committed with the spec, so add an exception for it (for example !${root}/*/${BINDINGS_LOG_FILE}) or remove the rule; nothing was written`,
      );
    }
  } catch (err) {
    if (!(err instanceof LintGitError)) throw err;
    return refuse(
      `whether ${BINDINGS_LOG_FILE} is ignored by git could not be checked (${err.code})`,
    );
  }

  // Every file the final lint reads from the work tree is the file at HEAD:
  // an uncommitted test plan, cold read, triage, answer, meta, acknowledgement
  // or evidence file would let a spec pass that the merged tree does not hold.
  const committed: Record<string, Buffer> = {};
  for (const name of [SPEC_FILE, BINDINGS_FILE, TESTPLAN_FILE]) {
    const same = compareWithHead(dir, git, specPath, name, true);
    if (!same.ok) return refuse(same.message);
    committed[name] = same.bytes!;
  }
  const reviewProblem = dirProblem(dir, "review");
  if (reviewProblem !== null) return refuse(reviewProblem);
  for (const name of [
    COLDREAD_FILE,
    TRIAGE_FILE,
    QUESTIONS_FILE,
    META_FILE,
    ACKS_FILE,
  ]) {
    const same = compareWithHead(dir, git, specPath, name, false);
    if (!same.ok) return refuse(same.message);
  }
  const evidenceProblem = compareEvidence(dir, git, specPath);
  if (evidenceProblem !== null) return refuse(evidenceProblem);
  // Every other refusal about the files the lint reads comes first, so a spec
  // directory that cannot be read is reported as that and not as a probe.
  if (probeArtefactInWorkTree(dir)) {
    return refuse(`${PROBE_ARTEFACT_CODE}: ${PROBE_ARTEFACT_MESSAGE}`);
  }

  let specText: string;
  try {
    specText = KEEP_BOM.decode(committed[SPEC_FILE]!);
  } catch {
    return refuse(`${SPEC_FILE} is not valid UTF-8`);
  }
  const before = parseSpec(specText);
  if (!before.ok) {
    const first = before.errors[0]!;
    return refuse(
      `${SPEC_FILE} does not parse (${first.code} at ${first.path}); run spec-gate lint`,
    );
  }
  if (before.value.frontmatter.status !== "draft") {
    return refuse(
      `the status is ${before.value.frontmatter.status}; only a draft can be proposed`,
    );
  }

  const lint = lintSpecDir(dir, { final: true, git: request }, rules);
  if (!lint.ok) return refuse(lint.message);
  if (!lint.report.ok) return { kind: "findings", report: lint.report };

  let headNow: string;
  try {
    headNow = resolveHead(git.repo);
  } catch {
    return refuse("HEAD could not be read again after the lint");
  }
  if (headNow !== git.head) {
    return refuse("HEAD moved while the lint ran; nothing was written");
  }

  const next = withStatusProposed(specText);
  const after = next === null ? null : parseSpec(next);
  if (
    next === null ||
    after === null ||
    !after.ok ||
    !onlyStatusChanged(before.value, after.value)
  ) {
    return refuse(
      `the status line of ${SPEC_FILE} could not be changed alone; nothing was written`,
    );
  }

  const wroteSpec = replaceFile(dir, SPEC_FILE, next, committed[SPEC_FILE]!);
  if (!wroteSpec.ok) return refuse(`${wroteSpec.message}; nothing was written`);
  const line = serializeProposeEntry(
    git.head,
    sha256Tag(committed[BINDINGS_FILE]!),
  );
  const wroteLog = createFile(dir, BINDINGS_LOG_FILE, `${line}\n`);
  if (!wroteLog.ok) {
    return refuse(
      `${wroteLog.message}; ${SPEC_FILE} is already proposed, and the lint reports the missing ${BINDINGS_LOG_FILE}`,
    );
  }
  return {
    kind: "written",
    spec: before.value.frontmatter.id,
    commit: git.head,
  };
}
