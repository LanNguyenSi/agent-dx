import { execFileSync } from "node:child_process";
import path from "node:path";
import type { RunGit } from "./types.js";

/**
 * Output cap (bytes) for a single git invocation. Node's own default for
 * `execFileSync` is 1 MiB, and exceeding it surfaces as an ENOBUFS failure,
 * i.e. the caller sees "git failed" for a perfectly healthy repository.
 * `sources-fresh` reads whole doc blobs (`git show <sha>:<path>`) to compare
 * frontmatter timestamps, and an OKF doc larger than 1 MiB is unusual but
 * entirely legal, so the cap is raised well past any plausible doc size. It
 * is deliberately still a cap and not `Infinity`: a runaway git invocation
 * should fail loudly (every caller of `runGit` and `runGitRaw` gets null,
 * which it treats as "not assessable"; `readBlob` reports it as over the
 * limit) rather than grow the process heap without bound.
 */
export const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;

/** Time limit (ms) for a single git invocation when nothing overrides it. */
const DEFAULT_GIT_TIMEOUT_MS = 60_000;

/**
 * The time limit for one git invocation: `OKF_KIT_GIT_TIMEOUT_MS` when it is a
 * positive whole number of milliseconds written in digits, else the default.
 * Any other value counts as unset.
 */
function gitTimeoutMs(): number {
  const raw = process.env.OKF_KIT_GIT_TIMEOUT_MS ?? "";
  const value = /^\d+$/.test(raw) ? Number(raw) : 0;
  return Number.isSafeInteger(value) && value > 0
    ? value
    : DEFAULT_GIT_TIMEOUT_MS;
}

/**
 * Environment variables that change how git parses a pathspec. Rules hand
 * git `:(literal)` pathspecs for `sources` entries; an inherited
 * GIT_LITERAL_PATHSPECS=1 (set, for example, for hooks run under
 * `git --literal-pathspecs commit`) would disable that magic and make every
 * source look untracked. GIT_ICASE_PATHSPECS changes how a `:(literal)`
 * pathspec matches; GIT_GLOB_PATHSPECS and GIT_NOGLOB_PATHSPECS leave it
 * alone, but git refuses them combined with each other or with the literal
 * variable. All four are dropped from the child environment so pathspec
 * interpretation does not depend on the caller. The global
 * `--literal-pathspecs` option is not used instead: git refuses it combined
 * with GIT_GLOB_PATHSPECS.
 */
const PATHSPEC_ENV_VARS = [
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
] as const;

/**
 * Copy of `env` without the pathspec-mode variables in PATHSPEC_ENV_VARS.
 */
function gitChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...env };
  for (const name of PATHSPEC_ENV_VARS) {
    delete childEnv[name];
  }
  return childEnv;
}

/**
 * One `git` attempt, classified. The classification is for `readBlob`, which
 * has to name WHY a blob did not come back; `runGit` and `runGitRaw` collapse
 * every non-`ok` outcome to `null`, exactly as before this type existed.
 */
type GitAttempt =
  /** git exited 0 within the output cap; `stdout` is exactly what it wrote. */
  | { kind: "ok"; stdout: string }
  /** git output passed MAX_GIT_OUTPUT_BYTES (node killed the read at the cap). */
  | { kind: "too-large" }
  /** git ran and exited non-zero; `exit` is the code it exited with. */
  | { kind: "refused"; exit: number }
  /** git could not be consulted at all (binary missing, killed by a signal). */
  | { kind: "unavailable" };

/**
 * Runs `git <args>`, classified (see `GitAttempt`). stderr is discarded (git's
 * own "fatal: not a git repository" etc. text is an expected, silent signal
 * here, not something to surface). The child runs with gitChildEnv(), so
 * pathspec parsing ignores the caller's pathspec-mode variables.
 *
 * A call that passes the time limit (`gitTimeoutMs`) is ended with SIGKILL and
 * THROWS instead of returning a `GitAttempt`: a cut-off call says nothing about
 * the repository, so no caller may read it as "not assessable", "no such ref"
 * or "nothing found". The CLI turns the error into exit 2. The limit covers the
 * git process itself, not processes git started.
 */
function execGit(args: string[], cwd: string): GitAttempt {
  const timeout = gitTimeoutMs();
  try {
    // The scanned repository is untrusted input, so the child does not start
    // there: on Windows, Node (libuv) looks for `git.com` and `git.exe` in the
    // child's current directory before PATH, and a repository that ships one
    // would have it run by every `check`. The child starts in the directory
    // of the running node binary instead, because only someone who can
    // replace node itself can write there. `-C` points git
    // at the repository; relative pathspecs stay relative to it. A relative
    // `cwd` is resolved here, against this process's directory as before,
    // because the child no longer shares it.
    const stdout = execFileSync("git", ["-C", path.resolve(cwd), ...args], {
      cwd: path.dirname(process.execPath),
      env: gitChildEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
      timeout,
      killSignal: "SIGKILL",
    });
    return { kind: "ok", stdout };
  } catch (error) {
    const err = error as { code?: unknown; status?: unknown };
    if (err.code === "ETIMEDOUT") {
      // Past a leading global option (`--no-optional-locks`).
      const subcommand = args.find((arg) => !arg.startsWith("-"));
      throw new Error(
        `git ${subcommand} did not finish within ${timeout} ms and was stopped (set OKF_KIT_GIT_TIMEOUT_MS to change the limit)`,
      );
    }
    if (err.code === "ENOBUFS") return { kind: "too-large" };
    if (typeof err.status === "number")
      return { kind: "refused", exit: err.status };
    return { kind: "unavailable" };
  }
}

/**
 * Default RunGit implementation: shells out to the real `git` binary and
 * returns trimmed stdout (see `execGit` for the failure contract). Any
 * failure (including output past MAX_GIT_OUTPUT_BYTES) resolves to null
 * instead of throwing; only a call past the time limit throws.
 */
export const runGit: RunGit = (args, cwd) => {
  const attempt = execGit(args, cwd);
  return attempt.kind === "ok" ? attempt.stdout.trim() : null;
};

/**
 * Like `runGit`, but returns stdout UNTRIMMED. File content read through
 * `git show <rev>:<path>` needs it: trimming would drop the first line's
 * indentation and any trailing blank lines, and line numbers (which the
 * citation-drift check maps through `git diff -U0` hunks) must count every
 * line of the real file. Any failure (including output past
 * MAX_GIT_OUTPUT_BYTES) resolves to null, and a call past the time limit
 * throws, as for `runGit`.
 */
export const runGitRaw: RunGit = (args, cwd) => {
  const attempt = execGit(args, cwd);
  return attempt.kind === "ok" ? attempt.stdout : null;
};

/**
 * The outcome of reading one `<rev>:<path>` blob, with the reason for a
 * failure told apart (see `readBlob`).
 */
export type BlobRead =
  | { kind: "ok"; content: string }
  /**
   * The blob exists at the rev and its content passed
   * MAX_GIT_OUTPUT_BYTES: git streamed it up to the cap.
   */
  | { kind: "over-limit" }
  /** The path does not exist at the rev. */
  | { kind: "missing" }
  /** git could not answer, or refused for a reason that is not "absent". */
  | { kind: "failed" };

/**
 * Reads `<rev>:<path>` (given as one spec, `git cat-file` spelling) and says
 * why when nothing came back: a blob over the output cap, a path absent at
 * the rev and a git failure for another reason are three answers, and a
 * caller reporting them must not offer one for another.
 *
 * The classification costs git calls only where it has to: the happy path is
 * the single `cat-file blob`, and `cat-file` failing with ENOBUFS after
 * streaming exactly MAX_GIT_OUTPUT_BYTES bytes IS the over-limit signal (no
 * size lookup up front, so small blobs -- every blob a run normally reads --
 * stay at one process). Only a refusal (git exited non-zero) spends a second
 * process, `git rev-parse --verify --quiet` on the same spec: it resolves a
 * `<rev>:<path>` name through the trees WITHOUT reading the blob, so exit 0
 * means the object is there and the read failed for another reason, exit 1
 * means the name resolves to nothing (no such path at the rev), and any
 * further failure leaves the answer "git could not say".
 *
 * `missing` therefore also covers a `<rev>` that is itself absent: `rev-parse
 * --verify --quiet` exits 1 for a `<rev>:<path>` whose rev does not resolve,
 * so readBlob cannot tell "no such path at a real rev" from "no such rev".
 * Every caller resolves the base rev FIRST (see `resolveBaseCommit`, which
 * turns a ref that names no commit into a UsageError) before asking for a
 * blob, so a `missing` here always means the PATH is absent at a rev that
 * does exist.
 */
export function readBlob(cwd: string, spec: string): BlobRead {
  const read = execGit(["cat-file", "blob", spec], cwd);
  if (read.kind === "ok") return { kind: "ok", content: read.stdout };
  if (read.kind === "too-large") return { kind: "over-limit" };
  if (read.kind !== "refused") return { kind: "failed" };
  const probe = execGit(["rev-parse", "--verify", "--quiet", spec], cwd);
  if (probe.kind === "ok") return { kind: "failed" };
  return probe.kind === "refused" && probe.exit === 1
    ? { kind: "missing" }
    : { kind: "failed" };
}

/**
 * Resolves the git work tree root containing `startDir`, or undefined when
 * `startDir` is not inside a git work tree (or git is unavailable). Used to
 * auto-fill --repo-root when the CLI flag is omitted.
 */
export function detectRepoRoot(
  startDir: string,
  git: RunGit = runGit,
): string | undefined {
  const result = git(["rev-parse", "--show-toplevel"], startDir);
  return result ? result : undefined;
}
