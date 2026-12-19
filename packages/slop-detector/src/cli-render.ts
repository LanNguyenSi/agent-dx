// Pure text-rendering logic for the `slop-detector check` CLI command.
// Kept separate from `cli.ts` (which wires up commander, stdin, and
// `process.exit`) so it can be unit-tested directly without importing a
// module that runs `program.parseAsync()` as a side effect of import —
// same reason `mcp-check.ts` is kept separate from `mcp.ts`'s stdio
// transport wiring.

import type { CheckSummary, NotScannedReason, Severity } from "./types.js";
import { sanitizeForLine as san } from "./util/terminal.js";

/** The reason order the not-scanned tally prints its counts in. */
const NOT_SCANNED_ORDER: NotScannedReason[] = [
  "ignored-by-default",
  "ignored-by-config",
  "too-large",
  "outside-working-directory",
  "duplicate",
  "no-files",
];

/**
 * The one summary line naming how many handed-in paths were not scanned and the
 * count per reason, or `undefined` when every path was scanned. Carried by the
 * CLI text output, the `slop_check` tool text and the action log alike, so the
 * same tally reads the same from each. The reason strings come from a closed
 * enum and no path is quoted, so nothing here needs escaping.
 */
export function describeNotScanned(summary: CheckSummary): string | undefined {
  const entries = summary.notScanned;
  if (!entries || entries.length === 0) return undefined;
  const counts = new Map<NotScannedReason, number>();
  for (const entry of entries) {
    counts.set(entry.reason, (counts.get(entry.reason) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const reason of NOT_SCANNED_ORDER) {
    const n = counts.get(reason);
    if (n) parts.push(`${reason} ${n}`);
  }
  const seen = new Set(NOT_SCANNED_ORDER);
  for (const reason of [...counts.keys()].sort()) {
    if (!seen.has(reason)) parts.push(`${reason} ${counts.get(reason)}`);
  }
  return `slop-detector: ${entries.length} path(s) not scanned (${parts.join(", ")})`;
}

/**
 * What made a run without violations fail, for the "failed, not clean" line
 * of the CLI and of the `slop_check` tool: the number of config patterns that
 * went over the match bound, the number of files a parser refused, or both.
 * `undefined` for a run that did not fail.
 */
export function describeFailure(summary: CheckSummary): string | undefined {
  const overBound = summary.overBound?.length ?? 0;
  if (overBound === 0) return undefined;
  const unparsed = Math.min(summary.unparsed?.length ?? 0, overBound);
  const patterns = overBound - unparsed;
  const parts: string[] = [];
  if (patterns > 0) parts.push(`${patterns} config pattern(s) did not finish`);
  if (unparsed > 0) parts.push(`${unparsed} file(s) not parsed`);
  return parts.join(", ");
}

/**
 * Render a CheckSummary as the CLI's plain-text output: any engine-level
 * warnings first (e.g. an `entrypointGlobs` pattern that matched no
 * scanned files), then either the "clean" line (a "failed" line instead
 * when a config pattern went over the match bound or a parser refused a
 * file) or the violation list
 * grouped by file, then a tally. Returns the full text (including trailing
 * newlines) for the caller to write to stdout.
 */
export function renderText(summary: CheckSummary, explain: boolean): string {
  let text = "";
  for (const warning of summary.warnings ?? []) {
    text += `slop-detector: warning: ${san(warning)}\n`;
  }
  const notScanned = describeNotScanned(summary);
  if (notScanned !== undefined) text += notScanned + "\n";
  if (summary.violations.length === 0) {
    const failure = describeFailure(summary);
    text +=
      failure !== undefined
        ? `slop-detector: failed, not clean (${summary.filesScanned} files scanned, ${failure})\n`
        : `slop-detector: clean (${summary.filesScanned} files scanned)\n`;
    return text;
  }
  const byFile = groupBy(summary.violations, (v) => v.path);
  for (const [filePath, vs] of byFile) {
    text += `\n${san(filePath)}\n`;
    for (const v of vs) {
      const sev = severityLabel(v.severity);
      text += `  ${sev} ${v.line}:${v.column}  ${san(v.ruleId)}  ${san(v.message)}\n`;
      if (explain) {
        text += `    ↪ ${san(v.rationale)}\n`;
      }
    }
  }
  text += `\n${summary.filesScanned} files scanned, ${summary.violations.length} violations (block ${summary.blockCount}, warn ${summary.warnCount}, info ${summary.infoCount})\n`;
  return text;
}

function severityLabel(s: Severity): string {
  switch (s) {
    case "block":
      return "BLOCK";
    case "warn":
      return "WARN ";
    case "info":
      return "INFO ";
  }
}

function groupBy<T, K>(items: T[], key: (t: T) => K): Map<K, T[]> {
  const map = new Map<K, T[]>();
  for (const item of items) {
    const k = key(item);
    const arr = map.get(k);
    if (arr) arr.push(item);
    else map.set(k, [item]);
  }
  return map;
}
