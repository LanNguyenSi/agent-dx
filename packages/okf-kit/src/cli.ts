#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { Command, CommanderError } from "commander";
import { loadBundle, scopeBundleDocs } from "./bundle.js";
import {
  renderDocsForJson,
  renderDocsForText,
  runDocsFor,
} from "./docs-for.js";
import { parseCompanions } from "./companions.js";
import { UsageError } from "./errors.js";
import { resolveBaseCommit } from "./citation-drift.js";
import { detectRepoRoot } from "./git.js";
import { formatInitSummary, runInit } from "./init.js";
import { renderRepointJson, renderRepointText, runRepoint } from "./repoint.js";
import { renderRestampJson, renderRestampText, runRestamp } from "./restamp.js";
import {
  allRules,
  docTooLargeRule,
  targetTooLargeRule,
} from "./rules/index.js";
import { renderJson, renderText, summarize } from "./report.js";
import { visible } from "./terminal.js";
import type {
  CitationDriftOptions,
  Finding,
  RunGit,
  Severity,
  SpecVersion,
} from "./types.js";

export { UsageError };

export interface CheckOptions {
  repoRoot?: string;
  strict?: boolean;
  /**
   * Opt-in for `citations-resolve`'s stricter anchor checks
   * (`anchor-required`, `anchor-not-on-last-line`,
   * `anchor-not-unique-in-range`, and the test-file block-boundary check
   * applied to a full citation's own range). See the "Anchor strictness
   * (opt-in)" doc block in `src/rules/citations-resolve.ts`.
   */
  requireAnchors?: boolean;
  /**
   * Glob/exact-match patterns exempting a matching citedPath from
   * `anchor-required` (see `RequireAnchorsOptions` in `src/types.ts`).
   * Ignored when `requireAnchors` is not set.
   */
  requireAnchorsAllow?: string[];
  /**
   * Opt-in for `prose-line-references`: flag a prose-embedded line
   * reference outside `citations-resolve`'s own backtick grammar (e.g.
   * "lines 129-132") that is drifted, unresolvable, or ambiguous. See the
   * doc block in `src/rules/prose-line-references.ts`.
   */
  proseLineReferences?: boolean;
  /**
   * Also flag EVERY prose line reference `prose-line-references` extracts,
   * not only a drifted one, with the remedy to lift it into a backtick
   * citation or a symbol name. Ignored when `proseLineReferences` is not
   * set.
   */
  proseLineReferencesStrict?: boolean;
  /**
   * Opt-in for `citation-drift`: a git ref (branch, tag, commit) the docs'
   * line numbers were written against. Every line citation whose cited text
   * is no longer at its cited lines in the working tree is flagged. A ref
   * that names no commit, or a bundle outside a git work tree, is a
   * UsageError. Stored on `ctx.citationDrift`; see `src/citation-drift.ts`.
   */
  base?: string;
  /**
   * `sources-fresh-future`'s clock-skew allowance, in minutes (default 10
   * when omitted; see `DEFAULT_FUTURE_SKEW_SECONDS` in
   * `src/rules/sources-fresh.ts`). Converted to seconds and stored on
   * `ctx.freshnessFutureSkewSeconds`.
   */
  futureSkewMinutes?: number;
  /**
   * Opt-in for `sources-fresh` AND `sources-fresh-future`: model every
   * uncommitted change (modified, staged, or untracked) as though it
   * landed in ONE virtual commit made right now, instead of at its last
   * real commit. Both a dirty `sources` path and a dirty DOC read their
   * commit time from that same shared instant, so a pre-commit run reports
   * the verdict CI will report once the commit lands -- for either rule.
   * Stored on `ctx.dirtyAsNow`; see its jsdoc in `src/types.ts` (the
   * canonical description of the model) and docs/staleness.md's "Uncommitted
   * edits (`--dirty-as-now`)" section.
   */
  dirtyAsNow?: boolean;
  /**
   * Raw `<alias>=<dir>` values (repeatable `--companion`) naming companion
   * bundles for `frontmatter-refs-resolve`. A malformed value is a
   * UsageError.
   */
  companions?: string[];
  /** `--skip-companion-refs`: an unpassed companion alias is a notice, not an error. */
  skipCompanionRefs?: boolean;
  /**
   * `--rule`: report only findings of these rule ids. Every id must be a
   * registered rule id, otherwise a UsageError lists the valid ones.
   * Undefined or empty: every rule is reported.
   */
  rules?: string[];
  /**
   * `--min-severity`: report only findings at this severity or above
   * (error > warning > notice). Undefined: every severity is reported.
   */
  minSeverity?: Severity;
  /**
   * `--spec v0.1|v0.2|v0.3`: check the bundle against this OKF spec version,
   * overriding the `okf_version` detection from the bundle-root `index.md`
   * (see `detectSpecVersion` in `src/bundle.ts`). An invalid value is a
   * UsageError. Stored on `ctx.specVersion`.
   */
  spec?: string;
  /** Test-only override for git access; production code shells out to the real `git` binary. */
  runGit?: RunGit;
}

export interface CheckResult {
  bundleDir: string;
  findings: Finding[];
  exitCode: number;
}

const SEVERITY_RANK: Record<Severity, number> = {
  notice: 0,
  warning: 1,
  error: 2,
};

/** Parses a `--min-severity` value; a UsageError names the valid levels. */
export function parseMinSeverity(value: string): Severity {
  const trimmed = value.trim();
  if (trimmed === "error" || trimmed === "warning" || trimmed === "notice") {
    return trimmed;
  }
  throw new UsageError(
    `--min-severity must be one of error, warning, notice, got \`${value}\``,
  );
}

/**
 * Parses a `--spec` value (on `check` and on `init`); a UsageError names the
 * valid versions. `check` uses it to OVERRIDE the spec version detected
 * from the bundle-root `index.md` `okf_version` frontmatter; `init` uses it
 * to pick which spec's scaffold to write. The bare number forms (`0.2`)
 * that the FRONTMATTER accepts are deliberately not accepted here: this
 * flag names a spec version, and only one spelling of each stays
 * unambiguous in a shell history.
 */
export function parseSpecVersion(value: string): SpecVersion {
  const trimmed = value.trim();
  if (trimmed === "v0.1" || trimmed === "v0.2" || trimmed === "v0.3") {
    return trimmed;
  }
  throw new UsageError(
    `--spec must be one of v0.1, v0.2, v0.3, got \`${value}\``,
  );
}

/** Rejects a `--rule` id that names no registered rule, listing the valid ids. */
function validateRuleIds(ids: string[]): void {
  const valid = allRules.map((rule) => rule.id);
  const unknown = ids.filter((id) => !valid.includes(id));
  if (unknown.length > 0) {
    throw new UsageError(
      `unknown rule id${unknown.length > 1 ? "s" : ""} ${unknown
        .map((id) => `\`${id}\``)
        .join(", ")} for --rule; valid ids: ${valid.join(", ")}`,
    );
  }
}

/**
 * The rules whose findings no `--rule` or `--min-severity` filter removes: a
 * filtered run must not call a bundle clean that the unfiltered run fails
 * because a file was too large to read.
 */
const ALWAYS_REPORTED: ReadonlySet<string> = new Set([
  docTooLargeRule.id,
  targetTooLargeRule.id,
]);

export function runCheck(
  bundleDir: string,
  options: CheckOptions = {},
): CheckResult {
  if (!fs.existsSync(bundleDir) || !fs.statSync(bundleDir).isDirectory()) {
    throw new UsageError(`Bundle directory does not exist: ${bundleDir}`);
  }
  if (options.rules !== undefined && options.rules.length > 0) {
    validateRuleIds(options.rules);
  }
  const resolvedBundleDir = path.resolve(bundleDir);
  // When --repo-root is omitted, try to find the enclosing git work tree so
  // sources-shape's existence check and sources-fresh's staleness check are
  // active by default for any bundle that lives inside a git repo. A bundle
  // outside any git work tree falls back to the pre-detection behavior
  // (existence check skipped; sources-fresh reports one skip notice).
  const repoRoot = options.repoRoot
    ? path.resolve(options.repoRoot)
    : detectRepoRoot(resolvedBundleDir, options.runGit);
  const companions = parseCompanions(options.companions ?? []);
  let citationDrift: CitationDriftOptions | undefined;
  if (options.base !== undefined) {
    if (!repoRoot) {
      throw new UsageError(
        "--base needs a git work tree: the bundle is not inside one (pass --repo-root)",
      );
    }
    citationDrift = resolveBaseCommit(repoRoot, options.base);
  }
  const ctx = loadBundle(resolvedBundleDir, repoRoot, options.runGit);
  if (citationDrift) {
    ctx.citationDrift = citationDrift;
  }
  // `--spec` replaces the version loadBundle detected from the bundle-root
  // index.md frontmatter; the same override flows to every rule through
  // ctx.specVersion. An invalid value is the same usage error (exit 2) an
  // invalid --min-severity gets.
  if (options.spec !== undefined) {
    ctx.specVersion = parseSpecVersion(options.spec);
    ctx.specUnknownBy = undefined;
  }
  // OKF v0.3 (section 3.2, conformance 11.1): dot files and dot
  // directories are not part of the bundle, so under v0.3 every rule
  // runs on the dot-free doc list. This sits AFTER the `--spec` override
  // above because the version that override settled -- not the one
  // `loadBundle` detected -- decides whether the exclusion applies
  // (`--spec v0.3` on a detected-v0.2 bundle excludes dot paths, and
  // `--spec v0.1`/`v0.2` on a detected-v0.3 bundle checks them again).
  // `loadBundle` itself stays version-blind so v0.1 and v0.2 keep
  // reporting dot-path findings. The other `loadBundle` callers
  // (`runDocsFor`, `runRestamp`, `runRepoint`) apply the same filter
  // with the version `loadBundle` detected (they have no `--spec`), so
  // restamp never re-stamps a doc `check` does not report.
  scopeBundleDocs(ctx);
  if (options.requireAnchors) {
    ctx.requireAnchors = { allow: options.requireAnchorsAllow ?? [] };
  }
  if (options.proseLineReferences) {
    ctx.proseLineReferences = {
      strict: Boolean(options.proseLineReferencesStrict),
    };
  }
  if (options.futureSkewMinutes !== undefined) {
    ctx.freshnessFutureSkewSeconds = Math.round(options.futureSkewMinutes * 60);
  }
  if (options.dirtyAsNow) {
    ctx.dirtyAsNow = true;
  }
  if (companions.size > 0) {
    ctx.companions = companions;
  }
  if (options.skipCompanionRefs) {
    ctx.skipCompanionRefs = true;
  }

  const selectedRules =
    options.rules !== undefined && options.rules.length > 0
      ? new Set(options.rules)
      : undefined;
  const minRank =
    options.minSeverity !== undefined ? SEVERITY_RANK[options.minSeverity] : 0;
  // Filter what is reported; the exit code below is computed from the
  // reported findings only.
  // An oversized document is never filtered out: a filtered run that skips
  // it would call a bundle clean that the unfiltered run fails. With the spec
  // version unknown, the only rule that can speak is `doc-too-large`.
  const rules =
    ctx.specUnknownBy !== undefined
      ? allRules.filter((rule) => rule.id === docTooLargeRule.id)
      : allRules;
  const findings = rules
    .flatMap((rule) => rule.run(ctx))
    .filter(
      (finding) =>
        ALWAYS_REPORTED.has(finding.ruleId) ||
        ((selectedRules === undefined || selectedRules.has(finding.ruleId)) &&
          SEVERITY_RANK[finding.severity] >= minRank),
    );
  const summary = summarize(findings);
  const exitCode =
    summary.errors > 0 || (Boolean(options.strict) && summary.warnings > 0)
      ? 1
      : 0;
  return { bundleDir: resolvedBundleDir, findings, exitCode };
}

/** `--future-skew-minutes <n>` as a number of minutes; undefined when the option is absent. */
function parseFutureSkewMinutes(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  // `Number("")` and `Number("  ")` both resolve to 0, which would
  // otherwise silently accept an empty/whitespace-only value as
  // "0 minutes" instead of rejecting it as the usage error it is.
  const n = trimmed === "" ? Number.NaN : Number(trimmed);
  if (!Number.isFinite(n) || n < 0) {
    throw new UsageError(
      `--future-skew-minutes must be a non-negative number, got \`${value}\``,
    );
  }
  return n;
}

const program = new Command();

// Route commander's own usage errors (unknown option, missing argument, no
// matching command, ...) through a thrown CommanderError instead of an
// implicit process.exit(1), so they can be told apart from "the bundle has
// findings" (also 1) below. Must be called before `.command()` so the
// subcommand inherits it via copyInheritedSettings; also set explicitly on
// the subcommand for clarity.
program.exitOverride();

program
  .name("okf-kit")
  .description("Validate OKF v0.1, v0.2 and v0.3 knowledge bundles")
  .version(readVersion());

program
  .command("check <bundleDir>")
  .description("Check a knowledge bundle for OKF structural violations")
  .option(
    "-r, --repo-root <path>",
    "Repo root to verify frontmatter `sources` paths exist under and assess staleness against " +
      "(auto-detected via `git rev-parse --show-toplevel` from the bundle dir when omitted)",
  )
  .option("-j, --json", "Output findings as JSON")
  .option("-s, --strict", "Also fail (exit 1) when warnings are present")
  .option(
    "--require-anchors",
    "citations-resolve: also require every in-repo full citation to carry a #anchor, and check " +
      "a string anchor lands uniquely on the last line of its range (opt-in, see docs/citations.md)",
  )
  .option(
    "--require-anchors-allow <patterns...>",
    "citations-resolve: citedPath glob/exact patterns (e.g. README.md) exempt from " +
      "--require-anchors' anchor-required check, and a continuation or bound short form chained to a citation whose path " +
      "matches is exempt from anchor-required-continuation",
  )
  .option(
    "--prose-line-references",
    "prose-line-references: flag a drifted, unresolvable, or ambiguous prose-embedded line " +
      'reference outside citations-resolve\'s own backtick grammar, e.g. "lines 129-132" (opt-in, see docs/prose-line-references.md)',
  )
  .option(
    "--prose-line-references-strict",
    "prose-line-references: also flag every prose line reference, not only a drifted one, with " +
      "the remedy to lift it into a backtick citation or a symbol name (ignored unless --prose-line-references is also passed)",
  )
  .option(
    "--base <ref>",
    "citation-drift: git ref (branch, tag or commit) the docs' line numbers were written against; flags every " +
      "line citation whose cited text is no longer at its cited lines in the working tree (opt-in, see docs/citations.md). " +
      "An unknown ref is a usage error (exit 2)",
  )
  .option(
    "--future-skew-minutes <n>",
    "sources-fresh-future: clock-skew allowance in minutes before a doc `timestamp` later than " +
      "the doc's own last commit is flagged as future-dated (default 10)",
  )
  .option(
    "--dirty-as-now",
    "sources-fresh + sources-fresh-future: model every uncommitted change (modified, staged, or " +
      "untracked) -- a `sources` path and the doc itself alike -- as one virtual commit made right " +
      "now, so a pre-commit run matches what CI reports after the commit lands (opt-in, see docs/staleness.md)",
  )
  .option(
    "--companion <alias=dir>",
    "frontmatter-refs-resolve: bundle directory that a frontmatter `<alias>:<path>` reference " +
      "(`lessons[].runbook`, `derived_from[]`) resolves into; repeatable (see docs/check-catalog.md)",
    (value: string, previous: string[] = []) => [...previous, value],
  )
  .option(
    "--skip-companion-refs",
    "frontmatter-refs-resolve: report a reference whose companion alias was not passed as a notice " +
      "instead of an error",
  )
  .option(
    "--rule <ids>",
    "Report only findings of these rule ids (comma-separated, repeatable); the exit status counts only the " +
      "reported findings, except `doc-too-large` and `target-too-large` (a document or cited file over the file size limit), which are always reported; " +
      "an unknown id is a usage error that lists the valid ids",
    (value: string, previous: string[] = []) => [
      ...previous,
      ...value
        .split(",")
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ],
  )
  .option(
    "--min-severity <level>",
    "Report only findings at this severity or above: error, warning or notice (default: all); the exit " +
      "status counts only the reported findings",
  )
  .option(
    "--spec <version>",
    "Check against this OKF spec version: v0.1, v0.2 or v0.3. Overrides the `okf_version` frontmatter of the " +
      "bundle-root index.md (v0.1 when that key is absent); an invalid value is a usage error (exit 2)",
  )
  .exitOverride()
  .action(
    (
      bundleDir: string,
      opts: {
        repoRoot?: string;
        json?: boolean;
        strict?: boolean;
        requireAnchors?: boolean;
        requireAnchorsAllow?: string[];
        proseLineReferences?: boolean;
        proseLineReferencesStrict?: boolean;
        base?: string;
        futureSkewMinutes?: string;
        dirtyAsNow?: boolean;
        companion?: string[];
        skipCompanionRefs?: boolean;
        rule?: string[];
        minSeverity?: string;
        spec?: string;
      },
    ) => {
      try {
        const futureSkewMinutes = parseFutureSkewMinutes(
          opts.futureSkewMinutes,
        );
        if (opts.rule !== undefined && opts.rule.length === 0) {
          throw new UsageError(
            "--rule needs at least one rule id (an empty value is not 'every rule'; omit --rule for that)",
          );
        }
        const minSeverity =
          opts.minSeverity !== undefined
            ? parseMinSeverity(opts.minSeverity)
            : undefined;
        const result = runCheck(bundleDir, {
          repoRoot: opts.repoRoot,
          strict: opts.strict,
          requireAnchors: opts.requireAnchors,
          requireAnchorsAllow: opts.requireAnchorsAllow,
          proseLineReferences: opts.proseLineReferences,
          proseLineReferencesStrict: opts.proseLineReferencesStrict,
          base: opts.base,
          futureSkewMinutes,
          dirtyAsNow: opts.dirtyAsNow,
          companions: opts.companion,
          skipCompanionRefs: opts.skipCompanionRefs,
          rules: opts.rule,
          minSeverity,
          spec: opts.spec,
        });
        const output = opts.json
          ? renderJson(result.bundleDir, result.findings)
          : renderText(result.bundleDir, result.findings);
        process.stdout.write(output);
        // Set the code and return instead of process.exit(): a pipe write is
        // asynchronous, and exiting here cut a report larger than the pipe
        // buffer (platform dependent) short.
        process.exitCode = result.exitCode;
        return;
      } catch (err) {
        if (err instanceof UsageError) {
          process.stderr.write(`okf-kit: ${visible(err.message)}\n`);
          process.exit(2);
        }
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`okf-kit: ${visible(msg)}\n`);
        process.exit(2);
      }
    },
  );

program
  .command("repoint <bundleDir>")
  .description(
    "Re-point line citations whose cited text moved since a git ref (dry run unless --write); a citation an edit touched is listed for manual handling, never rewritten",
  )
  .requiredOption(
    "--base <ref>",
    "Git ref (branch, tag or commit) the docs' line numbers were written against; an unknown ref is a usage error (exit 2)",
  )
  .option(
    "-r, --repo-root <path>",
    "Repo root the citations resolve against (auto-detected via `git rev-parse --show-toplevel` from the bundle dir when omitted)",
  )
  .option(
    "-w, --write",
    "Rewrite the line numbers in the docs (default: print the planned rewrites and change nothing)",
  )
  .option(
    "--include-log",
    "Also re-point the citations of log.md that the same analysis judges moved; a citation written as one side of an " +
      "`old -> new` pair is narration and left as written, the detected forms are listed in docs/repoint.md (default: log.md is left alone)",
  )
  .option("-j, --json", "Output the result as JSON")
  .exitOverride()
  .action(
    (
      bundleDir: string,
      opts: {
        base: string;
        repoRoot?: string;
        write?: boolean;
        includeLog?: boolean;
        json?: boolean;
      },
    ) => {
      try {
        const result = runRepoint(bundleDir, {
          base: opts.base,
          repoRoot: opts.repoRoot,
          write: opts.write,
          includeLog: opts.includeLog,
        });
        const output = opts.json
          ? renderRepointJson(result)
          : renderRepointText(result);
        process.stdout.write(output);
        process.exitCode = result.exitCode;
        return;
      } catch (err) {
        if (err instanceof UsageError) {
          process.stderr.write(`okf-kit: ${visible(err.message)}\n`);
          process.exit(2);
        }
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`okf-kit: ${visible(msg)}\n`);
        process.exit(2);
      }
    },
  );

program
  .command("restamp <bundleDir>")
  .description(
    "Set the stamp of every doc `check` reports STALE to the current UTC time (dry run unless --write); run it after the source changes are committed, then commit the docs. Refuses when a source of such a doc has uncommitted changes",
  )
  .option(
    "-r, --repo-root <path>",
    "Repo root the docs' `sources` resolve against (auto-detected via `git rev-parse --show-toplevel` from the bundle dir when omitted)",
  )
  .option(
    "-w, --write",
    "Rewrite the stamps in the docs (default: print the planned stamps and change nothing)",
  )
  .option(
    "--log-entry <text>",
    "Also add one entry to the bundle-root log.md when a doc is re-stamped (newest first: under today's `## YYYY-MM-DD` heading, or above the newest flat entry when dated bullets stand above the first heading, as `- <stamp>, <text>`)",
  )
  .option(
    "--future-skew-minutes <n>",
    "Clock-skew allowance in minutes for the new stamp, as for `check` (default 10): a stamp " +
      "later than the clock by more than this would be flagged future-dated, so such a doc is listed for manual handling",
  )
  .option(
    "--only <docs>",
    "Stamp, refuse-check and log only these docs, named by their bundle-relative path " +
      "(comma-separated, repeatable, as --rule is on check); the stale docs it does not name are left as they are and listed " +
      "as left. A name that is not a stale doc of the bundle is a usage error that lists the stale docs (when the bundle's " +
      "spec version is unknown the run ends first: nothing is stamped, nothing is listed as left, and a name is not checked)",
    (value: string, previous: string[] = []) => [
      ...previous,
      ...value
        .split(",")
        .map((doc) => doc.trim())
        .filter((doc) => doc.length > 0),
    ],
  )
  .option("-j, --json", "Output the result as JSON")
  .exitOverride()
  .action(
    (
      bundleDir: string,
      opts: {
        repoRoot?: string;
        write?: boolean;
        logEntry?: string;
        futureSkewMinutes?: string;
        only?: string[];
        json?: boolean;
      },
    ) => {
      try {
        const futureSkewMinutes = parseFutureSkewMinutes(
          opts.futureSkewMinutes,
        );
        if (opts.only !== undefined && opts.only.length === 0) {
          throw new UsageError(
            "--only needs at least one doc (an empty value stamps nothing; omit --only to stamp every stale doc)",
          );
        }
        const result = runRestamp(bundleDir, {
          repoRoot: opts.repoRoot,
          write: opts.write,
          logEntry: opts.logEntry,
          futureSkewSeconds:
            futureSkewMinutes === undefined
              ? undefined
              : Math.round(futureSkewMinutes * 60),
          only: opts.only,
        });
        const output = opts.json
          ? renderRestampJson(result)
          : renderRestampText(result);
        process.stdout.write(output);
        process.exitCode = result.exitCode;
        return;
      } catch (err) {
        if (err instanceof UsageError) {
          process.stderr.write(`okf-kit: ${visible(err.message)}\n`);
          process.exit(2);
        }
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`okf-kit: ${visible(msg)}\n`);
        process.exit(2);
      }
    },
  );

program
  .command("docs-for <bundleDir> <paths...>")
  .description(
    "List every bundle doc whose frontmatter `sources` or `applies_to` claims one of the given paths (relative or absolute, resolved against --repo-root; a path outside it is a usage error)",
  )
  .option(
    "-r, --repo-root <path>",
    "Repo root the given paths and each doc's `sources` and `applies_to` entries are resolved against (auto-detected via " +
      "`git rev-parse --show-toplevel` from the bundle dir when omitted)",
  )
  .option("-j, --json", "Output matches as JSON")
  .exitOverride()
  .action(
    (
      bundleDir: string,
      paths: string[],
      opts: { repoRoot?: string; json?: boolean },
    ) => {
      try {
        const result = runDocsFor(bundleDir, paths, {
          repoRoot: opts.repoRoot,
        });
        const output = opts.json
          ? renderDocsForJson(result)
          : renderDocsForText(result);
        process.stdout.write(output);
        process.exitCode = 0;
        return;
      } catch (err) {
        if (err instanceof UsageError) {
          process.stderr.write(`okf-kit: ${visible(err.message)}\n`);
          process.exit(2);
        }
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`okf-kit: ${visible(msg)}\n`);
        process.exit(2);
      }
    },
  );

program
  .command("init [dir]")
  .description(
    "Scaffold a starter OKF knowledge bundle (v0.1 by default, v0.2 or v0.3 with --spec; default target: docs/okf)",
  )
  .option(
    "-f, --force",
    "Overwrite the scaffold files in a non-empty target directory (other existing files are left alone)",
  )
  .option(
    "--spec <version>",
    "Scaffold for this OKF spec version: v0.1, v0.2 or v0.3 (default v0.1). v0.2 and v0.3 write " +
      '`okf_version: "0.2"` / `okf_version: "0.3"` in the bundle-root index.md and a `generated: {by, at}` ' +
      "block instead of `timestamp` in every template doc; an invalid value is a usage error (exit 2)",
  )
  .exitOverride()
  .action(
    (dir: string | undefined, opts: { force?: boolean; spec?: string }) => {
      try {
        const result = runInit(dir ?? "docs/okf", {
          force: opts.force,
          spec:
            opts.spec === undefined ? undefined : parseSpecVersion(opts.spec),
        });
        process.stdout.write(formatInitSummary(result));
        process.exitCode = 0;
        return;
      } catch (err) {
        if (err instanceof UsageError) {
          process.stderr.write(`okf-kit: ${visible(err.message)}\n`);
          process.exit(2);
        }
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`okf-kit: ${visible(msg)}\n`);
        process.exit(2);
      }
    },
  );

// Commander codes for an explicit `-h`/`--help` or `-V`/`--version` flag:
// keep commander's own exit code (0) for these. Note `commander.help` is
// deliberately NOT in this set: in this commander version that code only
// fires for the "subcommands exist, none given, no action handler" path
// (Command.prototype._parseCommand calling `this.help({ error: true })`),
// which is itself a usage error and must fall through to exit 2 below, not
// be passed through as 0 or 1.
const PASSTHROUGH_EXIT_CODES = new Set([
  "commander.helpDisplayed",
  "commander.version",
]);

// Only run the CLI (and its process.exit calls) when this file is executed
// directly (`node dist/cli.js ...`), not when it is merely imported for its
// exported runCheck/UsageError (as tests do): otherwise importing this
// module would parse the importer's own process.argv and could exit the
// importing process.
// argv[1] is the path the shell invoked. Every real install path routes
// through a symlink (`node_modules/.bin/okf-kit` -> `../okf-kit/dist/cli.js`,
// which is what `npx` and `npm i -g` create), so comparing it verbatim against
// `import.meta.url` (always the resolved realpath) never matches and the CLI
// silently no-ops with exit 0. Resolve argv[1] before comparing. realpathSync
// throws on a path that does not exist; fall back to the raw value so a exotic
// argv[1] degrades to the old comparison rather than crashing at import time.
function resolvedArgvUrl(argv1: string): string {
  try {
    return pathToFileURL(fs.realpathSync(argv1)).href;
  } catch {
    return pathToFileURL(argv1).href;
  }
}

/**
 * Exit code and optional stderr line for a stdout write error. A closed
 * reader (EPIPE, or ENOTCONN when macOS reports a closed socket peer that
 * way) keeps the verdict code the command already set and prints nothing;
 * any other write error is exit 2 with one line.
 */
export function stdoutErrorOutcome(
  err: NodeJS.ErrnoException,
  currentExitCode: number | string | null | undefined,
): { code: number; message?: string } {
  if (err.code === "EPIPE" || err.code === "ENOTCONN") {
    return { code: Number(currentExitCode ?? 0) };
  }
  return {
    code: 2,
    message: `okf-kit: cannot write to stdout: ${visible(err.message)}\n`,
  };
}

const isMainModule =
  process.argv[1] !== undefined &&
  import.meta.url === resolvedArgvUrl(process.argv[1]);

if (isMainModule) {
  // The commands no longer exit right after writing, so a reader that closes
  // early (`okf-kit check | head -1`) surfaces as a stdout 'error' event. A
  // closed reader (EPIPE, or ENOTCONN when macOS reports a closed socket
  // peer that way) ends the run silently with the verdict code the command
  // already set; any other write error is one stderr line and exit 2.
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    const outcome = stdoutErrorOutcome(err, process.exitCode);
    if (outcome.message !== undefined) process.stderr.write(outcome.message);
    process.exit(outcome.code);
  });
  program.parseAsync().catch((err) => {
    if (err instanceof CommanderError) {
      if (PASSTHROUGH_EXIT_CODES.has(err.code)) {
        process.exit(err.exitCode);
      }
      // Commander already wrote its own error message to stderr before
      // throwing; a usage error (unknown option, missing argument, missing
      // command, ...) is exit 2, distinct from exit 1 (bundle has findings).
      process.exit(2);
    }
    process.stderr.write(
      `okf-kit: ${visible(err instanceof Error ? err.message : String(err))}\n`,
    );
    process.exit(2);
  });
}

function readVersion(): string {
  try {
    const url = new URL("../package.json", import.meta.url);
    const text = fs.readFileSync(url, "utf8");
    const pkg = JSON.parse(text) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}
