/**
 * The git calls of intake: argv only, never a shell, a scrubbed environment,
 * stdin ignored, `-C <repoDir>`, each call in its own process group with a
 * timeout that kills the whole group. The calls go through the shared git
 * runner (`../git/runner.ts`), which finds an absolute git on `PATH` and
 * starts it outside the repository. No message built here carries an argv or a
 * path. What git wrote to its stderr reaches a message only where the caller
 * reports a failure, and only as the one bounded line of
 * {@link gitStderrLine}; a call whose exit status is the answer the caller
 * asked for (a name that is not a branch, a ref that is not there) prints
 * nothing of it. The two calls that talk to a remote (`ls-remote`, `fetch`) go
 * through {@link runGitRemote} and show no text of git at all: git, a
 * credential helper, ssh and the server write to that stderr, and no rule on
 * the text can tell a credential from the rest of it. Their messages name a
 * recognised reason in fixed words instead.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  INTAKE_TIMEOUT_HINT,
  ProcessFailure,
  gitEnv as runnerGitEnv,
  gitStderrLine,
  runGitAsync,
  runGitRemote,
  runProcess,
  type ProcessRun,
  type RemoteRun,
} from "../git/runner.js";
import {
  REPO_LAYOUT_ARGS,
  gitDirProblem,
  parseRepoLayout,
} from "../canonical/git-hardening.js";
import { IntakeError } from "./errors.js";
import { DEFAULT_GIT_TIMEOUT_SECONDS } from "./timeout.js";

export { ProcessFailure, runProcess };
export type {
  ProcessFailureKind,
  ProcessOptions,
  ProcessRun,
} from "../git/runner.js";
import { shownText } from "../token-variable.js";

/**
 * The default timeout of a `git` call, in milliseconds; a run can set another
 * one with `--git-timeout` or `SPEC_GATE_GIT_TIMEOUT` (see `timeout.ts`).
 */
export const GIT_TIMEOUT_MS = DEFAULT_GIT_TIMEOUT_SECONDS * 1000;

/**
 * The environment of a git call: the caller's, without any `GIT_*` variable
 * (a leaked `GIT_DIR` would point the call at another repository, a leaked
 * `GIT_CONFIG_PARAMETERS` would rewrite a remote URL), plus switches that keep
 * the call non-interactive and exact (no replace refs, no lazy fetch, no
 * grafts).
 */
export function gitEnv(
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return runnerGitEnv({ fetching: true, base });
}

/**
 * One git call in `repoDir` with a required timeout; every intake helper goes
 * through this, so a call site that drops the timeout does not compile. A
 * failure to run is a `ProcessFailure`. The calls carry the overrides every
 * git call of the package carries, except `protocol.allow=never`: intake
 * fetches from the remote on purpose.
 */
function runGitWithin(
  repoDir: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<ProcessRun> {
  return runGitAsync(repoDir, args, {
    timeoutMs,
    fetching: true,
    timeoutHint: INTAKE_TIMEOUT_HINT,
  });
}

/**
 * {@link runGitWithin} for a call that talks to a remote: the result holds
 * no stderr, and a message about it carries no text of git (see
 * {@link runGitRemote}).
 */
function runRemoteWithin(
  repoDir: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<RemoteRun> {
  return runGitRemote(repoDir, args, {
    timeoutMs,
    timeoutHint: INTAKE_TIMEOUT_HINT,
  });
}

/** `runGitWithin` with the default timeout, for callers outside intake. */
export function runGit(
  repoDir: string,
  args: readonly string[],
  timeoutMs: number = GIT_TIMEOUT_MS,
): Promise<ProcessRun> {
  return runGitWithin(repoDir, args, timeoutMs);
}

/** Runs git and returns stdout, or null on a non-zero status or any failure. */
async function gitOrNull(
  repoDir: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string | null> {
  try {
    const run = await runGitWithin(repoDir, args, timeoutMs);
    return run.status === 0 ? run.stdout : null;
  } catch {
    return null;
  }
}

/**
 * Why a git call could not be run to completion: the message of the
 * `ProcessFailure`, which already carries what the runner lets a message say
 * about the call (git's own line, or for a call to a remote the reason in
 * fixed words).
 */
function failureReason(err: unknown): string {
  return err instanceof ProcessFailure ? err.message : "git did not run";
}

/** What the layout lookup at `dir` found: the checked top level, or why none. */
type LayoutResult = { toplevel: string } | { toplevel: null; reason: string };

/**
 * The top level of the work tree git finds from `dir`, once the repository it
 * found there passed the layout check of `gitDirProblem` (the check the
 * digest and the lint make). The paths come from one lookup that starts at
 * `dir`, so a git directory found by walking up is the one that is checked.
 * `toplevel` is null, with a reason that holds no argv, path or URL of its own,
 * when `dir` is not inside a work tree, git timed out, or git printed no
 * layout; the reason is git's own line where it said why it refused
 * (see {@link gitStderrLine}), and a fixed text where it said nothing. Needs a
 * git that knows `--path-format=absolute` (2.31 or newer).
 */
async function checkedLayout(
  dir: string,
  timeoutMs: number,
): Promise<LayoutResult> {
  let out: string;
  try {
    const run = await runGitWithin(dir, [...REPO_LAYOUT_ARGS], timeoutMs);
    if (run.status !== 0) {
      return {
        toplevel: null,
        reason: gitStderrLine(run.stderr) || "git refused it",
      };
    }
    out = run.stdout;
  } catch (err) {
    return { toplevel: null, reason: failureReason(err) };
  }
  const layout = parseRepoLayout(out);
  if (layout === null) {
    return { toplevel: null, reason: "git printed no layout" };
  }
  const problem = gitDirProblem(
    layout.toplevel,
    layout.gitDir,
    layout.commonDir,
  );
  if (problem !== null) {
    throw new IntakeError(
      "repo-invalid",
      `the repository at the current or given directory is not a plain git checkout: ${problem}`,
    );
  }
  return { toplevel: layout.toplevel };
}

/** True when `dir` or a directory above it holds a `.git` entry. */
function hasGitEntryAbove(dir: string): boolean {
  let at = path.resolve(dir);
  for (;;) {
    try {
      fs.lstatSync(path.join(at, ".git"));
      return true;
    } catch {
      // no entry here
    }
    const up = path.dirname(at);
    if (up === at) return false;
    at = up;
  }
}

/**
 * The git toplevel of `cwd`, or a `no-git-toplevel` or `repo-invalid` error.
 * A directory with a `.git` entry on the way up that git still gives no work
 * tree for (a refused layout, a timeout) is `repo-invalid`, not a hint to
 * pass `--repo`.
 */
export async function gitToplevel(
  cwd: string,
  timeoutMs: number,
): Promise<string> {
  const found = await checkedLayout(cwd, timeoutMs);
  if (found.toplevel === null) {
    if (hasGitEntryAbove(cwd)) {
      throw new IntakeError(
        "repo-invalid",
        `the current directory is not inside a git work tree (${found.reason})`,
      );
    }
    throw new IntakeError(
      "no-git-toplevel",
      "the current directory is not inside a git repository; pass --repo",
    );
  }
  return found.toplevel;
}

/**
 * The layout check for a `--repo` directory: a repository that fails it, and
 * a directory git gives no work tree for (a refused layout, a timeout), is
 * refused as `repo-invalid`. Without it the later git calls, which can work
 * in a repository `rev-parse --show-toplevel` refuses, would run against it.
 */
export async function requireCheckedRepo(
  repoDir: string,
  timeoutMs: number,
): Promise<void> {
  const found = await checkedLayout(repoDir, timeoutMs);
  if (found.toplevel === null) {
    throw new IntakeError(
      "repo-invalid",
      `--repo ${JSON.stringify(shownText(repoDir))} is not inside a git work tree (${found.reason})`,
    );
  }
}

const REMOTE_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

/**
 * The remote must be the plain name of a configured remote: never a URL, a
 * path, `.`, or anything git could read as an option. Refused values are not
 * echoed.
 */
export async function requireConfiguredRemote(
  repoDir: string,
  remote: string,
  timeoutMs: number,
): Promise<void> {
  if (!REMOTE_NAME_RE.test(remote)) {
    throw new IntakeError(
      "bad-remote",
      "--remote must be the name of a configured remote (letters, digits, '.', '_' and '-', not starting with '.' or '-'); a URL or a path is refused",
    );
  }
  const url = await gitOrNull(
    repoDir,
    ["config", "--get", `remote.${remote}.url`],
    timeoutMs,
  );
  if (url === null || url.trim() === "") {
    throw new IntakeError(
      "no-remote",
      `remote ${JSON.stringify(shownText(remote))} is not configured in this repository`,
    );
  }
}

const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const HEADS = "refs/heads/";

/**
 * A branch named on the command line must be a valid branch name that does
 * not start with `-`: `git check-ref-format --branch` decides, as for the
 * default branch read from the remote. A name that starts with `-` is refused
 * without calling git, so it cannot reach git as an option. Nothing is
 * fetched here: the name is settled before the first remote access.
 */
async function requireBranchName(
  repoDir: string,
  branch: string,
  timeoutMs: number,
): Promise<void> {
  const named =
    branch !== "" && !branch.startsWith("-")
      ? await gitOrNull(
          repoDir,
          ["check-ref-format", "--branch", branch],
          timeoutMs,
        )
      : null;
  if (named === null || named.trim() !== branch) {
    throw new IntakeError(
      "bad-branch",
      "--branch does not name a branch under " +
        `${HEADS} that git accepts and that does not start with '-'; refused`,
    );
  }
}

/**
 * The remote's default branch, read from the remote's own HEAD symref and
 * validated: it must sit under `refs/heads/`, must not start with `-` and
 * must be a valid branch name.
 */
export async function remoteDefaultBranch(
  repoDir: string,
  remote: string,
  timeoutMs: number,
): Promise<string> {
  let out: string;
  try {
    const run = await runRemoteWithin(
      repoDir,
      ["ls-remote", "--symref", "--end-of-options", remote, "HEAD"],
      timeoutMs,
    );
    if (run.status !== 0) {
      throw new ProcessFailure(
        "spawn",
        `git ls-remote exited with status ${run.status}${run.why}`,
      );
    }
    out = run.stdout;
  } catch (err) {
    throw new IntakeError(
      "no-remote",
      `remote ${JSON.stringify(shownText(remote))} cannot be read: ${failureReason(err)}`,
    );
  }
  const m = /^ref:\s+(\S+)\s+HEAD\s*$/m.exec(out);
  if (!m) {
    throw new IntakeError(
      "no-default-branch",
      `remote ${JSON.stringify(shownText(remote))} names no default branch`,
    );
  }
  const target = m[1]!;
  const branch = target.startsWith(HEADS) ? target.slice(HEADS.length) : "";
  const named =
    branch !== "" && !branch.startsWith("-")
      ? await gitOrNull(
          repoDir,
          ["check-ref-format", "--branch", branch],
          timeoutMs,
        )
      : null;
  if (named === null || named.trim() !== branch) {
    throw new IntakeError(
      "bad-default-branch",
      `the HEAD of remote ${JSON.stringify(shownText(remote))} does not name a branch under ${HEADS}; refused`,
    );
  }
  return branch;
}

/**
 * The commit id in the content of a FETCH_HEAD written by a fetch of
 * `refs/heads/<branch>`: exactly one entry, for-merge, that describes this
 * branch.
 */
export function parseFetchHead(content: string, branch: string): string {
  const failed = (why: string): IntakeError =>
    new IntakeError(
      "fetch-failed",
      `cannot fetch ${JSON.stringify(shownText(branch))}: ${why}`,
    );
  const entries = content.split("\n").filter((l) => l !== "");
  if (entries.length !== 1) {
    throw failed(`FETCH_HEAD holds ${entries.length} entries, expected one`);
  }
  const [sha = "", mergeFlag = "", description = ""] = entries[0]!.split("\t");
  if (!COMMIT_RE.test(sha)) throw failed("FETCH_HEAD holds no commit id");
  if (mergeFlag !== "") throw failed("FETCH_HEAD entry is not for merge");
  if (!description.startsWith(`branch '${branch}' of `)) {
    throw failed("FETCH_HEAD does not describe the requested branch");
  }
  return sha;
}

/**
 * The commit at the head of `refs/heads/<branch>` on `remote`. Only the full
 * ref name is fetched, so a tag of the same name cannot be picked; no local
 * ref is written, no tag is fetched, nothing is pruned; the sha is taken from
 * the one line FETCH_HEAD holds and peeled to a commit. `--write-fetch-head`
 * is passed explicitly so a repo-local `fetch.writeFetchHEAD=false` cannot
 * leave a stale FETCH_HEAD standing in for this fetch.
 */
export async function remoteHeadCommit(
  repoDir: string,
  remote: string,
  branch: string,
  timeoutMs: number,
): Promise<string> {
  const failed = (why: string): IntakeError =>
    new IntakeError(
      "fetch-failed",
      `cannot fetch ${JSON.stringify(shownText(branch))} from ${JSON.stringify(shownText(remote))}: ${why}`,
    );
  let fetchHead: string;
  try {
    const fetched = await runRemoteWithin(
      repoDir,
      [
        "-c",
        "gc.auto=0",
        "-c",
        "maintenance.auto=false",
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-prune",
        "--refmap=",
        "--write-fetch-head",
        "--end-of-options",
        remote,
        `${HEADS}${branch}`,
      ],
      timeoutMs,
    );
    if (fetched.status !== 0) {
      throw failed(
        `git fetch exited with status ${fetched.status}${fetched.why}`,
      );
    }
    const where = await runGitWithin(
      repoDir,
      ["rev-parse", "--git-path", "FETCH_HEAD"],
      timeoutMs,
    );
    if (where.status !== 0) throw failed("FETCH_HEAD cannot be located");
    try {
      fetchHead = fs.readFileSync(
        path.resolve(repoDir, where.stdout.trim()),
        "utf8",
      );
    } catch {
      throw failed("FETCH_HEAD cannot be read");
    }
  } catch (err) {
    if (err instanceof IntakeError) throw err;
    throw failed(failureReason(err));
  }
  const sha = parseFetchHead(fetchHead, branch);
  const peeled = await gitOrNull(
    repoDir,
    ["rev-parse", "--verify", `${sha}^{commit}`],
    timeoutMs,
  );
  const commit = peeled?.trim() ?? "";
  if (!COMMIT_RE.test(commit)) throw failed("the fetched object is no commit");
  return commit;
}

/**
 * The commit `base_commit` and `commands_ref` are set to: the head of the
 * integration branch. Without `branch` that is the remote's default branch,
 * read from its own HEAD symref; with it, the named branch, validated before
 * anything is fetched. No commit is ever taken from an option.
 */
export async function remoteBaseCommit(
  repoDir: string,
  remote: string,
  timeoutMs: number,
  branch?: string,
): Promise<string> {
  await requireConfiguredRemote(repoDir, remote, timeoutMs);
  if (branch !== undefined) await requireBranchName(repoDir, branch, timeoutMs);
  const name =
    branch ?? (await remoteDefaultBranch(repoDir, remote, timeoutMs));
  return remoteHeadCommit(repoDir, remote, name, timeoutMs);
}
