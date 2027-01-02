/**
 * The one place the lint starts `git`: it hands the call to the shared git
 * runner (`../../git/runner.ts`: an absolute git from `PATH`, a child that
 * starts outside the repository, a scrubbed environment, a timeout and an
 * output cap) and maps what comes back to `LintGitError`. The caller gets the
 * exit status and stdout. git's stderr is asked for and read nowhere in this
 * file: `spawnSync` bounds it only by killing the child, so a lint read behind
 * a git that writes a great deal of stderr would fail where it succeeds now,
 * and every message here is fixed text per code, because it goes into a
 * finding of the report. The reason git itself gives is shown where a verb
 * reports a git failure on its own (the digest, intake); the lint rules do not.
 */
import {
  GIT_TIMEOUT_MS,
  GitTimeoutSettingError,
  defaultGitTimeoutMs,
} from "../../git/timeout.js";
import { isRepoPath } from "../../git/repo-path.js";
import {
  holdsToken,
  maskUnsafe,
  readToken,
  TOKEN_VARIABLE,
} from "../../token-variable.js";
import {
  MAX_OUTPUT_BYTES,
  ProcessFailure,
  gitEnv as runnerGitEnv,
  runGitSync,
} from "../../git/runner.js";

export { GIT_TIMEOUT_MS, MAX_OUTPUT_BYTES };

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
  return runnerGitEnv();
}

export interface GitRun {
  status: number;
  stdout: Buffer;
}

/**
 * Runs `git -C <cwd> <config overrides> <args>`; `timeoutMs` is
 * `SPEC_GATE_GIT_TIMEOUT` or 30 seconds unless a test that proves the time
 * limit passes one. A git that cannot start, does not finish in time, is
 * stopped by a signal or writes more than the cap is a `LintGitError`; a
 * non-zero exit is not: the caller decides what an exit status means for its
 * question. A signal never becomes an exit status: a killed `merge-base
 * --is-ancestor` must not read as "not an ancestor".
 */
export function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs?: number,
): GitRun {
  let limit: number;
  try {
    limit = timeoutMs ?? defaultGitTimeoutMs();
  } catch (err) {
    // The setting is checked before a verb's first call; this is the same
    // refusal for a caller that reaches git without that check.
    if (err instanceof GitTimeoutSettingError) {
      throw new LintGitError("git-failed", err.message);
    }
    throw err;
  }
  try {
    const run = runGitSync(cwd, args, { timeoutMs: limit });
    return { status: run.status, stdout: run.stdout };
  } catch (err) {
    if (!(err instanceof ProcessFailure)) throw err;
    if (err.kind === "output") {
      throw new LintGitError(
        "output-too-large",
        "git wrote more than the lint reads",
      );
    }
    if (err.kind === "timeout" || err.kind === "signal") {
      // fixed text: a timeout names the limit and the knob, never an
      // argument or a path
      throw new LintGitError("git-failed", err.message);
    }
    throw new LintGitError(
      "git-failed",
      "git could not be run or did not finish in time",
    );
  }
}

/** What `git check-ignore` says about one path of the repository. */
export type IgnoreVerdict =
  | { ignored: false }
  | {
      ignored: true;
      /** The ignore file the matching rule is in, as `shownField` gives it; `null` when git named none. */
      source: string | null;
      /** The 1-based line of the rule in `source`, or `null`. */
      line: number | null;
      /** The matching pattern, as `shownField` gives it; `null` when git named none. */
      pattern: string | null;
    };

const IGNORE_TEXT_MAX = 200;

/** What stands for a field of an ignore rule that holds the token. */
const IGNORE_TEXT_WITHHELD = `(withheld: it holds ${TOKEN_VARIABLE})`;

/**
 * A field of an ignore rule for a message. One that holds the token of the
 * environment (see `holdsToken`) is replaced by fixed words, and it is asked
 * about the text as git wrote it, before anything changes it. Otherwise
 * control, format and separator characters become `?` and the length is
 * capped.
 */
function shownField(text: string): string {
  if (holdsToken(text, readToken(process.env))) return IGNORE_TEXT_WITHHELD;
  const clean = maskUnsafe(text);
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
  if (!isRepoPath(repoPath)) {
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
  // `core.quotePath=false`: git would write each non-ASCII byte of the source
  // path as an octal escape, and no form of the token would be found in it.
  const verbose = runGit(repo, [
    "-c",
    "core.quotePath=false",
    "check-ignore",
    "-v",
    "--",
    repoPath,
  ]);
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
    source: parsed[1] === "" ? null : shownField(parsed[1]!),
    line,
    pattern: parsed[3] === "" ? null : shownField(parsed[3]!),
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
