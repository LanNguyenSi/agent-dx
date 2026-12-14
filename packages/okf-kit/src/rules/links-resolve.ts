import path from "node:path";
import { isInside, physicalDir, resolveWithin } from "../bounded-walk.js";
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
