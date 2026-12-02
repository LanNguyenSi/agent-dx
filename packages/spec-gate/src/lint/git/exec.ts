/**
 * The one place the lint starts `git`: argument list, no shell, a scrubbed
 * environment, a timeout and an output cap. The caller gets the exit status
 * and stdout; git's stderr, the argument list and every path stay inside
 * this file, so no message built from a failure can leak them.
 */
import { spawnSync } from "node:child_process";
import {
  applyGitSwitches,
  gitConfigOverrides,
} from "../../canonical/git-hardening.js";

export const GIT_TIMEOUT_MS = 30_000;
export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export type LintGitCode =
  | "git-failed"
  | "output-too-large"
  | "ref-invalid"
  | "ref-unresolvable"
  | "not-a-commit"
  | "no-merge-base"
  | "path-invalid"
  | "path-missing"
  | "path-not-regular"
  | "path-not-utf8"
  | "object-unreadable";

/**
 * A failed git read. `message` is fixed text per code: it never holds git's
 * stderr, an argument or a path, so it may go into a finding as it is.
 */
export class LintGitError extends Error {
  readonly code: LintGitCode;

  constructor(code: LintGitCode, message: string) {
    super(message);
    this.name = "LintGitError";
    this.code = code;
  }
}

/**
 * The environment of a git call: the caller's, without any `GIT_*`
 * variable (a leaked `GIT_DIR` would point the call at another
 * repository), plus switches that keep the read local and exact (no replace
 * refs, no lazy fetch, no grafts).
 */
export function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  applyGitSwitches(env);
  return env;
}

export interface GitRun {
  status: number;
  stdout: Buffer;
}

/**
 * Runs `git -C <cwd> <config overrides> <args>`; `timeoutMs` is the default
 * except in a test that proves the time limit. A git that cannot start, does
 * not finish in time, is stopped by a signal or writes more than the cap is
 * a `LintGitError`; a non-zero exit is not: the caller decides what an exit
 * status means for its question. A signal never becomes an exit status: a
 * killed `merge-base --is-ancestor` must not read as "not an ancestor".
 */
export function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs: number = GIT_TIMEOUT_MS,
): GitRun {
  const run = spawnSync("git", ["-C", cwd, ...gitConfigOverrides(), ...args], {
    env: gitEnv(),
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: MAX_OUTPUT_BYTES,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (run.error) {
    const code = (run.error as NodeJS.ErrnoException).code;
    if (code === "ENOBUFS") {
      throw new LintGitError(
        "output-too-large",
        "git wrote more than the lint reads",
      );
    }
    throw new LintGitError(
      "git-failed",
      "git could not be run or did not finish in time",
    );
  }
  if (run.status === null) {
    throw new LintGitError("git-failed", "git was stopped before it finished");
  }
  return { status: run.status, stdout: run.stdout };
}

/** What `git check-ignore` says about one path of the repository. */
export type IgnoreVerdict =
  | { ignored: false }
  | {
      ignored: true;
      /** The ignore file the matching rule is in, printable and capped; `null` when git named none. */
      source: string | null;
      /** The 1-based line of the rule in `source`, or `null`. */
      line: number | null;
      /** The matching pattern, printable and capped; `null` when git named none. */
      pattern: string | null;
    };

const IGNORE_TEXT_MAX = 200;

/** `/` separated names of letters, digits, `.`, `_` and `-`, the first not starting with a dash. */
const SAFE_PATH_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]*(\/[A-Za-z0-9._-]+)*$/;

/** Text from git for a message: control characters become `?`, the length is capped. */
function printableCapped(text: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f]/g, "?");
  return clean.length > IGNORE_TEXT_MAX
    ? `${clean.slice(0, IGNORE_TEXT_MAX)}...`
    : clean;
}

/**
 * Whether git would ignore `repoPath` (a path relative to `repo`, the
 * top level of the work tree, written behind `--`) and by which rule. The
 * verdict is the exit status of a plain `check-ignore -q`: 0 ignored, 1 not
 * ignored, anything else a `LintGitError`. It is never `--no-index`, so a
 * path that is tracked is not ignored, as for `git add`. Only an ignored
 * path is asked a second time, with `-v`, for the rule; an answer that
 * cannot be read as source, line and pattern still counts as ignored, with
 * no rule named.
 */
export function checkIgnore(repo: string, repoPath: string): IgnoreVerdict {
  // Only plain names: `check-ignore` reads a path as a pathspec, so a colon
  // (pathspec magic), a glob character or a leading dash must never reach it.
  if (
    !SAFE_PATH_RE.test(repoPath) ||
    repoPath.split("/").some((part) => part === "." || part === "..")
  ) {
    throw new LintGitError("path-invalid", "a repository path is not valid");
  }
  const plain = runGit(repo, ["check-ignore", "-q", "--", repoPath]);
  if (plain.status === 1) return { ignored: false };
  if (plain.status !== 0) {
    throw new LintGitError(
      "git-failed",
      "git could not check the ignore rules",
    );
  }
  const verbose = runGit(repo, ["check-ignore", "-v", "--", repoPath]);
  const none = { ignored: true, source: null, line: null, pattern: null };
  if (verbose.status !== 0) return none;
  // `<source>:<line>:<pattern>` TAB `<path>`; the path is the one asked for,
  // which has no character git would quote, and the first `:<digits>:` ends
  // the source.
  const out = verbose.stdout.toString("utf8").replace(/\r?\n$/, "");
  const tab = out.lastIndexOf("\t");
  const parsed = /^(.*?):(\d+):(.*)$/s.exec(tab < 0 ? "" : out.slice(0, tab));
  if (parsed === null) return none;
  const line = Number(parsed[2]);
  if (!Number.isSafeInteger(line) || line < 1) return none;
  return {
    ignored: true,
    source: parsed[1] === "" ? null : printableCapped(parsed[1]!),
    line,
    pattern: parsed[3] === "" ? null : printableCapped(parsed[3]!),
  };
}

/** `source:line (pattern)` for a message, as far as git named it. */
export function describeIgnore(
  verdict: Extract<IgnoreVerdict, { ignored: true }>,
): string {
  const where =
    verdict.source === null
      ? "an ignore rule"
      : verdict.line === null
        ? verdict.source
        : `${verdict.source}:${verdict.line}`;
  return verdict.pattern === null
    ? where
    : `${where} (pattern ${verdict.pattern})`;
}
