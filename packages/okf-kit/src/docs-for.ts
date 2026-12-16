import fs from "node:fs";
import path from "node:path";
import {
  hasDotPathSegment,
  loadBundle,
  scopeBundleDocs,
  unknownSpecReason,
} from "./bundle.js";
import { describeLimit } from "./bounded-read.js";
import { UsageError } from "./errors.js";
import { makeBound, reachWithin } from "./bounded-walk.js";
import { detectRepoRoot } from "./git.js";
import { visible } from "./terminal.js";
import {
  getValidAppliesTo,
  getValidSources,
  isWithinRepoRoot,
  resolveRepoPath,
} from "./util.js";
import type { OversizedDoc, RunGit } from "./types.js";

export interface DocsForOptions {
  repoRoot?: string;
  /** Test-only override for git access; production code shells out to the real `git` binary. */
  runGit?: RunGit;
}

/** Which frontmatter field a `docs-for` match came through. */
export type DocsForVia = "sources" | "applies_to";

/**
 * One bundle doc whose `sources` and/or `applies_to` matched at least one
 * given path, and which of its entries matched.
 */
export interface DocsForMatch {
  /** Bundle-relative path, forward-slash separated (same convention as `Finding.file`). */
  doc: string;
  /** The doc's own `sources` entries that matched at least one given path, sorted, deduplicated. */
  sources: string[];
  /**
   * The doc's own `applies_to` entries that matched at least one given path,
   * sorted, deduplicated. Omitted when the doc matched only through
   * `sources`, so output for a bundle without `applies_to` differs from
   * before only by `via`.
   */
  appliesTo?: string[];
  /**
   * Which field(s) matched, in the fixed order `sources`, `applies_to`. A
   * doc matching through both fields is reported once, with both listed.
   * `sources` means the doc describes the code; `applies_to` means the doc
   * is a procedure for work there.
   */
  via: DocsForVia[];
}

export interface DocsForResult {
  bundleDir: string;
  matches: DocsForMatch[];
  /** Docs over the file size limit: not read, so not matched. A doc listed here may still claim a given path. */
  oversized: OversizedDoc[];
  /** Set when the spec version of the bundle is unknown (see `unknownSpecReason`); docs under a dot path are then left out, as a v0.3 bundle would. */
  specUnknown?: string;
}

/**
 * `okf-kit docs-for <bundleDir> <path>...`: which bundle docs claim a given
 * path (relative or absolute, resolved against repoRoot) as a `sources`
 * or `applies_to` entry, directly. `applies_to` is lookup-only: this command
 * matches it, while the staleness rules never read it.
 *
 * Reuses the shape validation `sources-shape` applies (`getValidSources`,
 * `getValidAppliesTo`): a doc with no such key, or a malformed one,
 * contributes no matches through that field -- that shape error is
 * `sources-shape`'s job to report, not this command's. A `sources` entry
 * may be a string or an OKF v0.2 mapping; `getValidSources` hands back the
 * path of each (the string, or the mapping's `resource`), leaves out a URL
 * `resource`, and everything below treats them identically.
 *
 * Matching a `sources` or `applies_to` entry against a given path:
 *  - exact match: the given path resolves to the exact same path the
 *    `sources` entry resolves to.
 *  - directory containment: when the `sources` entry resolves to a path
 *    that is a DIRECTORY on disk, a given path resolving underneath it also
 *    matches -- the same population `sources-fresh` assesses staleness for
 *    via a directory pathspec (see that rule's git-log lookup). A `sources`
 *    entry that does not exist on disk (already flagged by `sources-shape`)
 *    can only match by exact string equality, never by containment, since
 *    there is nothing to `fs.statSync` there. The same holds for an entry
 *    that reaches outside the repository through a symlink, directly or
 *    through a parent directory: it is looked up with the bounded walk
 *    `check` uses (`reachWithin`), so nothing behind the link is looked at
 *    and it can only match by exact equality. A symlink that stays inside
 *    the repository is followed like the directory it points at, except an
 *    absolute one whose target is spelled through an alias of the root: the
 *    walk counts it as leaving (see `resolveWithin`).
 *
 * No glob support: `sources` entries are plain paths here exactly as they
 * are everywhere else in this package (`sources-shape`'s existence check
 * looks one path up with the bounded walk, never a glob expansion), so
 * `docs-for` matches the same population `check` already validates against
 * and nothing wider.
 *
 * `sources` entries are resolved EXACTLY as `check`'s `sources-shape` rule
 * resolves them (`resolveRepoPath`, `path.join(repoRoot, source)`): an
 * entry spelled with a leading slash (`/src/foo.ts`) is repo-relative, not
 * filesystem-absolute, so `check` and `docs-for` agree on what it points
 * at.
 *
 * A given `<path>` argument, relative or absolute, is resolved by ONE rule
 * regardless of spelling: `path.resolve(repoRoot, path)` (a relative
 * argument joins onto `repoRoot`; an absolute one is used as-is, exactly
 * as `path.resolve` treats a second absolute argument), normalized (a
 * leading `./` and a trailing slash disappear), then checked for
 * containment in `repoRoot`. A path that resolves outside `repoRoot` --
 * an absolute path elsewhere on disk (including `repoRoot`'s own parent),
 * or a relative `../` escape -- is a usage error (exit 2), not a silent
 * empty result: `path.resolve`'s ordinary "an absolute second argument
 * wins" behavior would otherwise let a stray absolute path quietly escape
 * `repoRoot` and report no matches instead of failing loudly. `repoRoot`
 * itself, given directly, is accepted (not an error); it only matches a
 * `sources` entry that itself resolves to `repoRoot` (`.` or `./`).
 */
export function runDocsFor(
  bundleDir: string,
  paths: string[],
  options: DocsForOptions = {},
): DocsForResult {
  if (!fs.existsSync(bundleDir) || !fs.statSync(bundleDir).isDirectory()) {
    throw new UsageError(`Bundle directory does not exist: ${bundleDir}`);
  }
  if (paths.length === 0) {
    throw new UsageError("docs-for requires at least one <path> argument");
  }
  const resolvedBundleDir = path.resolve(bundleDir);
  const repoRoot = options.repoRoot
    ? path.resolve(options.repoRoot)
    : detectRepoRoot(resolvedBundleDir, options.runGit);
  if (!repoRoot) {
    throw new UsageError(
      "docs-for could not determine a repo root (pass --repo-root; auto-detection via " +
        "`git rev-parse --show-toplevel` found no enclosing git work tree)",
    );
  }
  const ctx = loadBundle(resolvedBundleDir, repoRoot, options.runGit);
  // Under v0.3 dot paths are not part of the bundle (as in `check`).
  scopeBundleDocs(ctx);

  const givenAbsPaths = paths.map((p) => resolveGivenPath(repoRoot, p));

  const matches: DocsForMatch[] = [];
  const specUnknown = unknownSpecReason(ctx);
  for (const doc of ctx.docs) {
    // Under v0.3 a dot path is no bundle doc; with the version unknown it is
    // not presented as one either.
    if (specUnknown !== undefined && hasDotPathSegment(doc.relPath)) continue;
    const parsed = doc.frontmatter.parsed;
    const matchedSources = matchEntries(
      repoRoot,
      getValidSources(parsed) ?? [],
      givenAbsPaths,
    );
    const matchedAppliesTo = matchEntries(
      repoRoot,
      getValidAppliesTo(parsed) ?? [],
      givenAbsPaths,
    );
    if (matchedSources.length === 0 && matchedAppliesTo.length === 0) continue;
    const via: DocsForVia[] = [];
    if (matchedSources.length > 0) via.push("sources");
    if (matchedAppliesTo.length > 0) via.push("applies_to");
    matches.push({
      doc: doc.relPath,
      sources: matchedSources,
      ...(matchedAppliesTo.length > 0 ? { appliesTo: matchedAppliesTo } : {}),
      via,
    });
  }
  matches.sort((a, b) => a.doc.localeCompare(b.doc));
  return {
    bundleDir: resolvedBundleDir,
    matches,
    oversized: ctx.oversizedDocs,
    ...(specUnknown !== undefined ? { specUnknown } : {}),
  };
}

/**
 * The entries of one frontmatter path list (`sources` or `applies_to`; both
 * resolve and match identically) that match at least one given absolute
 * path, sorted and deduplicated.
 */
function matchEntries(
  repoRoot: string,
  entries: string[],
  givenAbsPaths: string[],
): string[] {
  const matched = new Set<string>();
  const bound = makeBound(repoRoot);
  for (const entry of entries) {
    // An entry escaping the repo root with a `..` is invalid; `sources-shape`
    // reports it, and it never matches here.
    if (!isWithinRepoRoot(repoRoot, entry)) continue;
    const entryAbs = stripTrailingSep(resolveRepoPath(repoRoot, entry));
    // `statSync` follows any symlink, so the bounded walk decides first:
    // an entry whose path leaves the repository through a link is never
    // examined on disk and is no directory here.
    let entryIsDir = false;
    if (reachWithin(bound, entryAbs) === "found") {
      try {
        entryIsDir = fs.statSync(entryAbs).isDirectory();
      } catch {
        entryIsDir = false;
      }
    }
    for (const given of givenAbsPaths) {
      if (given === entryAbs) {
        matched.add(entry);
      } else if (entryIsDir && isWithinDirectory(entryAbs, given)) {
        matched.add(entry);
      }
    }
  }
  return [...matched].sort();
}

/**
 * Resolves a given `<path>` CLI argument against `repoRoot` by the ONE rule
 * described in `runDocsFor`'s own doc comment: `path.resolve(repoRoot,
 * given)` regardless of whether `given` is relative or absolute, then
 * normalized (`stripTrailingSep`). The resolved path must be `repoRoot`
 * itself, or a strict descendant of it (checked with `isWithinDirectory`,
 * the SAME containment helper a directory `sources` entry match uses, so a
 * given path and a directory source are judged "inside" by identical
 * logic); otherwise this throws a `UsageError` naming the offending path
 * rather than silently reporting no matches.
 */
function resolveGivenPath(repoRoot: string, given: string): string {
  const abs = stripTrailingSep(path.resolve(repoRoot, given));
  if (abs !== repoRoot && !isWithinDirectory(repoRoot, abs)) {
    throw new UsageError(
      `docs-for: path lies outside --repo-root, rejecting rather than silently matching nothing: ${given}`,
    );
  }
  return abs;
}

/** Strips a single trailing path separator, leaving the filesystem root (`/`) untouched. */
function stripTrailingSep(p: string): string {
  return p.length > 1 && p.endsWith(path.sep) ? p.slice(0, -1) : p;
}

/**
 * Whether `target` is strictly a descendant of `dir` (not `dir` itself --
 * callers that also want to match `dir` itself check equality separately
 * before calling this). Both must already be resolved, absolute paths.
 */
function isWithinDirectory(dir: string, target: string): boolean {
  const rel = path.relative(dir, target);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(".." + path.sep) &&
    !path.isAbsolute(rel)
  );
}

/**
 * Text output: one doc per line (bundle-relative path, matching `check`'s
 * own `Finding.file` convention), followed by the `sources` entries that
 * matched and, after a semicolon, the matched `applies_to` entries prefixed
 * `applies_to:`, so a human can see WHICH claim(s) pulled the doc in
 * without switching to `--json`. "no matches" is reported explicitly rather
 * than as silent empty output, mirroring `renderText`'s own "clean, no
 * findings" line in report.ts.
 */
export function renderDocsForText(result: DocsForResult): string {
  const skipped = result.oversized.map(
    (d) =>
      `okf-kit: not read, so not matched: ${visible(d.relPath)} is ${d.size} bytes, over the ${describeLimit(d.limit)} limit`,
  );
  if (result.specUnknown !== undefined) {
    skipped.push(
      `okf-kit: ${visible(result.specUnknown)}; docs under a dot path are left out, as a v0.3 bundle would`,
    );
  }
  if (result.matches.length === 0) {
    return (
      [
        `okf-kit: no bundle doc claims any given path as a source or applies_to entry, in ${visible(result.bundleDir)}`,
        ...skipped,
      ].join("\n") + "\n"
    );
  }
  const lines = result.matches.map((m) => {
    const parts: string[] = [];
    if (m.sources.length > 0) parts.push(visible(m.sources.join(", ")));
    if (m.appliesTo && m.appliesTo.length > 0)
      parts.push(`applies_to: ${visible(m.appliesTo.join(", "))}`);
    return `${visible(m.doc)}: ${parts.join("; ")}`;
  });
  return [...lines, ...skipped].join("\n") + "\n";
}

export function renderDocsForJson(result: DocsForResult): string {
  return JSON.stringify(result, null, 2) + "\n";
}
