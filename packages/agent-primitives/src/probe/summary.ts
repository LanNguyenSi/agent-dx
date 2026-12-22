import path from "node:path";
import { combinedOutput } from "../exec.js";
import { FAILURE_LINE, recognizesBuildToolchain } from "./build-failure.js";
import type { IsolationMode } from "./session.js";
import {
  capLine,
  cutEscaped,
  escapeLine,
  flattenLine,
} from "../terminal-text.js";

/**
 * Compact renderings of a finished probe for `probe --summary`,
 * `probe --print <field,...>` and `probe --report mutation-probes`. All
 * three read the same envelope-shaped value the JSON output is built from
 * and change nothing about it: they are a second view, selected by a
 * flag, so a caller does not have to write its own reader of the
 * envelope. The exit code is decided before any of them runs.
 */

/** Top-level envelope fields `--print` accepts. A name outside this set is
 * a usage error before the probe runs; a field that is valid but absent
 * from this particular run (for example `test` after a failed baseline)
 * prints `null`. */
export const PRINTABLE_FIELDS: readonly string[] = [
  "tool",
  "version",
  "command",
  "status",
  "reason",
  "message",
  "durationMs",
  "cwd",
  "truncated",
  "logs",
  "warnings",
  "mutant",
  "mutation_probe",
  "baseline",
  "test",
  "env",
  "expectation",
  "plan",
  "isolation",
  "fullResult",
  "totalDurationMs",
  "line_content",
];

/** Validates a comma-separated `--print` value; returns the trimmed,
 * non-empty field paths (`a.b` descends into an object), or throws a
 * message naming the unknown top-level field and the accepted ones.
 * `allowed` is the command's own field list; it defaults to probe's, so
 * probe's output and messages are unchanged. */
export function parsePrintFields(
  value: string,
  allowed: readonly string[] = PRINTABLE_FIELDS,
): string[] {
  const fields = value
    .split(",")
    .map((f) => f.trim())
    .filter((f) => f.length > 0);
  if (fields.length === 0) {
    throw new Error("--print needs at least one field name");
  }
  for (const field of fields) {
    const top = field.split(".")[0];
    if (!allowed.includes(top)) {
      throw new Error(
        `--print: unknown field "${top}" (in "${field}"); known fields: ${allowed.join(", ")}`,
      );
    }
  }
  return fields;
}

function lookup(value: unknown, dotted: string): unknown {
  let current: unknown = value;
  for (const segment of dotted.split(".")) {
    if (
      current === null ||
      typeof current !== "object" ||
      Array.isArray(current)
    ) {
      return null;
    }
    const next = (current as Record<string, unknown>)[segment];
    if (next === undefined) return null;
    current = next;
  }
  return current;
}

/** One JSON object on one line: each requested path as a key, its value
 * from the envelope (`null` when this run has no such field). */
export function renderPrint(
  envelope: Record<string, unknown>,
  fields: readonly string[],
): string {
  const out: Record<string, unknown> = {};
  for (const field of fields) out[field] = lookup(envelope, field);
  return JSON.stringify(out) + "\n";
}

/** The pieces of a probe result the summary reads; the single form passes
 * its top-level fields, a plan passes `plan` (see `SummaryInput`). */
interface SummaryMutantLike {
  index?: number;
  file?: string;
  status?: string;
  reason?: string;
  mutant?: { file?: string; line?: number };
  /** The plan entry's `expect` and its optional `reason` (a plan row
   * carries both; the single form has no per-row `expect`). */
  expect?: string;
  expect_reason?: string;
  mutation_probe?: {
    result?: string;
    expectation?: string;
    restored_verified?: boolean;
    reason?: string;
    /** See `MutationProbeField.build_detection`. */
    build_detection?: string;
    build_detection_detail?: string;
  };
  test?: { stdoutTail?: string; stderrTail?: string; logPath?: string };
  logs?: string[];
  /** The refused line's content, as `ProbeResult.line_content` carries
   * it for a `mutant_not_applicable` dry-run refusal; the row ends in a
   * `line=` column naming it. */
  line_content?: string;
  /** A plan row's own baseline group (`plan.baselines[i]`) and the test
   * command it ran. */
  baseline_index?: number;
  test_command?: string;
}

/** The pieces of one `plan.baselines[]` entry the summary reads. */
interface SummaryBaselineLike {
  index?: number;
  command?: string;
  status?: string;
  reason?: string;
  logPath?: string;
  entries?: number[];
}

export interface SummaryInput {
  status: string;
  reason?: string;
  message?: string;
  /** The refusal's own message, carried explicitly from the refusal site
   * (`ProbeResult.refusal` / `ProbePlanResult.refusal`) rather than picked
   * out of `warnings` by position: a warning pushed before the refusal (a
   * manifest-link warning, a defaults-file message) must not become the
   * `--summary` note of a refused run. */
  refusal?: string;
  warnings?: string[];
  /** The isolation mode the run asked for (flag, plan file or default) and
   * the one it used. */
  isolation?: { requested: IsolationMode; effective: IsolationMode };
  expectation?: string;
  mutant?: SummaryMutantLike["mutant"];
  /** See `SummaryMutantLike.line_content`: the single form's own
   * `line_content` (a `mutant_not_applicable` refusal prints no mutant
   * line, so this rides onto the `note:` line instead). */
  line_content?: string;
  mutation_probe?: SummaryMutantLike["mutation_probe"];
  test?: SummaryMutantLike["test"];
  baseline?: { logPath?: string };
  /** The invocation cwd (`-C`); mutant file paths under it print relative. */
  cwd?: string;
  /** The saved full result (`result-full-*.json`) when one was written;
   * the truncation marker names it. */
  fullResult?: string;
  plan?: {
    baseline?: { logPath?: string };
    /** One per distinct test command. With more than one, every mutant
     * line ends in its `test=` column and each baseline gets its own
     * line above the totals; with one (or none), the summary is exactly
     * what a plan naming one command always printed. */
    baselines?: SummaryBaselineLike[];
    results: SummaryMutantLike[];
    summary?: Record<string, number>;
  };
}

/** The first line of the test's output tails that looks like a failing
 * test, else `-`. A heuristic over free text: the envelope has no
 * structured failing-test field, and runners differ. */
export function firstFailingLine(test: SummaryMutantLike["test"]): string {
  const text = combinedOutput(test?.stdoutTail ?? "", test?.stderrTail ?? "");
  for (const raw of text.split("\n")) {
    if (FAILURE_LINE.test(raw)) return capLine(raw, 140);
  }
  return "-";
}

/** Whitespace collapsed, nothing else changed: for the `--report
 * mutation-probes` JSON, which is not a text view. */
function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** A value of the text summary: whitespace collapsed and every terminal
 * control character shown as an escape, before anything measures it. The
 * paths, verdict strings, reasons and runner lines in a probe result come
 * from the repo, the plan file and the test runner. */
const textLine = flattenLine;

/** The prefix of the `-n/--line` derivation notice `runProbePipeline`
 * pushes into `warnings` when a `-M/--match` run derives its line from a
 * unique occurrence. It is an informational note, not a refusal, and it
 * is always the first warning of such a run. It is the last-ranked note
 * source, so it never outranks anything else: the precedence is
 * `message` > the refusal's own text (`refusal`) > the first warning
 * that is not this notice > this notice. */
export const MATCH_LINE_DERIVATION_NOTICE_PREFIX =
  "-n/--line derived from the unique -M/--match occurrence:";

function relativeTo(cwd: string | undefined, file: string): string {
  if (cwd === undefined || !path.isAbsolute(file)) return file;
  const rel = path.relative(cwd, file);
  return rel.startsWith("..") || path.isAbsolute(rel) ? file : rel;
}

function mutantLine(
  row: SummaryMutantLike,
  baselineLog: string,
  cwd: string | undefined,
  /** The `test=` column, appended last so every column before it stays
   * where a plan naming one command has always printed it. */
  testCommand?: string,
  /** How the `log=` path is printed: as it is, or shortened to a file
   * name under the shared log directory (see `shareLogDirectory`). */
  fmtLog: (logPath: string) => string = (logPath) => logPath,
): string {
  const rawFile = row.mutant?.file ?? row.file;
  const file =
    rawFile === undefined ? undefined : escapeLine(relativeTo(cwd, rawFile));
  const where =
    file === undefined
      ? "(no mutant)"
      : row.mutant?.line !== undefined
        ? `${file}:${row.mutant.line}`
        : file;
  const id = row.index !== undefined ? `#${row.index} ${where}` : where;
  const probe = row.mutation_probe;
  const verdict = escapeLine(probe?.result ?? row.status ?? "inconclusive");
  // A build-failed row always names what it means, whatever `reason`
  // string the record carries (`build_failed`, a machine cause).
  const rawReason =
    verdict === "build_failed"
      ? BUILD_FAILED_REASON
      : (probe?.reason ?? row.reason);
  const reason = rawReason === undefined ? undefined : escapeLine(rawReason);
  // A `mutant_not_applicable` mutant never applied and never ran, so it
  // has no log of its own: print a dash rather than point at a baseline
  // log as though it were the mutant's run. A dry run that did produce
  // a log (a refused `git apply`) still names it, and every other
  // never-ran reason keeps the baseline fallback -- there the baseline
  // log is the evidence the row is about.
  const neverRan =
    (row.logs === undefined || row.logs.length === 0) &&
    reason === MUTANT_NOT_APPLICABLE;
  const log = neverRan
    ? "-"
    : (row.test?.logPath ??
      (row.logs && row.logs.length > 0
        ? row.logs[row.logs.length - 1]
        : undefined) ??
      baselineLog);
  // A killed row build-failure detection could not settle says so.
  const detection =
    verdict === "killed" && probe?.build_detection === "ambiguous"
      ? " (build detection ambiguous)"
      : verdict === "killed" && probe?.build_detection === "skipped"
        ? ` (build detection skipped: ${probe.build_detection_detail === undefined ? "unknown cause" : escapeLine(probe.build_detection_detail)})`
        : "";
  const parts = [
    id,
    reason !== undefined && verdict !== "killed" && verdict !== "survived"
      ? `${verdict}(${reason})`
      : `${verdict}${detection}`,
    `expectation=${probe?.expectation ?? "-"}`,
    `restored=${probe?.restored_verified === undefined ? "-" : String(probe.restored_verified)}`,
    // Only a killed mutant has a failing test to name: a survived one
    // passed, so an error-shaped line in its output is noise, and a
    // build-failed one never ran a test at all.
    `failing=${verdict === "killed" ? firstFailingLine(row.test) : "-"}`,
    `log=${escapeLine(log ? fmtLog(log) : "-")}`,
    ...(testCommand !== undefined ? [`test=${textLine(testCommand)}`] : []),
    // Last, after `test=`: the line a refused mutant's `-M` target was
    // looked for on, which the refusal's `line_content` quotes.
    ...(row.line_content !== undefined
      ? [`line=${textLine(row.line_content)}`]
      : []),
  ];
  return parts.join(" | ");
}

/** One line per baseline of a plan naming more than one test command:
 * its position, its status (with the reason a failed one carries), the
 * mutants measured against it, its log, and its command, last. */
function baselineLine(
  entry: SummaryBaselineLike,
  position: number,
  fmtLog: (logPath: string) => string = (logPath) => logPath,
): string {
  const status = escapeLine(entry.status ?? "-");
  return [
    `baseline[${String(entry.index ?? position)}]`,
    entry.reason !== undefined
      ? `${status}(${escapeLine(entry.reason)})`
      : status,
    `entries=${entry.entries !== undefined && entry.entries.length > 0 ? entry.entries.join(",") : "-"}`,
    `log=${escapeLine(entry.logPath === undefined ? "-" : fmtLog(entry.logPath))}`,
    `test=${textLine(entry.command ?? "-")}`,
  ].join(" | ");
}

/**
 * One line per mutant (id, verdict, expectation, restored_verified, first
 * failing test, log path) and a final `totals:` line. A run that never
 * reached a mutant (usage error, plan file refusal) prints its status and
 * reason on the totals line alone. A plan naming more than one test
 * command also ends every mutant line in a `test=` column and prints one
 * line per baseline above the totals; a plan naming one prints neither.
 * The totals line ends in `build_detection_ambiguous=N` and
 * `build_detection_skipped=N`, each only when non-zero: the killed rows
 * build-failure detection could not settle. It then ends in
 * `isolation=<mode>`, only when the run used a mode other than the one it
 * asked for.
 *
 * `maxChars` bounds the mutant lines only: the totals line (and the note
 * and baseline lines, when they fit) always survive, and a marker line
 * names how many mutant lines were left out.
 */
export function renderProbeSummary(
  input: SummaryInput,
  maxChars: number = Number.POSITIVE_INFINITY,
): string {
  const printedLogs: string[] = [];
  const plain = renderSummaryAttempt(input, maxChars, undefined, printedLogs);
  if (plain.omittedRows === 0) return plain.text;
  // Mutant lines were dropped: the long log paths are the first thing to
  // give. The directory most of them share is named on one line and the
  // lines carry file names; a log elsewhere stays absolute.
  const logDir = sharedLogDirectory(printedLogs);
  if (logDir === undefined) return plain.text;
  const shortened = renderSummaryAttempt(input, maxChars, logDir, []);
  // The shortened form replaces the full one only when it keeps more mutant
  // lines and prints everything the full one printed, apart from the
  // markers that count omissions: every piece carries an identity (see
  // `Piece`), and the identities the full text printed, with the directory
  // line the file names need, must all be printed by the shortened one.
  // The full result path is the exception: it is a pointer carried by the
  // mutant-line marker, not content, so it is asked for only while the
  // shortened text still has such a marker. A text that shows every row
  // has none, and is not refused for lacking it.
  const needed = [
    ...[...plain.printed].filter(
      (id) => id !== FULL_RESULT || shortened.omittedRows > 0,
    ),
    LOGS_DIRECTORY,
  ];
  return shortened.omittedRows < plain.omittedRows &&
    needed.every((id) => shortened.printed.has(id))
    ? shortened.text
    : plain.text;
}

/** One printed piece of a summary. Its identity does not depend on its
 * text, which a shortened form changes: a mutant row is `row:<position>`,
 * an expected survivor `survivor:<n>`, and so on. `piece` is the only way
 * to make a piece with text of its own, and takes the identity as a
 * required argument; a line that only counts omissions is made by
 * `omissionMarker` and names an identity only when it carries one (the full
 * result path). The identities a rendered summary printed are collected
 * from its pieces where they are put together, after every drop. */
interface Piece {
  readonly ids: readonly string[];
  readonly text: string;
}

const piece = (id: string, text: string): Piece => ({ ids: [id], text });

const omissionMarker = (
  text: string,
  carries: readonly string[] = [],
): Piece => ({ ids: carries, text });

const LOGS_DIRECTORY = "logs-directory";
const FULL_RESULT = "full-result";

/** The directory that holds the most of the printed log paths (the first
 * one named wins a tie). Naming a directory that holds only one costs what
 * it saves, so such a summary is never preferred to the full paths. */
function sharedLogDirectory(logs: string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const log of logs) {
    if (!path.isAbsolute(log)) continue;
    const dir = path.dirname(log);
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  let best: string | undefined;
  let bestCount = 0;
  for (const [dir, count] of counts) {
    if (count > bestCount) {
      best = dir;
      bestCount = count;
    }
  }
  return best;
}

/** The one line that names the directory the shortened `log=` columns
 * are under. */
function logDirectoryLine(logDir: string, cwd: string | undefined): string {
  return `logs: ${escapeLine(relativeTo(cwd, logDir) || ".")}`;
}

function renderSummaryAttempt(
  input: SummaryInput,
  maxChars: number,
  /** When set, a log directly under it prints as its file name and one
   * line names the directory. */
  logDir: string | undefined,
  /** Receives every log path the lines would print, as they are. */
  printedLogs: string[],
): {
  text: string;
  omittedRows: number;
  /** The identity of every piece the text really prints. */
  printed: ReadonlySet<string>;
} {
  const shorten = (logPath: string): string =>
    logDir !== undefined &&
    path.isAbsolute(logPath) &&
    path.dirname(logPath) === logDir
      ? path.basename(logPath)
      : logPath;
  const fmtLog = (logPath: string): string => {
    printedLogs.push(logPath);
    return shorten(logPath);
  };
  const lines: Piece[] = [];
  const baselineLines: Piece[] = [];
  let counts: Record<string, number>;
  /** Plan rows that declared `expect: "pass"` and survived: counted as
   * met, listed on their own so they cannot hide among the met ones. */
  let survivorHeading: Piece | undefined;
  let survivorEntries: Piece[] = [];
  /** Killed rows whose output belongs to no toolchain the build-failure
   * detection speaks for. */
  let undetectedBuildFailures = 0;
  /** Killed rows carrying the `build_detection` marker. */
  let ambiguousBuildFailures = 0;
  let skippedBuildFailures = 0;
  const rowsSeen: SummaryMutantLike[] =
    input.plan !== undefined
      ? input.plan.results
      : [
          {
            mutation_probe: input.mutation_probe,
            test: input.test,
            status: input.status,
          },
        ];
  for (const row of rowsSeen) {
    const result = row.mutation_probe?.result ?? row.status;
    if (result !== "killed") continue;
    // One line per row: a row carrying the marker is counted on its own
    // line and never on `not available` as well, whatever its tail shows.
    const marker = row.mutation_probe?.build_detection;
    if (marker === "ambiguous") ambiguousBuildFailures += 1;
    if (marker === "skipped") skippedBuildFailures += 1;
    if (
      marker === undefined &&
      row.test !== undefined &&
      !recognizesBuildToolchain(
        row.test.stdoutTail ?? "",
        row.test.stderrTail ?? "",
      )
    ) {
      undetectedBuildFailures += 1;
    }
  }
  if (input.plan !== undefined) {
    const survivors = input.plan.results.filter(
      (row) =>
        row.expect === "pass" && row.mutation_probe?.result === "survived",
    );
    if (survivors.length > 0) {
      survivorHeading = piece(
        "survivor-heading",
        `expected survivors (expect: pass, survived, counted as met): ${survivors.length}`,
      );
      survivorEntries = survivors.map((row, at) => {
        const rawFile = row.mutant?.file ?? row.file;
        const file =
          rawFile === undefined
            ? "(no mutant)"
            : escapeLine(relativeTo(input.cwd, rawFile));
        const where =
          row.mutant?.line !== undefined ? `${file}:${row.mutant.line}` : file;
        const id = row.index !== undefined ? `#${row.index} ${where}` : where;
        return piece(
          `survivor:${at}`,
          `  ${id} | reason: ${row.expect_reason !== undefined ? cappedReason(row.expect_reason) : "(no reason given)"}`,
        );
      });
    }
  }
  if (input.plan !== undefined) {
    const baselineLog = input.plan.baseline?.logPath ?? "";
    const baselines = input.plan.baselines ?? [];
    const severalCommands = baselines.length > 1;
    for (const row of input.plan.results) {
      // A row's `log=` fallback is its own group's baseline: the one it
      // was (or would have been) measured against.
      const group =
        row.baseline_index !== undefined
          ? baselines[row.baseline_index]
          : undefined;
      lines.push(
        piece(
          `row:${lines.length}`,
          mutantLine(
            row,
            group?.logPath ?? baselineLog,
            input.cwd,
            severalCommands
              ? (row.test_command ?? group?.command ?? "-")
              : undefined,
            fmtLog,
          ),
        ),
      );
    }
    if (severalCommands) {
      for (const [position, entry] of baselines.entries()) {
        baselineLines.push(
          piece(`baseline:${position}`, baselineLine(entry, position, fmtLog)),
        );
      }
    }
    const s = input.plan.summary ?? {};
    counts = {
      total: s.total ?? input.plan.results.length,
      killed: s.killed ?? 0,
      survived: s.survived ?? 0,
      inconclusive: s.inconclusive ?? 0,
      not_run: s.not_run ?? 0,
      build_failed: s.build_failed ?? 0,
      met: s.met ?? 0,
      violated: s.violated ?? 0,
    };
  } else {
    const hasMutant =
      input.mutation_probe !== undefined || input.mutant !== undefined;
    if (hasMutant) {
      lines.push(
        piece(
          "row:0",
          mutantLine(
            {
              mutant: input.mutant,
              mutation_probe: input.mutation_probe,
              test: input.test,
              status: input.status,
              reason: input.reason,
            },
            input.baseline?.logPath ?? "",
            input.cwd,
            undefined,
            fmtLog,
          ),
        ),
      );
    }
    const result = input.mutation_probe?.result;
    // A single probe refused as `mutant_not_applicable` carries neither
    // a `mutant` nor a `mutation_probe` record (the refusal-shape rule
    // in `session.ts`), so the record test above misses it -- but a
    // mutant was named and refused, and the plan form counts its row:
    // the single form counts it too, as `total=1 inconclusive=1`.
    const refusedNotApplicable =
      !hasMutant && input.reason === MUTANT_NOT_APPLICABLE;
    counts = {
      total: hasMutant || refusedNotApplicable ? 1 : 0,
      killed: result === "killed" ? 1 : 0,
      survived: result === "survived" ? 1 : 0,
      inconclusive:
        (hasMutant || refusedNotApplicable) &&
        result !== "killed" &&
        result !== "survived" &&
        result !== "not_run" &&
        result !== "build_failed"
          ? 1
          : 0,
      not_run: hasMutant && result === "not_run" ? 1 : 0,
      build_failed: hasMutant && result === "build_failed" ? 1 : 0,
      met: input.mutation_probe?.expectation === "met" ? 1 : 0,
      violated: input.mutation_probe?.expectation === "violated" ? 1 : 0,
    };
  }
  const head = `status=${escapeLine(input.status)}${input.reason !== undefined ? ` reason=${escapeLine(input.reason)}` : ""}`;
  // The killed rows build-failure detection could not settle, counted on
  // the one line no `-m` drops: their rows and the detection lines give
  // way under a short budget, and the totals would then read as plain
  // kills. Each key is printed only when non-zero, so a run without such a
  // row prints the totals line it always printed. The counts come from the
  // rows, like the detection lines, so the two agree and the single form
  // (which has no `plan.summary`) carries them too.
  const ambiguousTotal =
    ambiguousBuildFailures > 0
      ? ` build_detection_ambiguous=${ambiguousBuildFailures}`
      : "";
  const skippedTotal =
    skippedBuildFailures > 0
      ? ` build_detection_skipped=${skippedBuildFailures}`
      : "";
  // On the totals line for the same reason: a run that fell back to another
  // isolation mode has no note line once a mutant was counted, and a note
  // is the first line a short budget drops.
  const isolationTotal =
    input.isolation !== undefined &&
    input.isolation.effective !== input.isolation.requested
      ? ` isolation=${input.isolation.effective}`
      : "";
  const totalsText = `totals: ${head} total=${counts.total} killed=${counts.killed} survived=${counts.survived} inconclusive=${counts.inconclusive} not_run=${counts.not_run} met=${counts.met} violated=${counts.violated} build_failed=${counts.build_failed}${ambiguousTotal}${skippedTotal}${isolationTotal}`;
  const totals = piece("totals", totalsText);
  /** The whole printed summary with `extras` (the expected-survivors
   * block, the build-failure-detection line) ahead of the baseline lines. */
  const layout = (
    extras: Piece[],
  ): {
    text: string;
    intact: boolean;
    keptRows: number;
    printed: ReadonlySet<string>;
  } => {
    const tail: Piece[] = [
      ...extras,
      ...(logDir !== undefined
        ? [piece(LOGS_DIRECTORY, logDirectoryLine(logDir, input.cwd))]
        : []),
      ...baselineLines,
      totals,
    ];
    // The `note:` is chosen by one precedence rule (see
    // `SummaryInput.refusal`): an explicit `message` first, then the
    // refusal's own text (carried explicitly, not looked for in
    // `warnings`), then the first warning that is not the `-n/--line`
    // derivation notice, then the notice itself. A `-M/--match` run that
    // derived its line pushed that notice as the first warning before any
    // later refusal appended its own message, and a manifest-link
    // warning can sit before a refusal too; none of those may become the
    // note of a refused run. An explicit `message` outranks everything.
    const firstPlainWarning = input.warnings?.find(
      (warning) => !warning.startsWith(MATCH_LINE_DERIVATION_NOTICE_PREFIX),
    );
    const note =
      input.message ??
      input.refusal ??
      firstPlainWarning ??
      input.warnings?.[0];
    // The refused line's content rides on the note (the single form prints
    // no mutant line for a refusal, so this is where `line=` appears); a
    // note carrying it survives even with a mutant counted, unlike a bare
    // warning note that only explains a zero-mutant run.
    const linePart =
      input.line_content !== undefined
        ? `line=${textLine(input.line_content)}`
        : undefined;
    const noteText = [note !== undefined ? textLine(note) : undefined, linePart]
      .filter((part): part is string => part !== undefined)
      .join(" ");
    if (
      noteText !== "" &&
      (counts.total === 0 ||
        linePart !== undefined ||
        input.reason === MUTANT_NOT_APPLICABLE)
    ) {
      tail.push(piece("note", `note: ${noteText}`));
    }
    const size = (rows: readonly Piece[]): number =>
      rows.reduce((n, r) => n + r.text.length + 1, 0);
    const tailLength = tail.length;
    // Drop the note, then the lines before the totals (last first), when
    // even the tail does not fit. The survivors heading is never dropped.
    while (size(tail) > maxChars) {
      const totalsAt = tail.indexOf(totals);
      let victim = totalsAt < tail.length - 1 ? tail.length - 1 : -1;
      for (let at = totalsAt - 1; victim < 0 && at >= 0; at -= 1) {
        if (tail[at] !== survivorHeading) victim = at;
      }
      if (victim < 0) break;
      tail.splice(victim, 1);
    }
    const markerWith = (omitted: number, hint: string): string =>
      `... ${omitted} more mutant line${omitted === 1 ? "" : "s"} omitted (-m ${maxChars} characters); ${hint}`;
    // The path joins the marker only when the marker with it fits beside the
    // tail even with no mutant line kept: a long path must not push the
    // summary past -m. Otherwise a short hint says the path did not fit.
    const pathHint =
      input.fullResult !== undefined
        ? `raise -m or read the full result: ${escapeLine(shorten(input.fullResult))}`
        : undefined;
    const hint =
      pathHint !== undefined &&
      markerWith(lines.length, pathHint).length + 1 + size(tail) <= maxChars
        ? pathHint
        : input.fullResult !== undefined
          ? "raise -m; the full result path did not fit"
          : "raise -m (no full result file was written)";
    const marker = (omitted: number): Piece =>
      omissionMarker(
        markerWith(omitted, hint),
        hint === pathHint ? [FULL_RESULT] : [],
      );
    let kept = lines.length;
    if (size(lines) + size(tail) > maxChars) {
      while (
        kept > 0 &&
        size(lines.slice(0, kept)) +
          marker(lines.length - kept).text.length +
          1 +
          size(tail) >
          maxChars
      ) {
        kept -= 1;
      }
    }
    const out = lines.slice(0, kept);
    if (kept < lines.length) out.push(marker(lines.length - kept));
    const printedPieces = [...out, ...tail];
    return {
      text: printedPieces.map((p) => p.text).join("\n") + "\n",
      intact: tail.length === tailLength,
      keptRows: kept,
      printed: new Set(printedPieces.flatMap((p) => p.ids)),
    };
  };
  const detectionLine = [
    ...(undetectedBuildFailures > 0
      ? [
          piece(
            "detection:undetected",
            undetectedBuildFailureLine(undetectedBuildFailures),
          ),
        ]
      : []),
    ...(ambiguousBuildFailures > 0
      ? [
          piece(
            "detection:ambiguous",
            ambiguousBuildFailureLine(ambiguousBuildFailures),
          ),
        ]
      : []),
    ...(skippedBuildFailures > 0
      ? [
          piece(
            "detection:skipped",
            skippedBuildFailureLine(skippedBuildFailures),
          ),
        ]
      : []),
  ];
  // How many leading mutant rows a candidate with survivor lines must
  // keep: through the last row that is not a plain met expectation
  // (violated, build_failed, inconclusive, not run, or a killed row marked
  // ambiguous or skipped). It decides only how many survivor lines stay:
  // they give way before such a row is dropped.
  let requiredRows = 0;
  for (const [at, row] of rowsSeen.entries()) {
    const probe = row.mutation_probe;
    if (probe?.expectation !== "met" || probe.build_detection !== undefined) {
      requiredRows = at + 1;
    }
  }
  const heading = survivorHeading !== undefined ? [survivorHeading] : [];
  const omission = (omitted: number): Piece =>
    omissionMarker(
      `... ${omitted} expected-survivor line${omitted === 1 ? "" : "s"} omitted (-m ${maxChars})`,
    );
  /** The heading, the first `kept` survivor lines and, when some are left
   * out, the line counting them. */
  const survivorBlock = (kept: number): Piece[] => [
    ...heading,
    ...survivorEntries.slice(0, kept),
    ...(kept < survivorEntries.length
      ? [omission(survivorEntries.length - kept)]
      : []),
  ];
  // What is printed above the baseline lines, tried in order. No candidate
  // costs a baseline line or the note (`intact`), and the survivors heading
  // is in every one, so a plan's expected survivors cannot vanish.
  //
  // The detection lines and the line counting omitted survivor lines come
  // before survivor lines and before mutant rows: a row cut by `-m` may be
  // the very one a count line is about. They are printed when they fit;
  // what no budget drops is the count on the totals line.
  //
  // 1. Detection lines beside as many survivor lines as leave every
  //    required row printed.
  // 2. Detection lines with no survivor line, whatever rows still fit.
  // 3. No detection line (it does not fit `-m` even with every row
  //    omitted): the survivor lines, again as many as leave every
  //    required row printed.
  // 4. Detection lines although the marker counting the omitted mutant
  //    lines then runs past `-m`, the way the minimal form below does.
  // 5. The minimal form: heading and omission line, else the heading.
  interface Candidate {
    extras: Piece[];
    /** Every required row must be printed. */
    rows: boolean;
    /** The whole text must fit `-m`. */
    fits: boolean;
  }
  const candidates: Candidate[] = [];
  for (let kept = survivorEntries.length; kept >= 0; kept -= 1) {
    candidates.push({
      extras: [...survivorBlock(kept), ...detectionLine],
      rows: true,
      fits: true,
    });
  }
  if (detectionLine.length > 0) {
    const withoutSurvivorLines = [
      [...survivorBlock(0), ...detectionLine],
      [...heading, ...detectionLine],
    ];
    for (const extras of withoutSurvivorLines) {
      candidates.push({ extras, rows: false, fits: true });
    }
    for (let kept = survivorEntries.length; kept >= 0; kept -= 1) {
      candidates.push({ extras: survivorBlock(kept), rows: true, fits: true });
    }
    for (const extras of withoutSurvivorLines) {
      candidates.push({ extras, rows: false, fits: false });
    }
  }
  candidates.push({ extras: survivorBlock(0), rows: false, fits: false });
  for (const candidate of candidates) {
    const attempt = layout(candidate.extras);
    if (
      attempt.intact &&
      (!candidate.rows || attempt.keptRows >= requiredRows) &&
      (!candidate.fits || attempt.text.length <= maxChars)
    ) {
      return {
        text: attempt.text,
        omittedRows: lines.length - attempt.keptRows,
        printed: attempt.printed,
      };
    }
  }
  const fallback = layout(heading);
  return {
    text: fallback.text,
    omittedRows: lines.length - fallback.keptRows,
    printed: fallback.printed,
  };
}

/** Longest printed `reason` of an expected survivor. */
const MAX_REASON_CHARS = 200;

function cappedReason(reason: string): string {
  const text = textLine(reason);
  return text.length > MAX_REASON_CHARS
    ? `${cutEscaped(text, MAX_REASON_CHARS - 3)}...`
    : text;
}

/** What a `build_failed` mutant means, in the words the summary and the
 * `--report mutation-probes` reason both use. */
const BUILD_FAILED_REASON = "build failed, mutant not exercised";

/** The `--report mutation-probes` reason of a killed mutant build-failure
 * detection could not settle (`mutation_probe.build_detection`), else
 * `undefined`: the item stays `killed`, and this is what keeps it from
 * reading as a plain kill once pasted. The detail is the matched line
 * for `ambiguous` and the cause for `skipped`. */
function buildDetectionReason(
  probe: ReportProbeRecord | undefined,
): string | undefined {
  const detail =
    probe?.build_detection_detail !== undefined
      ? oneLine(probe.build_detection_detail)
      : undefined;
  if (probe?.build_detection === "ambiguous") {
    return `build detection ambiguous: ${detail ?? "no line recorded"}`;
  }
  if (probe?.build_detection === "skipped") {
    return `build detection skipped: ${detail ?? "unknown cause"}`;
  }
  return undefined;
}

/** The one line that says build-failure detection did not cover some
 * killed mutants: only go test, tsc and vitest output is recognized. */
function undetectedBuildFailureLine(count: number): string {
  return `build-failure detection: not available for ${count} killed mutant${count === 1 ? "" : "s"} (recognized: go test, tsc, vitest output); a compile error there still reads as killed, check the log`;
}

/** Killed rows whose tsc diagnostic sat beside a line that may or may not
 * come from a test: kept as killed and never upgraded; this line is best effort, the totals
 * line always counts them. */
function ambiguousBuildFailureLine(count: number): string {
  return `build-failure detection ambiguous for ${count} killed mutant${count === 1 ? "" : "s"}; check their logs or use --no-build-detect`;
}

/** Killed rows whose truncated output could not be checked against the
 * full log (too large, write failed, may be incomplete, unreadable). */
function skippedBuildFailureLine(count: number): string {
  return `build-failure detection skipped for ${count} killed mutant${count === 1 ? "" : "s"} (truncated output, full log not usable); a compile error there still reads as killed, check their logs`;
}

/** The internal refusal reason that says the dry run found the mutant
 * cannot be applied at all: `MutantNotApplicable.reasonCode` in
 * `src/probe/mutant.ts`, reported verbatim as the result's own `reason`
 * (and as `mutation_probe.reason` at the mutant-phase site). Target text
 * that can no longer be found is only ONE of its causes: the same code
 * covers a replacement identical to the original line or to the matched
 * text, an empty `-M`, a line out of range, and a patch that does not
 * apply, touches other paths, or overflows the numstat check; the
 * default envelope's `warnings` name the specific cause
 * (`MutantNotApplicable.reason`). The report spells every cause in the
 * implementer contract's own words instead. */
const MUTANT_NOT_APPLICABLE = "mutant_not_applicable";

/** The contract's canonical reason for that case (see the orchestrator
 * implementer contract: `reason` carries `target text no longer present`
 * for a probe whose mutant can no longer be applied, whatever the
 * internal cause named in the default envelope's `warnings`). */
export const TARGET_TEXT_NO_LONGER_PRESENT = "target text no longer present";

/** One item of the `--report mutation-probes` array: the eleven fields
 * of one orchestrator implementer `mutation_probes` entry, merged from
 * the mutant record and the `mutation_probe` object, so a caller pastes
 * the printed item instead of merging the two sibling records by hand.
 * A field whose source record is absent prints as the empty string (a
 * missing sibling record is never invented), except for the four replay
 * definition fields (`file`, `anchor`, `before`, `after`), which fall
 * back to the probe's own inputs when no `mutant` record exists (see
 * `ReportItemDefinition`); `restored_verified` is then `""` too, the
 * contract's own not-recorded spelling, never a boolean the probe did
 * not measure. Key order is the contract order. */
export interface MutationProbeReportItem {
  mutant: string;
  file: string;
  anchor: number | string;
  before: string;
  after: string;
  verified_applied_via: string;
  result: "killed" | "survived" | "not_applicable";
  expectation: "met" | "violated" | "not_applicable";
  reason: string;
  restored_verified: boolean | string;
  replayed: boolean;
}

/** The replay definition as the probe received it, used to fill `file`,
 * `anchor`, `before` and `after` of an item whose `mutant` record was
 * never computed: `--file` and `-n` (or the plan entry's file and line),
 * with `before`/`after` from `-M`/`-w` (or the entry's match/with). A
 * whole-line replacement (`-r`, an entry's `replace`) has no `before`
 * substring: `before` stays empty and `after` is the replacement text.
 * Without this fill an item would read as "no definition recorded", a
 * non-regression, hiding the very case the replay is for. */
export interface ReportItemDefinition {
  file?: string;
  line?: number;
  before?: string;
  after?: string;
}

/** The `mutant` record of one mutant's envelope record, as far as the
 * report reads it. */
type ReportMutantRecord = {
  file?: string;
  line?: number;
  before?: string;
  after?: string;
};

/** The `mutation_probe` object of one mutant's envelope record, as far
 * as the report reads it. */
type ReportProbeRecord = {
  mutant?: string;
  verified_applied_via?: string;
  result?: string;
  restored_verified?: boolean;
  reason?: string;
  expectation?: string;
  /** See `MutationProbeField.build_detection`. */
  build_detection?: string;
  build_detection_detail?: string;
};

/**
 * One `mutation_probes` item from one mutant's record:
 *
 * - `file`, `anchor`, `before`, `after` come from the `mutant` record
 *   (`anchor` is the line number the record carries), a plan entry whose
 *   mutant was never computed falling back to the run record's own
 *   `file`, and a probe with no `mutant` record at all falling back to
 *   the definition it was given (`definition`, see its own docblock:
 *   `--file`/`-n` or the entry's file and line, `-M`/`-w` or the entry's
 *   match/with, an empty `before` with `-r`'s replacement as `after`);
 * - `mutant`, `verified_applied_via`, `restored_verified` come from
 *   `mutation_probe`;
 * - `result` is the `killed`/`survived` verdict read ONLY from
 *   `mutation_probe.result`: every other internal value (`not_run`,
 *   `inconclusive`) and an absent `mutation_probe` map to
 *   `not_applicable`, because a real record never carries a measured
 *   result without the probe that measured it, and reading the run's
 *   own `status` in its place would invent one;
 * - `expectation` is the probe's `met`/`violated`, and always
 *   `not_applicable` when `result` is `not_applicable` (nothing was
 *   measured to compare against an expectation);
 * - `reason` is the empty string for a measured verdict, with one
 *   exception: a `killed` result build-failure detection could not settle
 *   carries `build detection ambiguous: <the matched line>` or `build
 *   detection skipped: <the cause>` (from `mutation_probe.build_detection`
 *   and its detail), so the pasted item never reads as a plain kill. When
 *   `result` is `not_applicable`, a `build_failed` result carries `build
 *   failed, mutant not exercised`, `mutant_not_applicable` becomes the
 *   contract's canonical
 *   `target text no longer present` (that code's several causes are
 *   named by the default envelope's `warnings`), and any other internal
 *   reason string is carried verbatim. A row that carries neither a
 *   `mutation_probe.reason` nor a row `reason` falls back to the
 *   `fallbackReason` argument (the run envelope's own top-level
 *   `reason`, see `mutationProbeReportItems`); a row's own reason
 *   always wins over the fallback;
 * - `replayed` is the `--replayed` flag's value (`false` for a newly run
 *   probe, `true` when the caller says these items replay prior-round
 *   definitions).
 */
export function mutationProbeReportItem(
  source: Record<string, unknown>,
  replayed: boolean,
  definition?: ReportItemDefinition,
  fallbackReason?: string,
): MutationProbeReportItem {
  const probe = source.mutation_probe as ReportProbeRecord | undefined;
  const mutant = source.mutant as ReportMutantRecord | undefined;
  const file = source.file as string | undefined;
  const recordReason = source.reason as string | undefined;
  const measured = probe?.result;
  const result: MutationProbeReportItem["result"] =
    measured === "killed" || measured === "survived"
      ? measured
      : "not_applicable";
  const expectation: MutationProbeReportItem["expectation"] =
    result === "not_applicable"
      ? "not_applicable"
      : probe?.expectation === "met" || probe?.expectation === "violated"
        ? probe.expectation
        : "not_applicable";
  const internalReason = probe?.reason ?? recordReason ?? fallbackReason;
  const reason =
    result === "not_applicable"
      ? measured === "build_failed"
        ? BUILD_FAILED_REASON
        : internalReason === MUTANT_NOT_APPLICABLE
          ? TARGET_TEXT_NO_LONGER_PRESENT
          : (internalReason ?? "")
      : ((result === "killed" ? buildDetectionReason(probe) : undefined) ?? "");
  return {
    mutant: probe?.mutant ?? "",
    file: mutant?.file ?? file ?? definition?.file ?? "",
    anchor: mutant?.line ?? definition?.line ?? "",
    before: mutant?.before ?? definition?.before ?? "",
    after: mutant?.after ?? definition?.after ?? "",
    verified_applied_via: probe?.verified_applied_via ?? "",
    result,
    expectation,
    reason,
    restored_verified: probe?.restored_verified ?? "",
    replayed,
  };
}

/** The `--report mutation-probes` array for a `--plan` run: one item per
 * `plan.results[]` entry, in plan order (one per mutant, including the
 * `not_run` entries a stopped plan never reached). `definitions` is
 * indexed by a result's own `index` (the plan file's mutants in plan
 * order) and carries each entry's replay definition for the rows whose
 * `mutant` record was never computed. `fallbackReason` is the run
 * envelope's own top-level `reason` (`baseline_failed` for a plan whose
 * baseline failed, say): the `not_run` entries a stopped plan never
 * reached carry no reason of their own, and the contract requires a
 * reason with every `not_applicable` result; a row's own reason always
 * wins. An envelope with no `plan` value (a run that refused before any
 * mutant existed) reports the empty array. */
export function mutationProbeReportItems(
  plan: { results?: unknown } | undefined,
  replayed: boolean,
  definitions?: readonly (ReportItemDefinition | undefined)[],
  fallbackReason?: string,
): MutationProbeReportItem[] {
  const rows =
    plan !== undefined && Array.isArray(plan.results) ? plan.results : [];
  return rows.map((row) => {
    const index = (row as { index?: unknown }).index;
    const definition =
      typeof index === "number" ? definitions?.[index] : undefined;
    return mutationProbeReportItem(
      row as Record<string, unknown>,
      replayed,
      definition,
      fallbackReason,
    );
  });
}
