/**
 * The one rule for a repository path that reaches a git read: `/` separated
 * names of letters, digits, `.`, `_` and `-`, none of them `.` or `..`, the
 * path not starting with a dash. A colon (pathspec magic), a glob character,
 * a space, a leading slash and an empty name never pass, so a value that
 * git could read as an option, a pathspec or a pattern never reaches it.
 *
 * A leaf module: it imports nothing, so the git readers under `lint/` and
 * `closure/` can share it without an import cycle.
 */
const REPO_PATH_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

/** Whether `p` is a repository path the git reads accept. */
export function isRepoPath(p: string): boolean {
  return (
    REPO_PATH_RE.test(p) &&
    !p.startsWith("-") &&
    !p.split("/").some((part) => part === "." || part === "..")
  );
}
