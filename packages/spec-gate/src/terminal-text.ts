/**
 * How text from a repository reaches a terminal or a log: one character class
 * and the forms it is written in.
 */

/** Control, format, line and paragraph separator characters: none is printed as is. */
const UNSAFE_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

const visible = (c: string): string =>
  `\\u{${c.codePointAt(0)!.toString(16).toUpperCase()}}`;

/**
 * The text with every control character (C0, DEL, C1), format character
 * (bidi controls, zero-width characters, the byte order mark, tags) and
 * line or paragraph separator written as `\u{XX}`. A backslash is left as
 * it is: use `--json` for the exact text.
 */
export function escapeTerminal(text: string): string {
  return text.replace(UNSAFE_RE, visible);
}

/**
 * As `escapeTerminal`, but a newline and a tab stay as they are: for a whole
 * message, whose lines and indentation are part of it.
 */
export function escapeMessage(text: string): string {
  return text.replace(UNSAFE_RE, (c) =>
    c === "\n" || c === "\t" ? c : visible(c),
  );
}

/**
 * Compact JSON text with every character of the class written as a `\uXXXX`
 * escape (JSON itself escapes C0 only). The text must be compact JSON, so
 * that such a character can only stand inside a string; the round trip
 * through `JSON.parse` is then unchanged.
 */
export function escapeJson(json: string): string {
  return json.replace(UNSAFE_RE, (c) =>
    Array.from(
      { length: c.length },
      (_, k) => `\\u${c.charCodeAt(k).toString(16).padStart(4, "0")}`,
    ).join(""),
  );
}

/** The text with every character of the class, newline and tab too, as `?`. */
export function maskUnsafe(text: string): string {
  return text.replace(UNSAFE_RE, "?");
}
