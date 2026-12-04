// Neutralises terminal control characters in values that came from outside
// this process: imported markdown files, scanned transcripts, and peer
// sync-export files (fields, paths, error text from another machine). Without
// it a stored value can move the cursor, recolour the line, or print a line
// that looks like another `friction-log` message.
//
// C0 controls except TAB and LF, DEL, every C1 control (0x80-0x9f, which
// covers U+0085), and the Unicode line/paragraph separators become visible
// escapes: `\xNN` below 0x80, `\uNNNN` from 0x80 up. The separator characters
// are written as escapes inside a string so the source stays ASCII and the
// RegExp constructor accepts them (a regex literal may not contain them).
const CONTROL_CHARS = new RegExp(
  "[\\x00-\\x08\\x0b-\\x1f\\x7f-\\x9f\\u2028\\u2029]",
  "g",
);

// One-line context (table cells, single-line messages): TAB, LF and CR go the
// same way, so the value cannot widen a column or start a new line either.
const ONE_LINE_CONTROL_CHARS = new RegExp(
  "[\\x00-\\x1f\\x7f-\\x9f\\u2028\\u2029]",
  "g",
);

function escapeControlChar(ch: string): string {
  const code = ch.charCodeAt(0);
  return code < 0x80
    ? `\\x${code.toString(16).padStart(2, "0")}`
    : `\\u${code.toString(16).padStart(4, "0")}`;
}

/**
 * Escape terminal control characters in multi-line text. TAB and LF are kept,
 * so a description or error message that legitimately spans lines or uses
 * indentation still renders; CR is escaped (it would rewind the line).
 */
export function sanitizeForTerminal(s: string): string {
  return s.replace(CONTROL_CHARS, escapeControlChar);
}

/**
 * Same escapes as `sanitizeForTerminal` plus TAB, LF and CR, for values that
 * must occupy exactly one terminal line: table cells and one-line messages.
 */
export function sanitizeForTerminalLine(s: string): string {
  return s.replace(ONE_LINE_CONTROL_CHARS, escapeControlChar);
}
