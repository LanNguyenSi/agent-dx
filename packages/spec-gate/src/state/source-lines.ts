/**
 * `spec-gate source-lines`: a read-only listing of the source units of a
 * spec directory, so a role can quote the line IDs the source ledger needs
 * without counting lines by hand. It reads only, never writes, and reads no
 * git.
 *
 * Both `source/meta.json` and `source/ticket.md` are read through the lint's
 * hardened reader. The ticket is split again with `splitSourceLines`, and
 * the IDs and kinds that come out must equal `lines` of `meta.json` in
 * order: a ticket edited after the intake is refused instead of listed
 * under IDs it no longer has. A spec taken with `--no-raw` keeps no ticket
 * and is refused too.
 *
 * Every refusal names relative paths only. The text of a unit is data of an
 * untrusted ticket: `escapeTerminal` makes it safe to print.
 */
import {
  formatSourceLineId,
  splitSourceLines,
  type SourceLineKind,
} from "../formats/index.js";
import { reportJson } from "../gate-version.js";
import { readSpecFile, specDirState } from "../lint/files.js";
import { parseSourceMeta } from "../lint/meta.js";

export const SOURCE_LINES_REPORT_FORMAT = "spec-gate-source-lines/1";

export interface SourceLinesEntry {
  id: string;
  /** The unit position, the number in the ID: not a file line. */
  position: number;
  /** 1-based line of the unit in `source/ticket.md`. */
  line: number;
  kind: SourceLineKind;
  /** The normalised text the ID is hashed from. */
  text: string;
}

export interface SourceLinesReport {
  format: typeof SOURCE_LINES_REPORT_FORMAT;
  lines: SourceLinesEntry[];
}

export type SourceLinesResult =
  { ok: true; report: SourceLinesReport } | { ok: false; message: string };

const refuse = (message: string): SourceLinesResult => ({
  ok: false,
  message: `source-lines: ${message}`,
});

/** Whether `meta.json` records that intake kept no ticket text. */
function keptNoText(metaText: string): boolean {
  try {
    const doc: unknown = JSON.parse(metaText);
    return (
      typeof doc === "object" &&
      doc !== null &&
      (doc as { raw?: unknown }).raw === false
    );
  } catch {
    return false;
  }
}

/** The listing of one spec directory, or the reason it is refused. */
export function sourceLinesSpecDir(specDir: string): SourceLinesResult {
  if (specDirState(specDir) !== "directory") {
    return refuse("the spec directory is not a directory");
  }
  // `specDirState` resolved the path; the reader takes it as given.
  const dir = specDir;
  const metaRead = readSpecFile(dir, "source/meta.json");
  if (!metaRead.ok) return refuse(metaRead.message);
  const meta = parseSourceMeta(metaRead.text);
  if (!meta.ok) {
    return refuse(
      `source/meta.json does not load (${meta.errors[0]?.code ?? "invalid"})`,
    );
  }
  const ticket = readSpecFile(dir, "source/ticket.md");
  if (!ticket.ok) {
    if (ticket.code === "input-missing" && keptNoText(metaRead.text)) {
      return refuse(
        "source/ticket.md does not exist: the intake kept no text (raw: false), so there are no lines to list",
      );
    }
    return refuse(ticket.message);
  }
  const split = splitSourceLines(ticket.text);
  if (!split.ok) {
    return refuse(
      `source/ticket.md cannot be split (${split.errors[0]?.code ?? "invalid"})`,
    );
  }
  const units = split.value;
  const recorded = meta.value.lines;
  const same =
    units.length === recorded.length &&
    units.every(
      (u, i) => u.id === recorded[i]!.id && u.kind === recorded[i]!.kind,
    );
  if (!same) {
    return refuse(
      "source/ticket.md does not match source/meta.json (the IDs or kinds of its lines differ); it was edited after the intake",
    );
  }
  return {
    ok: true,
    report: {
      format: SOURCE_LINES_REPORT_FORMAT,
      lines: units.map((u) => ({
        id: formatSourceLineId(u.position, u.hash),
        position: u.position,
        line: u.line,
        kind: u.kind,
        text: u.normalized,
      })),
    },
  };
}

/** Control, format, line and paragraph separator characters: none is printed as is. */
const UNSAFE_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * The text with every control character (C0, DEL, C1), format character
 * (bidi controls, zero-width characters, the byte order mark, tags) and
 * line or paragraph separator written as `\u{XX}`. A backslash is left as
 * it is: use `--json` for the exact text.
 */
export function escapeTerminal(text: string): string {
  return text.replace(
    UNSAFE_RE,
    (c) => `\\u{${c.codePointAt(0)!.toString(16).toUpperCase()}}`,
  );
}

/**
 * The report as one JSON line (`gate_version` last), with every character
 * `escapeTerminal` names written as a `\uXXXX` escape inside its strings.
 * JSON itself escapes C0 only, so a bidi control of the ticket would reach
 * the terminal as it is. The round trip through `JSON.parse` is unchanged.
 */
export function sourceLinesJson(report: SourceLinesReport): string {
  const body = reportJson(report).replace(UNSAFE_RE, (c) =>
    Array.from(
      { length: c.length },
      (_, k) => `\\u${c.charCodeAt(k).toString(16).padStart(4, "0")}`,
    ).join(""),
  );
  return `${body}\n`;
}

/** One line per unit: id, position, file line, kind and text, tab separated. */
export function sourceLinesText(report: SourceLinesReport): string {
  return report.lines
    .map(
      (l) =>
        `${l.id}\t${l.position}\t${l.line}\t${l.kind}\t${escapeTerminal(l.text)}\n`,
    )
    .join("");
}
