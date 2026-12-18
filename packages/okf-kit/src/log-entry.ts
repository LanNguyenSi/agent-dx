import { UsageError } from "./errors.js";
import {
  isoDateEpoch,
  maskHtmlComments,
  parseHeading,
  scanFences,
} from "./rules/reserved-files-structure.js";

/**
 * Adds one entry to the text of a bundle's `log.md`, in the position and
 * shape the file already uses (see `reserved-files-structure` for the rules
 * the result must keep: entries newest first, level-2 `## YYYY-MM-DD` date
 * headings):
 *
 *  - the log has date headings: the entry goes first under the heading of
 *    `stamp`'s UTC date, which is created above the newest heading when that
 *    one is older; when the newest heading is LATER than the stamp's date no
 *    position keeps the order, so the call refuses (`UsageError`)
 *  - a mixed log (flat entries above the first date heading): when the first
 *    top-level bullet stands above the first date heading and begins with an
 *    ISO date or timestamp that is not older than that heading's date, the
 *    log's newest entries live in that flat list, so the entry goes above
 *    that bullet (in the spacing of that flat list) and no date heading is
 *    created. A bullet above the first heading that does not begin with a
 *    date (a note or a legend) is not an entry, so it does not trigger this
 *    case
 *  - the log is a flat bullet list (no date headings): the entry goes above
 *    the first bullet
 *  - the log has neither: a date heading and the entry are appended
 *
 * The entry reads `- <stamp>, <text>`, the shape the bundles' own entries
 * use. Entries are separated by a blank line when the existing ones are, and
 * packed when they are not. Headings and bullets inside a fenced block or an
 * HTML comment are not looked at. Line endings of the file are kept, and the
 * result ends with one line ending.
 *
 * @returns the new text and where the entry went: under a date heading, or at
 * the top of the list.
 */
export function addLogEntry(raw: string, stamp: string, text: string): string {
  return addLogEntryWithPlacement(raw, stamp, text).text;
}

/** Where the entry went: under a `## YYYY-MM-DD` heading, or at the top of the list. */
export type LogEntryPlacement = "heading" | "top";

/** As `addLogEntry`, and reports whether the entry landed under a date heading. */
export function addLogEntryWithPlacement(
  raw: string,
  stamp: string,
  text: string,
): { text: string; placement: LogEntryPlacement } {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
    lines.pop();
  }

  const masked = maskHtmlComments(lines.join("\n")).split("\n");
  const fenced = scanFences(masked);
  const dateHeadings: Array<{ index: number; date: string }> = [];
  const bullets: number[] = [];
  for (let i = 0; i < masked.length; i++) {
    if (fenced[i]) continue;
    const heading = parseHeading(masked[i]);
    if (heading) {
      if (heading.level === 2 && isoDateEpoch(heading.text) !== null) {
        dateHeadings.push({ index: i, date: heading.text });
      }
      continue;
    }
    if (masked[i].startsWith("- ")) bullets.push(i);
  }

  const today = stamp.slice(0, 10);
  const entry = entryLines(stamp, text);
  const newest = dateHeadings[0];

  if (newest !== undefined) {
    if (newest.date > today) {
      throw new UsageError(
        `log.md: the newest date heading \`## ${newest.date}\` is later than ${today}, so an entry for ${today} has no position that keeps the log newest first`,
      );
    }
    // The flat bullets above the first date heading. When the first of them
    // is itself a dated entry not older than the newest heading, the log's
    // newest entries are that flat list, not the heading below it.
    const above = bullets.filter((b) => b < newest.index);
    const aboveDate = above.length > 0 ? leadingDate(lines[above[0]]) : null;
    if (aboveDate !== null && aboveDate >= newest.date) {
      lines.splice(
        above[0],
        0,
        ...entry,
        ...(isLoose(lines, above) ? [""] : []),
      );
      return { text: lines.join(eol) + eol, placement: "top" };
    }
    if (newest.date === today) {
      let at = newest.index + 1;
      while (at < lines.length && lines[at].trim() === "") at++;
      const loose = isLoose(
        lines,
        bullets.filter((b) => b > newest.index),
      );
      if (at >= lines.length) {
        lines.push("", ...entry);
      } else {
        lines.splice(at, 0, ...entry, ...(loose ? [""] : []));
      }
    } else {
      lines.splice(newest.index, 0, `## ${today}`, "", ...entry, "");
    }
  } else if (bullets.length > 0) {
    lines.splice(
      bullets[0],
      0,
      ...entry,
      ...(isLoose(lines, bullets) ? [""] : []),
    );
    return { text: lines.join(eol) + eol, placement: "top" };
  } else {
    if (lines.length > 0) lines.push("");
    lines.push(`## ${today}`, "", ...entry);
  }

  return { text: lines.join(eol) + eol, placement: "heading" };
}

/** The ISO date a bullet begins with (`- 2026-01-03...` or `- 2026-01-03T..`), else null. */
function leadingDate(line: string): string | null {
  const m = /^- +(\d{4}-\d{2}-\d{2})/.exec(line);
  if (!m || isoDateEpoch(m[1]) === null) return null;
  return m[1];
}

/** `- <stamp>, <text>`; a multi-line text continues on lines indented by two spaces. */
function entryLines(stamp: string, text: string): string[] {
  const [first, ...rest] = text.trim().split(/\r?\n/);
  return [
    `- ${stamp}, ${first.trim()}`,
    ...rest.map((line) => (line.trim() === "" ? "" : `  ${line.trimEnd()}`)),
  ];
}

/** True when the first two of `bullets` are separated by a blank line, or when there is at most one (a lone entry reads as loose). */
function isLoose(lines: string[], bullets: number[]): boolean {
  if (bullets.length < 2) return true;
  return lines[bullets[1] - 1].trim() === "";
}
