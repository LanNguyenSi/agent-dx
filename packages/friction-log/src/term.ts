// Neutralises terminal control characters in values that came from outside
// this process: imported markdown files, scanned transcripts, and peer
// sync-export files (fields, paths, error text from another machine). Without
// it a stored value can move the cursor, recolour the line, or print a line
// that looks like another `friction-log` message.
//
// C0 controls except TAB and LF, DEL, every C1 control (0x80-0x9f, which
// covers U+0085), the Unicode line/paragraph separators and the bidi controls
// (U+061C, U+200E, U+200F, U+202A-U+202E, U+2066-U+2069, which can reorder the
// rest of the line on a terminal that honours them) become visible escapes:
// `\xNN` below 0x80, `\uNNNN` from 0x80 up. Those characters are written as
// escapes inside a string so the source stays ASCII and the RegExp constructor
// accepts them (a regex literal may not contain the separators).
const CONTROL_CHARS = new RegExp(
  "[\\x00-\\x08\\x0b-\\x1f\\x7f-\\x9f\\u061c\\u200e\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]",
  "g",
);

// One-line context (table cells, single-line messages): TAB, LF and CR go the
// same way, so the value cannot widen a column or start a new line either.
const ONE_LINE_CONTROL_CHARS = new RegExp(
  "[\\x00-\\x1f\\x7f-\\x9f\\u061c\\u200e\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]",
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
 * indentation still renders; CR is escaped (it would rewind the line). No CLI
 * code calls it: never use it for text that quotes untrusted content (an
 * error message, a file name, a peer's data), because a kept LF lets that
 * content start a line of its own. `sanitizeForTerminalLine` is the one for
 * anything printed in a message.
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
