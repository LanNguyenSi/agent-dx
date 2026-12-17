/**
 * Reads from a git repository, and nothing else: `rev-parse`, `cat-file`
 * and `ls-tree`. The program is `git`, started by the shared git runner
 * (`../git/runner.ts`) with an argument list and no shell, from outside the
 * repository, with the overrides of `git-hardening.ts` so that nothing the
 * repository's own configuration names is run. The package never runs
 * anything the repository holds.
 *
 * A refusal that quotes git's own reason quotes the one line of
 * {@link gitStderrLine}: the first line git marked as `fatal:`, `error:` or
 * `warning:`, with control characters escaped and its length capped, or
 * nothing when there is no such line or it may hold a credential or the host
 * token. The digest reads stderr for no other reason than that
 * line, and a git call whose exit status is the answer the digest asked for
 * leaves it unread.
 */
import type { CommandSet, FormatError } from "../formats/index.js";
import { parseCommandSet } from "../formats/index.js";
import { COMMIT_RE } from "../formats/validate.js";
import {
  MAX_OUTPUT_BYTES,
  ProcessFailure,
  gitSaid,
  gitStderrLine,
  runGitSync,
} from "../git/runner.js";
import { GitTimeoutSettingError, defaultGitTimeoutMs } from "../git/timeout.js";
import { DigestError, type DigestErrorCode } from "./errors.js";
import {
  REPO_LAYOUT_ARGS,
  gitDirProblem,
  parseRepoLayout,
} from "./git-hardening.js";

/** The one path in the repository the digest reads, at `commands_ref`. */
export const COMMANDS_PATH = ".spec-gate/commands.yaml";

interface GitRun {
  status: number;
  stdout: Buffer;
  stderr: Buffer;
}

/**
 * One git call at the time limit of the run: `SPEC_GATE_GIT_TIMEOUT`, else
 * 30 seconds. A git that cannot run, is stopped or does not finish in time
 * is a `DigestError` `git-failed`; the message names the limit and the
 * setting, never an argument or a path, and what git itself said if it said
 * anything before it failed.
 */
function git(cwd: string, args: string[]): GitRun {
  let timeoutMs: number;
  try {
    timeoutMs = defaultGitTimeoutMs();
  } catch (err) {
    // Checked before a verb's first call; the same refusal for a caller that
    // reaches git without that check.
    if (err instanceof GitTimeoutSettingError) {
      throw new DigestError("git-failed", err.message);
    }
    throw err;
  }
  try {
    const run = runGitSync(cwd, args, { timeoutMs, stderr: "pipe" });
    return {
      status: run.status,
      stdout: run.stdout,
      stderr: run.stderr,
    };
  } catch (err) {
    if (!(err instanceof ProcessFailure)) throw err;
    const why =
      err.kind === "output"
        ? `git wrote more than ${MAX_OUTPUT_BYTES} bytes, which is more than the digest reads${gitSaid(err.stderr)}`
        : err.message;
    throw new DigestError("git-failed", why);
  }
}

/**
 * The top level of the work tree git finds from `dir`, once the repository
 * it found there passed the layout check of `gitDirProblem`. The check is
 * made on what this lookup reports, so a git directory found by walking up
 * from `dir` is the one that is checked, wherever its `core.worktree`
 * points. `outside` is the error for a `dir` that is in no work tree: its
 * code, what to say when git gave no reason, and what the caller can do.
 */
function checkedToplevel(
  dir: string,
  outside: { code: DigestErrorCode; silent: string; advice: string },
): string {
  const run = git(dir, [...REPO_LAYOUT_ARGS]);
  const layout =
    run.status === 0 ? parseRepoLayout(run.stdout.toString("utf8")) : null;
  if (layout === null) {
    throw new DigestError(
      outside.code,
      `${dir} is not inside a git work tree (${gitStderrLine(run.stderr) || outside.silent}); ${outside.advice}`,
    );
  }
  const problem = gitDirProblem(
    layout.toplevel,
    layout.gitDir,
    layout.commonDir,
  );
  if (problem !== null) {
    throw new DigestError(
      "repo-invalid",
      `${dir} is not in a plain git checkout: ${problem}`,
    );
  }
  return layout.toplevel;
}

/**
 * The top level of the work tree that holds `dir`, the spec directory. The
 * repository found by walking up from it must pass the layout check: the
 * spec author writes what lies above the spec directory too.
 */
export function repoToplevel(dir: string): string {
  return checkedToplevel(dir, {
    code: "repo-not-found",
    silent: "no top level",
    advice: "pass --repo <path>",
  });
}

/**
 * Throws unless `repo` is inside a git work tree whose git directory is the
 * one the `.git` entry of that work tree names (see `gitDirProblem`): a
 * plain checkout, a linked worktree, a separate git directory, a submodule.
 * A git directory found any other way is content a spec author can commit,
 * so it is refused. A bare repository and a git directory are not work
 * trees and are refused too.
 */
export function assertRepo(repo: string): void {
  checkedToplevel(repo, {
    code: "repo-invalid",
    silent: "git refused it",
    advice: "a bare repository or a git directory is not accepted",
  });
}

/**
 * Throws `commands-ref-unresolvable` unless `ref` is a full commit id:
 * 40 or 64 lower-case hex digits. A branch name, `HEAD` or a tag name moves
 * and would give the digest an input that is not fixed.
 */
function requireCommitId(ref: string): void {
  if (!COMMIT_RE.test(ref)) {
    throw new DigestError(
      "commands-ref-unresolvable",
      `commands_ref ${JSON.stringify(ref)} is not a full commit id (40 or 64 lower-case hex digits)`,
    );
  }
}

/**
 * Throws `commands-ref-unresolvable` unless `ref` is the id of a commit
 * object in `repo`. The id of an annotated tag is refused: it names the tag
 * object, not the commit.
 */
export function assertCommit(repo: string, ref: string): void {
  requireCommitId(ref);
  // A failed `cat-file` writes nothing to stdout, so the type test covers it.
  const run = git(repo, ["cat-file", "-t", ref]);
  if (run.stdout.toString("utf8").trim() !== "commit") {
    throw new DigestError(
      "commands-ref-unresolvable",
      `commands_ref ${ref} is not a commit available in ${repo}`,
    );
  }
  // The type check alone accepts an abbreviation that git resolves, such as
  // a 40-digit prefix in a SHA-256 repository: the id must be the full id of
  // the repository's own object format.
  const full = git(repo, ["rev-parse", "--verify", `${ref}^{commit}`]);
  if (full.status !== 0 || full.stdout.toString("utf8").trim() !== ref) {
    throw new DigestError(
      "commands-ref-unresolvable",
      `commands_ref ${ref} is not the full commit id in the object format of ${repo}`,
    );
  }
}

/** The modes of a regular file in a git tree. */
const FILE_MODES = new Set(["100644", "100755"]);

/**
 * The object id of the blob that holds `.spec-gate/commands.yaml` in the
 * tree of the commit `ref`, looked up from the top of the repository however
 * `repo` is spelled (`--full-tree`). The entry must be a regular file (mode 100644
 * or 100755): a link would bind the text of the link, not the file it
 * points at, and a submodule or a tree is not a file at all.
 */
function commandsBlobId(repo: string, ref: string): string {
  const run = git(repo, [
    "ls-tree",
    "-z",
    "--full-tree",
    ref,
    "--",
    COMMANDS_PATH,
  ]);
  if (run.status !== 0) {
    throw new DigestError(
      "git-failed",
      `could not read the tree of ${ref} (${gitStderrLine(run.stderr) || "git refused it"}); the object may not be available locally, and the digest never fetches`,
    );
  }
  const entries = run.stdout
    .toString("utf8")
    .split("\0")
    .filter((e) => e !== "");
  const missing = () =>
    new DigestError(
      "commands-file-missing",
      `${COMMANDS_PATH} does not exist as a file at commands_ref ${ref}`,
      { file: COMMANDS_PATH },
    );
  if (entries.length !== 1) throw missing();
  const m = /^([0-7]{6}) ([a-z]+) ([0-9a-f]+)\t/.exec(entries[0]!);
  if (!m) {
    throw new DigestError(
      "git-failed",
      `git ls-tree wrote an entry the digest does not understand for ${COMMANDS_PATH} at ${ref}`,
    );
  }
  // Mode 100644 and 100755 are always blobs; a link, a submodule and a tree
  // have other modes.
  if (!FILE_MODES.has(m[1]!)) {
    throw new DigestError(
      "commands-file-missing",
      `${COMMANDS_PATH} at commands_ref ${ref} is not a regular file (git mode ${m[1]}, type ${m[2]}); a link, a submodule and a directory are refused`,
      { file: COMMANDS_PATH },
    );
  }
  return m[3]!;
}

/**
 * The text of `.spec-gate/commands.yaml` at the commit `ref`, read from the
 * object database. The working tree and the branch heads are never read.
 */
export function readCommandsFile(repo: string, ref: string): string {
  assertCommit(repo, ref);
  const blobId = commandsBlobId(repo, ref);
  const blob = git(repo, ["cat-file", "blob", blobId]);
  if (blob.status !== 0) {
    throw new DigestError(
      "git-failed",
      `could not read ${COMMANDS_PATH} at ${ref} (${gitStderrLine(blob.stderr) || "git refused it"}); the object may not be available locally, and the digest never fetches`,
    );
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(blob.stdout);
  } catch {
    throw new DigestError(
      "commands-file-invalid",
      `${COMMANDS_PATH} at commands_ref ${ref} is not valid UTF-8`,
      { file: COMMANDS_PATH },
    );
  }
}

/** Parses the commands file at `ref`; a format error is a `commands-file-invalid`. */
export function readCommandSet(repo: string, ref: string): CommandSet {
  const text = readCommandsFile(repo, ref);
  const parsed = parseCommandSet(text);
  if (!parsed.ok) {
    throw new DigestError(
      "commands-file-invalid",
      `${COMMANDS_PATH} at commands_ref ${ref} is not valid`,
      { file: COMMANDS_PATH, formatErrors: parsed.errors as FormatError[] },
    );
  }
  return parsed.value;
}
