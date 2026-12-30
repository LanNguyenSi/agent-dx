import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { combinedOutput, execCommand, isLogLimitMiB } from "../exec.js";
import type { ExecResult } from "../exec.js";
import { truncationNote, nonZeroPassWarning } from "../pass-regex.js";
import { UsageError } from "../envelope.js";
import { DEFAULT_MAX_LOG_MIB } from "../guard/index.js";
import { CHECK_NAME_PATTERN } from "../check-names.js";
import { containmentRoot } from "../probe/containment.js";
import type { DefaultsFileVerify } from "../probe/defaults-file.js";
import { readDefaultsFile } from "../probe/defaults-file.js";
import {
  buildEvidenceEnvelope,
  checkArgvTemplate,
  checkEvidenceOptions,
  checkSelector,
  checkSelectorInputs,
  commandsDigest,
  hasSelectorPlaceholder,
  readGitState,
  shellArgv,
  shellQuoteArgv,
  substituteSelector,
} from "./evidence.js";
import type { EvidenceEnvelope } from "./evidence.js";
import { verifyZeroTestsReading } from "./zero-tests.js";
import { genericDetector } from "./detectors/generic.js";
import { vitestDetector } from "./detectors/vitest.js";
import { tscDetector } from "./detectors/tsc.js";
import { eslintDetector } from "./detectors/eslint.js";
import {
  phpunitDetector,
  phpunitZeroTestsVerdict,
} from "./detectors/phpunit.js";
import { phpstanDetector } from "./detectors/phpstan.js";
import { phpcsDetector } from "./detectors/phpcs.js";
import type {
  CheckResult,
  CheckSource,
  CheckStatus,
  Detector,
  DetectorInput,
  DetectorParseResult,
  ExecLike,
  Failure,
  Summary,
  VerifyOptions,
  VerifyResult,
} from "./types.js";

export type {
  CheckResult,
  CheckSource,
  CheckStatus,
  Detector,
  DetectorInput,
  DetectorParseResult,
  ExecLike,
  Failure,
  Summary,
  VerifyOptions,
  VerifyResult,
  VerifyStatus,
} from "./types.js";
export { genericDetector } from "./detectors/generic.js";
export { vitestDetector } from "./detectors/vitest.js";
export { tscDetector } from "./detectors/tsc.js";
export { eslintDetector } from "./detectors/eslint.js";
export { phpunitDetector } from "./detectors/phpunit.js";
export { phpstanDetector } from "./detectors/phpstan.js";
export { phpcsDetector } from "./detectors/phpcs.js";

/**
 * A `UsageError` carrying a machine-readable `reason` for the envelope
 * (mirrors `PatchUsageError`/`InitFsUsageError`): `usage_error` for a bad
 * check name (as the plain `UsageError` this class replaced reported
 * through the top-level mapper), `defaults_file_invalid` /
 * `empty_preset` / `defaults_file_not_readable` for a refused
 * `.agent-primitives.json` repo preset. `verify()` throws it before
 * anything runs; the `verify` action catches it and emits its own
 * `status: "usage_error"` envelope naming `command: "verify"` and the
 * reason, exit `2`.
 */
export class VerifyUsageError extends UsageError {
  constructor(
    message: string,
    public readonly reason: string,
  ) {
    super(message);
  }
}

/** Default check order, matching the CI convention: build before
 * typecheck (a suite that executes built output needs the build first). */
export const DEFAULT_CHECKS = ["build", "typecheck", "lint", "test"];

/** Default candidate detectors. Selection is shape-first
 * (`selectDetector` filters by `matches(input)`, each detector's output
 * shape, before it ever looks at command text): this array's own order
 * only matters as a stable enumeration, and as the tiebreak input
 * alongside command text on the rare case where two or more candidates'
 * shapes both match a check's output. The JS detectors (vitest, tsc,
 * eslint) are listed first and the PHP detectors (phpunit, phpstan,
 * phpcs) after them by convention, not because list position changes
 * which candidate wins: each detector's `matches` is written against a
 * real captured shape disjoint from every other detector's (see each
 * detector's own file, and `verify.test.ts`'s "captured real output"
 * describe blocks, which pin every JS fixture as never matching a PHP
 * detector and vice versa), so a vitest fixture selects `vitest`
 * regardless of where `phpunitDetector` sits in this array. `generic` is
 * never part of this list: it is the fallback (`fallbackDetector` in
 * `VerifyOptions`), consulted when zero, or more than one ambiguous,
 * candidate matches. */
export const DEFAULT_DETECTORS: Detector[] = [
  vitestDetector,
  tscDetector,
  eslintDetector,
  phpunitDetector,
  phpstanDetector,
  phpcsDetector,
];

export const DEFAULT_MAX_FAILURES = 20;

/** How many times one check may be run (`--repeat`/`VerifyOptions.repeat`).
 * The default of 1 is today's behaviour and keeps the result shape exactly
 * as it was; the bound is an operational one -- a repeat high enough to
 * want its own progress reporting is a different tool's job. */
export const DEFAULT_REPEAT = 1;
export const MAX_REPEAT = 100;

// `CHECK_NAME_PATTERN`, the allowlist every resolved check name must match,
// is imported above from `src/check-names.ts`, the module that keeps it
// shared with the `.agent-primitives.json` preset loader.

/** Derives a valid check name from an arbitrary raw string (the implicit
 * `-x` check a command `-c` item is converted into, and the canonical
 * form quoted in its warning); it starts with a letter or digit, so the
 * derived name never reads as a flag. */
export function deriveCheckName(raw: string): string {
  const derived = raw
    .replace(/[^A-Za-z0-9_.:-]+/g, "_")
    .replace(/^[^A-Za-z0-9]+|_+$/g, "");
  return derived === "" ? "check" : derived;
}

/** eslint's own "✖ N problems (N errors, M warnings)" summary line: the
 * tool's own total, always more trustworthy than a count of issue rows
 * out of a tail that may have been cut before every row reached it. This
 * line is the very last thing eslint prints, so it typically survives a
 * truncated tail (the tail keeps the *end* of the output) even when
 * earlier issue rows did not. */
const ESLINT_TOTALS_LINE =
  /✖\s*\d+\s*problems?\s*\(\s*(\d+)\s*errors?,\s*(\d+)\s*warnings?\s*\)/;

/**
 * When a check's output was truncated at exec.ts's tail bound, a
 * detector's own issue-row count can undercount the real total, and its
 * own `failures` list can be missing entries that fell outside the tail.
 * Prefers the tool's own reported total where one can be found in the
 * tail (currently only eslint's summary line, and only when the eslint
 * detector was actually selected: a totals-shaped line coincidentally
 * present in some other tool's output is not eslint's own total, and
 * trusting it would silently substitute the wrong numbers); either way,
 * a truncated tail always gets the truncation warning, since even a
 * trustworthy total does not make the `failures` list itself complete.
 */
function adjustForTruncatedTail(
  parsed: DetectorParseResult,
  output: string,
  truncated: boolean,
  isEslint: boolean,
): DetectorParseResult {
  if (!truncated) return parsed;

  const totals = isEslint ? ESLINT_TOTALS_LINE.exec(output) : null;
  if (totals) {
    return {
      ...parsed,
      summary: {
        ...parsed.summary,
        errors: Number(totals[1]),
        warnings: Number(totals[2]),
      },
      warnings: [
        ...parsed.warnings,
        "output_tail_truncated: failures list may be partial (counts taken from eslint's own total)",
      ],
    };
  }

  return {
    ...parsed,
    warnings: [
      ...parsed.warnings,
      "output_tail_truncated: counts may be undercounted",
    ],
  };
}

/**
 * One detector selection outcome. `ambiguousCandidates` is populated only
 * when the selection was ambiguous (two or more shape-matching, non-
 * fallback detectors and no single one named by the command text): the
 * names of every candidate detector, for a warning listing what was seen.
 */
export interface DetectorSelection {
  detector: Detector;
  ambiguousCandidates?: string[];
}

/** True when `name` appears in `command` as a whole token: bounded on
 * both sides by the start/end of the string, whitespace, or a path
 * separator, never merely as a substring. This keeps a detector named
 * e.g. `tsc` from being "named by the command" when the command merely
 * contains a longer word that happens to start with the same letters
 * (`tsconfig.json`). */
function commandNamesToken(command: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const boundary = "(?:^|[\\s/\\\\])";
  const endBoundary = "(?:$|[\\s/\\\\])";
  return new RegExp(`${boundary}${escaped}${endBoundary}`).test(command);
}

/**
 * Selects a detector for one check's output: `candidates` are consulted
 * first, `fallback` is used whenever none (or more than one, ambiguously)
 * of them applies.
 * Every candidate is a candidate when its `matches(input)` is true. Zero
 * matching candidates selects the fallback; one matching candidate
 * selects it; two or more consult the command text as a tiebreaker
 * (matched on whole-token boundaries, see `commandNamesToken`) only when
 * it names exactly one candidate, otherwise the fallback is chosen and
 * every candidate's name is returned so the caller can warn about the
 * ambiguity.
 */
export function selectDetector(
  candidates: Detector[],
  fallback: Detector,
  input: DetectorInput,
): DetectorSelection {
  const matched = candidates.filter((d) => d.matches(input));

  if (matched.length === 0) return { detector: fallback };
  if (matched.length === 1) return { detector: matched[0] };

  const namedByCommand = matched.filter((d) =>
    commandNamesToken(input.command, d.name),
  );
  if (namedByCommand.length === 1) return { detector: namedByCommand[0] };

  return {
    detector: fallback,
    ambiguousCandidates: matched.map((d) => d.name),
  };
}

/** Shell exit 126 (found but not executable) and 127 (not found) are
 * infra failures, not a check failing its own assertions: they map to
 * `error`, never `fail`. A timeout, or a null exit code from a signal
 * kill outside the timeout path, is likewise something the runner cannot
 * conclude pass/fail from, so it too maps to `error`. */
export function classifyStatus(
  exitCode: number | null,
  timedOut: boolean,
): CheckStatus {
  if (timedOut) return "error";
  if (exitCode === null) return "error";
  if (exitCode === 0) return "pass";
  if (exitCode === 126 || exitCode === 127) return "error";
  return "fail";
}

/**
 * The failures invariant, applied to both `fail` and `error` checks: a
 * check whose detector parsed zero failures out of the output gets one
 * synthetic failure entry (naming `timedOut`, or the exit code, plus the
 * output tail) instead of shipping an empty `failures` list, and an
 * `error` check always reports `summary.errors >= 1` even when the
 * detector itself never touches that field. Implemented once here so
 * every detector, generic today and any added later, inherits it
 * automatically instead of each having to remember it.
 *
 * `predicateMiss`, when given, names the `--pass-regex` that actually
 * decided this `fail` (only ever passed for `status: "fail"`, never
 * `"error"`: a predicate cannot produce an `error` verdict): the
 * synthetic entry's own label, and the free-text warning, both name the
 * predicate instead of the exit code the predicate was told to ignore --
 * `exit code 0: <tail>` would misreport a predicate-decided fail as the
 * ordinary exit-code kind, and the exit code itself was never the reason
 * this check failed.
 */
function applyFailuresInvariant(
  parsed: DetectorParseResult,
  checkName: string,
  exitCode: number | null,
  timedOut: boolean,
  tail: string,
  status: "fail" | "error",
  predicateMiss?: RegExp,
): DetectorParseResult {
  let summary = parsed.summary;
  let failures = parsed.failures;
  let warnings = parsed.warnings;

  if (failures.length === 0) {
    const label =
      predicateMiss !== undefined
        ? `--pass-regex (${predicateMiss.source}) did not match`
        : timedOut
          ? "timedOut"
          : `exit code ${exitCode}`;
    const synthetic: Failure = {
      name: checkName,
      message: `${label}: ${tail.length > 0 ? tail : "(no output)"}`,
    };
    failures = [synthetic];
    warnings = [
      ...warnings,
      predicateMiss !== undefined
        ? "pass_regex_matched_nothing: the predicate decided fail and the detector itself parsed no failures of its own"
        : "detector_matched_nothing",
    ];
    // Only increments the field when the detector itself reported 0 for
    // it: a detector can parse an empty `failures` list while its own
    // `Tests`/totals line still states a nonzero count (e.g. a long diff
    // pushed every `FAIL` block out of the captured tail while the
    // summary line survived), and adding one on top of that already-
    // correct count would double count the one synthetic entry this
    // block just added.
    summary =
      status === "error"
        ? summary.errors === 0
          ? { ...summary, errors: summary.errors + 1 }
          : summary
        : summary.failed === 0
          ? { ...summary, failed: summary.failed + 1 }
          : summary;
  }

  if (status === "error" && summary.errors === 0) {
    summary = { ...summary, errors: 1 };
  }

  return { summary, failures, warnings };
}

/** Reads `package.json` `scripts` from `cwd`. Returns `undefined` (rather
 * than throwing) when the file is missing or unparsable: requested
 * script-based checks then report their unresolved `no_script` result. */
function readScripts(cwd: string): Record<string, string> | undefined {
  try {
    const text = fs.readFileSync(path.join(cwd, "package.json"), "utf8");
    const pkg = JSON.parse(text) as { scripts?: Record<string, string> };
    return pkg.scripts ?? {};
  } catch {
    return undefined;
  }
}

interface Resolution {
  command: string | undefined;
  skipped: boolean;
  source: CheckSource;
  /** The npm script a repo preset entry asked for that `package.json` does
   * not have; named in the `no_script` warning so a reader can tell a
   * preset entry from a plain `-c` name that simply has no script. */
  presetScript?: string;
}

/** Resolution per name: `-x` (overrides) wins; else a repo preset entry
 * runs the SCRIPT that entry names as `npm run <script> --silent` (its own
 * script missing from `package.json` is `no_script`: a preset never falls
 * back to the script of the check's own name, and never supplies a
 * command); else `package.json` `scripts[name]` runs as
 * `npm run <name> --silent`; a name with none of these resolves to a
 * `no_script` skipped result. */
function resolveCommand(
  name: string,
  overrides: Record<string, string>,
  scripts: Record<string, string> | undefined,
  preset?: DefaultsFileVerify,
): Resolution {
  if (Object.prototype.hasOwnProperty.call(overrides, name)) {
    return { command: overrides[name], skipped: false, source: "exec" };
  }
  if (preset && Object.prototype.hasOwnProperty.call(preset.checks, name)) {
    const script = preset.checks[name];
    if (scripts && Object.prototype.hasOwnProperty.call(scripts, script)) {
      return {
        command: `npm run ${script} --silent`,
        skipped: false,
        source: "preset",
      };
    }
    return {
      command: undefined,
      skipped: true,
      source: "preset",
      presetScript: script,
    };
  }
  if (scripts && Object.prototype.hasOwnProperty.call(scripts, name)) {
    return {
      command: `npm run ${name} --silent`,
      skipped: false,
      source: "script",
    };
  }
  return { command: undefined, skipped: true, source: "none" };
}

/** The run list a repo preset states on its own (no `-c`): `order` first,
 * then every `checks` key it left out in the file's own object order. */
function presetRunList(preset: DefaultsFileVerify): string[] {
  return [
    ...preset.order,
    ...Object.keys(preset.checks).filter(
      (name) => !preset.order.includes(name),
    ),
  ];
}

/** Looks up a check's `--pass-regex` in the map built from `-x`-style
 * `name=regex` pairs. Guarded with `hasOwnProperty` (the same idiom
 * `resolveCommand` above uses for `overrides`/`scripts`) rather than bare
 * index access: a plain object also answers a lookup for an inherited
 * `Object.prototype` member name (`constructor`, `toString`,
 * `valueOf`, ...), which is a legal `CHECK_NAME_PATTERN` check name, and
 * a bare `passRegexes[name]` there would resolve to that inherited
 * function instead of `undefined`, crashing the `.test()` call below on
 * a check with no predicate configured at all. */
function getPassRegex(
  passRegexes: Record<string, RegExp>,
  name: string,
): RegExp | undefined {
  return Object.prototype.hasOwnProperty.call(passRegexes, name)
    ? passRegexes[name]
    : undefined;
}

function emptySummary(): Summary {
  return { passed: 0, failed: 0, skipped: 0, errors: 0, warnings: 0 };
}

/** De-duplicates a name list, preserving the first occurrence's position:
 * a name requested twice (e.g. `-c d,d`) runs once. */
function dedupePreservingOrder(names: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/** Everything a check's run needs that never varies per check: built once
 * per `verify()` call and handed to `runCheck`. */
interface CheckRunContext {
  options: VerifyOptions;
  logDir: string;
  maxFailures: number;
  /** Validated `--repeat` count for every check in this run. */
  repeat: number;
  /** Validated `--max-log-mib` for every check run in this run. */
  maxLogMiB: number;
  detectors: Detector[];
  fallbackDetector: Detector;
  execFn: ExecLike;
  passRegexes: Record<string, RegExp>;
}

/** One check's whole contribution to the run, as returned by `runCheck`:
 * the capped `CheckResult` (for `checks`) and the uncapped one (for
 * `fullChecks`), the run-level `logs` and `warnings` entries this check
 * contributes (each warning already `${name}:`-prefixed), and what the
 * caller owes the loop after it: whether `maxFailures` cut this check's
 * failures, whether the caller's abort stopped the run here, and whether
 * `--fail-fast` ends it. */
interface CheckOutcome {
  result: CheckResult;
  fullResult: CheckResult;
  logs: string[];
  warnings: string[];
  truncatedByMaxFailures: boolean;
  aborted: boolean;
  stopRun: boolean;
}

/** One run of one check, as returned by `runOnce`: that single run's own
 * `CheckResult` (its own status, exit code, duration, detector parse and
 * failures, before anything is merged across runs), the log and warnings
 * that run contributed, and the two things the merge cannot read back out
 * of the result: that the command was killed by the caller's abort, and
 * that `execFn` itself rejected. */
interface RunOutcome {
  result: CheckResult;
  logs: string[];
  warnings: string[];
  aborted: boolean;
  execFailed: boolean;
}

/** Key one `Failure` is de-duplicated by across a check's runs: the same
 * file, line and message is the same finding, reported twice. A detector
 * that locates nothing leaves both optional parts empty, which de-duplicates
 * on the message alone (two failures of a check whose only signal is the
 * exit code are one finding). */
function failureKey(f: Failure): string {
  return `${f.file ?? ""}\u0000${f.line ?? ""}\u0000${f.message}`;
}

/**
 * Merges one check's `--repeat` runs into the outcome `verify()` merges:
 * `status` is `pass` only when every run passed, otherwise the worst
 * status seen (`error` beats `fail`); `runs`/`passed`/`failed` count the
 * runs actually performed (fewer than asked for once `--fail-fast` or an
 * abort stops the loop early); `flaky` is true when both a pass and a
 * non-pass occurred; `failures` is the de-duplicated union across the runs
 * in first-seen order; `summary`, `exitCode`, `timedOut` and `logPath` are
 * the LAST run's, and `durationMs` sums every run's; `reason` is derived
 * from all the runs. Warnings de-duplicate
 * (an identical per-run warning is one warning, also when the runs' texts
 * differ only in the run's own log path), and the run-level `logs`
 * carry the first run's log plus every failing run's.
 */
function mergeRuns(
  runs: RunOutcome[],
  maxFailures: number,
): {
  result: CheckResult;
  fullResult: CheckResult;
  logs: string[];
  warnings: string[];
  truncatedByMaxFailures: boolean;
  aborted: boolean;
} {
  const last = runs[runs.length - 1].result;
  const statuses = runs.map((r) => r.result.status);
  const status: CheckStatus = statuses.every((s) => s === "pass")
    ? "pass"
    : statuses.some((s) => s === "error")
      ? "error"
      : "fail";
  const passed = statuses.filter((s) => s === "pass").length;

  const seen = new Set<string>();
  const failures: Failure[] = [];
  for (const run of runs) {
    for (const f of run.result.failures) {
      const key = failureKey(f);
      if (seen.has(key)) continue;
      seen.add(key);
      failures.push(f);
    }
  }

  const warnings: string[] = [];
  const seenWarnings = new Set<string>();
  for (const run of runs) {
    // A warning that names the run's own log differs from the same warning
    // of the next run only by that path: the key leaves the path out, so
    // the first run's wording (and its log) is the one reported.
    const ownLogs = [
      ...new Set([
        ...run.logs,
        ...(run.result.logPath === undefined ? [] : [run.result.logPath]),
      ]),
    ].filter((p) => p !== "");
    for (const w of run.warnings) {
      const key = ownLogs.reduce((text, p) => text.split(p).join("\u0000"), w);
      if (seenWarnings.has(key)) continue;
      seenWarnings.add(key);
      warnings.push(w);
    }
  }

  const fullResult: CheckResult = {
    ...last,
    status,
    durationMs: runs.reduce((sum, r) => sum + r.result.durationMs, 0),
    failures,
    runs: runs.length,
    passed,
    failed: runs.length - passed,
    flaky: passed > 0 && passed < runs.length,
    runLogs: runs.map((r) => ({
      ...(r.result.logPath === undefined ? {} : { logPath: r.result.logPath }),
      exitCode: r.result.exitCode,
    })),
  };

  // `...last` carries the last run's own reason onto a merged status it
  // may not explain (an earlier run ran no test, the last one passed):
  // the reason is re-derived from every run instead.
  if (runs.some((r) => r.result.reason === "log_cap")) {
    fullResult.reason = "log_cap";
  } else if (
    status === "error" &&
    runs.some((r) => r.result.reason === "no_tests_executed")
  ) {
    fullResult.reason = "no_tests_executed";
  } else {
    delete fullResult.reason;
  }

  let cappedFailures = failures;
  let truncatedByMaxFailures = false;
  if (cappedFailures.length > maxFailures) {
    cappedFailures = cappedFailures.slice(0, maxFailures);
    truncatedByMaxFailures = true;
  }
  const result: CheckResult = { ...fullResult };
  // The per-run log list belongs to the full result file only: the
  // envelope's own `checks` rows say what happened (status, the run
  // counts, the merged failures), and its protected `logs` key already
  // carries the logs a reader of a compact envelope needs.
  delete result.runLogs;

  const aborted = runs[runs.length - 1].aborted;
  return {
    result: { ...result, failures: cappedFailures },
    fullResult,
    logs: runs.flatMap((r, i) =>
      i === 0 || r.result.status !== "pass" ? r.logs : [],
    ),
    warnings,
    truncatedByMaxFailures,
    aborted,
  };
}

/**
 * Runs one already-resolved check, `--repeat` times when asked to, and
 * turns its runs into the two `CheckResult` shapes and the run-level
 * bookkeeping `verify()` merges: detector selection by output shape, the
 * failures invariant, and this check's own `failures` cap at `maxFailures`
 * (applied to the merged list, so one check never carries more than the
 * cap whatever its run count). Never touches the envelope, and never stops
 * a run of itself: the caller decides what `aborted` and `stopRun` mean for
 * the checks behind this one.
 */
async function runCheck(
  name: string,
  command: string,
  source: CheckSource,
  ctx: CheckRunContext,
  argv?: string[],
): Promise<CheckOutcome> {
  const { options, maxFailures, repeat } = ctx;
  const runs: RunOutcome[] = [];
  // Set when the between-runs check below ends the loop: the run that
  // finished had already concluded, so the merge cannot read this abort
  // back out of the runs, and when this is the last (or only) check the
  // caller's own between-checks check has no next iteration to fire in.
  let stoppedBetweenRuns = false;

  for (let run = 1; run <= repeat; run++) {
    // Checked between runs, not only before the first: once the caller
    // has asked to stop, one more spawn of this check's own command is
    // work nobody asked for. The check behind this one is left unstarted
    // and named by the caller's own check of the same signal.
    if (run > 1 && options.signal?.aborted) {
      stoppedBetweenRuns = true;
      break;
    }
    const outcome = await runOnce(
      name,
      command,
      source,
      ctx,
      // One log file per run once a check repeats (exec.ts opens a log
      // file in append mode, so two runs writing one name would
      // interleave); a single run keeps today's `<name>.log`, so a
      // `--repeat 1` run's log paths are byte-identical to before.
      repeat === 1 ? `${name}.log` : `${name}.${run}.log`,
      argv,
    );
    runs.push(outcome);
    // An aborted run concluded nothing, and an `execFn` that rejected
    // (an unwritable log directory, say) will reject again: neither is
    // worth another attempt. A run cut at the log limit is not either:
    // the next one would write the same log up to the same limit.
    if (
      outcome.aborted ||
      outcome.execFailed ||
      outcome.result.reason === "log_cap"
    ) {
      break;
    }
    // `--fail-fast` stops at the first run that did not pass, exactly as
    // it stops at the first check that did not pass.
    if (options.failFast && outcome.result.status !== "pass") break;
  }

  // One run of a check that was only asked to run once is today's check:
  // its own `CheckResult`, its own warnings, its own `maxFailures` cap,
  // and none of the per-run fields a repeated check reports.
  if (runs.length === 1 && repeat === 1) {
    const only = runs[0];
    const fullResult = only.result;
    let cappedFailures = fullResult.failures;
    let truncatedByMaxFailures = false;
    if (cappedFailures.length > maxFailures) {
      cappedFailures = cappedFailures.slice(0, maxFailures);
      truncatedByMaxFailures = true;
    }
    return {
      result: { ...fullResult, failures: cappedFailures },
      fullResult,
      logs: only.logs,
      warnings: only.warnings,
      truncatedByMaxFailures,
      aborted: only.aborted,
      // An aborted run stops the run whatever `--fail-fast` says; an
      // `execFn` that rejected left the check `error`, which a
      // `--fail-fast` run stops on exactly like any other non-pass.
      stopRun:
        only.aborted ||
        (Boolean(options.failFast) && only.result.status !== "pass"),
    };
  }

  const merged = mergeRuns(runs, maxFailures);
  // A between-runs abort stopped the loop just as surely as a run killed
  // mid-flight did, and the caller must hear about it even when this was
  // the last check (its own loop having no next iteration for the abort
  // to be noticed in).
  const aborted = merged.aborted || stoppedBetweenRuns;
  return {
    ...merged,
    aborted,
    // The merged status is `pass` only when every run passed, so this is
    // the repeat-aware form of the single run's rule above.
    stopRun:
      aborted || (Boolean(options.failFast) && merged.result.status !== "pass"),
  };
}

/** One run of one check: `runCheck`'s inner step, `--repeat` aside. The
 * `maxFailures` cap is deliberately NOT applied here: with a repeated
 * check the cap belongs on the merged failures list, not on each run's. */
async function runOnce(
  name: string,
  command: string,
  source: CheckSource,
  ctx: CheckRunContext,
  logFileName: string,
  argv?: string[],
): Promise<RunOutcome> {
  const { options, logDir, detectors, fallbackDetector, execFn, passRegexes } =
    ctx;
  const warnings: string[] = [];
  const logs: string[] = [];

  let execResult: ExecResult;
  try {
    execResult = await execFn(command, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      timeoutMs: options.timeoutMs,
      maxLogMiB: ctx.maxLogMiB,
      logDir,
      logFileName,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(argv ? { argv } : {}),
    });
  } catch (err) {
    // execFn itself rejecting (e.g. exec.ts's own `fs.mkdirSync(logDir,
    // ...)` failing because the log directory's parent is unwritable)
    // is not a check finding: it means this check could not even be
    // attempted. Recorded as `status: "error"` with a synthetic failure
    // naming the error, and the run continues with every other check,
    // exactly as any other error check would.
    const message = err instanceof Error ? err.message : String(err);
    const errorResult: CheckResult = {
      name,
      command,
      source,
      status: "error",
      exitCode: null,
      durationMs: 0,
      timedOut: false,
      summary: { passed: 0, failed: 0, skipped: 0, errors: 1, warnings: 0 },
      failures: [{ name, message: `exec failed: ${message}` }],
    };
    warnings.push(`${name}: exec failed: ${message}`);
    // A `--pass-regex` configured for this check was never consulted
    // either: execFn itself never returned an `ExecResult` for the
    // predicate to test against. Said out loud, same shape as the
    // skipped- and aborted-check warnings above, rather than left to
    // look like the predicate was simply never given.
    const execFailedPassRegex = getPassRegex(passRegexes, name);
    if (execFailedPassRegex !== undefined) {
      warnings.push(
        `${name}: --pass-regex (${execFailedPassRegex.source}) was given but the check failed to run (exec failed), so the predicate was never consulted`,
      );
    }
    return {
      result: errorResult,
      logs,
      warnings,
      aborted: false,
      execFailed: true,
    };
  }

  if (execResult.logWriteFailed) {
    warnings.push(
      `${name}: log write failed: ${execResult.logWriteError ?? "unknown error"}`,
    );
  } else {
    logs.push(execResult.logPath);
  }

  // A check whose command was killed by the caller's abort never ran
  // to a conclusion. Reported as an `error` naming the abort, and NOT
  // through `classifyStatus`/`applyFailuresInvariant`, whose synthetic
  // entry would read `exit code null: ...` and present a stopped run
  // as a check that ran and produced nothing. The run stops here: the
  // remaining checks are named in the run-level warning below rather
  // than spawned.
  if (execResult.aborted) {
    const abortedResult: CheckResult = {
      name,
      command,
      source,
      status: "error",
      exitCode: execResult.exitCode,
      durationMs: execResult.durationMs,
      timedOut: execResult.timedOut,
      summary: { passed: 0, failed: 0, skipped: 0, errors: 1, warnings: 0 },
      failures: [
        {
          name,
          message: `aborted: the run was stopped while ${name} was running, so this check has no result`,
        },
      ],
      ...(execResult.logWriteFailed ? {} : { logPath: execResult.logPath }),
    };
    warnings.push(`${name}: aborted before it could finish`);
    // A `--pass-regex` configured for this check was never consulted
    // either: the run was killed before it produced any output to test
    // the predicate against. Said out loud, same shape as the
    // skipped-check warning above, rather than left to look like the
    // predicate was simply never given.
    const abortedPassRegex = getPassRegex(passRegexes, name);
    if (abortedPassRegex !== undefined) {
      warnings.push(
        `${name}: --pass-regex (${abortedPassRegex.source}) was given but the check was aborted before it could finish, so the predicate was never consulted`,
      );
    }
    return {
      result: abortedResult,
      logs,
      warnings,
      aborted: true,
      execFailed: false,
    };
  }

  // A run cut at the log limit has no result either, whatever its exit
  // code: it did not go on to the end it would have had, so neither the
  // exit code, a `--pass-regex` match nor a detector may read it.
  if (execResult.logCapped) {
    const limit = `the log limit of ${String(ctx.maxLogMiB)} MiB (--max-log-mib)`;
    const cappedResult: CheckResult = {
      name,
      command,
      source,
      status: "error",
      reason: "log_cap",
      exitCode: execResult.exitCode,
      durationMs: execResult.durationMs,
      timedOut: execResult.timedOut,
      summary: { passed: 0, failed: 0, skipped: 0, errors: 1, warnings: 0 },
      failures: [
        {
          name,
          message: `log_cap: ${name} passed ${limit} and was cut, so this check has no result`,
        },
      ],
      ...(execResult.logWriteFailed ? {} : { logPath: execResult.logPath }),
    };
    warnings.push(`${name}: log_cap: the check passed ${limit} and was cut`);
    const cappedPassRegex = getPassRegex(passRegexes, name);
    if (cappedPassRegex !== undefined) {
      warnings.push(
        `${name}: --pass-regex (${cappedPassRegex.source}) was given but the check was cut at the log limit, so the predicate was never consulted`,
      );
    }
    return {
      result: cappedResult,
      logs,
      warnings,
      aborted: false,
      execFailed: false,
    };
  }

  // The command exited but something it spawned still held its
  // stdout/stderr open, so exec.ts settled on its flush grace: the
  // detector below parsed output that may be missing whatever was
  // still in flight. Said out loud rather than left to look like a
  // clean parse of the whole output.
  if (execResult.outputMayBeIncomplete) {
    warnings.push(
      `${name}: the command exited while something it spawned still held its output pipes open; the captured output may be incomplete`,
    );
  }

  const output = combinedOutput(execResult.stdoutTail, execResult.stderrTail);
  const exitStatus = classifyStatus(execResult.exitCode, execResult.timedOut);
  const truncated = execResult.stdoutTruncated || execResult.stderrTruncated;
  // `--pass-regex` for this check: once given, it is this check's own
  // verdict in place of its exit code -- "passed" is the regex matching
  // the check's combined stdout+stderr, "failed" is the regex absent,
  // whatever the exit code says (mirrors `probe`'s own `--pass-regex`
  // baseline verdict, `probe/setup.ts`). Never consulted when
  // `exitStatus` is already `error`: a timeout, exit 126/127, or an
  // aborted run (returned above, before this line) answered nothing
  // about pass/fail either way, so a predicate cannot override it.
  const passRegex = getPassRegex(passRegexes, name);
  let status: CheckStatus = exitStatus;
  if (passRegex !== undefined && exitStatus !== "error") {
    const matched = passRegex.test(output);
    status = matched ? "pass" : "fail";
    if (matched) {
      if (execResult.exitCode !== 0) {
        // One band of non-zero codes gets its own wording, the same
        // distinction `probe`'s own `--pass-regex` baseline verdict
        // makes (`probe/setup.ts`): 128 + N, what a shell reports for
        // a child killed by signal N. A kill that lands on the check
        // process while the `sh -c` wrapper around it SURVIVES it (an
        // OOM killer picking the memory hog rather than the group
        // leader is the everyday shape) still reads as an ordinary
        // non-zero exit here, so a matching partial output printed
        // before the kill still reads as a pass -- the verdict is not
        // second-guessed (nothing here can tell that code apart from a
        // runner exiting `137` of its own accord, and `--pass-regex`
        // means "ignore the exit code" by construction), but a reader
        // is told, since "the suite may have been cut short" is a
        // different thing to check than deprecation noise. Shared with
        // `probe`'s own baseline warning through `nonZeroPassWarning`
        // (`src/pass-regex.ts`) so the wording cannot drift between
        // the two.
        warnings.push(
          nonZeroPassWarning({
            prefix: `${name}: `,
            outputSubject: "the check's output",
            exitSubject: "the check",
            pattern: passRegex.source,
            exitCode: execResult.exitCode,
            logPath: execResult.logPath,
          }),
        );
      }
    } else {
      warnings.push(
        `${name}: --pass-regex (${passRegex.source}) did not match the check's output${truncationNote("check", execResult.stdoutTruncated, execResult.stderrTruncated)}; see ${execResult.logPath}`,
      );
    }
  } else if (passRegex !== undefined) {
    // `exitStatus === "error"` here: a timeout or exit 126/127 (an
    // aborted run already returned above, before this line, with its
    // own warning). The predicate answers nothing about a shape like
    // that -- there is no completed run to test it against -- so it is
    // never consulted; said out loud, same shape as the skipped-check
    // warning above, rather than left to look like the predicate was
    // silently dropped.
    const errorReason = execResult.timedOut
      ? "timed out"
      : `exited with code ${String(execResult.exitCode)}`;
    warnings.push(
      `${name}: --pass-regex (${passRegex.source}) was given but the check ${errorReason}, so the predicate was never consulted`,
    );
  }
  const selection = selectDetector(detectors, fallbackDetector, {
    output,
    command,
    exitCode: execResult.exitCode,
  });
  const detector = selection.detector;
  if (selection.ambiguousCandidates) {
    warnings.push(
      `${name}: ambiguous detector selection; candidates: ${selection.ambiguousCandidates.join(", ")}`,
    );
  }
  let parsed = detector.parse({
    output,
    command,
    exitCode: execResult.exitCode,
  });

  // A check whose own status is `pass` -- by exit code `0`, or decided
  // `pass` by `--pass-regex` on any exit code -- while its combined
  // output is a recognised "no test executed" summary (vitest all
  // skipped/todo or no test files, node:test, pytest, go, phpunit; the
  // same reading `probe`'s zero-tests guard is built on) proved nothing:
  // it is `error`, with the machine-readable reason `no_tests_executed`
  // and a failure naming the cause. Runs before the failures invariant
  // below so that invariant sees the failure this adds, and ahead of any
  // `--pass-regex` consequence: a predicate match never turns a no-test
  // run into a pass. Only a `pass` is ever touched, so a non-zero exit
  // keeps its `fail`/`error` unchanged, and output no known runner
  // summary matches (jest, any unrecognised runner) keeps today's result.
  //
  // PHPUnit's reading is three-valued and only its `"zero"` value (PHPUnit
  // itself stated that nothing ran) counts here: `ZeroTestsEvidence`
  // marks the `"ambiguous"` value (the output cannot be read either way:
  // a banner-truncated tally, a mid-suite `exit()`/`die()`) as detected
  // with `ambiguous: true` for `probe`'s fail-safe refusal, and
  // `no_tests_executed` would claim something such an output does not
  // say. That case keeps its `pass` and gets the `zero_tests_ambiguous:`
  // warning below, naming the reading's own reason.
  let noTestsVia: string | undefined;
  if (status === "pass") {
    const zeroTests = verifyZeroTestsReading(
      execResult.stdoutTail,
      execResult.stderrTail,
      truncated,
    );
    if (zeroTests.detected && zeroTests.ambiguous !== true) {
      status = "error";
      noTestsVia = zeroTests.via ?? "a test runner";
      const cause =
        passRegex !== undefined && execResult.exitCode !== 0
          ? `--pass-regex (${passRegex.source}) decided pass on exit code ${String(execResult.exitCode)} but the command ran no test (${noTestsVia} reported no executed test)`
          : `the command exited 0 but ran no test (${noTestsVia} reported no executed test)`;
      const phpunitReason =
        zeroTests.via === "phpunit"
          ? phpunitZeroTestsVerdict(output).reason
          : undefined;
      // `summary.errors >= 1` for this `error` is the failures invariant's
      // own job below, as for every other `error` check.
      parsed = {
        summary: parsed.summary,
        failures: [
          {
            name,
            message: `${cause}: ${output.trim().length > 0 ? output.trim() : "(no output)"}`,
          },
          ...parsed.failures,
        ],
        warnings: [
          ...parsed.warnings,
          `no_tests_executed: ${cause}${phpunitReason === undefined ? "" : `: ${phpunitReason}`}`,
        ],
      };
    }
  }

  // A phpunit check that passed while whether it executed any test at
  // all cannot be read from its own output (see above) is told so, not
  // claimed hollow: `zero_tests_ambiguous:` carries the reading's OWN
  // `reason` rather than a hardcoded sentence about a tally line, since
  // the ambiguous verdict has two origins (a tally whose reading turns on
  // a PHPUnit major version the output does not state, and an output with
  // no result report in it at all). Checked against `status`, not the
  // exit code: `--pass-regex` can decide `pass` on a non-zero exit.
  if (status === "pass" && detector === phpunitDetector) {
    const zeroTests = phpunitZeroTestsVerdict(output);
    if (zeroTests.verdict === "ambiguous") {
      parsed = {
        ...parsed,
        warnings: [
          ...parsed.warnings,
          `zero_tests_ambiguous: the check passed, but whether phpunit executed any test at all cannot be read from its own output, so no_tests_executed is not claimed either way: ${zeroTests.reason}.`,
        ],
      };
    }
  }

  // The truncation adjustment runs whenever this check's own `status`
  // already needed it (`fail`/`error`), and ADDITIONALLY whenever a
  // predicate was actually consulted, `pass` included: a predicate can
  // decide `pass` from a match sitting inside a truncated tail just as
  // easily as it can decide `fail`, and either way the detector's own
  // parsed counts may have undercounted a truncated run. A check with
  // no predicate configured is entirely unaffected: this widens
  // nothing for the plain exit-code path (`passRegex === undefined`
  // never enters the second disjunct).
  if (
    status === "fail" ||
    status === "error" ||
    (passRegex !== undefined && exitStatus !== "error")
  ) {
    parsed = adjustForTruncatedTail(
      parsed,
      output,
      truncated,
      detector === eslintDetector,
    );
  }

  // A predicate-decided `pass` overrules the exit code, never the
  // detector's own parse: the detector can still have found real
  // failures in the very output the predicate matched (a loose
  // `--pass-regex` that matches a banner line ahead of a red summary
  // is the motivating shape). Rather than discard that contrary
  // evidence silently, it is said out loud -- the verdict itself is
  // unchanged, `pass` stays `pass` (the predicate, not the detector,
  // owns the verdict once configured), but a reader is warned the
  // predicate may be too loose.
  if (
    status === "pass" &&
    passRegex !== undefined &&
    (parsed.summary.failed > 0 || parsed.failures.length > 0)
  ) {
    const parsedFailureCount =
      parsed.failures.length > 0
        ? parsed.failures.length
        : parsed.summary.failed;
    warnings.push(
      `${name}: --pass-regex (${passRegex.source}) matched, but the ${detector.name} detector parsed ${parsedFailureCount} failure(s) of its own; the predicate may be too loose; see ${execResult.logPath}`,
    );
  }

  if (status === "fail" || status === "error") {
    const tail = output.trim();
    parsed = applyFailuresInvariant(
      parsed,
      name,
      execResult.exitCode,
      execResult.timedOut,
      tail,
      status,
      // A `fail` here is a predicate miss whenever a predicate was
      // configured at all: the predicate branch above is the only way
      // `status` becomes `fail` while `passRegex` is defined (a plain
      // exit-code fail never has one). Labels the synthetic entry from
      // the predicate that actually decided it, rather than the exit
      // code the predicate was told to ignore (AC-004's second
      // clause).
      status === "fail" ? passRegex : undefined,
    );
  }

  // Every detector-level warning (including any just added by the
  // invariant above) is merged into the top-level warnings, prefixed
  // with the check name so a caller can tell which check it came from.
  for (const w of parsed.warnings) {
    warnings.push(`${name}: ${w}`);
  }

  const fullResult: CheckResult = {
    name,
    command,
    source,
    status,
    exitCode: execResult.exitCode,
    durationMs: execResult.durationMs,
    timedOut: execResult.timedOut,
    detector: detector.name,
    summary: parsed.summary,
    failures: parsed.failures,
    logPath: execResult.logPath,
    ...(passRegex !== undefined && exitStatus !== "error"
      ? { passRegex: passRegex.source }
      : {}),
    ...(noTestsVia === undefined ? {} : { reason: "no_tests_executed" }),
  };
  return {
    result: fullResult,
    logs,
    warnings,
    aborted: false,
    execFailed: false,
  };
}

/**
 * Runs the configured checks in order (build, typecheck, lint, test by
 * default) through exec.ts, one at a time, selecting a detector per check
 * by output shape and applying the failures invariant, then caps each
 * check's own `failures` list at `maxFailures`. A check asked to `repeat`
 * is resolved once and executed that many times, its runs merged into the
 * one row this reports (see `runCheck`), so the cap applies to that merged
 * list. Never touches the envelope: the caller (cli.ts) decides how
 * `truncatedByMaxFailures` / `fullChecks` map onto `truncated` and `logs`.
 *
 * `options.signal` stops the run rather than merely killing one command:
 * the check that was running is reported as an `error` naming the abort,
 * every check after it is left unstarted and named in a warning, and the
 * result carries `reason: "aborted"`.
 */
export async function verify(options: VerifyOptions): Promise<VerifyResult> {
  const start = Date.now();
  const explicitOverrides = options.overrides ?? {};
  const passRegexes = options.passRegexes ?? {};
  const argvTemplates = options.argvChecks ?? {};
  const argvNames = Object.keys(argvTemplates);
  // The repo preset (`.agent-primitives.json`'s `verify` section) is read at
  // the repository root -- the git work-tree root, or `cwd` outside a
  // repository, exactly probe's own containment root -- while `package.json`
  // keeps being read at `cwd`: in a monorepo the file therefore lives once
  // at the root and its script names are looked up in the package the run
  // was pointed at. A refused file stops the run before anything is
  // resolved or spawned.
  const defaultsFile = readDefaultsFile(containmentRoot(options.cwd));
  if (!defaultsFile.ok) {
    throw new VerifyUsageError(defaultsFile.message, defaultsFile.reason);
  }
  const preset = defaultsFile.verify;
  // Without `-c` the preset's own list is the run list (its keys, in its
  // order), not the built-in one; with `-c` the preset only supplies
  // commands, and each `-c` name resolves against preset and package.json
  // alike.
  //
  // Explicit checks given without `-c` (`-x` or `--argv`) are the whole run
  // set: neither the built-in list nor the preset's list runs beside them.
  // With `-c` the listed names run and the explicit checks are added.
  const explicitChecksGiven =
    Object.keys(explicitOverrides).length > 0 || argvNames.length > 0;
  const requestedItems =
    options.checks ??
    (explicitChecksGiven
      ? []
      : preset
        ? presetRunList(preset)
        : DEFAULT_CHECKS);

  // A `-c` item that is not a valid check name is accepted as an implicit
  // `-x`: the item itself becomes that check's command (merged into
  // `overrides`, so it runs through exactly the explicit `-x` resolution
  // path), and the check's name is derived from the item. A `-c` item
  // that does match the name pattern keeps its meaning as a check name
  // run as `npm run <name>`, even when it reads like a command (`tsc`).
  // Names already claimed by a plain `-c` name or an explicit `-x` key
  // keep them (the `-x` key itself is still validated below); only the
  // implicit name gets a numeric suffix (`_2`, `_3`, ...) on a collision,
  // and both checks run. Identical command items collapse the same way a
  // duplicated `-c` name does (`dedupePreservingOrder` below). Each
  // implicit item contributes one warning naming the canonical
  // `-c <name> -x '<name>=<command>'` form.
  const implicitOverrides: Record<string, string> = {};
  const implicitWarnings: string[] = [];
  const seenImplicitItems = new Set<string>();
  const takenNames = new Set<string>();
  for (const item of requestedItems) {
    if (CHECK_NAME_PATTERN.test(item)) takenNames.add(item);
  }
  for (const key of Object.keys(explicitOverrides)) takenNames.add(key);
  for (const key of argvNames) takenNames.add(key);

  const requestedNames: string[] = [];
  for (const item of requestedItems) {
    if (CHECK_NAME_PATTERN.test(item)) {
      requestedNames.push(item);
      continue;
    }
    // An empty or whitespace-only item names no check and no command: it
    // stays a usage error, never an implicit check that runs nothing and
    // passes (the CLI already drops such items; API callers do not).
    if (item.trim() === "") {
      throw new VerifyUsageError(
        `verify: invalid check name "${item}" (must match ${CHECK_NAME_PATTERN})`,
        "usage_error",
      );
    }
    if (seenImplicitItems.has(item)) continue;
    seenImplicitItems.add(item);
    const derived = deriveCheckName(item);
    let name = derived;
    for (let suffix = 2; takenNames.has(name); suffix++) {
      name = `${derived}_${String(suffix)}`;
    }
    takenNames.add(name);
    requestedNames.push(name);
    implicitOverrides[name] = item;
    const quoted = item.replace(/'/g, "'\\''");
    implicitWarnings.push(
      `-c item "${item}" is not a valid check name: it runs as check "${name}" as an implicit -x. Canonical form: -c ${name} -x '${name}=${quoted}'`,
    );
  }

  const overrides = { ...implicitOverrides, ...explicitOverrides };

  // An `--argv` check and an `-x` check of one name would be two commands
  // for one check; refused rather than one silently winning.
  for (const name of argvNames) {
    if (Object.prototype.hasOwnProperty.call(overrides, name)) {
      throw new VerifyUsageError(
        `verify: check "${name}" is given both as -x and as --argv; use one`,
        "argv_name_collision",
      );
    }
    const refusal = checkArgvTemplate(name, argvTemplates[name]);
    if (refusal) throw new VerifyUsageError(refusal.message, refusal.reason);
  }

  // A check name that only exists as an `-x` override (not in the
  // requested/default list) is still run: an override that is never used
  // would be a silent no-op, which this package's principles rule out.
  const overrideOnlyNames = Object.keys(overrides).filter(
    (name) => !requestedNames.includes(name),
  );
  const argvOnlyNames = argvNames.filter(
    (name) => !requestedNames.includes(name),
  );
  const requestedAndOverrideNames = [
    ...requestedNames,
    ...overrideOnlyNames,
    ...argvOnlyNames,
  ];

  // Every resolved name is validated before any command is built (from
  // `-c`/the default list and from `-x` keys alike): a name carrying a
  // shell metacharacter is a usage error, never interpolated into `npm
  // run <name> --silent` under `sh -c`. An invalid `-x` key still lands
  // here; a `-c` item outside the pattern never does, having become an
  // implicit `-x` above under a `deriveCheckName` name that always
  // matches.
  for (const name of requestedAndOverrideNames) {
    if (!CHECK_NAME_PATTERN.test(name)) {
      throw new VerifyUsageError(
        `verify: invalid check name "${name}" (must match ${CHECK_NAME_PATTERN})`,
        "usage_error",
      );
    }
  }

  // `--pass-regex name=regex` naming a check that will never run (neither
  // requested/defaulted nor `-x`-overridden into existence) would be a
  // silent no-op -- the predicate would simply never be consulted -- which
  // this package's stated principle rules out: refused up front, before
  // any command is built, exactly like an invalid check name above.
  for (const name of Object.keys(passRegexes)) {
    if (!requestedAndOverrideNames.includes(name)) {
      throw new VerifyUsageError(
        `verify: --pass-regex names check "${name}", which is not requested (via -c/the repo preset/the default list) and not overridden via -x, so it would never run`,
        "usage_error",
      );
    }
  }

  const names = dedupePreservingOrder(requestedAndOverrideNames);

  // Selector rules, all settled before anything runs: a selector is only
  // ever one whole argv element of an argv-form command, and only when it
  // is exactly an entry of that check's discovery list.
  const selectors = options.selectors ?? {};
  const discovery = options.discovery ?? {};
  const refuseSelector = (reason: string, message: string): never => {
    throw new VerifyUsageError(message, reason);
  };
  const inputRefusal = checkSelectorInputs(selectors, discovery);
  if (inputRefusal) {
    throw new VerifyUsageError(inputRefusal.message, inputRefusal.reason);
  }
  for (const name of Object.keys(selectors)) {
    if (!names.includes(name)) {
      refuseSelector(
        "selector_check_not_run",
        `verify: --selector names check "${name}", which is not in the run list`,
      );
    }
    if (!Object.prototype.hasOwnProperty.call(argvTemplates, name)) {
      refuseSelector(
        "selector_for_shell_command",
        `verify: --selector names check "${name}", which runs as a shell command; a selector is only accepted for an argv-form check (--argv)`,
      );
    }
    if (!hasSelectorPlaceholder(argvTemplates[name])) {
      refuseSelector(
        "selector_without_placeholder",
        `verify: --selector names check "${name}", whose --argv has no {selector} element to put it in`,
      );
    }
    if (!Object.prototype.hasOwnProperty.call(discovery, name)) {
      refuseSelector(
        "selector_without_discovery",
        `verify: --selector for check "${name}" needs its discovery list (--discovery ${name}=<file>)`,
      );
    }
    const refusal = checkSelector(name, selectors[name], discovery[name]);
    if (refusal) throw new VerifyUsageError(refusal.message, refusal.reason);
  }
  for (const name of Object.keys(discovery)) {
    if (!Object.prototype.hasOwnProperty.call(selectors, name)) {
      refuseSelector(
        "discovery_without_selector",
        `verify: --discovery names check "${name}", which has no --selector to validate against it`,
      );
    }
  }
  const argvPlan = new Map<
    string,
    { template: string[]; argv: string[]; selector: string | null }
  >();
  for (const name of argvNames) {
    const template = argvTemplates[name];
    if (!hasSelectorPlaceholder(template)) {
      argvPlan.set(name, { template, argv: template, selector: null });
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(selectors, name)) {
      refuseSelector(
        "selector_missing",
        `verify: --argv for check "${name}" has a {selector} element but no --selector was given for it`,
      );
    }
    argvPlan.set(name, {
      template,
      argv: substituteSelector(template, selectors[name]),
      selector: selectors[name],
    });
  }

  // Evidence is opt-in: without `options.evidence` nothing below this point
  // changes what verify runs or returns.
  const evidenceOptions = options.evidence;
  const evidence: EvidenceEnvelope[] = [];
  let evidenceDigest = "";
  if (evidenceOptions !== undefined) {
    const refusal = checkEvidenceOptions(evidenceOptions);
    if (refusal) throw new VerifyUsageError(refusal.message, refusal.reason);
    const probe = readGitState(options.cwd);
    if (!probe.ok) {
      throw new VerifyUsageError(
        `verify: evidence needs a git work tree to read the commit from: ${probe.message}`,
        "evidence_requires_git",
      );
    }
  }

  const maxFailures = options.maxFailures ?? DEFAULT_MAX_FAILURES;
  if (!Number.isInteger(maxFailures) || maxFailures < 1) {
    throw new VerifyUsageError(
      `verify: maxFailures must be a positive integer (got ${maxFailures})`,
      "usage_error",
    );
  }

  const repeat = options.repeat ?? DEFAULT_REPEAT;
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > MAX_REPEAT) {
    throw new VerifyUsageError(
      `verify: repeat must be an integer between 1 and ${MAX_REPEAT} (got ${repeat})`,
      "usage_error",
    );
  }

  const maxLogMiB = options.maxLogMiB ?? DEFAULT_MAX_LOG_MIB;
  if (!isLogLimitMiB(maxLogMiB)) {
    throw new VerifyUsageError(
      `verify: maxLogMiB must be a positive number of mebibytes (got ${String(maxLogMiB)})`,
      "usage_error",
    );
  }

  const detectors = options.detectors ?? DEFAULT_DETECTORS;
  const fallbackDetector = options.fallbackDetector ?? genericDetector;
  const execFn: ExecLike = options.execFn ?? execCommand;
  const runId = options.runId ?? randomUUID();
  // Nested under a per-run id: two verify() runs sharing the same
  // `logDir` (e.g. a caller-supplied `-l` directory reused across
  // invocations) never share, or silently append to, the same per-check
  // log file (exec.ts opens each log file with `flags: 'a'`).
  const logDir = path.join(options.logDir, "verify", runId);

  const scripts = readScripts(options.cwd);
  const warnings: string[] = [];
  warnings.push(...implicitWarnings);
  const namesNeedingScripts = names.some(
    (name) =>
      !Object.prototype.hasOwnProperty.call(overrides, name) &&
      !argvPlan.has(name),
  );
  if (scripts === undefined && namesNeedingScripts) {
    warnings.push(
      `package.json not readable in ${options.cwd}; script-based checks will be skipped`,
    );
  }

  const checks: CheckResult[] = [];
  const fullChecks: CheckResult[] = [];
  const logs: string[] = [];
  let truncatedByMaxFailures = false;
  // Set once the run is stopped (the caller's signal fired), together
  // with the checks that were therefore never started. Reported as its
  // own run-level reason: a stopped run measured nothing about the
  // checks it did not reach, and must not read as a run that did.
  let aborted = false;
  let notStarted: string[] = [];

  if (evidenceOptions !== undefined) {
    // The command set the run is configured with, whatever executes: every
    // check that resolves to a command, in run order, the argv-form ones
    // with their placeholder still in place.
    const argvLists: string[][] = [];
    for (const name of names) {
      const planned = argvPlan.get(name);
      if (planned) {
        argvLists.push(planned.template);
        continue;
      }
      const resolved = resolveCommand(name, overrides, scripts, preset);
      if (!resolved.skipped && resolved.command !== undefined) {
        argvLists.push(shellArgv(resolved.command));
      }
    }
    evidenceDigest = commandsDigest(argvLists);
  }

  const ctx: CheckRunContext = {
    options,
    logDir,
    maxFailures,
    repeat,
    maxLogMiB,
    detectors,
    fallbackDetector,
    execFn,
    passRegexes,
  };

  for (let index = 0; index < names.length; index++) {
    const name = names[index];
    // Checked before the next check is resolved, not just inside
    // `execFn`: once the caller has asked to stop, spawning another
    // command only to kill it is work nobody asked for, and (for the
    // probe whose emergency restore is waiting on this) one more process
    // racing that restore.
    if (options.signal?.aborted) {
      aborted = true;
      notStarted = names.slice(index);
      break;
    }
    const planned = argvPlan.get(name);
    const resolved: Resolution = planned
      ? {
          command: shellQuoteArgv(planned.argv),
          skipped: false,
          source: "argv",
        }
      : resolveCommand(name, overrides, scripts, preset);
    // The checkout the check is about to run against, read before it runs.
    const gitBefore =
      evidenceOptions !== undefined ? readGitState(options.cwd) : undefined;
    const recordEvidence = (
      result: CheckResult,
      command: string[],
      selector: string | null,
    ): void => {
      if (evidenceOptions === undefined || gitBefore === undefined) return;
      if (!gitBefore.ok) {
        warnings.push(
          `${name}: evidence not recorded, the git state could not be read: ${gitBefore.message}`,
        );
        return;
      }
      evidence.push(
        buildEvidenceEnvelope({
          options: evidenceOptions,
          git: gitBefore,
          digest: evidenceDigest,
          selector,
          command,
          exit: result.exitCode,
          status: result.status,
        }),
      );
    };

    if (resolved.skipped || resolved.command === undefined) {
      const skippedResult: CheckResult = {
        name,
        source: resolved.source,
        status: "skipped",
        reason: "no_script",
        exitCode: null,
        durationMs: 0,
        timedOut: false,
        summary: { ...emptySummary(), skipped: 1 },
        failures: [],
      };
      checks.push(skippedResult);
      fullChecks.push(skippedResult);
      recordEvidence(skippedResult, [], null);
      // A `--pass-regex` naming a check that WAS requested/-x-overridden
      // (so the validation above let it through) but resolved to
      // `skipped` anyway (no matching `package.json` script and no `-x`
      // for it after all) never runs a command at all, so the predicate
      // is never consulted: said out loud here rather than silently
      // dropped, the same "no silent no-op" principle the validation
      // above already applies to a name that could never run in the
      // first place.
      const skippedPassRegex = getPassRegex(passRegexes, name);
      if (skippedPassRegex !== undefined) {
        warnings.push(
          `${name}: --pass-regex (${skippedPassRegex.source}) was given but the check resolved to skipped, so the predicate was never consulted`,
        );
      }
      warnings.push(
        resolved.presetScript !== undefined
          ? `${name}: no_script: the repo preset maps this check to the npm script "${resolved.presetScript}", which package.json does not define, and no -x override was given`
          : `${name}: no_script: no -x override or matching package.json script; pass -c with the checks this repo has`,
      );
      // Keep resolving later names: the omission is a non-pass, but
      // --fail-fast does not make other requested checks disappear from the
      // envelope.
      continue;
    }

    const outcome = await runCheck(
      name,
      resolved.command,
      resolved.source,
      ctx,
      planned?.argv,
    );
    if (planned) {
      outcome.result = { ...outcome.result, argv: planned.argv };
      outcome.fullResult = { ...outcome.fullResult, argv: planned.argv };
    }
    recordEvidence(
      outcome.result,
      planned ? planned.argv : shellArgv(resolved.command),
      planned ? planned.selector : null,
    );
    checks.push(outcome.result);
    fullChecks.push(outcome.fullResult);
    logs.push(...outcome.logs);
    warnings.push(...outcome.warnings);
    if (outcome.truncatedByMaxFailures) truncatedByMaxFailures = true;
    if (outcome.aborted) {
      aborted = true;
      notStarted = names.slice(index + 1);
      break;
    }
    if (outcome.stopRun) break;
  }

  // An empty resolved check list (e.g. `-c ''`) is just as much
  // "nothing was verified" as every resolved check coming back skipped:
  // both must never fall through to a silent "pass".
  const nothingVerified =
    checks.length === 0 || checks.every((c) => c.status === "skipped");

  let overallStatus: VerifyResult["status"];
  let reason: string | undefined;
  if (aborted) {
    // Named ahead of `nothing_verified`, which is what an abort landing
    // before the first check would otherwise look like: "the run was
    // stopped" and "every check resolved to skipped" are different
    // things to tell a caller.
    overallStatus = "error";
    reason = "aborted";
    warnings.push(
      notStarted.length > 0
        ? `aborted: the run was stopped; these checks were never started: ${notStarted.join(", ")}`
        : "aborted: the run was stopped after the last check",
    );
  } else if (nothingVerified) {
    overallStatus = "error";
    reason = "nothing_verified";
    warnings.push(
      checks.length === 0
        ? "nothing_verified: no checks were resolved to run"
        : "nothing_verified: every requested check resolved to skipped",
    );
  } else {
    overallStatus = checks.some((c) => c.status === "error")
      ? "error"
      : checks.some((c) => c.status === "skipped")
        ? "error"
        : checks.some((c) => c.status === "fail")
          ? "fail"
          : "pass";
  }

  return {
    status: overallStatus,
    checks,
    totalDurationMs: Date.now() - start,
    warnings,
    logs,
    truncatedByMaxFailures,
    // The uncapped rows are persisted by the caller, and a repeated run
    // needs them on every run: they are the only rows that carry each
    // run's own log and exit code (`runLogs`), and the CLI writes them to
    // the full-result file whether or not `maxFailures` cut anything.
    ...(truncatedByMaxFailures || repeat > 1 ? { fullChecks } : {}),
    ...(reason ? { reason } : {}),
    ...(evidenceOptions !== undefined ? { evidence } : {}),
  };
}
