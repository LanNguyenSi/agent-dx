// Text helpers for the CI guard scripts: repository-controlled text (a
// directory name, a file name, a package name, a version) must not be able
// to start a new output line, and so must not be able to start a GitHub
// workflow command (`::error::...`) at the start of a line.

// Control characters other than tab: C0, DEL, C1, and the Unicode line and
// paragraph separators. CR and LF are included.
const CONTROL_CHARS = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029]/g;

function visibleChar(ch) {
  if (ch === "\n") return "\\n";
  if (ch === "\r") return "\\r";
  const code = ch.charCodeAt(0);
  return code < 0x80
    ? `\\x${code.toString(16).padStart(2, "0")}`
    : `\\u${code.toString(16).padStart(4, "0")}`;
}

/**
 * For a plain output line: every control character, CR and LF included,
 * becomes a visible escape.
 */
export function visible(text) {
  return String(text).replace(CONTROL_CHARS, visibleChar);
}

/**
 * For the data part of a `::error::` workflow command: `%`, CR and LF are
 * encoded the way GitHub defines it (`%25`, `%0D`, `%0A`); every other
 * control character becomes a visible escape.
 */
export function escapeAnnotationData(text) {
  return String(text)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029]/g, visibleChar)
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}
