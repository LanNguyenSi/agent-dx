import fs from "node:fs";
import path from "node:path";
import { extractMarkdownLinks } from "../links.js";
import type { Finding, Rule } from "../types.js";

const RULE_ID = "links-resolve";

export const linksResolveRule: Rule = {
  id: RULE_ID,
  description:
    "Markdown links to `.md` files must resolve to a real file in the repository (in the bundle when no repo root is known). A link that leaves the repository, by its path or through a symlink, is reported as a warning and not checked.",
  run(ctx) {
    const findings: Finding[] = [];
    // Where the check may touch the filesystem. The bundle's own files are
    // always inside; so is the repository when its root is known. A link that
    // resolves anywhere else is the author's claim about a path the scan has
    // no business probing (a bundle can aim a link at `../../../../etc/...`
    // and read the answer off the finding), so it is not looked up.
    //
    // Both roots are made physical once, because git reports the repository
    // root as a physical path while the bundle argument keeps whatever
    // spelling the operator typed (`/tmp` on macOS, a symlinked checkout):
    // comparing the two spellings would call every in-repository link
    // outside.
    //
    // A symlink inside the bound can lead out of it, so the target is not
    // handed to the filesystem as one path: `resolveWithin` walks it one part
    // at a time from the bound's root, reads each symlink with `readlink`
    // (never `realpath`, which would touch what it points at) and follows it
    // only while the path stays inside the bound. No lookup of this rule
    // ever names a path outside the bound.
    const bundleDir = physicalDir(ctx.bundleDir);
    const bounds: Bound[] = [];
    if (ctx.repoRoot !== undefined) {
      bounds.push({ root: physicalDir(ctx.repoRoot), name: "repository" });
    }
    bounds.push({
      root: bundleDir,
      name: ctx.repoRoot !== undefined ? "repository" : "bundle",
    });
    const outside = (file: string, target: string, name: string): Finding => ({
      ruleId: RULE_ID,
      severity: "warning",
      file,
      message: `Link leaves the ${name}, not checked: \`${target}\``,
    });
    for (const doc of ctx.docs) {
      for (const link of extractMarkdownLinks(doc.body)) {
        const resolved = resolveLinkPath(bundleDir, doc.relPath, link.pathPart);
        const bound = bounds.find((b) => isInside(b.root, resolved));
        if (bound === undefined) {
          findings.push(outside(doc.relPath, link.target, bounds[0].name));
          continue;
        }
        const verdict = resolveWithin(bound.root, resolved);
        if (verdict === "outside") {
          findings.push(outside(doc.relPath, link.target, bound.name));
        } else if (verdict === "missing") {
          findings.push({
            ruleId: RULE_ID,
            severity: "error",
            file: doc.relPath,
            message: `Link target does not resolve: \`${link.target}\``,
          });
        }
      }
    }
    return findings;
  },
};

interface Bound {
  /** Physical absolute path of the directory the check may touch. */
  root: string;
  /** What the finding calls it. */
  name: "repository" | "bundle";
}

/** Symlinks followed for one link, like the kernel's `ELOOP` limit. */
const MAX_SYMLINK_HOPS = 40;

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
function resolveWithin(
  root: string,
  target: string,
): "found" | "missing" | "outside" {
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

function splitParts(p: string): string[] {
  return p.split(path.sep).filter((part) => part !== "");
}

/**
 * `dir` with its symbolic links resolved, or `dir` as spelled (made absolute)
 * when it cannot be resolved; a bundle or repository root that cannot be
 * read has nothing to look up in anyway.
 */
function physicalDir(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/**
 * Whether `target` lies inside `root`. Lexical, like `isWithinRepoRoot`
 * (judged with `path.relative`, never a string prefix): symlinks are not
 * resolved, so no filesystem access is needed to decide.
 */
function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return (
    rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)
  );
}

/**
 * Relative targets resolve against the containing file's directory. Targets
 * starting with `/` resolve against the bundle root, not the repo root or
 * filesystem root (see the `no-absolute-links` rule for why that leading
 * slash is still worth flagging).
 */
function resolveLinkPath(
  bundleDir: string,
  docRelPath: string,
  pathPart: string,
): string {
  if (pathPart.startsWith("/")) {
    return path.join(bundleDir, pathPart.slice(1));
  }
  const docDir = path.dirname(path.join(bundleDir, docRelPath));
  return path.resolve(docDir, pathPart);
}
