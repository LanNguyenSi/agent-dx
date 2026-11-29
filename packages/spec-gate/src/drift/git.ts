/**
 * The git read of the drift check, through the same hardened runner the
 * lint and the closing check use: an argument list (no shell), a scrubbed
 * environment, a timeout and an output cap. Nothing here fetches or writes,
 * and only full commit ids reach git.
 */
import { COMMIT_RE } from "../formats/validate.js";
import { LintGitError, runGit } from "../lint/git/exec.js";

/**
 * The paths that differ between the trees of two commits, relative to the
 * repository root. Rename detection is off (`--no-renames`), so a rename
 * shows as the path it left and the path it arrived at, and the caller that
 * matches a covered path sees the side it left; an added or deleted path
 * shows as itself. No textconv or external diff program runs, and no
 * pathspec narrows the list: the caller filters it with its own matcher.
 */
export function changedPathsBetween(
  repo: string,
  from: string,
  to: string,
): string[] {
  if (!COMMIT_RE.test(from) || !COMMIT_RE.test(to)) {
    throw new LintGitError(
      "not-a-commit",
      "a value is not a full commit id (40 or 64 lower-case hex digits)",
    );
  }
  const run = runGit(repo, [
    "diff-tree",
    "-r",
    "--name-only",
    "-z",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--end-of-options",
    from,
    to,
  ]);
  if (run.status !== 0) {
    throw new LintGitError("git-failed", "git could not compare two trees");
  }
  return run.stdout
    .toString("utf8")
    .split("\0")
    .filter((p) => p !== "");
}
