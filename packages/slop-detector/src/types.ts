export type Severity = "block" | "warn" | "info";

export type PackId =
  | "agent-tics"
  | "prose-slop"
  | "comment-slop"
  | "code-slop"
  | "ui-slop"
  | "placement-slop"
  | "workflow-slop"
  | "review-slop";

export interface FileTarget {
  path: string;
  text: string;
  kind: FileKind;
}

export type FileKind = "prose" | "code" | "style" | "markup" | "binary";

/** A single exported symbol, pre-resolved to a report-ready location. */
export interface CorpusExportEntry {
  file: string;
  symbol: string;
  loc: { line: number; column: number; endLine: number; endColumn: number };
  /** Short source snippet for the violation's `matched` field. */
  snippet: string;
}

export interface Corpus {
  /**
   * Every exported symbol in the scan root, grouped by file. Built by
   * `buildCorpus` when the corpus feature flag is active and consumed
   * directly by `code-slop/unused-export` — the rule does not re-parse a
   * file or re-walk its AST to rediscover its own export list.
   *
   * Note: a file with multiple declarations for the same exported name
   * (e.g. overloaded `function` signatures, each satisfying
   * `extractDeclaredNames`) produces one entry per declaration here, not
   * one per unique symbol name — callers that care about uniqueness must
   * de-duplicate by `symbol`.
   */
  exportsByFile: Map<string, CorpusExportEntry[]>;
  /**
   * Inverted index: identifier name -> set of files whose reference set
   * contains that name (imported, called, or re-exported from). Lets
   * corpus-aware rules answer "is this name used by any file other than
   * mine?" in O(1) instead of scanning every file's reference set per
   * export.
   */
  referencingFilesByName: Map<string, Set<string>>;
  /**
   * Source files reachable from the nearest package.json
   * via `main`, `bin`, or `exports` fields, plus any file matched by
   * `config.entrypointGlobs`.
   */
  entrypoints: Set<string>;
  /**
   * Total count of CallExpression nodes whose callee is a plain Identifier,
   * aggregated across all scanned files.  Used by corpus-aware rules to
   * detect single-call-site helpers.
   */
  callCountBySymbol: Map<string, number>;
  /**
   * `config.entrypointGlobs` patterns that matched zero scanned files.
   * `checkFiles` turns these into `CheckSummary.warnings` — a typo'd or
   * wrongly-rooted glob otherwise fails silently and the corpus rules
   * behave exactly as if `entrypointGlobs` had never been set.
   */
  unmatchedEntrypointGlobs: string[];
  /**
   * Files `buildCorpus` did not read because they were larger than the scan's
   * size limit (`util/bounded-read.ts`), with their size in bytes: scanned
   * files under the path passed in, and the package.json that names the
   * entrypoints. A reference, call or entrypoint in one of these files was
   * never seen, so the cross-file rules report nothing when the map is not
   * empty (see docs/configuration.md, "File size limit"). Optional so a
   * hand-built `Corpus` that leaves it out still type-checks and is read as
   * a complete corpus.
   */
  filesSkippedForSize?: ReadonlyMap<string, number>;
  /**
   * Files `buildCorpus` read but could not index because the parser did not
   * finish within the parse bound (`util/bounded-parse.ts`). Their references
   * and calls were never seen either, so the cross-file rules report nothing
   * when the set is not empty; the run itself fails with a report naming each
   * file (see docs/configuration.md, "Parse bounds"). Optional for the same
   * reason as `filesSkippedForSize`.
   */
  filesNotParsed?: ReadonlySet<string>;
}

export interface RuleContext {
  file: FileTarget;
  config: ResolvedConfig;
  /** Present only when SLOP_CORPUS=1 env var or config.corpus:true is active. */
  corpus?: Corpus;
  /**
   * The absolute directory a scan-root-relative glob (e.g.
   * `placement.instructionGlobs`) should be matched against. Always
   * populated by `checkText`/`checkFiles`/`checkPath`: `CheckOptions.scanRoot`
   * when given, else the nearest directory containing a `package.json`
   * (walked up from the file being checked), else `process.cwd()` — the
   * same fallback order `buildCorpus`/`_resolveEntrypointGlobs` use for
   * `entrypointGlobs`. Optional only so a hand-built `RuleContext` (as
   * opposed to one produced by the engine) still type-checks.
   */
  scanRoot?: string;
}

/**
 * Why one path handed to a scan was not scanned. A closed set; the strings are
 * the published contract (the batch tool of a downstream task reads them), so a
 * new value is a contract change. See `CheckSummary.notScanned`.
 */
export type NotScannedReason =
  /** The built-in ignore list (`DEFAULT_IGNORES`) matches the path. */
  | "ignored-by-default"
  /** Only a `ignorePaths` entry the config added matches the path. */
  | "ignored-by-config"
  /** A regular file over the 5 MiB scan limit; see `docs/configuration.md`. */
  | "too-large"
  /** An explicit target spelled inside the working directory whose real path (a symbolic link) leaves it. */
  | "outside-working-directory"
  /** The same resolved path was handed in earlier in the same run. */
  | "duplicate"
  /** A directory, or an entry that is neither a regular file nor a directory, under which no file was scanned. */
  | "no-files";

/** One handed-in path that was not scanned, and why. */
export interface NotScannedEntry {
  /** The path exactly as it was handed in. */
  path: string;
  reason: NotScannedReason;
}

export interface Violation {
  ruleId: string;
  pack: PackId;
  severity: Severity;
  path: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
  message: string;
  rationale: string;
  matched: string;
}

export interface Rule {
  id: string;
  pack: PackId;
  defaultSeverity: Severity;
  enabledByDefault: boolean;
  rationale: string;
  appliesTo: (file: FileTarget) => boolean;
  check: (ctx: RuleContext) => Violation[];
}

export interface PackDefinition {
  id: PackId;
  description: string;
  rules: Rule[];
}

export interface RuleOverride {
  severity?: Severity;
  enabled?: boolean;
}

export interface ResolvedConfig {
  packs: Record<PackId, boolean>;
  ruleOverrides: Record<string, RuleOverride>;
  ignorePaths: string[];
  treatAsProse: string[];
  treatAsCode: string[];
  /** When true, `checkFiles`/`checkPath` will build a corpus for cross-file rules. */
  corpus?: boolean;
  /**
   * Glob patterns marking additional files as public-API entrypoints for
   * the corpus pre-pass, on top of whatever `package.json` main/bin/exports
   * resolve to. Use this to mark a `src/` barrel whose package.json
   * entrypoints point at compiled `dist/` output, so the corpus-aware
   * rules don't flag its re-exports.
   *
   * Matched relative to `CheckOptions.scanRoot` when given, else the
   * nearest directory containing a `package.json`, else `process.cwd()`
   * (see `buildCorpus` in engine.ts). Optional and defaulting to `[]` so
   * that omitting it — including from a hand-built `ResolvedConfig`
   * object, as opposed to one produced by `defaultConfig`/`mergeConfig` —
   * is not a breaking change.
   */
  entrypointGlobs?: string[];
  /**
   * Config surface for the `placement-slop` pack: org-, machine-, and
   * point-in-time-bound evidence leaking into reusable instruction files.
   * All three fields default to `[]` in `defaultConfig`/`mergeConfig`, so a
   * hand-built `ResolvedConfig` that omits `placement` entirely (as opposed
   * to one produced by those two functions) still works: every rule reads
   * through `config.placement?.<field> ?? []`.
   */
  placement?: {
    /** Regex patterns (compiled as given, no implicit flags) naming this org's own handles/products/paths. */
    markers: string[];
    /** Additive glob patterns, on top of the pack's built-in instruction-file globs (SKILL.md, AGENTS.md, ...). */
    instructionGlobs: string[];
    /** Regex patterns, matched per line; only the span a pattern actually matched is excused, across every rule in the pack: a violation that is not wholly inside one such span still fires. */
    allow: string[];
  };
  /**
   * Config surface for the `workflow-slop` pack: GitHub Actions `run:`
   * expression-injection detection. Defaults to `[]` in
   * `defaultConfig`/`mergeConfig`, so a hand-built `ResolvedConfig` that
   * omits `workflow` entirely still works: the rule reads through
   * `config.workflow?.allowExpressions ?? []`.
   */
  workflow?: {
    /**
     * Additional exact-match expression bodies (as written between
     * `${{` and `}}`, whitespace-trimmed) treated as safe on top of the
     * pack's built-in allowlist — for example a repo-verified-literal
     * `matrix.<field>` reference, which the pack deliberately excludes
     * by default (see `workflow-slop.ts` for why).
     */
    allowExpressions: string[];
    /**
     * Additional `owner/repo@vN` entries treated as a Node-20 GitHub
     * Actions major by `workflow-slop/node20-action-major`, on top of the
     * pack's built-in default list (`src/data/node20-actions.ts`). Lets a
     * repo extend the list (a newly discovered Node-20 major, or a
     * locally vendored action) without waiting on a slop-detector release.
     */
    node20Majors: string[];
    /**
     * `owner/repo@vN` entries removed from the effective Node-20 list
     * before `workflow-slop/node20-action-major` runs (applied after
     * `node20Majors`, so it can also drop a config-added entry). Use this
     * once an action's moving major tag has migrated off Node 20.
     */
    node20MajorsIgnore: string[];
    /**
     * Exact npm-audit gate blocks this repo has reviewed and vouched
     * for, recognised by `workflow-slop/audit-gate-shape` on top of its
     * built-in shapes. Ships empty: a canonical gate block is org
     * content, not package content, so the package carries no template
     * of its own.
     */
    auditGateTemplates: AuditGateTemplate[];
    /**
     * Additional `owner/repo:input` entries treated by
     * `workflow-slop/run-expression` as a `with:` input a listed action
     * executes as code (on top of the pack's built-in default list,
     * `src/data/executed-action-inputs.ts`). A `${{ ... }}` expression
     * inside a listed input is scanned BEFORE the rule's ordinary
     * `with:` exemption, the same way a `run:` scalar is: every other
     * input of the same step, and this input on an action not on the
     * list, stay exempt. Lets a repo extend the list (a locally vendored
     * action, a newly reviewed third-party one) without waiting on a
     * slop-detector release.
     */
    executedActionInputs: string[];
  };
  /**
   * Config surface for the `review-slop` pack: run-local review tokens
   * (finding ids, round references, workspace-handoff phrases) leaking
   * into Markdown, TS/JS source comments, test titles, and a
   * commit-message file. `allow` defaults to `[]` (same per-span regex
   * semantics as `placement.allow`); `allowPaths` defaults to a
   * single-entry glob matching any nested `CHANGELOG.md` (a repo's
   * changelog convention narrates rounds and finding ids by design, so
   * it is excused at the file level rather than per match) in
   * `defaultConfig`/`mergeConfig`, so a hand-built
   * `ResolvedConfig` that omits `review` entirely still works: every rule
   * reads through `config.review?.<field> ?? <same default>`.
   */
  review?: {
    /** Regex patterns; a matched span is excused across every rule in the pack. */
    allow: string[];
    /** Glob patterns (matched relative to the scan root); a whole matching file is skipped by every rule in the pack. */
    allowPaths: string[];
  };
}

/**
 * One registered npm-audit gate template. `sha256` is the digest of the
 * gate block's normalised statements (each statement trimmed, prefixed
 * with the `;`, `&&`, `||` or `|` boundary it followed, joined by
 * newlines); `statements` is a newline-separated block written out, from
 * which the digest is computed without separator prefixes, so a block
 * that carries an in-line boundary needs the `sha256` form. Exactly one
 * of the two is given.
 *
 * A matched template is trusted as is: `audit-gate-shape` runs no shape
 * analysis on a block whose digest matches, because registering the
 * digest is the operator's statement that they reviewed this exact
 * script. The cost is the flip side of that: any later edit to a
 * registered block changes its digest and is reported until the
 * operator registers the new one.
 */
export interface AuditGateTemplate {
  /** Name used in messages and in the config file, for the operator. */
  name: string;
  /** Lowercase hex sha256 of the trimmed, separator-prefixed statements joined by newlines. */
  sha256?: string;
  /** The statements of a newline-separated block, hashed without separator prefixes. */
  statements?: string[];
}

export interface CheckSummary {
  filesScanned: number;
  violations: Violation[];
  blockCount: number;
  warnCount: number;
  infoCount: number;
  /**
   * Engine-level configuration warnings, distinct from lint violations —
   * populated with one entry per zero-match glob pattern from either
   * `entrypointGlobs` or `placement.instructionGlobs`, and one per config
   * regex or glob that did not finish within the match time bound (see
   * `util/bounded-match.ts`), naming its config field and pattern. Absent
   * (not just empty) when there is nothing to report, so existing consumers
   * that don't check for it are unaffected.
   */
  warnings?: string[];
  /**
   * The over-bound entries of `warnings` (also listed there): a run in which
   * any config regex or glob did not finish within the match time bound, or
   * in which a parser refused a file (see `unparsed`), failed, even though it
   * scanned to the end and reports everything, and the CLI exits 2 and the
   * `slop_check` tool returns an error for it. Absent when nothing went over
   * a bound.
   */
  overBound?: string[];
  /**
   * The entries of `overBound` (also listed there) that name a file a parser
   * was not allowed to read to the end: a parse that did not finish within
   * the parse time bound, or a workflow file over the workflow parse limit
   * (`util/bounded-parse.ts`). No rule that needs the file parsed looked at
   * it. Absent when no file was refused.
   */
  unparsed?: string[];
  /**
   * One entry per path handed to the scan that was not scanned, so a
   * fail-closed caller can account for every path it passed. Each argument is
   * either scanned (it contributes to `filesScanned`) or named here exactly
   * once, and the list is never longer than the argument list. `reason` is one
   * of `ignored-by-default` (the built-in ignore list matches it),
   * `ignored-by-config` (only a config `ignorePaths` entry matches it; a path
   * both lists match is `ignored-by-default`), `too-large` (a regular file over
   * the 5 MiB limit), `outside-working-directory` (an explicit target spelled
   * inside the working directory whose real path leaves it), `duplicate` (the
   * same resolved path was handed in earlier), or `no-files` (a directory, or
   * an entry that is neither a regular file nor a directory, under which no
   * file was scanned).
   *
   * The accounting rule, that `filesScanned` plus the length of `notScanned`
   * equals the number of arguments, holds for FILE arguments: a directory
   * argument counts every file below it in `filesScanned`, so it never lists
   * those files in `notScanned`, carries at most one entry (the directory
   * itself, when nothing below it was scanned, always with reason `no-files`,
   * also when an ignore list is the cause), and no entry at all once at least
   * one file below it was scanned. `checkFiles` names an oversized file handed in under
   * two spellings once, by the first spelling. Two limits of that rule: a
   * `binary` file counts as scanned even though it is never opened, and a file
   * whose parse a parser refused still counts as scanned and is named in
   * `unparsed` rather than here. A config glob that went over the match bound
   * counts as not matching, so the file under it is scanned (and the run exits
   * 2): that is no `notScanned` case. Absent (not just empty) when every
   * handed-in path was scanned, so a run that scanned everything prints the
   * same JSON as before the field existed.
   */
  notScanned?: NotScannedEntry[];
}
