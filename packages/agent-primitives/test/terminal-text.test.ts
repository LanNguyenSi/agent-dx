// A separate file: the helper's input space (every control class, both line
// variants, the cut boundary) is too wide to drive through a CLI run per row;
// the views and commands that use it are tested through the CLI in
// views.test.ts, probe-summary.test.ts and cli.test.ts.
import { describe, expect, it } from "vitest";
import {
  capLine,
  cutEscaped,
  escapeJsonText,
  escapeLine,
  escapeLines,
  flattenLine,
} from "../src/terminal-text.js";

describe("escapeLine and escapeLines", () => {
  // [input, one-line form, multi-line form]
  const ROWS: Array<
    [name: string, input: string, line: string, lines: string]
  > = [
    ["ESC", "a\u001b[31mb", "a\\x1b[31mb", "a\\x1b[31mb"],
    ["OSC and BEL", "\u001b]0;t\u0007", "\\x1b]0;t\\x07", "\\x1b]0;t\\x07"],
    ["NUL", "a\u0000b", "a\\x00b", "a\\x00b"],
    ["DEL", "a\u007fb", "a\\x7fb", "a\\x7fb"],
    ["C1 CSI", "a\u009bb", "a\\u009bb", "a\\u009bb"],
    ["C1 NEL", "a\u0085b", "a\\u0085b", "a\\u0085b"],
    ["CR", "a\rb", "a\\x0db", "a\\x0db"],
    ["TAB", "a\tb", "a\\x09b", "a\tb"],
    ["LF", "a\nb", "a\\x0ab", "a\nb"],
    ["line separator", "a b", "a\\u2028b", "a\\u2028b"],
    ["paragraph separator", "a b", "a\\u2029b", "a\\u2029b"],
    ["arabic letter mark", "a؜b", "a\\u061cb", "a\\u061cb"],
    ["LRM and RLM", "‎‏", "\\u200e\\u200f", "\\u200e\\u200f"],
    [
      "bidi embeddings and override",
      "‪‫‬‭‮",
      "\\u202a\\u202b\\u202c\\u202d\\u202e",
      "\\u202a\\u202b\\u202c\\u202d\\u202e",
    ],
    [
      "bidi isolates",
      "⁦⁧⁨⁩",
      "\\u2066\\u2067\\u2068\\u2069",
      "\\u2066\\u2067\\u2068\\u2069",
    ],
    [
      "plain ASCII",
      "src/a b.ts: x = 1;",
      "src/a b.ts: x = 1;",
      "src/a b.ts: x = 1;",
    ],
    [
      "non-ASCII text",
      "café über 日本 \u{1f600} …  ",
      "café über 日本 \u{1f600} …  ",
      "café über 日本 \u{1f600} …  ",
    ],
    ["a literal backslash is left alone", "a\\b", "a\\b", "a\\b"],
  ];

  it.each(ROWS)("%s", (_name, input, line, lines) => {
    expect(escapeLine(input)).toBe(line);
    expect(escapeLines(input)).toBe(lines);
  });

  it("escaping is idempotent: an escaped value escapes to itself", () => {
    const once = escapeLine("a\u001b]0;t\u0007\u009b‮\n");
    expect(escapeLine(once)).toBe(once);
    expect(escapeLines(once)).toBe(once);
  });
});

describe("escapeJsonText", () => {
  // Every escape is `\uNNNN`, so a JSON document stays valid JSON.
  it.each([
    ["DEL", { v: "a\u007fb" }, '"a\\u007fb"'],
    ["C1 CSI", { v: "a\u009bb" }, '"a\\u009bb"'],
    ["bidi override", { v: "a\u202eb" }, '"a\\u202eb"'],
    ["line separator", { v: "a\u2028b" }, '"a\\u2028b"'],
    ["plain text is untouched", { v: "caf\u00e9 x" }, '"caf\u00e9 x"'],
  ])("%s", (_name, value, quoted) => {
    const out = escapeJsonText(JSON.stringify(value, null, 2));
    expect(out).toContain(quoted);
    expect(JSON.parse(out)).toEqual(value);
  });
});

describe("flattenLine", () => {
  it.each([
    [
      "whitespace runs collapse and the ends are trimmed",
      "  a \n\t b  ",
      "a b",
    ],
    ["a space run inside text becomes one space", "a    b", "a b"],
    [
      "ESC survives the collapse and is escaped",
      "a \u001b[0m\n b",
      "a \\x1b[0m b",
    ],
    ["a line separator is whitespace and collapses", "a b", "a b"],
    ["a bidi control is not whitespace and is escaped", "a‮b", "a\\u202eb"],
  ])("%s", (_name, input, expected) => {
    expect(flattenLine(input)).toBe(expected);
  });
});

describe("cutEscaped and capLine", () => {
  // The escape `\x1b` occupies indexes 3-6 of `abc\x1bdef`.
  const text = "abc\\x1bdef";
  it.each([
    ["no cut when the end is past the text", 20, text],
    ["a cut before the escape", 3, "abc"],
    ["a cut after the backslash drops the whole escape", 4, "abc"],
    ["a cut after the x drops the whole escape", 5, "abc"],
    ["a cut after the first hex digit drops the whole escape", 6, "abc"],
    ["a cut right after the escape keeps it", 7, "abc\\x1b"],
    ["a cut after the escape and one more", 8, "abc\\x1bd"],
  ])("%s", (_name, end, expected) => {
    expect(cutEscaped(text, end)).toBe(expected);
  });

  it("a long \\uNNNN escape is never split either", () => {
    const value = "ab\\u202ecd";
    for (const [end, expected] of [
      [2, "ab"],
      [3, "ab"],
      [6, "ab"],
      [7, "ab"],
      [8, "ab\\u202e"],
    ] as const) {
      expect(cutEscaped(value, end)).toBe(expected);
    }
  });

  it("capLine counts the escaped text and ends in ... without splitting an escape", () => {
    const value = "x".repeat(195) + "\u001b" + "y".repeat(50);
    const out = capLine(value, 200);
    expect(out).toBe("x".repeat(195) + "...");
    expect(out.length).toBeLessThanOrEqual(200);
    expect(capLine("short", 200)).toBe("short");
    expect(capLine("x".repeat(200), 200)).toBe("x".repeat(200));
  });
});
