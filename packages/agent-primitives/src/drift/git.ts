import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import {
  boundedCommand,
  boundedSpawnOptions,
  endGroupIfAbnormal,
  isTimeoutError,
} from "../bounded-spawn.js";
import { UsageError } from "../envelope.js";
import {
  gitChildCwd,
  gitDirArgs,
  withoutRepoSelectionEnv,
} from "../git-env.js";

/** Generous enough for a whole-repo diff or a doc file's contents without
 * truncating mid-line; this is a prototype tool run against one task-sized
 * range, not a bulk cross-repo scan. */
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export interface GitRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  /** Set when the run ended because `timeoutMs` passed. */
  timedOut?: true;
}

/** Runs `git <args>` on the repository at `cwd` (`-C`; the child itself
 * starts beside the node binary, see `gitChildCwd`), synchronously. Never throws: a spawn
 * failure (git missing, cwd unreadable) comes back as `error` instead,
 * the same shape doctor's own `runWorktreeList` uses for its synchronous
 * git calls.
 *
 * With `timeoutMs` the run is bounded: git gets a process group of its own
 * and, when the bound passes, git and everything it started are killed (see
 * `bounded-spawn.ts`); the result then carries `timedOut` and an `error`, and
 * a `status` that is null, or git's own when git had already exited and only
 * a descendant still held the pipes. Without it the run is unbounded, as it
 * always was. */
export function runGit(
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  timeoutMs?: number,
): GitRunResult {
  try {
    const run =
      timeoutMs !== undefined
        ? boundedCommand("git", gitDirArgs(cwd, args))
        : { command: "git", args: gitDirArgs(cwd, args) };
    const result = spawnSync(run.command, run.args, {
      cwd: gitChildCwd(),
      ...(env !== undefined ? { env } : {}),
      ...(timeoutMs !== undefined ? boundedSpawnOptions(timeoutMs) : {}),
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
    } as SpawnSyncOptions & { encoding: "utf8" });
    if (timeoutMs !== undefined) endGroupIfAbnormal(result);
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      ...(result.error !== undefined ? { error: result.error.message } : {}),
      ...(isTimeoutError(result.error) ? { timedOut: true as const } : {}),
    };
  } catch (err) {
    return {
      status: null,
      stdout: "",
      stderr: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** The limit of one git call of `drift` and `hygiene`: five minutes, the
 * value `GIT_BOUND_MS` of the worktree commands has (not imported, since
 * `worktree/git.ts` imports this module). It bounds one call, never a
 * command as a whole. */
export const GIT_CALL_LIMIT_MS = 300_000;

export interface GuardedGitOptions {
  /** The command the timeout error names. */
  command: "drift" | "hygiene";
  /** Test seam: the limit of one call (default `GIT_CALL_LIMIT_MS`). */
  timeoutMs?: number;
  /** Hand the caller's `GIT_INDEX_FILE` to git, for a comparison with the
   * index: in a `git commit` hook it names the index the commit is made
   * from. */
  keepIndexFile?: boolean;
}

/** One git call on the repository a `guardedGit` runner was made for. */
export type GitRun = (args: readonly string[]) => GitRunResult;

/**
 * The runner every git call of `drift` and `hygiene` goes through, so the
 * rules of both commands hold in one place:
 *
 * - git answers about the repository at `cwd`: the variables that choose a
 *   repository, work tree, index, object store or ref format are not
 *   handed on (`GIT_INDEX_FILE` only with `keepIndexFile`), nor are the
 *   pathspec switches;
 * - no program named in `core.fsmonitor` is started;
 * - a path with a non-ASCII character is printed as it is, not quoted
 *   (git's default); a diff header still quotes one with a quote, a
 *   backslash or a control character, which `parseDiff.ts` reads;
 * - `git grep` adds no column, which would hide a comment without a sign;
 * - the call is bounded, and a call that the limit ended throws a
 *   `UsageError` naming the subcommand and the limit. It never comes back
 *   as a result, which a caller could read as "no such revision", "no such
 *   file" or a warning.
 */
export function guardedGit(cwd: string, options: GuardedGitOptions): GitRun {
  const timeoutMs = options.timeoutMs ?? GIT_CALL_LIMIT_MS;
  const env = withoutRepoSelectionEnv();
  const indexFile = process.env.GIT_INDEX_FILE;
  if (options.keepIndexFile === true && indexFile !== undefined) {
    env.GIT_INDEX_FILE = indexFile;
  }
  return (args) => {
    const result = runGit(
      cwd,
      [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.quotePath=false",
        "-c",
        "grep.column=false",
        ...args,
      ],
      env,
      timeoutMs,
    );
    if (result.timedOut === true) {
      const subcommand = args.find((arg) => !arg.startsWith("-")) ?? "";
      throw new UsageError(
        `${options.command}: git ${subcommand} did not finish within the limit of ${String(timeoutMs / 1000)} s per git call and was stopped`,
      );
    }
    return result;
  };
}

/** `runGit` with stdout kept as the bytes git wrote. */
export interface GitBytesResult {
  status: number | null;
  stdout: Buffer;
  stderr: string;
  error?: string;
  /** Set when the run ended because `timeoutMs` passed. */
  timedOut?: true;
}

/**
 * `runGit`, except that stdout comes back as the bytes git wrote, not
 * decoded: a path or a ref name git prints is then the one the file system
 * holds, where decoding would turn a byte that is not UTF-8 into U+FFFD and
 * name another entry. `input`, when given, is the child's whole stdin.
 * `timeoutMs` bounds the run exactly as it does for `runGit`.
 */
export function runGitBytes(
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  input?: Buffer,
  timeoutMs?: number,
): GitBytesResult {
  try {
    const run =
      timeoutMs !== undefined
        ? boundedCommand("git", gitDirArgs(cwd, args))
        : { command: "git", args: gitDirArgs(cwd, args) };
    const result = spawnSync(run.command, run.args, {
      cwd: gitChildCwd(),
      ...(env !== undefined ? { env } : {}),
      ...(input !== undefined ? { input } : {}),
      ...(timeoutMs !== undefined ? boundedSpawnOptions(timeoutMs) : {}),
      maxBuffer: GIT_MAX_BUFFER,
    } as SpawnSyncOptions);
    if (timeoutMs !== undefined) endGroupIfAbnormal(result);
    return {
      status: result.status,
      stdout: (result.stdout ?? Buffer.alloc(0)) as Buffer,
      stderr: ((result.stderr ?? Buffer.alloc(0)) as Buffer).toString("utf8"),
      ...(result.error !== undefined ? { error: result.error.message } : {}),
      ...(isTimeoutError(result.error) ? { timedOut: true as const } : {}),
    };
  } catch (err) {
    return {
      status: null,
      stdout: Buffer.alloc(0),
      stderr: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** True only when `rev` resolves to a real commit in the repo at `cwd`.
 * Used to turn a bad `--base`/`--head` into a usage error before any diff
 * or grep runs, rather than letting git's own exit code surface as an
 * opaque `error`. */
export function revExists(cwd: string, rev: string): boolean {
  const result = runGit(cwd, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${rev}^{commit}`,
  ]);
  return result.error === undefined && result.status === 0;
}

/** The full commit SHA `rev` resolves to, or `undefined` when it does not
 * resolve to a commit. */
export function resolveCommit(git: GitRun, rev: string): string | undefined {
  const result = git(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
  if (result.error !== undefined || result.status !== 0) return undefined;
  const sha = result.stdout.trim();
  return sha === "" ? undefined : sha;
}

/** Outcome of `git merge-base a b`: the SHA, or why there is none.
 * `no-common-ancestor` is git's exit 1; `error` is any other failure. */
export type MergeBaseResult =
  | { sha: string }
  | { sha?: undefined; reason: "no-common-ancestor" | "error"; detail: string };

/** The best common ancestor of two commits, or the reason there is none. */
export function mergeBase(git: GitRun, a: string, b: string): MergeBaseResult {
  const result = git(["merge-base", a, b]);
  if (result.error !== undefined) {
    return { reason: "error", detail: result.error };
  }
  if (result.status === 0) {
    const sha = result.stdout.trim();
    if (sha !== "") return { sha };
    return { reason: "no-common-ancestor", detail: "" };
  }
  if (result.status === 1) {
    return { reason: "no-common-ancestor", detail: result.stderr.trim() };
  }
  return {
    reason: "error",
    detail: `git exited ${String(result.status)}: ${result.stderr.trim()}`,
  };
}

/** True when the repository is a shallow clone. */
export function isShallowRepository(git: GitRun): boolean {
  const result = git(["rev-parse", "--is-shallow-repository"]);
  return (
    result.error === undefined &&
    result.status === 0 &&
    result.stdout.trim() === "true"
  );
}

/** `git diff --no-color -U0 base..head`: zero context lines, so every
 * line in a hunk is either removed or added, never carried context -
 * exactly what the line-number bookkeeping in `parseDiff.ts` assumes.
 * `drift()` passes the merge-base as `base`, so the diff is the change
 * the head side made, never the other side's later commits.
 *
 * No diff program the repository or the environment names is run:
 * `--no-ext-diff` covers `diff.external`, `diff.<driver>.command` and
 * `GIT_EXTERNAL_DIFF`, `--no-textconv` covers `diff.<driver>.textconv`,
 * and `--submodule=short` (git's default) keeps `diff.submodule=diff` from
 * starting a second `git diff` in a submodule, which takes neither flag.
 * The header prefixes are given, so no `diff.noprefix`,
 * `diff.mnemonicPrefix`, `diff.srcPrefix` or `diff.dstPrefix` changes the
 * paths `parseDiff.ts` reads. `--inter-hunk-context=0` keeps
 * `diff.interHunkContext` from merging hunks and showing the context
 * lines between them, which `parseDiff.ts` does not count and so would
 * shift the line of every removal after the first in a merged hunk. */
export function diffText(
  git: GitRun,
  base: string,
  head: string,
): GitRunResult {
  return git([
    "diff",
    "--no-color",
    "-U0",
    "--inter-hunk-context=0",
    "--no-ext-diff",
    "--no-textconv",
    "--submodule=short",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    `${base}..${head}`,
  ]);
}

/** The content of `filePath` as it existed at `rev`, or `undefined` when
 * the path does not exist there (or git could not read it for any other
 * reason). */
export function showFile(
  git: GitRun,
  rev: string,
  filePath: string,
): string | undefined {
  const result = git(["show", `${rev}:${filePath}`]);
  if (result.error !== undefined || result.status !== 0) return undefined;
  return result.stdout;
}

/**
 * `git grep -n -w -F -z -e <name> <rev> -- <pathspecs>`: every tracked
 * line at `rev` containing `name` as a whole word (never a substring of a
 * longer identifier), restricted to the given pathspecs. Only tracked
 * content at `rev` is ever visited, so untracked files and anything under
 * an ignored directory (`node_modules`, ...) are excluded without any
 * extra filtering here. A file git treats as binary is named once, without
 * its lines. The output is NUL-separated (`-z`, see `parseGrepOutput`,
 * which reads both forms). Exit code `0` = at least one
 * match, `1` = none (both are a normal outcome); anything else is a real
 * git error, which the caller must not read as "no match".
 */
export function grepIdentifier(
  git: GitRun,
  rev: string,
  name: string,
  pathspecs: readonly string[],
): GitRunResult {
  // The scan pathspecs are globs: the runner drops the ambient
  // GIT_*_PATHSPECS switches, which would make git grep match none of them
  // and exit 1, which reads as "no site".
  return git([
    "grep",
    "--no-color",
    "-n",
    "-w",
    "-F",
    "-z",
    "-e",
    name,
    rev,
    "--",
    ...pathspecs,
  ]);
}
