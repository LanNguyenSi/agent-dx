import fs from "node:fs";
import path from "node:path";
import type { TSESTree } from "@typescript-eslint/types";
import type {
  CheckSummary,
  Corpus,
  CorpusExportEntry,
  FileTarget,
  NotScannedEntry,
  NotScannedReason,
  PackDefinition,
  PackId,
  ResolvedConfig,
  Rule,
  RuleContext,
  Violation,
} from "./types.js";
import { DEFAULT_IGNORES, effectiveSeverity, isRuleEnabled } from "./config.js";
import { allPacks } from "./packs/registry.js";
import { detectFileKind, globsMatchBounded } from "./util/file-kind.js";
import { MAX_FILE_BYTES, readCapped } from "./util/bounded-read.js";
import { reportUnparsed, runWithBoundReports } from "./util/bounded-match.js";
import { ParseRefusedError } from "./util/bounded-parse.js";
import {
  findUnmatchedAllowExpressions,
  findUnmatchedAuditGateTemplates,
  isAuditWorkflowFile,
  isRunScannedFile,
} from "./packs/workflow-slop.js";
import { buildDisableMap } from "./util/disable-comments.js";
import {
  extractDeclaredNames,
  isTypeScriptOrJavaScript,
  nodeLoc,
  parseTsFile,
  snippet,
  walk,
  type AnyNode,
} from "./util/ts-ast.js";

export interface CheckOptions {
  packs: PackDefinition[];
  config: ResolvedConfig;
  packFilter?: string[];
  /**
   * Opt-in to the corpus pre-pass programmatically.
   * The env var SLOP_CORPUS=1 and config.corpus:true are the other two switches.
   */
  corpusEnabled?: boolean;
  /**
   * Hint: the directory at which to start looking for package.json when
   * resolving entrypoints during corpus building.  Falls back to the
   * directory of the first scanned file when omitted.
   */
  scanRoot?: string;
  /**
   * The config-pattern anchor from `resolvePatternAnchor`
   * (util/pattern-anchor.ts): present only when a `--config`/`configPath`
   * was given AND the checked target lies inside that config's own
   * directory. Unlike `scanRoot`, this has no nearest-package.json or
   * `process.cwd()` fallback: `ignorePaths` (`shouldIgnore`) and
   * `treatAsProse`/`treatAsCode` (`detectFileKind`) match a file's path
   * exactly as spelled when this is omitted, which is the pre-existing
   * behavior for the no-config, or config-outside-target-directory, case.
   */
  configAnchor?: string;
}

/**
 * Checks one document. A config regex or glob that does not finish within the
 * match time bound (`util/bounded-match.ts`) is treated as not matching, and
 * a single document has no warnings channel to say so in, so the run fails
 * with an error naming the config field and the pattern instead. The same
 * holds for a document a parser refuses (`util/bounded-parse.ts`: a parse
 * that does not finish within the parse time bound, a workflow file over the
 * workflow parse limit): the error names the file and the reason. Directory
 * and file scans (`checkFiles`, `checkPath`) scan to the end and report both
 * in `CheckSummary.warnings` and `CheckSummary.overBound`; the caller fails
 * the run for it (the CLI exits 2, the `slop_check` tool returns an error).
 */
export function checkText(
  text: string,
  filePath: string,
  options: CheckOptions,
): Violation[] {
  const { value, reports } = runWithBoundReports(options.config, () => {
    const scanRoot = resolveScanRootForFile(filePath, options.scanRoot);
    const kind = detectFileKind(filePath, options.config, options.configAnchor);
    return _checkTextWithCorpus(
      { path: filePath, text, kind },
      options,
      undefined,
      scanRoot,
    );
  });
  if (reports.length > 0) throw new Error(reports.join("; "));
  return value;
}

/**
 * Adds the over-bound reports of a run (see `runWithBoundReports`) to the
 * summary's warnings and lists them in `overBound`, which marks the run as
 * failed for the CLI and the MCP tool. The reports that name a file a parser
 * refused are listed in `unparsed` as well.
 */
function withBoundReports(
  summary: CheckSummary,
  reports: string[],
  unparsed: string[],
): CheckSummary {
  if (reports.length > 0) {
    summary.warnings = [...(summary.warnings ?? []), ...reports];
    summary.overBound = [...reports];
  }
  if (unparsed.length > 0) summary.unparsed = [...unparsed];
  return summary;
}

function _checkTextWithCorpus(
  file: FileTarget,
  options: CheckOptions,
  corpus: Corpus | undefined,
  scanRoot: string,
): Violation[] {
  if (file.kind === "binary") return [];

  const disable = buildDisableMap(file.text);
  const violations: Violation[] = [];

  for (const pack of options.packs) {
    // The same predicate the corpus-mismatch warning consults. `--pack <id>`
    // (packFilter) is the opt-in path for off-by-default packs
    // (`comment-slop`, `code-slop`): a pack the filter names runs even when
    // the config leaves it off, because `--pack code-slop` scanning nothing
    // without a word is not what a user who named the pack expects.
    if (!isPackSelected(pack.id, options)) continue;

    for (const rule of pack.rules) {
      if (
        !isRuleEnabled(
          rule.id,
          rule.pack,
          rule.enabledByDefault,
          options.config,
        )
      )
        continue;
      if (!rule.appliesTo(file)) continue;

      const ctx: RuleContext = {
        file,
        config: options.config,
        corpus,
        scanRoot,
      };
      const ruleViolations = runRule(rule, ctx);
      for (const v of ruleViolations) {
        if (disable.lineDisabled(v.line, v.ruleId, v.pack)) continue;
        v.severity = effectiveSeverity(
          rule.id,
          rule.defaultSeverity,
          options.config,
        );
        violations.push(v);
      }
    }
  }

  return violations;
}

/**
 * True when `packId` would actually run for this `CheckOptions`: either
 * named explicitly via `--pack`/`packFilter` (the opt-in path for a pack
 * that is off by default, e.g. `workflow-slop`) or enabled through
 * `config.packs[packId]` when no filter is given. THE one predicate for
 * pack selection: both `_checkTextWithCorpus`'s pack loop and the
 * corpus-mismatch warning below ask it, so a warning can never disagree
 * with what the scan runs (an empty `packFilter` array names no pack, so
 * it selects nothing -- the loop has always skipped every pack then, and
 * the predicate says the same). A non-empty filter is exclusive the same
 * way: a pack it does not name never runs, even when config.packs enables
 * it. This also keeps a warning that only makes sense when a specific pack
 * actually ran (e.g. the `workflow.allowExpressions` unmatched-entry
 * warning below) from firing for a scan that never selected that pack.
 */
function isPackSelected(packId: PackId, options: CheckOptions): boolean {
  if (options.packFilter !== undefined) {
    return options.packFilter.includes(packId);
  }
  return Boolean(options.config.packs[packId]);
}

/**
 * The two corpus-aware (cross-file) rules and their pack: they `return []`
 * when `RuleContext.corpus` is absent and are `enabledByDefault: false`
 * inside a pack that is off by default, so pre-pass and rules can be
 * switched independently and end up mismatched.
 */
const CROSS_FILE_PACK: PackId = "code-slop";
const CROSS_FILE_RULE_IDS: readonly string[] = [
  "code-slop/unused-export",
  "code-slop/single-callsite-helper",
];

/**
 * The three facts the corpus-mismatch warning is built from, each judged
 * by the same predicates the scan uses: `isPackSelected` for the pack and
 * `isRuleEnabled` for the rules (looked up on the registry's `code-slop`
 * definition, since a `--pack` filter that excludes the pack also drops it
 * from `options.packs`). `packSkippedByFilter` distinguishes a pack the
 * filter excludes (a config `packs:` entry would not help) from one the
 * config simply leaves off. A cross-file rule runs exactly when
 * `packSelected && anyRuleEnabled` -- the pair of conditions the rule
 * loop in `_checkTextWithCorpus` applies per rule, through the same
 * predicates.
 */
function crossFileRunFacts(options: CheckOptions): {
  packSelected: boolean;
  packSkippedByFilter: boolean;
  anyRuleEnabled: boolean;
} {
  const packSelected = isPackSelected(CROSS_FILE_PACK, options);
  const packSkippedByFilter =
    options.packFilter !== undefined &&
    !options.packFilter.includes(CROSS_FILE_PACK);
  const anyRuleEnabled =
    allPacks
      .find((p) => p.id === CROSS_FILE_PACK)
      ?.rules.some(
        (r) =>
          CROSS_FILE_RULE_IDS.includes(r.id) &&
          isRuleEnabled(r.id, r.pack, r.enabledByDefault, options.config),
      ) ?? false;
  return { packSelected, packSkippedByFilter, anyRuleEnabled };
}

/**
 * One `CheckSummary.warnings` entry for a corpus run whose other switches
 * do not match it (see docs/configuration.md, "Enabling the corpus
 * pre-pass"): the pre-pass on with no cross-file rule to read the index,
 * or a cross-file rule running with no corpus to read. The text is built
 * from `crossFileRunFacts` and names ONLY the missing switch or switches
 * and how to set them -- a pack that is already on is never told to be
 * enabled, and a pack the `--pack`/`packFilter` filter excludes is blamed
 * on the filter (where a config `packs:` entry would not help), never on
 * the config. A warning alone does not change the exit code; the point is
 * that such a run no longer reads as a clean codebase. `checkText` (stdin,
 * one document) builds no corpus at all, so neither mismatch is
 * representable there and nothing warns.
 */
function corpusMismatchWarning(
  wantCorpus: boolean,
  options: CheckOptions,
): string | null {
  const facts = crossFileRunFacts(options);
  const rulesRun = facts.packSelected && facts.anyRuleEnabled;
  if (wantCorpus && !rulesRun) {
    const missing: string[] = [];
    if (!facts.packSelected) {
      missing.push(
        facts.packSkippedByFilter
          ? `the pack filter (--pack) does not name the code-slop pack, so it is skipped and a packs: entry in the config would not override the filter: add code-slop to the filter`
          : `the code-slop pack is off: enable it with packs: { "code-slop": true } or --pack code-slop`,
      );
    }
    if (!facts.anyRuleEnabled) {
      missing.push(
        `neither cross-file rule is enabled: enable code-slop/unused-export and/or code-slop/single-callsite-helper with rules: { "<rule id>": { "enabled": true } }`,
      );
    }
    return `corpus pre-pass is on but no cross-file rule runs, so the index is built and nothing reads it: ${missing.join("; ")} (see docs/configuration.md, "Enabling the corpus pre-pass")`;
  }
  if (!wantCorpus && rulesRun) {
    return `a cross-file rule is enabled but the corpus pre-pass is off, so it sees no cross-file data and reports nothing: enable the pre-pass with SLOP_CORPUS=1, corpus: true or corpusEnabled (see docs/configuration.md, "Enabling the corpus pre-pass")`;
  }
  return null;
}

function runRule(rule: Rule, ctx: RuleContext): Violation[] {
  try {
    return rule.check(ctx);
  } catch (err) {
    // A file a parser refused is not a broken rule: the rule has nothing to
    // say about it, and the run reports the file and fails for it.
    if (err instanceof ParseRefusedError) {
      reportUnparsed(ctx.config, err.message);
      return [];
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Rule ${rule.id} failed on ${ctx.file.path}: ${msg}`);
  }
}

export function checkFiles(
  files: string[],
  options: CheckOptions,
): CheckSummary {
  const { value, reports, unparsed } = runWithBoundReports(options.config, () =>
    _checkFiles(files, options),
  );
  return withBoundReports(value, reports, unparsed);
}

function _checkFiles(files: string[], options: CheckOptions): CheckSummary {
  // Route through `resolveScanRoot` so a `scanRoot` that happens to point
  // at a file (not just a directory) still resolves to the file's parent
  // directory, same contract every other caller of `resolveScanRoot` gets.
  // `_findNearestPackageRoot`/`process.cwd()` already return absolute
  // directories by construction, so they don't need it.
  const resolvedScanRoot = options.scanRoot
    ? resolveScanRoot(options.scanRoot)
    : (_findNearestPackageRoot(files) ?? process.cwd());

  // Build the corpus when explicitly requested (env, config option, or option flag).
  const wantCorpus =
    process.env.SLOP_CORPUS === "1" ||
    options.corpusEnabled === true ||
    options.config.corpus === true;
  // `buildCorpus` gets the caller's raw `options.scanRoot` (possibly
  // undefined), NOT `resolvedScanRoot`: `resolvedScanRoot` always falls
  // back to `process.cwd()` when no package.json is found near the
  // scanned files, but `buildCorpus`'s own fallback
  // (`pkgRoot = scanRoot ?? _findNearestPackageRoot(files)`) has no cwd
  // fallback by design — passing the resolved value here would make
  // `_resolveEntrypoints` run against an unrelated cwd package.json
  // instead of resolving no entrypoints, silently pulling that package's
  // exports into the corpus. `resolvedScanRoot` is still what
  // `RuleContext.scanRoot` (placement instruction globs) uses below.
  const corpus = wantCorpus
    ? buildCorpus(files, options.config, options.scanRoot, options.configAnchor)
    : undefined;

  const violations: Violation[] = [];
  // Kept only for files matching the `workflow-slop` file pattern, so a
  // large non-workflow file scanned in the same run isn't held in memory
  // a second time just for the `allowExpressions` usage check below.
  const workflowFiles: FileTarget[] = [];
  let scanned = 0;
  // Files not read because they were over the size limit. Keyed by resolved
  // path, so a file met twice (by the corpus pass and this loop, or given
  // twice) is named once, by the first spelling it is met under.
  const oversized = new Map<string, { path: string; size: number }>();
  // The oversize entries of THIS caller's file list only (not a package.json or
  // a corpus-only file below the scan), as the `notScanned` field: every file
  // this list names is either scanned or too large, so this is the accounting
  // for a direct `checkFiles` caller. `checkPath` overrides it for a directory
  // target, whose oversized files below it are named only by their warning.
  const listNotScanned = new Map<string, NotScannedEntry>();
  for (const filePath of files) {
    // Decide the kind before opening the file: a binary file is never read
    // at all, so it neither costs a read nor draws a size warning, and it
    // still counts as scanned exactly as it did before the size limit.
    const kind = detectFileKind(filePath, options.config, options.configAnchor);
    if (kind === "binary") {
      scanned++;
      continue;
    }
    const read = readCapped(filePath);
    if (read.status === "too-large") {
      const key = path.resolve(filePath);
      // First spelling wins: a file handed in under two spellings (e.g.
      // `big.txt` then `./big.txt`) is named once, by the first, in both the
      // size warning and the `notScanned` entry.
      if (!oversized.has(key)) {
        oversized.set(key, { path: filePath, size: read.size });
      }
      if (!listNotScanned.has(key)) {
        listNotScanned.set(key, { path: filePath, reason: "too-large" });
      }
      continue;
    }
    if (read.status === "error") throw read.error;
    // One object for the rules and for the `allowExpressions` check below: a
    // workflow file whose parse was refused is remembered by this object, so
    // the second reader does not wait for the parse bound again.
    const target: FileTarget = { path: filePath, text: read.text, kind };
    if (isRunScannedFile(target)) workflowFiles.push(target);
    // Appended one by one: a file with some hundred thousand findings would
    // overflow the argument list of a spread into `push`.
    for (const found of _checkTextWithCorpus(
      target,
      options,
      corpus,
      resolvedScanRoot,
    )) {
      violations.push(found);
    }
    scanned++;
  }
  const summary = summarize(violations, scanned);
  if (listNotScanned.size > 0)
    summary.notScanned = [...listNotScanned.values()];

  const warnings: string[] = [];
  // Pre-pass and cross-file rules mismatched in either direction: say so
  // once per scan, through the same warnings channel as the size and
  // unmatched-glob warnings (the CLI de-duplicates identical warning texts
  // when it merges one summary per target, so a multi-path run says it
  // once).
  const mismatch = corpusMismatchWarning(wantCorpus, options);
  if (mismatch !== null) warnings.push(mismatch);
  // The corpus pass also reads the nearest package.json, which may lie
  // outside the scanned files.
  for (const [filePath, size] of corpus?.filesSkippedForSize ?? []) {
    const key = path.resolve(filePath);
    if (!oversized.has(key)) oversized.set(key, { path: filePath, size });
  }
  for (const skipped of oversized.values())
    warnings.push(oversizedWarning(skipped.path, skipped.size));
  if (corpus && corpus.unmatchedEntrypointGlobs.length > 0) {
    warnings.push(
      ...corpus.unmatchedEntrypointGlobs.map(
        (glob) =>
          `entrypointGlobs pattern "${glob}" matched no scanned files: check for a typo, or that it's relative to the pattern anchor (see docs/configuration.md, "Path pattern anchor")`,
      ),
    );
  }
  const instructionGlobs = options.config.placement?.instructionGlobs ?? [];
  if (instructionGlobs.length > 0) {
    const unmatched = _unmatchedGlobs(
      options.config,
      "placement.instructionGlobs",
      resolvedScanRoot,
      files,
      instructionGlobs,
    );
    warnings.push(
      ...unmatched.map(
        (glob) =>
          `placement.instructionGlobs pattern "${glob}" matched no scanned files: check for a typo, or that it's relative to the pattern anchor (see docs/configuration.md, "Path pattern anchor")`,
      ),
    );
  }
  const allowExpressions = options.config.workflow?.allowExpressions ?? [];
  // An entry may match only in a workflow file that was not read, so nothing
  // is said about unmatched entries then.
  const workflowFileLeftOut = [...oversized.values()].some((skipped) =>
    isRunScannedFile({ path: skipped.path }),
  );
  if (
    allowExpressions.length > 0 &&
    !workflowFileLeftOut &&
    isPackSelected("workflow-slop", options)
  ) {
    // A workflow file whose parse was refused is like one that was not read:
    // an entry may match only there, so nothing is said about unmatched
    // entries, and the file is reported (once, however many rules met it).
    let unmatched: string[] = [];
    try {
      unmatched = findUnmatchedAllowExpressions(workflowFiles, options.config);
    } catch (err) {
      if (!(err instanceof ParseRefusedError)) throw err;
      reportUnparsed(options.config, err.message);
    }
    warnings.push(
      ...unmatched.map(
        (expr) =>
          `workflow.allowExpressions entry "${expr}" matched no scanned run: expression, check for a typo, extra whitespace, or that the file is actually a workflow file under .github/workflows/ or a composite action's action.yml`,
      ),
    );
  }
  const auditGateTemplates = options.config.workflow?.auditGateTemplates ?? [];
  // Scoped like the `allowExpressions` warning: silent when no audit workflow
  // file was read, and when one was left out, where a template may match only.
  const auditWorkflowScanned = workflowFiles.some((file) =>
    isAuditWorkflowFile(file),
  );
  const auditWorkflowLeftOut = [...oversized.values()].some((skipped) =>
    isAuditWorkflowFile({ path: skipped.path }),
  );
  if (
    auditGateTemplates.length > 0 &&
    auditWorkflowScanned &&
    !auditWorkflowLeftOut &&
    isPackSelected("workflow-slop", options)
  ) {
    // An audit workflow file whose parse was refused is like one that was not
    // read: a template may match only a gate block there, so nothing is said
    // about unmatched templates, and the file is reported (once, however many
    // rules and checks met it).
    let unmatchedTemplates: string[] = [];
    try {
      unmatchedTemplates = findUnmatchedAuditGateTemplates(
        workflowFiles,
        options.config,
      );
    } catch (err) {
      if (!(err instanceof ParseRefusedError)) throw err;
      reportUnparsed(options.config, err.message);
    }
    warnings.push(
      ...unmatchedTemplates.map(
        (name) =>
          `workflow.auditGateTemplates entry "${name}" matched no gate block in the scanned audit workflow files: check for a typo, or for a block that was rewritten or removed since it was registered`,
      ),
    );
  }
  if (warnings.length > 0) summary.warnings = warnings;
  return summary;
}

/**
 * The `CheckSummary.warnings` entry naming one file left out of a scan
 * because it was larger than the size limit (`util/bounded-read.ts`). It
 * names the file, its size and the limit, and travels through the same
 * warnings channel as the unmatched-glob and over-bound warnings, so the
 * text report, the JSON output, the `slop_check` tool and the action
 * annotations all show it. A warning alone does not change the exit code.
 */
function oversizedWarning(filePath: string, size: number): string {
  return `skipped ${filePath}: ${size} bytes is over the ${MAX_FILE_BYTES}-byte (5 MiB) scan limit, not read`;
}

export function checkPath(
  rootPath: string,
  options: CheckOptions,
): CheckSummary {
  const { value, reports, unparsed } = runWithBoundReports(
    options.config,
    () => {
      const files = walkDir(rootPath, options.config, options.configAnchor);
      const summary = checkFiles(files, {
        ...options,
        // `resolveScanRoot` collapses `rootPath` (or an explicit
        // `options.scanRoot`) down to an absolute DIRECTORY: when the target
        // is a single file, that's the file's parent directory, not the file
        // itself. Passing the file itself through unresolved was the bug:
        // `path.relative(file, file)` is `""`, so a single-file `checkPath`
        // call could never match any `placement.instructionGlobs` pattern
        // even though scanning the same file's parent directory did.
        scanRoot: resolveScanRoot(options.scanRoot ?? rootPath),
      });
      // One entry for the target itself at most: a caller handed the path to
      // `checkPath`, so it accounts for that path, not for the files below it.
      normalizeTargetNotScanned(
        summary,
        rootPath,
        options.config,
        options.configAnchor,
      );
      return summary;
    },
  );
  return withBoundReports(value, reports, unparsed);
}

/**
 * Resolve the absolute scan-root DIRECTORY for an arbitrary check target:
 * a file or a directory, given relative, `./`-prefixed, or absolute. This
 * is the single place `RuleContext.scanRoot` is derived from a target
 * path: `checkPath` (from its `rootPath` argument or an explicit
 * `options.scanRoot`), `checkFiles` (from `options.scanRoot`), and
 * `resolveScanRootForFile` (`checkText`'s fallback, from an explicit
 * `options.scanRoot`) all route through it. That guarantees a single-file
 * target and its parent directory resolve to the exact same scan root,
 * and therefore the same `path.relative(scanRoot, file)`, regardless of
 * which one was scanned or how its path was spelled.
 *
 * Without this, `checkPath(<file>)` used the file itself as the scan root:
 * `path.relative(file, file)` is `""`, so no `placement.instructionGlobs`
 * pattern (built-in or configured) could ever match a single-file target,
 * even though scanning its parent directory matched fine. That's the same
 * class of bug as the pack's original raw-path-match issue: a scan result
 * silently depending on the *shape* of the invocation rather than the
 * target's actual location, so it's fixed here structurally, in one
 * place, instead of special-cased per caller.
 */
function resolveScanRoot(target: string): string {
  const abs = path.resolve(target);
  try {
    if (fs.statSync(abs).isFile()) return path.dirname(abs);
  } catch {
    // Doesn't exist on disk (e.g. a synthetic path in a test, or a race
    // with something deleting it): treat it as directory-shaped and
    // return it as-is, same as this function's behaviour for any other
    // non-file path.
  }
  return abs;
}

/**
 * Resolve the scan-root directory a single file's scan-root-relative globs
 * (`placement.instructionGlobs`) should be matched against, when no
 * explicit `CheckOptions.scanRoot` was given — `checkText`'s only caller
 * has no file list to derive one from, so it walks up from the file's own
 * directory instead. Falls back to `process.cwd()` when no `package.json`
 * is found, same as `_resolveEntrypointGlobs`'s `globRoot` fallback.
 */
function resolveScanRootForFile(filePath: string, scanRoot?: string): string {
  if (scanRoot) return resolveScanRoot(scanRoot);
  return (
    _findNearestPackageRootFrom(path.dirname(path.resolve(filePath))) ??
    process.cwd()
  );
}

/**
 * Like `_resolveEntrypointGlobs` but without the "add matches to a Set"
 * side effect `entrypointGlobs` needs for corpus building — placement
 * globs don't feed a corpus, so `checkFiles` only needs to know which
 * patterns matched nothing, to turn into a `CheckSummary.warnings` entry.
 */
function _unmatchedGlobs(
  config: ResolvedConfig,
  field: string,
  root: string,
  files: string[],
  globs: string[],
): string[] {
  const matched = new Array<boolean>(globs.length).fill(false);
  for (const filePath of files) {
    const rel = path
      .relative(root, path.resolve(filePath))
      .split(path.sep)
      .join("/");
    const open = globs.filter((_, i) => !matched[i]);
    if (open.length === 0) break;
    const hits = globsMatchBounded(config, field, open, [rel]);
    let k = 0;
    for (let i = 0; i < globs.length; i++) {
      if (!matched[i] && hits[k++]) matched[i] = true;
    }
  }
  return globs.filter((_, i) => !matched[i]);
}

// ─────────────────────────── Corpus building ──────────────────────────────────

/**
 * Build a cross-file Corpus from the given file list.
 *
 * Each .ts/.js file in `files` is parsed once; the pass extracts:
 *   - every exported symbol (ExportNamedDeclaration / ExportDefaultDeclaration)
 *   - every identifier reference (imported names + CallExpression callee names)
 *
 * Entrypoints are resolved from the nearest `package.json` relative to
 * `scanRoot` (or the first file's directory when `scanRoot` is omitted),
 * plus any file matched by `config.entrypointGlobs`.
 */
export function buildCorpus(
  files: string[],
  config: ResolvedConfig,
  scanRoot?: string,
  configAnchor?: string,
): Corpus {
  const exportsByFile = new Map<string, CorpusExportEntry[]>();
  const referencingFilesByName = new Map<string, Set<string>>();
  const entrypoints = new Set<string>();
  const callCountBySymbol = new Map<string, number>();
  // Files reached via `export * from "./mod.js"` somewhere in the scan.
  // Merged into `entrypoints` after the main loop (see rationale below).
  const starReexportTargets = new Set<string>();
  // Files left out because they were larger than the size limit (see the
  // Corpus field's own doc).
  const filesSkippedForSize = new Map<string, number>();
  // Files left out because their parse did not finish within the parse bound.
  const filesNotParsed = new Set<string>();

  const addExport = (
    filePath: string,
    symbol: string,
    node: TSESTree.Node,
    file: FileTarget,
  ): void => {
    const entry: CorpusExportEntry = {
      file: filePath,
      symbol,
      loc: nodeLoc(node),
      snippet: snippet(file, node),
    };
    let list = exportsByFile.get(filePath);
    if (!list) {
      list = [];
      exportsByFile.set(filePath, list);
    }
    list.push(entry);
  };

  const addReference = (filePath: string, name: string): void => {
    let referencingFiles = referencingFilesByName.get(name);
    if (!referencingFiles) {
      referencingFiles = new Set<string>();
      referencingFilesByName.set(name, referencingFiles);
    }
    referencingFiles.add(filePath);
  };

  for (const filePath of files) {
    // Decide whether this file is TypeScript/JavaScript from its path and
    // kind before opening it: a file the corpus would discard anyway (a
    // binary, a prose file, a non-code kind) is never read, so a large one
    // of those never costs a read or draws a size skip. `isTypeScriptOrJavaScript`
    // reads only `kind` and `path`, never `text`, so the probe carries none.
    const kind = detectFileKind(filePath, config, configAnchor);
    if (!isTypeScriptOrJavaScript({ path: filePath, text: "", kind })) continue;

    let text: string;
    const read = readCapped(filePath);
    if (read.status === "error") continue;
    if (read.status === "too-large") {
      filesSkippedForSize.set(filePath, read.size);
      continue;
    }
    text = read.text;

    const file: FileTarget = {
      path: filePath,
      text,
      kind,
    };

    let result: ReturnType<typeof parseTsFile>;
    try {
      result = parseTsFile(file);
    } catch (err) {
      if (!(err instanceof ParseRefusedError)) throw err;
      reportUnparsed(config, err.message);
      filesNotParsed.add(filePath);
      continue;
    }
    if (!result.ok) continue;

    walk(result.ast as unknown as AnyNode, (node) => {
      // ── Collect exports ─────────────────────────────────────────────────
      if (node.type === "ExportNamedDeclaration") {
        const exportNode = node as TSESTree.ExportNamedDeclaration;
        if (exportNode.declaration) {
          for (const name of extractDeclaredNames(
            exportNode.declaration as AnyNode,
          )) {
            addExport(filePath, name, exportNode, file);
          }
        }
        for (const spec of exportNode.specifiers) {
          const exported = spec.exported;
          const name = exported.type === "Identifier" ? exported.name : null;
          if (name) addExport(filePath, name, spec, file);

          // A re-export (`export { x } from "./other.js"`) is a real
          // consumer of `x` in the *other* module — without this, every
          // barrel re-export makes its underlying symbol look unused.
          // `local` is the name as it exists in the source module (the
          // pre-rename name); that's what needs to count as referenced.
          if (exportNode.source && spec.local.type === "Identifier") {
            addReference(filePath, spec.local.name);
          }
        }
        return;
      }
      if (node.type === "ExportDefaultDeclaration") {
        addExport(filePath, "default", node, file);
        return;
      }
      // `export * from "./mod.js"` (and `export * as ns from "./mod.js"`).
      // We don't know which of `mod`'s exports are actually consumed
      // downstream of the barrel without resolving the whole re-export
      // chain, so — same trade-off as the package.json entrypoint
      // exemption — treat the *entire* resolved file as reachable public
      // API rather than tracking individual symbols. Cheaper than full
      // resolution, and it closes the false positive: without this, every
      // symbol in a file that's only ever consumed through a `export *`
      // barrel was flagged as unused.
      if (node.type === "ExportAllDeclaration") {
        const exportAll = node as TSESTree.ExportAllDeclaration;
        const src = exportAll.source;
        const specifier =
          src && typeof src.value === "string" ? src.value : null;
        if (specifier && specifier.startsWith(".")) {
          const abs = path.resolve(path.dirname(filePath), specifier);
          const resolved = _resolveSourceFile(abs);
          if (resolved) starReexportTargets.add(resolved);
        }
        // `export * as ns from "./mod.js"` — unlike a bare `export *`,
        // this form declares a real, trackable name (`ns`) on *this* file.
        // Track it like any other named export so it can still be flagged
        // as unused if nothing ever consumes `ns` from the barrel.
        if (exportAll.exported && exportAll.exported.type === "Identifier") {
          addExport(filePath, exportAll.exported.name, exportAll, file);
        }
        return;
      }

      // ── Collect references: imports ──────────────────────────────────────
      if (node.type === "ImportDeclaration") {
        for (const spec of (node as TSESTree.ImportDeclaration).specifiers) {
          if (spec.type === "ImportSpecifier") {
            const imported = (spec as TSESTree.ImportSpecifier).imported;
            addReference(
              filePath,
              imported.type === "Identifier" ? imported.name : "default",
            );
          } else if (spec.type === "ImportDefaultSpecifier") {
            addReference(filePath, "default");
          }
          // ImportNamespaceSpecifier (import * as ns) — no specific symbol to track
        }
        return;
      }

      // ── Collect references: call expressions ─────────────────────────────
      if (node.type === "CallExpression") {
        const callee = (node as TSESTree.CallExpression).callee;
        if (callee.type === "Identifier") {
          addReference(filePath, callee.name);
          callCountBySymbol.set(
            callee.name,
            (callCountBySymbol.get(callee.name) ?? 0) + 1,
          );
        }
        return;
      }
    });
  }

  // ── Resolve package.json entrypoints ──────────────────────────────────────
  const pkgRoot = scanRoot ?? _findNearestPackageRoot(files);
  if (pkgRoot) _resolveEntrypoints(pkgRoot, entrypoints, filesSkippedForSize);

  // `entrypointGlobs` doesn't require a package.json — resolve it whenever
  // globs are configured, independent of the `if (pkgRoot)` branch above,
  // so programmatic `checkFiles` callers without a package.json in scope
  // still get it. Root is `scanRoot` when given, else the nearest
  // package.json directory, else `process.cwd()` (see the JSDoc on
  // `ResolvedConfig.entrypointGlobs` in types.ts for the same contract).
  const entrypointGlobs = config.entrypointGlobs ?? [];
  let unmatchedEntrypointGlobs: string[] = [];
  if (entrypointGlobs.length > 0) {
    const globRoot = scanRoot ?? pkgRoot ?? process.cwd();
    unmatchedEntrypointGlobs = _resolveEntrypointGlobs(
      config,
      globRoot,
      files,
      entrypointGlobs,
      entrypoints,
    );
  }

  // `export * from` targets are exempted the same way package.json
  // entrypoints are (see the ExportAllDeclaration branch above).
  for (const target of starReexportTargets) entrypoints.add(target);

  return {
    exportsByFile,
    referencingFilesByName,
    entrypoints,
    callCountBySymbol,
    unmatchedEntrypointGlobs,
    filesSkippedForSize,
    filesNotParsed,
  };
}

/** Walk up from the first file looking for a package.json directory. */
function _findNearestPackageRoot(files: string[]): string | null {
  if (files.length === 0) return null;
  return _findNearestPackageRootFrom(path.dirname(path.resolve(files[0])));
}

/** Walk up from `startDir` (inclusive) looking for a package.json directory. */
function _findNearestPackageRootFrom(startDir: string): string | null {
  let dir = startDir;
  for (let i = 0; i < 20; i++) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const TS_SOURCE_EXTS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
];

/**
 * Resolve an absolute path to an existing *file* on disk: try it verbatim,
 * then swap its (real or apparent) extension across `TS_SOURCE_EXTS`, then
 * — if it's a directory (e.g. `main: "./src"`, or `export * from "./util"`
 * with the real file at `util/index.ts`) — try `index.<ext>` inside it,
 * matching Node's own directory-import resolution. Returns null when
 * nothing on disk matches — e.g. a dist-only path with no source
 * counterpart in the scan root, or an unresolvable specifier.
 *
 * `fs.existsSync` alone is not enough to accept the verbatim path: it's
 * also true for directories, and a bare directory can never be the actual
 * source file that ends up in `entrypoints` / a scanned file's path.
 * Shared by package.json entrypoint resolution and `export * from`
 * resolution, which both need the same "given a path, find the real
 * source file" logic.
 */
function _resolveSourceFile(abs: string): string | null {
  if (fs.existsSync(abs)) {
    const stat = fs.statSync(abs);
    if (stat.isFile()) return abs;
    if (stat.isDirectory()) {
      for (const ext of TS_SOURCE_EXTS) {
        const candidate = path.join(abs, "index" + ext);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile())
          return candidate;
      }
      return null;
    }
  }
  const base = abs.replace(/\.[cm]?[jt]s[x]?$/, "");
  for (const ext of TS_SOURCE_EXTS) {
    const candidate = base + ext;
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile())
      return candidate;
  }
  return null;
}

interface _PkgEntryShape {
  main?: string;
  bin?: string | Record<string, string>;
  exports?: unknown;
}

/**
 * Populate `into` with absolute TS/JS source file paths reachable via
 * the package.json `main`, `bin`, and `exports` fields at `root`.
 *
 * The resolution is opportunistic: it tries the path verbatim, then
 * a set of source-file extension substitutions.  Files that cannot be
 * resolved on-disk are silently skipped (they may be pre-built dist
 * paths that map to no source file in the scan root).
 */
function _resolveEntrypoints(
  root: string,
  into: Set<string>,
  skippedForSize: Map<string, number>,
): void {
  let pkg: _PkgEntryShape;
  // An unreadable or malformed manifest resolves no entrypoints. One over the
  // size limit is recorded as well: without its entrypoints a public export
  // would look unused.
  const manifest = path.join(root, "package.json");
  const read = readCapped(manifest);
  if (read.status === "too-large") skippedForSize.set(manifest, read.size);
  if (read.status !== "ok") return;
  try {
    pkg = JSON.parse(read.text) as _PkgEntryShape;
  } catch {
    return;
  }

  function tryAdd(raw: unknown): void {
    if (typeof raw !== "string") return;
    // Condition keys (e.g. "import", "require", "default") start without ".".
    if (!raw.startsWith(".")) return;
    const resolved = _resolveSourceFile(path.resolve(root, raw));
    if (resolved) into.add(resolved);
  }

  function walkExportsField(val: unknown): void {
    if (typeof val === "string") {
      tryAdd(val);
      return;
    }
    if (!val || typeof val !== "object") return;
    if (Array.isArray(val)) {
      for (const item of val) walkExportsField(item);
      return;
    }
    for (const v of Object.values(val as Record<string, unknown>))
      walkExportsField(v);
  }

  if (pkg.main) tryAdd(pkg.main);

  if (pkg.bin) {
    if (typeof pkg.bin === "string") tryAdd(pkg.bin);
    else for (const v of Object.values(pkg.bin)) tryAdd(v);
  }

  if (pkg.exports) walkExportsField(pkg.exports);
}

/**
 * Populate `into` with every scanned file whose path (relative to `root`,
 * forward-slash normalized) matches one of `globs`.
 *
 * This is the escape hatch for the case `_resolveEntrypoints` cannot handle:
 * `package.json` `main`/`bin`/`exports` typically point at compiled `dist/`
 * output, so when the scan targets `src/` the real public-API barrel is
 * never recognised as an entrypoint and its re-exports get flagged as dead.
 * `config.entrypointGlobs` lets a project mark that barrel explicitly, e.g.
 * `entrypointGlobs: ["src/index.ts"]`.
 *
 * Returns the subset of `globs` that matched zero scanned files, so the
 * caller can surface a warning — a typo'd or wrongly-rooted pattern would
 * otherwise fail silently and leave the corpus rules behaving as if
 * `entrypointGlobs` had never been set.
 */
function _resolveEntrypointGlobs(
  config: ResolvedConfig,
  root: string,
  files: string[],
  globs: string[],
  into: Set<string>,
): string[] {
  const matchCounts = new Array<number>(globs.length).fill(0);
  for (const filePath of files) {
    const abs = path.resolve(filePath);
    const rel = path.relative(root, abs).split(path.sep).join("/");
    const hits = globsMatchBounded(config, "entrypointGlobs", globs, [rel]);
    for (let i = 0; i < hits.length; i++) {
      if (hits[i]) {
        into.add(abs);
        matchCounts[i]++;
      }
    }
  }
  return globs.filter((_, i) => matchCounts[i] === 0);
}

export function summarize(
  violations: Violation[],
  filesScanned: number,
): CheckSummary {
  return {
    filesScanned,
    violations,
    blockCount: violations.filter((v) => v.severity === "block").length,
    warnCount: violations.filter((v) => v.severity === "warn").length,
    infoCount: violations.filter((v) => v.severity === "info").length,
  };
}

/**
 * Whether a file handed to `checkPath` on its own is scanned for content:
 * no ignore list matches it and its kind is not `binary`. For a caller that
 * has to say what a scan would have covered without running one.
 */
export function isScannedFile(
  filePath: string,
  config: ResolvedConfig,
  anchor?: string,
): boolean {
  return (
    !shouldIgnore(filePath, config, false, anchor) &&
    detectFileKind(filePath, config, anchor) !== "binary"
  );
}

function walkDir(
  rootPath: string,
  config: ResolvedConfig,
  anchor?: string,
): string[] {
  const stat = fs.statSync(rootPath);
  if (stat.isFile()) {
    return shouldIgnore(rootPath, config, false, anchor) ? [] : [rootPath];
  }
  const out: string[] = [];
  const stack: string[] = [rootPath];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const isDir = entry.isDirectory();
      if (shouldIgnore(full, config, isDir, anchor)) continue;
      if (isDir) {
        stack.push(full);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  }
  return out;
}

function shouldIgnore(
  filePath: string,
  config: ResolvedConfig,
  isDirectory: boolean,
  /**
   * The config-pattern anchor from `resolvePatternAnchor`. When given,
   * `ignorePaths` matches `filePath` relativized to it, restoring the
   * `check .` verdict for an explicit file/directory argument spelled
   * differently (absolute, or relative to a different cwd). When
   * omitted, `ignorePaths` matches `filePath` exactly as spelled, the
   * pre-existing behavior.
   */
  anchor?: string,
): boolean {
  return ignoreMatches(
    config.ignorePaths,
    filePath,
    config,
    isDirectory,
    anchor,
  );
}

/**
 * Whether one glob list ignores `filePath`, with the same anchor rule, the
 * same directory-candidate forms and the same bounded matching as
 * `shouldIgnore` (which is `ignoreMatches` against `config.ignorePaths`, the
 * merged list). Factored out so the origin of a match can be recovered for a
 * not-scanned regular-file target (`ignoreReason`, never a directory target):
 * the engine names it `ignored-by-default` when the built-in list
 * (`DEFAULT_IGNORES`) matches it and `ignored-by-config` when only a
 * configured entry does. A pattern that went over the match bound is disabled
 * by the earlier walk, so it matches here as it did there (as not matching),
 * and a cheap built-in glob is matched without the bound; no over-bound glob
 * is reported a second time.
 */
function ignoreMatches(
  globs: readonly string[],
  filePath: string,
  config: ResolvedConfig,
  isDirectory: boolean,
  anchor?: string,
): boolean {
  const spelled = filePath.split(path.sep).join("/");
  const normalized = anchor
    ? path.relative(anchor, path.resolve(filePath)).split(path.sep).join("/")
    : spelled;
  const candidates = isDirectory
    ? [normalized, normalized + "/"]
    : [normalized];
  if (
    globsMatchBounded(config, "ignorePaths", globs, candidates).some(Boolean)
  ) {
    return true;
  }
  // `dir/**` also ignores the directory `dir` itself. The directory form is
  // matched under the configured glob's own text, so it is reported once,
  // under what the config says.
  if (!isDirectory) return false;
  const sources = globs.filter((g) => g.endsWith("/**"));
  return globsMatchBounded(
    config,
    "ignorePaths",
    sources.map((g) => g.slice(0, -3)),
    [normalized],
    sources,
  ).some(Boolean);
}

/**
 * The ignore origin of a regular-file target as a reason, or null when no
 * ignore list matches it. The built-in list is consulted first, so a file both
 * the built-in list and the config match reads `ignored-by-default` (see
 * `CheckSummary.notScanned`). Only a regular file asks this: a directory target
 * never does (see `normalizeTargetNotScanned`), so only the file candidate form
 * (the path as spelled, no directory form) is matched.
 */
function ignoreReason(
  filePath: string,
  config: ResolvedConfig,
  anchor?: string,
): NotScannedReason | null {
  if (ignoreMatches(DEFAULT_IGNORES, filePath, config, false, anchor)) {
    return "ignored-by-default";
  }
  if (ignoreMatches(config.ignorePaths, filePath, config, false, anchor)) {
    return "ignored-by-config";
  }
  return null;
}

/**
 * Reduce a directory or file target's own `notScanned` to at most one entry.
 * `checkFiles` reports every oversized file of the list it was handed, which
 * for a directory target is the walk expansion below it: those are named only
 * by their existing size warning (see docs/configuration.md, "File size
 * limit"), never listed here. So a target that scanned at least one file has no
 * entry; a single-file target that was too large keeps the `too-large` entry
 * `checkFiles` built for it (that file is the target); anything else gets one
 * entry for the target itself: a regular file its ignore origin, or `no-files`;
 * a directory, or an entry that is neither a regular file nor a directory,
 * always `no-files`. Only a regular file asks the ignore lists: the walk has
 * matched it already, so no over-bound glob is reported that the walk did not
 * see. The walk never matches a directory target against its own name; doing it
 * here could take a glob over the bound and fail a run that otherwise exits 0.
 */
function normalizeTargetNotScanned(
  summary: CheckSummary,
  rootPath: string,
  config: ResolvedConfig,
  anchor?: string,
): void {
  if (summary.filesScanned > 0) {
    delete summary.notScanned;
    return;
  }
  if (fs.statSync(rootPath).isFile()) {
    if ((summary.notScanned?.length ?? 0) > 0) return;
    summary.notScanned = [
      {
        path: rootPath,
        reason: ignoreReason(rootPath, config, anchor) ?? "no-files",
      },
    ];
    return;
  }
  summary.notScanned = [{ path: rootPath, reason: "no-files" }];
}
