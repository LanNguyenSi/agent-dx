// Neutralises terminal control characters in text that came from scanned
// files (paths, matched content, config-supplied messages) before it is
// written to a terminal or returned to an MCP client.

// C0 controls except \t (0x09) and \n (0x0a), DEL, every C1 control
// (0x80-0x9f), and the Unicode line/paragraph separators.
// Built from a string so the separators stay escaped in the source.
const CONTROL_CHARS = new RegExp(
  "[\\x00-\\x08\\x0b-\\x1f\\x7f-\\x9f\\u2028\\u2029]",
  "g",
);

// The two colons that open a workflow command. The runner trims white space
// off the start of a log line and reads a command when what is left begins
// with `::`, so the pair is broken up wherever a line starts with it, after
// any amount of leading white space. The class is JavaScript's `\s`, which
// covers the Unicode spaces the runner's trim removes (U+00A0, U+1680,
// U+2000-U+200A, U+202F, U+205F, U+3000) and not only the space and the tab,
// without the line feed: with it, a run of empty lines would be scanned again
// from each of its lines. The controls in that class (CR, VT, FF, the line and
// paragraph separators) are already shown as escapes by the pass above, and
// `^` with `m` makes the rule apply at the start of every line of a
// multi-line field, not only of the first.
const LINE_OPENING_COMMAND = /^([^\S\n]*)::/gm;

/**
 * Replace each control character with a visible escape: `\xNN` for C0 and
 * DEL, `\uNNNN` for C1 and the Unicode separators. Each `##[`, the older
 * form of a workflow command that the GitHub runner reads anywhere in a log
 * line, becomes `#\x23[`. A line that would begin with the current form of a
 * command (`::`, after any leading white space) shows its second colon as
 * `\x3a`, so `::error::x.md` reads `:\x3a:error::x.md`; a `::` elsewhere in a
 * line is left as it is. Newline and tab and every other character are
 * returned unchanged.
 */
export function sanitizeForTerminal(s: string): string {
  return s
    .replace(CONTROL_CHARS, (ch) => {
      const code = ch.charCodeAt(0);
      return code < 0x80
        ? `\\x${code.toString(16).padStart(2, "0")}`
        : `\\u${code.toString(16).padStart(4, "0")}`;
    })
    .replace(/##\[/g, "#\\x23[")
    .replace(
      LINE_OPENING_COMMAND,
      (_match, leading: string) => `${leading}:\\x3a:`,
    );
}

/**
 * `sanitizeForTerminal` plus a visible `\n` for each newline, so the result
 * is guaranteed to stay on one output line. Used for report fields (path,
 * rule id, message, rationale, warning) that must not start a line of their
 * own.
 */
export function sanitizeForLine(s: string): string {
  return sanitizeForTerminal(s).replace(/\n/g, "\\n");
}
