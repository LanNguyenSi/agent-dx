// Neutralises terminal control characters in values that came from outside
// this process (a path, a branch name, a source line quoted by `drift`, the
// first failing line of a test runner, a warning that echoes a repo file)
// before the text views (`-f text`, `--summary`) print them. Without it a
// stored value can move the cursor, recolour or retitle the terminal, or
// print a line that looks like another `agent-primitives` line.
//
// C0 controls, DEL, every C1 control (0x80-0x9f, which covers U+0085), the
// Unicode line and paragraph separators and the bidi controls (U+061C,
// U+200E, U+200F, U+202A-U+202E, U+2066-U+2069, which can reorder the rest
// of the line on a terminal that honours them) become visible escapes:
// `\xNN` below 0x80, `\uNNNN` from 0x80 up. Those characters are written as
// escapes inside a string so the source stays ASCII and the RegExp
// constructor accepts them (a regex literal may not contain the separators).
//
// A copy of the helper `friction-log` and `okf-kit` ship: the packages do not
// depend on each other, so each keeps its own.

const CONTROL_CHARS = new RegExp(
  "[\\x00-\\x08\\x0b-\\x1f\\x7f-\\x9f\\u061c\\u200e\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]",
  "g",
);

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
 * Escape terminal control characters in a value that must occupy exactly one
 * terminal line: TAB, LF and CR are escaped too, so the value can neither
 * widen a column nor start a line of its own.
 */
export function escapeLine(s: string): string {
  return s.replace(ONE_LINE_CONTROL_CHARS, escapeControlChar);
}

/**
 * Escape terminal control characters in a multi-line value (the output tail
 * of `guard`, a diff). TAB and LF are kept; CR is escaped (it would rewind
 * the line). A kept LF lets the value start a line of its own, so use
 * `escapeLine` for every value that sits inside one line.
 */
export function escapeLines(s: string): string {
  return s.replace(CONTROL_CHARS, escapeControlChar);
}

/**
 * Escape the control characters left in the text of a JSON document
 * (`JSON.stringify` already escapes the C0 ones, but not DEL, C1, U+2028/9
 * and the bidi controls) as `\uNNNN`, the one escape form JSON itself
 * accepts, so the pretty-printed envelope of a command without a text
 * renderer still parses.
 */
export function escapeJsonText(s: string): string {
  return s.replace(
    CONTROL_CHARS,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * Collapses whitespace runs to one space, trims, then escapes what is left:
 * the one-line form of a free-text value (a message, a warning, a source
 * line). Whitespace is collapsed first, so ordinary text prints exactly as
 * it always did; only a control character that is not whitespace shows up
 * as an escape.
 */
export function flattenLine(s: string): string {
  return escapeLine(s.replace(/\s+/g, " ").trim());
}

/** A `\xNN` or `\uNNNN` escape as `escapeLine` writes it, at the start. */
const ESCAPE_TOKEN = /^(?:\\x[0-9a-f]{2}|\\u[0-9a-f]{4})/;

/**
 * `text.slice(0, end)` that never ends inside a visible escape: when the cut
 * would leave `\x1` of `\x1b`, the whole escape is left out instead. `text`
 * is already escaped; a literal backslash sequence in the original value
 * that looks like an escape is cut at the same boundary, which only ever
 * keeps less.
 */
export function cutEscaped(text: string, end: number): string {
  if (end >= text.length) return text;
  // An escape is at most six characters, so only a backslash in the last
  // five characters before the cut can start one that the cut splits.
  for (let at = end - 1; at >= Math.max(0, end - 5); at -= 1) {
    if (text[at] !== "\\") continue;
    const token = ESCAPE_TOKEN.exec(text.slice(at, at + 6));
    if (token !== null && at + token[0].length > end) return text.slice(0, at);
    break;
  }
  return text.slice(0, end);
}

/** `flattenLine` capped at `max` characters, ending in `...` when cut; the
 * cap measures the escaped text, since that is what is printed. */
export function capLine(value: string, max: number): string {
  const line = flattenLine(value);
  return line.length > max ? cutEscaped(line, max - 3) + "..." : line;
}
