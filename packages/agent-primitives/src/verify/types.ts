import type { ExecOptions, ExecResult } from "../exec.js";
import type { EvidenceEnvelope, EvidenceOptions } from "./evidence.js";

/** One parsed failure, as reported by a detector or synthesized by the
 * failures invariant. `file`/`line`/`name` are optional: a detector that
 * cannot locate a failure in the source (or the synthetic invariant entry)
 * omits them and reports `message` alone. */
export interface Failure {
  file?: string;
  line?: number;
  name?: string;
  message: string;
}

/** Per-check tallies. `warnings` counts detector-level findings that are
 * not failures (e.g. eslint `warning`-severity entries); it is unrelated
 * to the top-level envelope `warnings` array, which carries free-text
 * notices such as `detector_matched_nothing`.
 *
 * What a detector counts here can depend on the TOOL's own version, so
 * `warnings: 0` is not by itself a claim that the tool reported no
 * warning: the phpunit detector counts a plain `Warnings: N` tally token
 * here for PHPUnit 9, and for any output whose own version banner is not
 * there to be read (the fail-safe default), where the token means N
 * synthetic tests that never ran a body. PHPUnit 10 and up reuse the
 * same token for N tests that DID run and raised a PHP-level warning, so
 * there it lands in `passed` instead and this field stays `0`, with the
 * count named in a `phpunit_warnings:` entry of
 * `DetectorParseResult.warnings` rather than dropped (see
 * `verify/detectors/phpunit.ts`'s tally-category table). Where the
 * missing banner is what makes the reading undecidable, `verify`'s
 * `zero_tests_ambiguous:` warning says which of the two readings the
 * summary printed beside it carries. */
export interface Summary {
  passed: number;
  failed: number;
  skipped: number;
  errors: number;
  warnings: number;
  /** PHPUnit-only, and present only when none of `passed`/`failed`/
   * `errors`/`skipped`/`warnings` could be derived from this run's own
   * output at all (no `OK (`, no `Tests: N, Assertions: M` tally line):
   * the `N` PHPUnit itself last reported in a `N / M (P%)` progress
   * counter row, i.e. how many tests it had REACHED, not how many
   * passed (the same counter reads identically on a green and a red
   * `--no-results` run, see `verify/detectors/phpunit.ts`). Named
   * `attempted` rather than folded into `passed` for exactly that
   * reason: a caller must never read this count as tests that passed,
   * only as tests PHPUnit got to before its result report (suppressed by
   * `--no-results`, PHPUnit 10+) or the run itself ended. Absent
   * whenever the real tally could be read (then the counter, if also
   * present, adds nothing this field would say) and absent whenever no
   * progress counter is in the output either (an unreadable, ambiguous
   * result -- see `phpunitZeroTestsVerdict`). */
  attempted?: number;
}

/** What a detector is given to decide whether it applies and to parse. */
export interface DetectorInput {
  output: string;
  command: string;
  exitCode: number | null;
}

export interface DetectorParseResult {
  summary: Summary;
  failures: Failure[];
  /** Free-text detector warnings (distinct from `summary.warnings`, a
   * count). Merged into the verify result's top-level `warnings`. */
  warnings: string[];
}

/**
 * One output-shape detector. `matches` is the primary signal (output
 * shape); command text is only ever used as a tiebreaker by
 * `selectDetector` when more than one detector's `matches` returns true.
 * The generic detector's `matches` always returns true, so it acts as the
 * fallback when placed last in the detector list.
 */
export interface Detector {
  name: string;
  matches(input: DetectorInput): boolean;
  parse(input: DetectorInput): DetectorParseResult;
}

export type CheckStatus = "pass" | "fail" | "skipped" | "error";

/** Where a resolved check's command came from:
 * - `"exec"`: an `-x name=command` override (explicit, or a `-c` item that
 *   is not a name and became an implicit `-x`): the caller's own command.
 * - `"preset"`: the repository `.agent-primitives.json`
 *   `verify.checks` map named the npm script to run.
 * - `"script"`: no override and no preset entry, and `package.json`
 *   `scripts[name]` matched the check's own name (today's fallback).
 * - `"argv"`: an `--argv name=<json list>` check, executed from that
 *   list without a shell.
 * - `"none"`: nothing could be resolved, so the check is the
 *   `no_script` skipped result. */
export type CheckSource = "exec" | "preset" | "script" | "argv" | "none";

/** One run of a repeated check, as listed by `CheckResult.runLogs`: where
 * that run's own log is and how it ended. `logPath` is absent exactly when
 * that run's own `CheckResult` carries none (a run killed by the caller's
 * abort whose log could not be written either). */
export interface CheckRunLog {
  logPath?: string;
  exitCode: number | null;
}

export interface CheckResult {
  name: string;
  command?: string;
  /** Every check reports where its command came from, so a reader can tell
   * a repo preset's script from a `-c` name's own script from a `-x`
   * command out of the envelope alone (see `CheckSource`). */
  source: CheckSource;
  /** Present only on an argv-form check (`source: "argv"`): the exact list
   * that was executed, selector substituted. `command` is its display
   * form only. */
  argv?: string[];
  status: CheckStatus;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  detector?: string;
  summary: Summary;
  failures: Failure[];
  /** `no_script`: present when no command could be resolved for a
   * requested check. A no-script check is recorded instead of silently
   * falling out of the run, and makes the enclosing verify result a
   * non-pass. `no_tests_executed`: the check's command would have passed
   * (exit `0`, or a `--pass-regex` match) but its output is a recognised
   * test summary stating that no test executed, so `status` is `error`
   * instead of `pass`. `log_cap`: a run of the check passed the log
   * limit (`VerifyOptions.maxLogMiB`) and was cut there, so `status` is
   * `error`, whatever its exit code or output. */
  reason?: "no_script" | "no_tests_executed" | "log_cap";
  logPath?: string;
  /** Present only when this check had a `--pass-regex` predicate AND that
   * predicate was actually consulted to decide `status` (i.e. `status`
   * would otherwise -- by exit code alone -- have been `pass` or `fail`,
   * never `error`; see `VerifyOptions.passRegexes`): the predicate's own
   * source, so a reader can tell an opt-in pass/fail from a plain
   * exit-code one apart from the `warnings` entry that names it. */
  passRegex?: string;
  /** The four fields below appear only when `VerifyOptions.repeat` is
   * above 1 (never at the default of 1, which leaves this result exactly
   * as it was), and always together. A repeated check ran `runs` times --
   * fewer than asked for once `--fail-fast` or an abort ended the loop
   * early -- of which `passed` passed and `failed` did not (an errored run
   * counts as not passed). */
  runs?: number;
  passed?: number;
  failed?: number;
  /** True when the runs disagreed: at least one passed and at least one
   * did not, which is what a reader of a `fail`/`error` status needs to
   * know before treating the check's own output as the story. */
  flaky?: boolean;
  /** Present only in a `fullChecks` entry of a repeated check: one entry
   * per run in run order, so the full result file names every run's log
   * and exit code (the envelope's own `logs` carries the first run's plus
   * every failing run's). */
  runLogs?: CheckRunLog[];
}

export type VerifyStatus = "pass" | "fail" | "error";

export interface VerifyResult {
  status: VerifyStatus;
  checks: CheckResult[];
  totalDurationMs: number;
  warnings: string[];
  logs: string[];
  /** True when any check's `failures` list was capped by `maxFailures`.
   * The caller (cli.ts) is responsible for writing `fullChecks` to the
   * log directory and marking the envelope `truncated: true` when this is
   * set; verify() itself never touches the envelope. */
  truncatedByMaxFailures: boolean;
  /** Present when `truncatedByMaxFailures` is true, or when `repeat` was
   * above 1: the same checks, with every failures list left uncapped, and
   * (for a repeated check) each run's own log and exit code in `runLogs`.
   * The CLI persists this list to `verify-full-<runId>.json` in both
   * cases. */
  fullChecks?: CheckResult[];
  /** Present only for a status that needs a machine-readable cause beyond
   * `status` itself: `nothing_verified` when every requested check
   * resolved to `skipped` (status `error`, never a silent `pass`), and
   * `aborted` when the run was stopped by `VerifyOptions.signal` (status
   * `error`, with the checks that never ran named in `warnings`). */
  reason?: string;
  /** Present only when `VerifyOptions.evidence` was given: one envelope
   * per resolved check, in run order (see `evidence.ts`). Absent
   * otherwise, so a run without the opt-in carries no new key. */
  evidence?: EvidenceEnvelope[];
}

/**
 * Runs one check's command. `cmd` is what `sh -c` runs. For an argv-form
 * check `options.argv` is the list to execute directly, and `cmd` is that
 * same argv rendered as a shell-safe string (single-quoted wherever
 * needed), so an implementation that ignores `argv` and runs `cmd`
 * through a POSIX sh-compatible shell (sh, bash, zsh, dash, ksh) still
 * executes exactly that argv. Other shells (csh, tcsh, fish, cmd.exe) quote
 * differently; an implementation must honour `options.argv` or use a POSIX
 * shell.
 */
export type ExecLike = (
  cmd: string,
  options: ExecOptions,
) => Promise<ExecResult>;

export interface VerifyOptions {
  cwd: string;
  /** Directory `exec.ts` writes per-check log files into (a `verify/`
   * subdirectory is created under it). */
  logDir: string;
  /** Check names, in run order (already split; the CLI splits `-c` on
   * commas). Defaults to `DEFAULT_CHECKS`. An item that is not a valid check
   * name runs as a shell command (an implicit `-x`), so never fill this from
   * untrusted text; an empty item is a usage error. */
  checks?: string[];
  /** `-x name=command` overrides, keyed by check name. */
  overrides?: Record<string, string>;
  /** Opt-in per-check success predicate, `--pass-regex name=regex` on the
   * CLI (repeatable, keyed by check name; compiled through the shared
   * `compilePassRegex`, the same `m`-flag compile `probe`'s own
   * `--pass-regex`/`passWhen.regex` uses). Once a check's name has an
   * entry here, a match against that check's combined stdout+stderr
   * decides `status` (`pass`/`fail`) in place of its exit code -- for a
   * test runner whose exit code alone is not trustworthy (e.g. phpunit
   * exiting non-zero on a green suite over deprecation notices) -- while
   * `exitCode` itself is kept in the `CheckResult` as data regardless. A
   * check whose own classification is `error` before any predicate is
   * consulted (a timeout, exit 126/127, or an aborted run) is never
   * reclassified by a predicate: those shapes answer nothing about
   * pass/fail either way. A check with no entry here is entirely
   * unaffected: its `status` is the plain exit-code verdict, byte-
   * identical to before this option existed. Naming a check here that is
   * neither requested (`checks`/the default list) nor `-x`-overridden is
   * a usage error (`verify()` never silently ignores a predicate that
   * would never be consulted). */
  passRegexes?: Record<string, RegExp>;
  failFast?: boolean;
  /** Per-check timeout in milliseconds. No timeout when omitted. */
  timeoutMs?: number;
  /** The limit on the log of each check run, in MiB (`--max-log-mib` on
   * the CLI), a positive number; 1024 when omitted. A run whose output
   * would pass it is cut there: its process group is killed, the check is
   * `error` with reason `log_cap`, and `repeat` stops after it. Passed to
   * `execFn` as `ExecOptions.maxLogMiB`; an `execFn` of the caller's own
   * enforces it and reports it in `ExecResult.logCapped`. */
  maxLogMiB?: number;
  /** Caps each check's own `failures` list. Defaults to 20. */
  maxFailures?: number;
  /** How many times each check is run, sequentially, in place of the
   * single run of today: `--repeat <n>` on the CLI, an integer from 1
   * (`DEFAULT_REPEAT`, the default: one run, and a result shape byte-
   * identical to before this option existed) to 100 (`MAX_REPEAT`);
   * anything else is a usage error. Resolution happens once per check, so
   * a repeat costs `n` executions of the same command, never `n`
   * resolutions. Every run keeps its own log file (`<name>.<k>.log`), and
   * the check's reported result is the runs merged: `status` is `pass` only
   * when every run passed, otherwise the worst status seen (`error` beats
   * `fail`), with `flaky` naming a check whose runs disagreed; `failures`
   * is the de-duplicated union across the runs (capped by `maxFailures`
   * once, on the merged list); `summary`, `exitCode` and `timedOut` are the
   * last run's and `durationMs` sums them all. `--timeout` is a per-run
   * budget (n runs get n of them), while `--fail-fast` stops the repeat loop
   * at the first run that did not pass and an abort between runs ends it.
   * Only ever a fixed integer from the trusted caller: like `-c`/`-x`,
   * never filled from untrusted text. */
  repeat?: number;
  env?: NodeJS.ProcessEnv;
  /** Candidate detectors only, in priority order; the fallback is never
   * part of this list (see `fallbackDetector`). Defaults to
   * `DEFAULT_DETECTORS` (vitest, tsc, eslint, phpunit, phpstan, phpcs, in
   * that priority order). */
  detectors?: Detector[];
  /** The detector selected when no candidate in `detectors` matches, or
   * when two or more do and the command text does not name exactly one
   * of them. Defaults to `genericDetector`. */
  fallbackDetector?: Detector;
  /** Test seam: replaces `execCommand`, e.g. to spy on invocation count
   * for a `--fail-fast` test without spawning real shells. */
  execFn?: ExecLike;
  /** Stops the run. The currently running check's command is killed
   * (`exec.ts` `SIGKILL`s its whole process group, so Ctrl-C leaves no
   * orphan), that check is reported as `error` naming the abort rather
   * than as a check that failed, and no further check is started: the
   * ones that never ran are named in a run-level warning, and the result
   * carries `reason: "aborted"`. Additive and optional: omitted,
   * behaviour is exactly as before. The CLI passes the signal its
   * top-level SIGINT/SIGTERM handler owns. */
  signal?: AbortSignal;
  /** Identifies this run for the purpose of nesting per-check log files
   * uniquely under `logDir/verify/<runId>/`, so two runs sharing the same
   * `logDir` never share, or silently append to, the same log file.
   * Defaults to a fresh UUID; a caller that already has a run id (e.g.
   * the CLI's envelope run id) should pass it through here instead. */
  runId?: string;
  /** `--argv name=<json>`: checks given as an argv list, executed without a
   * shell. A `{selector}` element (the whole element, never part of one)
   * is replaced by the check's entry in `selectors`. A name here must not
   * also be an `-x` key; it wins over a repo preset entry and a
   * `package.json` script of the same name, the way `-x` does. */
  argvChecks?: Record<string, string[]>;
  /** `--selector name=value`: the selector for the argv-form check `name`.
   * Accepted only when it does not start with `-` and is exactly equal to
   * one entry of `discovery[name]`. Naming a check that is not argv-form,
   * not run, or has no placeholder is a usage error. */
  selectors?: Record<string, string>;
  /** `--discovery name=<file>`, already read: the entries a selector for
   * check `name` has to equal. Required for, and only allowed with, a
   * selector for that check. */
  discovery?: Record<string, string[]>;
  /** Opt-in evidence: when given, the result carries one envelope per
   * resolved check. Omitted, verify's result is exactly as before. */
  evidence?: EvidenceOptions;
}
