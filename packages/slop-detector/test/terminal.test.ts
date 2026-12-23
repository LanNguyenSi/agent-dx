import { describe, it, expect } from "vitest";
import { sanitizeForLine, sanitizeForTerminal } from "../src/util/terminal.js";

describe("util/terminal sanitizeForTerminal", () => {
  it("escapes an OSC 52 clipboard sequence", () => {
    expect(sanitizeForTerminal("\x1b]52;c;aGk=\x07")).toBe(
      "\\x1b]52;c;aGk=\\x07",
    );
  });

  it("escapes a CSI clear-screen sequence", () => {
    expect(sanitizeForTerminal("a\x1b[2Jb")).toBe("a\\x1b[2Jb");
  });

  it("escapes a lone ESC", () => {
    expect(sanitizeForTerminal("\x1b")).toBe("\\x1b");
  });

  it("escapes C0 controls including BEL, BS, CR, VT and FF", () => {
    expect(sanitizeForTerminal("\x00\x07\x08\r\x0b\x0c\x1f")).toBe(
      "\\x00\\x07\\x08\\x0d\\x0b\\x0c\\x1f",
    );
  });

  it("escapes DEL", () => {
    expect(sanitizeForTerminal("a\x7fb")).toBe("a\\x7fb");
  });

  it("escapes every C1 control, including the single-byte CSI", () => {
    expect(sanitizeForTerminal("\x9b2J")).toBe("\\u009b2J");
    expect(sanitizeForTerminal("\x80\x9f")).toBe("\\u0080\\u009f");
  });

  it("escapes the Unicode line and paragraph separators", () => {
    const ls = String.fromCharCode(0x2028);
    const ps = String.fromCharCode(0x2029);
    expect(sanitizeForTerminal(`a${ls}b${ps}c`)).toBe("a\\u2028b\\u2029c");
  });

  it("keeps newline and tab", () => {
    expect(sanitizeForTerminal("a\nb\tc")).toBe("a\nb\tc");
  });

  it("returns ordinary text, punctuation and non-ASCII unchanged", () => {
    const text =
      'plain `code` <invoke name="x"> äöü 日本語 🤖 \u00a0 \u00a0## Title [x](y) # #[a] ##x[';
    expect(sanitizeForTerminal(text)).toBe(text);
  });
});

// The current form of a workflow command: the runner trims white space off
// the start of a log line and reads a command when what is left begins with
// `::`. No line of a sanitized string may do that, while a `::` elsewhere
// stays as it is. A line-start position that the runner can reach cannot be
// driven through the CLI at reasonable cost (the white space it trims is
// Unicode-wide, and a field that carries several lines is only one argv
// token away at best), so the class is covered here as one table and the
// report itself in cli-render.test.ts and mcp-check.test.ts.
describe("util/terminal sanitizeForTerminal and the :: command form", () => {
  const IDEOGRAPHIC_SPACE = String.fromCharCode(0x3000);
  const NBSP = String.fromCharCode(0x00a0);
  const OGHAM_SPACE = String.fromCharCode(0x1680);
  const EN_QUAD = String.fromCharCode(0x2002);
  const FOUR_PER_EM_SPACE = String.fromCharCode(0x2005);
  const NARROW_NBSP = String.fromCharCode(0x202f);
  const MEDIUM_MATHEMATICAL_SPACE = String.fromCharCode(0x205f);
  const LINE_SEPARATOR = String.fromCharCode(0x2028);

  it.each([
    ["at the start of the string", "::error::two.md", ":\\x3a:error::two.md"],
    // Quadratic scanning of the empty lines would run into the test timeout.
    [
      "after a long run of empty lines",
      `${"\n".repeat(200_000)}x\n::y`,
      `${"\n".repeat(200_000)}x\n:\\x3a:y`,
    ],
    ["after a space", " ::error::two.md", " :\\x3a:error::two.md"],
    ["after several spaces", "   ::error::two.md", "   :\\x3a:error::two.md"],
    ["after a tab", "\t::error::two.md", "\t:\\x3a:error::two.md"],
    ["after a no-break space", `${NBSP}::x`, `${NBSP}:\\x3a:x`],
    [
      "after an Ogham space mark",
      `${OGHAM_SPACE}::x`,
      `${OGHAM_SPACE}:\\x3a:x`,
    ],
    ["after an en quad", `${EN_QUAD}::x`, `${EN_QUAD}:\\x3a:x`],
    [
      "after a four-per-em space",
      `${FOUR_PER_EM_SPACE}::x`,
      `${FOUR_PER_EM_SPACE}:\\x3a:x`,
    ],
    [
      "after a narrow no-break space",
      `${NARROW_NBSP}::x`,
      `${NARROW_NBSP}:\\x3a:x`,
    ],
    [
      "after a medium mathematical space",
      `${MEDIUM_MATHEMATICAL_SPACE}::x`,
      `${MEDIUM_MATHEMATICAL_SPACE}:\\x3a:x`,
    ],
    [
      "after an ideographic space",
      `${IDEOGRAPHIC_SPACE}::error::three.md`,
      `${IDEOGRAPHIC_SPACE}:\\x3a:error::three.md`,
    ],
    [
      "after mixed white space",
      ` \t${NBSP}${IDEOGRAPHIC_SPACE}::x`,
      ` \t${NBSP}${IDEOGRAPHIC_SPACE}:\\x3a:x`,
    ],
    [
      "on the second line of a multi-line field",
      "unknown command 'x\n::error::argv'",
      "unknown command 'x\n:\\x3a:error::argv'",
    ],
    [
      "on the last line after a white-space-only line",
      "a\n  \n::b",
      "a\n  \n:\\x3a:b",
    ],
    ["on every line that starts with it", "::a\n  ::b", ":\\x3a:a\n  :\\x3a:b"],
    ["with nothing but the two colons", "::", ":\\x3a:"],
    ["of a longer run of colons", "::::", ":\\x3a:::"],
    ["next to the older form on the same line", "::##[x]", ":\\x3a:#\\x23[x]"],
    ["after a lone colon", ":x", ":x"],
    ["inside a line", "dir::error::two.md", "dir::error::two.md"],
    ["after text on the same line", "  r  ::m  ", "  r  ::m  "],
    [
      "after a carriage return, which is escaped instead",
      "x\r::y",
      "x\\x0d::y",
    ],
    [
      "after an escaped line separator, which is no line start for the runner",
      `a${LINE_SEPARATOR}::b`,
      "a\\u2028::b",
    ],
  ])("breaks up a :: %s", (_name, input, shown) => {
    expect(sanitizeForTerminal(input)).toBe(shown);
  });

  it("leaves a :: that only the sanitizer puts at a line start", () => {
    // `sanitizeForLine` flattens the newlines after the rule has run, so a
    // second colon is what keeps the flattened text from reading as `::`.
    expect(sanitizeForLine("a\n::b")).toBe("a\\n:\\x3a:b");
  });
});
