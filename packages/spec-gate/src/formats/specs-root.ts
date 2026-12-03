/**
 * The spec root: the one directory of a repository that holds its spec
 * directories, `<root>/<name>/`. It is `specs` unless `specs_root` in
 * `.spec-gate/config.yaml` names another repository path.
 *
 * Every place that names the layout goes through this module, so the
 * default is written once, the same path rules hold everywhere, and a root
 * that is not valid never reaches a git read or a host question. The value
 * is a setting of the default branch like the others in the file: a verb
 * that judges a spec reads it at its reference commit, never from the head
 * of the pull request under check.
 */

/** The spec root of a repository whose config names none. */
export const DEFAULT_SPECS_ROOT = "specs";

/** A segment of a root: the characters a repository path of the git reads allows. */
const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

/** The directories that hold spec-gate's own state or git's: never a root. */
const RESERVED_TOP = [".spec-gate", ".git"] as const;

/**
 * Why `value` is not a valid spec root, or `null` when it is one. A root is
 * a string, a repository-relative path with `/` separators in its normal
 * form: no leading or trailing `/`, no empty, `.` or `..` segment, and only
 * the characters the git reads accept. It is not the repository root
 * itself, not `.spec-gate` or `.git` and not below either (compared without
 * regard to case, since a volume may fold it).
 */
export function specsRootProblem(value: unknown): string | null {
  if (typeof value !== "string") return "specs_root must be a string";
  if (value === "") return "specs_root must not be empty";
  if (value.startsWith("/")) {
    return "specs_root must be a path relative to the repository, not an absolute one";
  }
  if (value.includes("\\")) {
    return "specs_root must use / as its separator";
  }
  const segments = value.split("/");
  for (const segment of segments) {
    if (segment === "") {
      return "specs_root must not have an empty segment (no doubled or trailing /)";
    }
    if (segment === "." || segment === "..") {
      return "specs_root must not contain a . or .. segment";
    }
    if (!SEGMENT_RE.test(segment)) {
      return "specs_root may only use the characters A-Z a-z 0-9 . _ - in its segments";
    }
  }
  if (value.startsWith("-")) {
    return "specs_root must not start with -";
  }
  const top = segments[0]!.toLowerCase();
  if ((RESERVED_TOP as readonly string[]).includes(top)) {
    return `specs_root must not be ${segments[0]} or below it`;
  }
  return null;
}

/** The root `value` names, or `null` when it is not a valid one. */
export function specsRootOf(value: unknown): string | null {
  return specsRootProblem(value) === null ? (value as string) : null;
}

/**
 * Whether `specPath`, a repository path as `specPathIn` gives it, is a spec
 * directory of the layout under `root`: exactly one level below the root's
 * segments. The root itself, a directory elsewhere and one deeper below the
 * root are not. A caller that judges a repository passes the root of its
 * settings; the default is for a caller that has no settings (a test).
 */
export function isSpecLayoutPath(
  specPath: string,
  root: string = DEFAULT_SPECS_ROOT,
): boolean {
  const want = root.split("/");
  const parts = specPath.split("/");
  return (
    parts.length === want.length + 1 &&
    want.every((segment, i) => parts[i] === segment) &&
    parts[want.length] !== ""
  );
}

/** The path the host is asked about for the review of the root: `<root>/`. */
export function reviewPathOfRoot(root: string): string {
  return `${root}/`;
}

/** `<root>/<name>` for a spec directory of `root`. */
export function specDirPathOf(root: string, name: string): string {
  return `${root}/${name}`;
}
