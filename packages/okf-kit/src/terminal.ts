/**
 * Escaping for text that okf-kit prints to a terminal. A bundle (or a repository
 * tree around it) chooses file names, front matter values, link targets and
 * citation text, and a raw escape sequence, carriage return or newline in one
 * of them could redraw or forge a line of the report. Every value interpolated
 * into a text report or a stderr line goes through `visible`. JSON output is
 * unchanged: it escapes only C0, so a consumer that prints JSON fields to a
 * terminal escapes them itself.
 *
 * What is escaped: C0 (including TAB, LF and CR, because every printed value
 * occupies one line), DEL and C1 as `\xNN` (the notation `init` refusals have
 * always used); U+2028/U+2029 and the bidi controls (U+061C, U+200E, U+200F,
 * U+202A-U+202E, U+2066-U+2069, which can reorder the rest of a line on a
 * terminal that honours them) as `\uNNNN`.
 * The characters are spelled as escapes inside a string so the source stays
 * ASCII and the RegExp constructor accepts the line separators.
 */
export const CONTROL_CHARACTERS = new RegExp(
  "[\\x00-\\x1f\\x7f-\\x9f\\u061c\\u200e\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]",
  "g",
);

export function visible(text: string): string {
  return text.replace(CONTROL_CHARACTERS, (character) => {
    const code = character.charCodeAt(0);
    return code < 0x100
      ? `\\x${code.toString(16).padStart(2, "0")}`
      : `\\u${code.toString(16).padStart(4, "0")}`;
  });
}
