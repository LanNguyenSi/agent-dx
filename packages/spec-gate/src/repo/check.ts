/**
 * `spec-gate repo-check`: the repository-wide check that no protected spec
 * at the diff base disappears, changes its id or falls back to `draft`.
 *
 * The lint looks at one spec directory, the one it is run on, so it cannot
 * see a spec that has no directory at HEAD any more: a deleted directory, a
 * rename together with a new id, or a spec moved from anywhere into
 * `specs/` with a fresh log. This check starts at the diff base instead and
 * walks its whole tree, not only `specs/`:
 *
 * - Protected is every regular file named `spec.md` (ASCII case ignored)
 *   at the diff base that parses as a spec and either has a status other
 *   than `draft` or a regular sibling `bindings.log` (ASCII case ignored).
 * - For each, the tree of HEAD (read from git, never from the work tree)
 *   must hold a regular `spec.md` at the same path that parses
 *   (`spec-removed`), with the same id (`spec-id-changed`) and, when its
 *   status at the diff base was not `draft`, a status other than `draft`
 *   (`spec-status-reverted`), and a regular file at the
 *   path of every sibling log (`log-removed`). A protected spec that turns
 *   up at HEAD under another path is still `spec-removed` for its old one:
 *   a proposed spec keeps its directory (the one exception is the move of
 *   the whole spec root, below).
 *
 * One finding starts at HEAD alone (`log-missing`): a spec of the layout
 * `<root>/<name>/` that HEAD adds or changes, with status `proposed`, and no
 * regular `bindings.log` beside it in the HEAD tree. Propose writes the log
 * with the status, so the log was left out of the commit, as an ignore rule
 * that matches it does without any error. The root is the spec root of the
 * config at the reference commit (`specs` unless `specs_root` says
 * otherwise), never the one of HEAD.
 *
 * One finding compares two roots (`specs-root-moved`): the `specs_root` at
 * the diff base differs from the one at HEAD, and a protected spec of the
 * layout under the old root at the diff base (a status other than `draft`,
 * or a sibling log) has no kin under the new root at HEAD. Kin is the
 * directory `<newRoot>/<name>/` with a regular `spec.md` of the same id and
 * a status other than `draft`, and, for each log of the old directory, a
 * regular log of the same name whose bytes start with the old log. A root
 * moves with every protected spec under it, each with its log unchanged, or
 * not at all; a spec that moved this way is not reported as removed. HEAD's
 * config is read here only to see that move, and nothing else takes a root
 * from it.
 *
 * Caps: a tree of more than `MAX_TREE_ENTRIES` entries or more than
 * `MAX_LISTING_BYTES` of listing, or more than `MAX_SPEC_FILES` files named
 * `spec.md` (at the diff base, or changed under the spec root at HEAD), is the
 * finding `tree-too-large` and the check stops there; it never passes a tree
 * it did not read in full.
 */
import { isSpecLayoutPath, parseSpec } from "../formats/index.js";
import { decodeUtf8 } from "../state/git.js";
import { specsRootAt } from "../lint/git/config.js";
import { LintGitError } from "../lint/git/exec.js";
import {
  hasGitInputs,
  resolveGitInputs,
  type GitRequest,
} from "../lint/git/resolve.js";
import type { GitInputs } from "../lint/types.js";
import {
  MAX_LISTING_BYTES,
  MAX_TREE_ENTRIES,
  TreeTooLargeError,
  displayPath,
  isRegular,
  listTree,
  readBlobById,
  type TreeEntry,
  type TreeListing,
} from "./tree.js";

export { MAX_LISTING_BYTES, MAX_TREE_ENTRIES };

export const REPO_CHECK_FORMAT = "spec-gate-repo-check/1";

/** The most files named `spec.md` the diff base may hold. */
export const MAX_SPEC_FILES = 1_000;

const SPEC_NAME = "spec.md";
const LOG_NAME = "bindings.log";

export const REPO_CHECK_CODES = [
  "spec-removed",
  "spec-id-changed",
  "spec-status-reverted",
  "log-removed",
  "log-missing",
  "specs-root-moved",
  "tree-too-large",
] as const;
export type RepoCheckCode = (typeof REPO_CHECK_CODES)[number];

export interface RepoCheckFinding {
  /** The repository path of the `spec.md` or `bindings.log` at the diff base; `.` for the tree. */
  path: string;
  code: RepoCheckCode;
  message: string;
}

export interface RepoCheckReport {
  format: typeof REPO_CHECK_FORMAT;
  ok: boolean;
  reference: string;
  diff_base: string;
  head: string;
  /** How many regular files named `spec.md` the diff base holds (0 after `tree-too-large`). */
  spec_files: number;
  findings: RepoCheckFinding[];
}

export type RepoCheckResult =
  { ok: true; report: RepoCheckReport } | { ok: false; message: string };

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareFindings(a: RepoCheckFinding, b: RepoCheckFinding): number {
  return (
    compareText(a.path, b.path) ||
    compareText(a.code, b.code) ||
    compareText(a.message, b.message)
  );
}

/** `name` with ASCII upper case letters folded to lower case, nothing else changed. */
function asciiLower(name: string): string {
  return name.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function splitKey(key: string): { dir: string; name: string } {
  const slash = key.lastIndexOf("/");
  return slash < 0
    ? { dir: "", name: key }
    : { dir: key.slice(0, slash + 1), name: key.slice(slash + 1) };
}

function sameEntry(
  a: TreeEntry | undefined,
  b: TreeEntry | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.mode === b.mode && a.oid === b.oid;
}

/** The id and status of a spec given as bytes; `null` when it does not parse. */
function specOf(bytes: Buffer | null): { id: string; status: string } | null {
  const text = bytes === null ? null : decodeUtf8(bytes);
  const parsed = text === null ? null : parseSpec(text);
  if (parsed === null || !parsed.ok) return null;
  return {
    id: parsed.value.frontmatter.id,
    status: parsed.value.frontmatter.status,
  };
}

/** A regular `spec.md` at the diff base and the regular logs beside it. */
interface Candidate {
  key: string;
  entry: TreeEntry;
  logs: string[];
}

/**
 * Every regular file named `spec.md` (ASCII case ignored) in the listing,
 * with the regular `bindings.log` files (ASCII case ignored) in its
 * directory. A link, a submodule or a directory named `spec.md` is not one:
 * neither is a spec the lint would read.
 */
function candidatesOf(base: TreeListing): Candidate[] {
  const logsByDir = new Map<string, string[]>();
  const specs: Array<{ key: string; entry: TreeEntry; dir: string }> = [];
  for (const [key, entry] of base.entries) {
    if (!isRegular(entry)) continue;
    const { dir, name } = splitKey(key);
    const lower = asciiLower(name);
    if (lower === SPEC_NAME) specs.push({ key, entry, dir });
    else if (lower === LOG_NAME) {
      const list = logsByDir.get(dir) ?? [];
      list.push(key);
      logsByDir.set(dir, list);
    }
  }
  if (specs.length > MAX_SPEC_FILES) {
    throw new TreeTooLargeError(
      `the diff base holds more than ${MAX_SPEC_FILES} files named ${SPEC_NAME}`,
    );
  }
  return specs.map(({ key, entry, dir }) => ({
    key,
    entry,
    logs: (logsByDir.get(dir) ?? []).sort(),
  }));
}

/**
 * The findings for one candidate. Only a candidate whose `spec.md` or a
 * sibling log differs between the diff base and HEAD is read: with every
 * entry the same object, nothing can be reported for it.
 */
function checkCandidate(
  repo: string,
  candidate: Candidate,
  base: TreeListing,
  head: TreeListing,
  movedAway: boolean,
): RepoCheckFinding[] {
  const headSpec = head.entries.get(candidate.key);
  if (
    sameEntry(candidate.entry, headSpec) &&
    candidate.logs.every((log) =>
      sameEntry(base.entries.get(log), head.entries.get(log)),
    )
  ) {
    return [];
  }
  const at = specOf(readBlobById(repo, candidate.entry.oid));
  if (at === null || (at.status === "draft" && candidate.logs.length === 0)) {
    return [];
  }
  const path = displayPath(candidate.key);
  const why = at.status !== "draft" ? `status ${at.status}` : `a ${LOG_NAME}`;
  const findings: RepoCheckFinding[] = [];
  const add = (code: RepoCheckCode, message: string, where = path): void => {
    findings.push({ path: where, code, message });
  };
  if (!isRegular(headSpec)) {
    // A spec that moved with the root to its kin is not a removal.
    if (!movedAway) {
      add(
        "spec-removed",
        `the spec ${at.id} (${why} at the diff base) has no regular ${SPEC_NAME} at this path at HEAD; a spec that is protected keeps its directory`,
      );
    }
  } else {
    const now = specOf(readBlobById(repo, headSpec.oid));
    if (now === null) {
      add(
        "spec-removed",
        `the spec ${at.id} (${why} at the diff base) no longer parses at HEAD; a spec that is protected keeps a valid ${SPEC_NAME}`,
      );
    } else {
      if (now.id !== at.id) {
        add(
          "spec-id-changed",
          `the spec at this path had the id ${at.id} at the diff base and has ${now.id} at HEAD; a spec that is protected keeps its id`,
        );
      }
      if (now.status === "draft" && at.status !== "draft") {
        add(
          "spec-status-reverted",
          `the spec ${at.id} (${why} at the diff base) is draft at HEAD; a spec that is protected never goes back to draft`,
        );
      }
    }
  }
  for (const log of candidate.logs) {
    if (!movedAway && !isRegular(head.entries.get(log))) {
      add(
        "log-removed",
        `the ${LOG_NAME} of the spec ${at.id} exists at the diff base and is not a regular file at this path at HEAD; a merged log is never removed`,
        displayPath(log),
      );
    }
  }
  return findings;
}

/** The files named `spec.md` of the layout `<root>/<name>/` that HEAD changed against the diff base. */
interface ChangedSpec {
  key: string;
  entry: TreeEntry;
  dir: string;
}

/**
 * The regular `spec.md` files directly inside `<root>/<name>/` at HEAD whose
 * entry is not the diff base's, and the directories of HEAD that hold a
 * regular `bindings.log` (ASCII case ignored).
 */
function headLayoutSpecs(
  base: TreeListing,
  head: TreeListing,
  root: string,
): { specs: ChangedSpec[]; withLog: Set<string> } {
  const specs: ChangedSpec[] = [];
  const withLog = new Set<string>();
  for (const [key, entry] of head.entries) {
    if (!isRegular(entry)) continue;
    const { dir, name } = splitKey(key);
    // `dir` ends in `/`; the layout is the directory without it.
    if (!isSpecLayoutPath(dir.slice(0, -1), root)) continue;
    const lower = asciiLower(name);
    if (lower === LOG_NAME) withLog.add(dir);
    else if (lower === SPEC_NAME && !sameEntry(base.entries.get(key), entry)) {
      specs.push({ key, entry, dir });
    }
  }
  if (specs.length > MAX_SPEC_FILES) {
    throw new TreeTooLargeError(
      `HEAD changes more than ${MAX_SPEC_FILES} files named ${SPEC_NAME} under ${root}/`,
    );
  }
  return { specs, withLog };
}

/**
 * The findings of HEAD alone: a spec of the layout that HEAD adds or changes
 * and holds as `proposed` needs a regular `bindings.log` beside it in the
 * same tree. Propose writes the log with the status, so a proposed spec
 * without one was committed without it, which an ignore rule that matches
 * the log does without any error; the lint of that spec reports it too, but
 * only where the lint is run. The diff base is not asked: a spec that is
 * unchanged is not judged again, and the work tree never is.
 */
function checkHeadLogs(
  repo: string,
  base: TreeListing,
  head: TreeListing,
  candidates: readonly Candidate[],
  root: string,
): RepoCheckFinding[] {
  const { specs, withLog } = headLayoutSpecs(base, head, root);
  // A log the diff base held and HEAD lost is `log-removed`, once.
  const heldAtBase = new Set(
    candidates.flatMap((c) => c.logs.map((log) => splitKey(log).dir)),
  );
  const findings: RepoCheckFinding[] = [];
  // Many copies of one blob are read once.
  const read = new Map<string, ReturnType<typeof specOf>>();
  for (const { key, entry, dir } of specs) {
    if (withLog.has(dir) || heldAtBase.has(dir)) continue;
    if (!read.has(entry.oid)) {
      read.set(entry.oid, specOf(readBlobById(repo, entry.oid)));
    }
    const now = read.get(entry.oid)!;
    if (now === null || now.status !== "proposed") continue;
    findings.push({
      path: displayPath(key),
      code: "log-missing",
      message: `the spec ${now.id} is proposed at HEAD and no regular ${LOG_NAME} lies beside it in the tree; propose writes the log with the status, so it was not committed, for example because an ignore rule matches it (git check-ignore -v shows which rule)`,
    });
  }
  return findings;
}

/** Where a candidate of the layout under `oldRoot` lies under `newRoot`, or `null` when it is not of that layout. */
function movedKeyOf(
  candidate: Candidate,
  oldRoot: string,
  newRoot: string,
): { dir: string; name: string } | null {
  const { dir, name } = splitKey(candidate.key);
  const layout = dir.slice(0, -1);
  if (!isSpecLayoutPath(layout, oldRoot)) return null;
  return { dir: `${newRoot}/${layout.slice(oldRoot.length + 1)}/`, name };
}

/** Whether `head` starts with the bytes of `old`. */
function startsWithBytes(head: Buffer, old: Buffer): boolean {
  return head.length >= old.length && head.subarray(0, old.length).equals(old);
}

/**
 * Whether the protected spec `candidate` (id and status as of the diff base
 * in `at`) has kin at HEAD under `newRoot`: a regular `spec.md` of the same
 * name and id with a status other than `draft`, and for every log of the old
 * directory a regular log of the same name at the new directory that starts
 * with the old bytes.
 */
function hasKinAtNewRoot(
  repo: string,
  base: TreeListing,
  head: TreeListing,
  candidate: Candidate,
  at: { id: string },
  oldRoot: string,
  newRoot: string,
): boolean {
  const target = movedKeyOf(candidate, oldRoot, newRoot);
  if (target === null) return false;
  const there = head.entries.get(`${target.dir}${target.name}`);
  if (!isRegular(there)) return false;
  const now = specOf(readBlobById(repo, there.oid));
  if (now === null || now.id !== at.id || now.status === "draft") return false;
  for (const log of candidate.logs) {
    const oldLog = base.entries.get(log);
    const newLog = head.entries.get(`${target.dir}${splitKey(log).name}`);
    if (oldLog === undefined || !isRegular(newLog)) return false;
    const oldBytes = readBlobById(repo, oldLog.oid);
    const newBytes = readBlobById(repo, newLog.oid);
    if (oldBytes === null || newBytes === null) return false;
    if (!startsWithBytes(newBytes, oldBytes)) return false;
  }
  return true;
}

/** The protected spec `candidate` at the diff base: a status other than `draft`, or a sibling log. */
function protectedAt(
  repo: string,
  candidate: Candidate,
): { id: string; status: string } | null {
  const at = specOf(readBlobById(repo, candidate.entry.oid));
  if (at === null || (at.status === "draft" && candidate.logs.length === 0)) {
    return null;
  }
  return at;
}

/**
 * The candidates of the layout under the old root that moved with a changed
 * root to their kin under the new root (keys of the candidates).
 */
function movedCandidates(
  repo: string,
  base: TreeListing,
  head: TreeListing,
  candidates: readonly Candidate[],
  oldRoot: string,
  newRoot: string,
): Set<string> {
  const moved = new Set<string>();
  if (oldRoot === newRoot) return moved;
  for (const candidate of candidates) {
    const at = protectedAt(repo, candidate);
    if (at === null) continue;
    if (hasKinAtNewRoot(repo, base, head, candidate, at, oldRoot, newRoot)) {
      moved.add(candidate.key);
    }
  }
  return moved;
}

/**
 * The findings of a moved spec root: `oldRoot` (at the diff base) and
 * `newRoot` (at HEAD) differ, and a protected spec of the layout under the
 * old root at the diff base has no kin at `<newRoot>/<name>/` at HEAD (see
 * the header). Only specs at the layout are looked at: a protected spec
 * elsewhere is judged by its path as before.
 */
function checkRootMoved(
  repo: string,
  candidates: readonly Candidate[],
  moved: ReadonlySet<string>,
  oldRoot: string,
  newRoot: string,
): RepoCheckFinding[] {
  if (oldRoot === newRoot) return [];
  const findings: RepoCheckFinding[] = [];
  for (const candidate of candidates) {
    const target = movedKeyOf(candidate, oldRoot, newRoot);
    if (target === null || moved.has(candidate.key)) continue;
    const at = protectedAt(repo, candidate);
    if (at === null) continue;
    const why = at.status !== "draft" ? `status ${at.status}` : `a ${LOG_NAME}`;
    findings.push({
      path: displayPath(candidate.key),
      code: "specs-root-moved",
      message: `the spec ${at.id} (${why} at the diff base) lies under the spec root ${oldRoot}/ at the diff base, and specs_root is ${newRoot} at HEAD with no spec ${at.id} with a status other than draft and its ${LOG_NAME} extending the old one at ${target.dir}; a protected spec keeps its directory and log, so the root moves only together with every protected spec under it`,
    });
  }
  return findings;
}

/** Runs the check over resolved git inputs. */
export function checkRepository(git: GitInputs): RepoCheckReport {
  const findings: RepoCheckFinding[] = [];
  let specFiles = 0;
  try {
    const base = listTree(git.repo, git.diffBase);
    const head = listTree(git.repo, git.head);
    const candidates = candidatesOf(base);
    specFiles = candidates.length;
    const oldRoot = specsRootAt(git.repo, git.diffBase);
    const newRoot = specsRootAt(git.repo, git.head);
    const moved = movedCandidates(
      git.repo,
      base,
      head,
      candidates,
      oldRoot,
      newRoot,
    );
    for (const candidate of candidates) {
      findings.push(
        ...checkCandidate(
          git.repo,
          candidate,
          base,
          head,
          moved.has(candidate.key),
        ),
      );
    }
    findings.push(
      ...checkHeadLogs(
        git.repo,
        base,
        head,
        candidates,
        specsRootAt(git.repo, git.reference),
      ),
      ...checkRootMoved(git.repo, candidates, moved, oldRoot, newRoot),
    );
  } catch (err) {
    if (!(err instanceof TreeTooLargeError)) throw err;
    // Only listing and collecting throw this, before a spec is counted or
    // checked; nothing is reported for a tree that was not read in full.
    findings.length = 0;
    findings.push({ path: ".", code: "tree-too-large", message: err.message });
  }
  findings.sort(compareFindings);
  return {
    format: REPO_CHECK_FORMAT,
    ok: findings.length === 0,
    reference: git.reference,
    diff_base: git.diffBase,
    head: git.head,
    spec_files: specFiles,
    findings,
  };
}

/**
 * Resolves the git flags as the lint does (`--repo` is the trusted checkout
 * root, never discovered; `--default-ref` names the reference; the diff base
 * is the one merge base of HEAD and the reference, and `--base` moves
 * neither) and runs the check. A usage error or a git failure is
 * `ok: false` with a message that names no path and holds none of git's
 * output.
 */
export function repoCheck(request: GitRequest): RepoCheckResult {
  if (request.repo === undefined) {
    return { ok: false, message: "repo-check needs --repo <dir>" };
  }
  if (!hasGitInputs(request)) {
    return {
      ok: false,
      message: "repo-check needs --default-ref <ref>",
    };
  }
  const resolved = resolveGitInputs(request.repo, request);
  if (!resolved.ok) return { ok: false, message: resolved.message };
  if (resolved.git === undefined) {
    return {
      ok: false,
      message: "repo-check needs --default-ref <ref>",
    };
  }
  try {
    return { ok: true, report: checkRepository(resolved.git) };
  } catch (err) {
    if (err instanceof LintGitError) {
      return { ok: false, message: "git could not be read" };
    }
    throw err;
  }
}
