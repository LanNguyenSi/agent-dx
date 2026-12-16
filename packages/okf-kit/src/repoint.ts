import fs from "node:fs";
import path from "node:path";
import { loadBundle, scopeBundleDocs, unknownSpecReason } from "./bundle.js";
import {
  analyzeCitationDrift,
  applyEdits,
  describeLines,
  editsFor,
  resolveBaseCommit,
  type CitationVerdict,
  type DocEdit,
} from "./citation-drift.js";
import { describeLimit } from "./bounded-read.js";
import { UsageError } from "./errors.js";
import { detectRepoRoot } from "./git.js";
import { assertLogNotSymlink, writeBundleDocs } from "./safe-fs.js";
import { visible } from "./terminal.js";
import { collectingOversizedTargets } from "./oversized-targets.js";
import type { OversizedDoc, OversizedTarget } from "./types.js";

export interface RepointOptions {
  /** Git ref the docs' line numbers were written against. */
  base: string;
  repoRoot?: string;
  /** Rewrite the docs. Without it nothing is written and the plan is only reported. */
  write?: boolean;
  /**
   * Also re-point the citations of `log.md` docs: those the drift analysis
   * judges like any other doc's, except a citation written as one side of an
   * `old -> new` pair (see `narratedCitations`), which is left as written. Off by default, since a log narrates past states.
   */
  includeLog?: boolean;
}

export interface PlannedRewrite {
  /** Bundle-relative doc path. */
  doc: string;
  /** The citation as the findings label it. */
  citation: string;
  /** Repo-relative cited file. */
  file: string;
  fromStartLine: number;
  fromEndLine: number;
  toStartLine: number;
  toEndLine: number;
}

export interface RefusedCitation {
  doc: string;
  citation: string;
  file: string;
  reason: string;
}

export interface RepointResult {
  bundleDir: string;
  base: string;
  /** True when the docs were rewritten, false for the dry run. */
  written: boolean;
  rewrites: PlannedRewrite[];
  /** Citations an edit touched: reported, never rewritten. */
  refused: RefusedCitation[];
  /** Citations with no verdict (cited file new since the ref, citation written since, ...), by reason. */
  skipped: Array<{ reason: string; count: number }>;
  /** Citations whose text still sits at the cited lines. */
  unchanged: number;
  /** Docs over the file size limit: not read, so none of their citations was checked or rewritten, whatever `--write` says. */
  oversized: OversizedDoc[];
  /** Cited files over the file size limit, one per target and citing doc: their citations were neither checked nor rewritten. */
  oversizedTargets: OversizedTarget[];
  /** Why nothing was judged or written: the spec version of the bundle is unknown (see `unknownSpecReason`). */
  specUnknown?: string;
  exitCode: number;
}

/**
 * `okf-kit repoint <bundleDir> --base <ref> [--write]`: re-points every line
 * citation (full, continuation, extension and short-form) whose cited text
 * moved since `<ref>` and can be located by shifting through the hunks of
 * `git diff -U0 <ref>` (see `src/citation-drift.ts`). A citation an edit
 * touched is refused and listed. Only the digits of the line numbers are
 * rewritten: no timestamp, no frontmatter, no log entry. `log.md` is left
 * alone unless `includeLog` is set (see `RepointOptions`).
 *
 * Exit code: 0 when nothing is refused, 1 when at least one citation needs
 * manual handling (rewrites are still written under `--write`).
 */
export function runRepoint(
  bundleDir: string,
  options: RepointOptions,
): RepointResult {
  if (!fs.existsSync(bundleDir) || !fs.statSync(bundleDir).isDirectory()) {
    throw new UsageError(`Bundle directory does not exist: ${bundleDir}`);
  }
  const resolvedBundleDir = path.resolve(bundleDir);
  const repoRoot = options.repoRoot
    ? path.resolve(options.repoRoot)
    : detectRepoRoot(resolvedBundleDir);
  if (!repoRoot) {
    throw new UsageError(
      "repoint needs a git work tree: the bundle is not inside one (pass --repo-root)",
    );
  }
  if (options.includeLog) assertLogNotSymlink(resolvedBundleDir, "repoint");
  const base = resolveBaseCommit(repoRoot, options.base);
  const ctx = loadBundle(resolvedBundleDir, repoRoot);
  // Under v0.3 dot paths are not part of the bundle (as in `check`).
  scopeBundleDocs(ctx);
  const specUnknown = unknownSpecReason(ctx);
  if (specUnknown !== undefined) {
    // Which docs belong to the bundle depends on the version: judge and
    // write nothing, with or without `--write`.
    return {
      bundleDir: resolvedBundleDir,
      base: options.base,
      written: false,
      rewrites: [],
      refused: [],
      skipped: [],
      unchanged: 0,
      oversized: ctx.oversizedDocs,
      oversizedTargets: [],
      specUnknown,
      exitCode: 1,
    };
  }
  // `repoint` never processes an `index.md`, and a `log.md` only under
  // `--include-log`, at any depth, so an oversized one counts only where it
  // would have been processed.
  const oversized = ctx.oversizedDocs.filter((doc) => {
    const name = path.posix.basename(doc.relPath);
    return name !== "index.md" && (options.includeLog || name !== "log.md");
  });
  const targetRecords: OversizedTarget[] = [];
  const verdicts = collectingOversizedTargets(targetRecords, () =>
    analyzeCitationDrift(
      { root: repoRoot, bundleDir: resolvedBundleDir, docs: ctx.docs },
      base,
      { includeLog: options.includeLog },
    ),
  );
  const oversizedTargets = [
    ...new Map(
      targetRecords.map((t) => [`${t.doc}\0${t.target}`, t] as const),
    ).values(),
  ];

  const rewrites: PlannedRewrite[] = [];
  const refused: RefusedCitation[] = [];
  const skipped = new Map<string, number>();
  const editsByDoc = new Map<string, DocEdit[]>();
  let unchanged = 0;
  for (const verdict of verdicts as CitationVerdict[]) {
    const { citation } = verdict;
    if (verdict.status === "ok") {
      unchanged++;
    } else if (verdict.status === "skipped") {
      skipped.set(verdict.reason, (skipped.get(verdict.reason) ?? 0) + 1);
    } else if (verdict.status === "changed") {
      refused.push({
        doc: citation.docRelPath,
        citation: citation.label,
        file: verdict.file,
        reason: verdict.reason,
      });
    } else {
      rewrites.push({
        doc: citation.docRelPath,
        citation: citation.label,
        file: verdict.file,
        fromStartLine: citation.startLine,
        fromEndLine: citation.endLine,
        toStartLine: verdict.newStartLine ?? citation.startLine,
        toEndLine: verdict.newEndLine ?? citation.endLine,
      });
      const edits = editsByDoc.get(citation.docRelPath) ?? [];
      edits.push(...editsFor(verdict));
      editsByDoc.set(citation.docRelPath, edits);
    }
  }

  if (options.write) {
    const updates: Array<[string, string]> = [];
    for (const doc of ctx.docs) {
      const edits = editsByDoc.get(doc.relPath);
      if (!edits || edits.length === 0) continue;
      updates.push([doc.relPath, applyEdits(doc.raw, edits)]);
    }
    writeBundleDocs(resolvedBundleDir, updates, "repoint");
  }

  return {
    bundleDir: resolvedBundleDir,
    base: options.base,
    written: Boolean(options.write),
    rewrites,
    refused,
    skipped: [...skipped].map(([reason, count]) => ({ reason, count })),
    unchanged,
    oversized,
    oversizedTargets,
    exitCode:
      refused.length > 0 || oversized.length > 0 || oversizedTargets.length > 0
        ? 1
        : 0,
  };
}

export function renderRepointText(result: RepointResult): string {
  const lines: string[] = [];
  if (result.specUnknown !== undefined) {
    for (const d of result.oversized) {
      lines.push(
        `OVERSIZED ${visible(d.relPath)}: ${d.size} bytes, over the ${describeLimit(d.limit)} limit; not read`,
      );
    }
    lines.push(
      `nothing changed (with or without --write): ${visible(result.specUnknown)}`,
    );
    return lines.join("\n") + "\n";
  }
  const verb = result.written ? "re-pointed" : "would re-point";
  for (const r of result.rewrites) {
    lines.push(
      `${verb} ${visible(r.doc)}: \`${visible(r.citation)}\` ${describeLines(r.fromStartLine, r.fromEndLine)} -> ${describeLines(r.toStartLine, r.toEndLine)}`,
    );
  }
  for (const r of result.refused) {
    lines.push(
      `MANUAL ${visible(r.doc)}: \`${visible(r.citation)}\`: ${visible(r.reason)}`,
    );
  }
  for (const d of result.oversized) {
    lines.push(
      `OVERSIZED ${visible(d.relPath)}: ${d.size} bytes, over the ${describeLimit(d.limit)} limit; not read, its citations were neither checked nor rewritten`,
    );
  }
  for (const t of result.oversizedTargets) {
    lines.push(
      `OVERSIZED ${visible(t.target)} (cited in ${visible(t.doc)}): ${t.size} bytes, over the ${describeLimit(t.limit)} limit; not read, its citations were neither checked nor rewritten`,
    );
  }
  const skippedCount = result.skipped.reduce((n, s) => n + s.count, 0);
  lines.push(
    `${result.rewrites.length} ${result.written ? "re-pointed" : "to re-point (dry run, pass --write to rewrite)"}, ${result.refused.length} need manual handling${result.oversized.length + result.oversizedTargets.length > 0 ? `, ${result.oversized.length + result.oversizedTargets.length} oversized` : ""}, ${result.unchanged} unchanged, ${skippedCount} skipped (base ${visible(result.base)})`,
  );
  return lines.join("\n") + "\n";
}

export function renderRepointJson(result: RepointResult): string {
  return (
    JSON.stringify(
      {
        bundleDir: result.bundleDir,
        base: result.base,
        written: result.written,
        rewrites: result.rewrites,
        refused: result.refused,
        skipped: result.skipped,
        unchanged: result.unchanged,
        oversized: result.oversized,
        oversizedTargets: result.oversizedTargets,
        ...(result.specUnknown !== undefined
          ? { specUnknown: result.specUnknown }
          : {}),
      },
      null,
      2,
    ) + "\n"
  );
}
