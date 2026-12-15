import fs from "node:fs";
import path from "node:path";

/**
 * The bounded path walk shared by every rule that looks a repository path up
 * on disk (`links-resolve`, `citations-resolve`, `prose-line-references`,
 * `frontmatter-refs-resolve`, `sources-shape`, `sources-fresh`), and by
 * `docs-for`, which uses it to decide whether an entry is a directory.
 *
 * A symlink inside the repository (or the bundle) can lead out of it, and a
 * plain `statSync`/`existsSync`/`readFileSync` on the spelled path follows it
 * anywhere: a doc could aim a reference at a link to `/etc/...` and read the
 * answer off the finding, or have the scan open a file it has no business
 * opening. So a target is never handed to the filesystem as one path: the walk
 * below reads it one part at a time from the bound's root, reads each symlink
 * with `readlink` (never `realpath`, which would touch what it points at) and
 * follows it only while the path stays inside the bound. No lookup of the
 * walk ever names a path outside the bound.
 */

/** Symlinks followed for one target, like the kernel's `ELOOP` limit. */
const MAX_SYMLINK_HOPS = 40;

/**
 * A directory the scan may touch. `spelled` is the root as the caller holds
 * it (every target is built from it); `physical` is the same directory with
 * its symbolic links resolved, because git reports a repository root as a
 * physical path while an operator-typed bundle path keeps its spelling
 * (`/tmp` on macOS, a symlinked checkout), and comparing the two spellings
 * would call every in-bound link outside.
 */
export interface Bound {
  spelled: string;
  physical: string;
}

/** The outcome of one bounded lookup, see {@link resolveWithin}. */
export type Reach = "found" | "missing" | "outside";

/**
 * `dir` with its symbolic links resolved, or `dir` as spelled (made absolute)
 * when it cannot be resolved; a root that cannot be read has nothing to look
 * up in anyway.
 */
export function physicalDir(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** A {@link Bound} for `root`: one `realpath` of the root, made once. */
export function makeBound(root: string): Bound {
  return { spelled: root, physical: physicalDir(root) };
}

/**
 * Whether `target` lies inside `root`. Lexical, like `isWithinRepoRoot`
 * (judged with `path.relative`, never a string prefix): symlinks are not
 * resolved, so no filesystem access is needed to decide.
 */
export function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return (
    rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)
  );
}

/**
 * Looks `target` (an absolute path lexically inside `root`, the physical
 * bound) up the way the filesystem would, without ever naming a path outside
 * `root`:
 *
 * - `found`: every part exists and every symlink on the way ends inside `root`;
 * - `missing`: a part does not exist (or cannot be read), or the symlinks form
 *   a loop (more than `MAX_SYMLINK_HOPS` of them);
 * - `outside`: a symlink, or a `..` inside a symlink's target, leads out of
 *   `root`. The walk stops there, so nothing beyond it is looked up.
 *
 * The directory the walk stands in is always a physical path (it only ever
 * steps into parts that are not symlinks), so a relative symlink target and
 * its `..` parts are judged against the real directory, as the kernel would.
 * An absolute symlink target is followed only when it is spelled with the
 * bound's own physical path as its prefix; any other spelling (an alias of
 * the root such as `/tmp` for `/private/tmp`) cannot be judged without
 * resolving it on disk, and counts as outside.
 */
export function resolveWithin(root: string, target: string): Reach {
  const queue = splitParts(path.relative(root, target));
  let dir = root;
  let hops = 0;
  while (queue.length > 0) {
    const part = queue.shift() as string;
    if (part === ".") continue;
    if (part === "..") {
      if (dir === root) return "outside";
      dir = path.dirname(dir);
      continue;
    }
    const candidate = path.join(dir, part);
    let isLink: boolean;
    try {
      isLink = fs.lstatSync(candidate).isSymbolicLink();
    } catch {
      return "missing";
    }
    if (!isLink) {
      dir = candidate;
      continue;
    }
    hops += 1;
    if (hops > MAX_SYMLINK_HOPS) return "missing";
    let linkTarget: string;
    try {
      linkTarget = fs.readlinkSync(candidate);
    } catch {
      return "missing";
    }
    // An empty target (possible on macOS, refused by Linux) resolves to nothing.
    if (linkTarget === "") return "missing";
    if (path.isAbsolute(linkTarget)) {
      const rootParts = splitParts(root);
      const targetParts = splitParts(linkTarget);
      const underRoot = rootParts.every((p, i) => targetParts[i] === p);
      if (!underRoot) return "outside";
      queue.unshift(...targetParts.slice(rootParts.length));
      dir = root;
    } else {
      queue.unshift(...splitParts(linkTarget));
    }
  }
  return "found";
}

/**
 * {@link resolveWithin} for a target spelled under `bound.spelled`. A target
 * that is not lexically inside the bound is `outside` without a lookup.
 */
export function reachWithin(bound: Bound, target: string): Reach {
  if (!isInside(bound.spelled, target)) return "outside";
  const rel = path.relative(bound.spelled, target);
  return resolveWithin(bound.physical, path.join(bound.physical, rel));
}

/**
 * Whether `target` (spelled under `bound.spelled`) is a regular file, with
 * the symlink-safe lookup of {@link reachWithin}: `file`, `other` (exists and
 * is not a file, or exists but cannot be examined), `missing`, or `outside`
 * (a symlink leads out of the bound; the target is not looked at).
 */
export function fileWithin(
  bound: Bound,
  target: string,
): "file" | "other" | "missing" | "outside" {
  const reach = reachWithin(bound, target);
  if (reach !== "found") return reach;
  try {
    return fs.statSync(target).isFile() ? "file" : "other";
  } catch {
    return "missing";
  }
}

function splitParts(p: string): string[] {
  return p.split(path.sep).filter((part) => part !== "");
}
