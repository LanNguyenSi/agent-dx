/**
 * The closing check of `run check --close`: whether the run's review and
 * handoff files say the run is closed completely. It reads
 * `05-review-findings.md` and `06-handoff.md` and applies the verdict rules of
 * the external completeness reader in grounding-mcp
 * (`readOwRunCompleteness` and `scanFindings` in its `ow-run-completeness.ts`),
 * so the orchestrator learns before the handoff what that reader will say.
 * This module has no dependency on grounding-mcp and writes nothing.
 *
 * Rules taken over unchanged:
 *  - `<!-- solution-acceptance: final-status = <value> -->` (handoff) and
 *    `<!-- solution-acceptance: acceptance-recommendation = <value> -->`
 *    (review) are found by the same substring match, first match wins. The
 *    value must be word-shaped; `TODO` and a non-word-shaped value are their
 *    own findings; the comparison ignores case. Accepted values are
 *    `accepted`, `accepted_with_notes` and `accept`, `accept_with_notes`.
 *  - A findings table is any markdown table whose header row has the cells
 *    `Severity` and `Decision` (case-insensitive), wherever it stands in the
 *    file; every such table counts. A row whose Severity cell is exactly
 *    `low`, `medium`, `high` or `critical` is a finding row; a `high` or
 *    `critical` row whose Decision is not `accepted` or `defer` (blank,
 *    `fix`, `reject`, `open`, `TODO`, anything else) is reported.
 *  - A findings heading (`#` to `######`, text starting with `findings`)
 *    whose section has content but the file has no findings table anywhere
 *    is reported; HTML comments do not count as content.
 *  - The shipped placeholder row of the review template (every cell
 *    byte-exact) with no row of concrete severity anywhere is reported.
 *
 * Deviations from the grounding-mcp reader, each the stricter or the simpler
 * reading (also listed in docs/run-contracts.md):
 *  - No prose fallback. The reader falls back to the `## Final Status` and
 *    `## Acceptance Recommendation` value lines when a file has no marker;
 *    here a missing marker is a finding, whatever the prose says.
 *  - No review-method axis. The reader also compares the `review-method` and
 *    `method-applied` records of each review round; this check does not read
 *    them. `--close` always prints a note saying so (never a finding, whatever
 *    the review file contains), so an ok is not read as covering that axis.
 *  - No run-base binding and no active-run resolution. `run check` already
 *    checks the markers of `00-goal.md`, and the run directory is the one
 *    named to the command, not found by pointer or scan.
 *  - A missing or unreadable file reads like a file without markers (the
 *    reader does the same); `run check` reports the missing file on its own.
 *  - A file over the read limit (`read-bounded.ts`) is not read; each marker
 *    it should hold is reported as not read.
 *  - Each finding carries its 1-based line when the file has one to name;
 *    the reader names no lines.
 */
import { join } from "node:path";

import { FileTooLargeError, readTextBounded } from "./read-bounded.js";
import type { RunCheckIssue, RunCheckNote } from "./run-check.js";

const REVIEW_FILE = "05-review-findings.md";
const HANDOFF_FILE = "06-handoff.md";

const ACCEPTED_FINAL_STATUS = new Set(["accepted", "accepted_with_notes"]);
const ACCEPT_RECOMMENDATION = new Set(["accept", "accept_with_notes"]);
const CONCRETE_SEVERITIES = new Set(["low", "medium", "high", "critical"]);
const ARMING_SEVERITIES = new Set(["high", "critical"]);
const RESOLVED_DECISIONS = new Set(["accepted", "defer"]);

/** The shipped placeholder row of `assets/templates/05-review-findings.md`. */
const PLACEHOLDER_ROW =
  "| low/medium/high/critical | correctness/architecture/security/tests/maintainability/performance/docs | <!-- finding --> | <!-- fix --> | accepted/defer |";
const PLACEHOLDER_ROW_CELLS = splitTableRow(PLACEHOLDER_ROW);

const ENUM_VALUE_PATTERN = "[A-Za-z][A-Za-z0-9_]*";

/** The file's text, the error for one over the read limit, else null. */
function readRunFile(path: string): string | FileTooLargeError | null {
  try {
    return readTextBounded(path);
  } catch (error) {
    return error instanceof FileTooLargeError ? error : null;
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function lineOf(content: string, index: number): number {
  return content.slice(0, index).split("\n").length;
}

interface MarkerMatch {
  value: string;
  line: number;
}

function matchMarker(
  content: string,
  field: string,
  valuePattern: string,
): MarkerMatch | null {
  const re = new RegExp(
    `solution-acceptance:\\s*${escapeRegExp(field)}\\s*=\\s*(${valuePattern})`,
  );
  const m = re.exec(content);
  return m === null
    ? null
    : { value: m[1].trim(), line: lineOf(content, m.index) };
}

/**
 * The findings of one acceptance marker: unset, still `TODO`, malformed, or
 * a value outside the accepted set. `label` names the marker in the message.
 */
function checkAcceptanceMarker(
  file: string,
  content: string | FileTooLargeError | null,
  field: string,
  accepted: ReadonlySet<string>,
  label: string,
): RunCheckIssue[] {
  const issue = (
    code: string,
    line: number | null,
    message: string,
  ): RunCheckIssue[] => [{ file, line, marker: field, code, message }];
  if (content === null) {
    return issue(
      `${field}-unset`,
      null,
      `${label} is unset: ${file} cannot be read`,
    );
  }
  if (typeof content !== "string") {
    return issue(
      `${field}-not-read`,
      null,
      `${label} was not read: ${content.message}`,
    );
  }
  const word = matchMarker(content, field, ENUM_VALUE_PATTERN);
  if (word !== null) {
    if (word.value === "TODO") {
      return issue(
        `${field}-todo`,
        word.line,
        `${label} marker is still TODO (replace it with the chosen enum value)`,
      );
    }
    return accepted.has(word.value.toLowerCase())
      ? []
      : issue(
          `${field}-not-accepted`,
          word.line,
          `${label} is '${word.value}'`,
        );
  }
  const raw = matchMarker(content, field, "\\S+");
  if (raw !== null) {
    return issue(
      `${field}-malformed`,
      raw.line,
      `${label} marker value '${raw.value}' is malformed (replace it with one of the enum values)`,
    );
  }
  return issue(
    `${field}-unset`,
    null,
    `${label} is unset (no solution-acceptance: ${field} marker)`,
  );
}

/** Splits a `| a | b |` row into trimmed cells. */
function splitTableRow(row: string): string[] {
  return row
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim());
}

function isSeparatorRow(cells: string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));
}

function isPlaceholderRow(cells: string[]): boolean {
  return (
    cells.length === PLACEHOLDER_ROW_CELLS.length &&
    cells.every((cell, idx) => cell === PLACEHOLDER_ROW_CELLS[idx])
  );
}

interface FindingsHeader {
  severityIdx: number;
  decisionIdx: number;
  descriptionIdx: number;
}

function parseFindingsHeaderRow(line: string): FindingsHeader | null {
  const t = line.trim();
  if (!t.startsWith("|")) return null;
  const cells = splitTableRow(t).map((cell) => cell.toLowerCase());
  const severityIdx = cells.indexOf("severity");
  const decisionIdx = cells.indexOf("decision");
  if (severityIdx === -1 || decisionIdx === -1) return null;
  return {
    severityIdx,
    decisionIdx,
    descriptionIdx: cells.indexOf("description"),
  };
}

function checkFindings(
  content: string | FileTooLargeError | null,
): RunCheckIssue[] {
  // The acceptance marker of the same file reports that it was not read.
  if (typeof content !== "string") return [];
  const issues: RunCheckIssue[] = [];
  const lines = content.split(/\r?\n/);
  let placeholderLine: number | null = null;
  let concreteRowSeen = false;

  let i = 0;
  while (i < lines.length) {
    const header = parseFindingsHeaderRow(lines[i]);
    if (header === null) {
      i++;
      continue;
    }
    let j = i + 1;
    for (; j < lines.length; j++) {
      const t = lines[j].trim();
      if (t === "" || !t.startsWith("|")) break;
      const cells = splitTableRow(t);
      if (isSeparatorRow(cells)) continue;
      if (isPlaceholderRow(cells)) {
        placeholderLine ??= j + 1;
        continue;
      }
      if (header.severityIdx >= cells.length) continue;
      const severity = (cells[header.severityIdx] ?? "").toLowerCase();
      if (!CONCRETE_SEVERITIES.has(severity)) continue;
      concreteRowSeen = true;
      if (!ARMING_SEVERITIES.has(severity)) continue;
      const decision = (cells[header.decisionIdx] ?? "").toLowerCase();
      if (RESOLVED_DECISIONS.has(decision)) continue;
      const description =
        header.descriptionIdx !== -1 && header.descriptionIdx < cells.length
          ? cells[header.descriptionIdx]
          : cells
              .filter(
                (_, idx) =>
                  idx !== header.severityIdx && idx !== header.decisionIdx,
              )
              .join(" | ");
      issues.push({
        file: REVIEW_FILE,
        line: j + 1,
        marker: null,
        code: "finding-unresolved",
        message: `unresolved ${severity} finding: ${description} (Decision=${decision === "" ? "unset" : decision})`,
      });
    }
    i = j;
  }

  if (placeholderLine !== null && !concreteRowSeen) {
    issues.push({
      file: REVIEW_FILE,
      line: placeholderLine,
      marker: null,
      code: "findings-placeholder-row",
      message:
        "findings table still contains the shipped template placeholder row with no concrete finding row anywhere in the file: transfer the reviewer's findings into the table (replacing the placeholder row), or delete the placeholder row if this is genuinely a zero-findings review",
    });
  }

  const noTable = findingsWithoutTable(content, lines);
  if (noTable !== null) issues.push(noTable);
  return issues;
}

/**
 * A findings heading whose section has content, in a file with no findings
 * table: the findings stand in a shape this check cannot verify. HTML
 * comments are blanked (keeping their line breaks) before the content scan; an
 * unterminated comment stays and counts as content.
 */
function findingsWithoutTable(
  content: string,
  rawLines: string[],
): RunCheckIssue | null {
  if (rawLines.some((line) => parseFindingsHeaderRow(line) !== null)) {
    return null;
  }
  const lines = content
    .replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, ""))
    .split(/\r?\n/);
  for (let h = 0; h < lines.length; h++) {
    if (!/^#{1,6}\s*findings\b/i.test(lines[h].trim())) continue;
    for (let i = h + 1; i < lines.length; i++) {
      const t = lines[i].trim();
      if (/^#{1,6}\s/.test(t)) break;
      if (t === "") continue;
      return {
        file: REVIEW_FILE,
        line: i + 1,
        marker: null,
        code: "findings-not-table",
        message:
          "review findings are present but not in the expected table format (header row with Severity and Decision columns); rewrite them as the findings table so they can be verified",
      };
    }
  }
  return null;
}

/** The findings `run check --close` adds for the run directory. Reads only. */
export function checkRunClosure(runDir: string): RunCheckIssue[] {
  const review = readRunFile(join(runDir, REVIEW_FILE));
  const handoff = readRunFile(join(runDir, HANDOFF_FILE));
  return [
    ...checkAcceptanceMarker(
      HANDOFF_FILE,
      handoff,
      "final-status",
      ACCEPTED_FINAL_STATUS,
      "handoff final-status",
    ),
    ...checkAcceptanceMarker(
      REVIEW_FILE,
      review,
      "acceptance-recommendation",
      ACCEPT_RECOMMENDATION,
      "review recommendation",
    ),
    ...checkFindings(review),
  ];
}

/**
 * The note `run check --close` always prints: this check does not read the
 * `review-method` and `method-applied` records of the review rounds, so an ok
 * does not cover them. It stays a note, whatever the review file contains.
 */
export const CLOSE_NOTE: RunCheckNote = {
  code: "review-method-not-read",
  message:
    "this check does not read the review-method and method-applied records of the review rounds; the external completeness reader does, so an ok here does not cover them",
};
