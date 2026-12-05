import fs from "node:fs";
import path from "node:path";
import { extractMarkdownLinks } from "../links.js";
import type { Finding, Rule } from "../types.js";

const RULE_ID = "links-resolve";

export const linksResolveRule: Rule = {
  id: RULE_ID,
  description:
    "Markdown links to `.md` files must resolve to a real file in the repository (in the bundle when no repo root is known). A link that leaves the repository is reported as a warning and not checked.",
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
    // outside. Link targets themselves are never resolved on disk, so no
    // filesystem access happens outside the bound.
    const bundleDir = physicalDir(ctx.bundleDir);
    const bounds = [bundleDir];
    if (ctx.repoRoot !== undefined) bounds.push(physicalDir(ctx.repoRoot));
    const boundName = ctx.repoRoot !== undefined ? "repository" : "bundle";
    for (const doc of ctx.docs) {
      for (const link of extractMarkdownLinks(doc.body)) {
        const resolved = resolveLinkPath(bundleDir, doc.relPath, link.pathPart);
        if (!bounds.some((bound) => isInside(bound, resolved))) {
          findings.push({
            ruleId: RULE_ID,
            severity: "warning",
            file: doc.relPath,
            message: `Link leaves the ${boundName}, not checked: \`${link.target}\``,
          });
          continue;
        }
        if (!fs.existsSync(resolved)) {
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
