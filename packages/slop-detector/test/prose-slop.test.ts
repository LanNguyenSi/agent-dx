import { describe, it, expect } from "vitest";
import { checkText } from "../src/engine.js";
import { defaultConfig, mergeConfig } from "../src/config.js";
import { allPacks } from "../src/packs/registry.js";

const baseOpts = () => ({ packs: allPacks, config: defaultConfig() });

describe("prose-slop", () => {
  it("flags em-dash in prose", () => {
    const v = checkText("This is fine — or not.", "x.md", baseOpts());
    expect(v.find((x) => x.ruleId === "prose-slop/em-dash")).toBeDefined();
  });

  it("does not flag em-dash inside fenced code", () => {
    const text = "Prose normal.\n\n```\ncode — ok\n```\n";
    const v = checkText(text, "x.md", baseOpts());
    expect(v.find((x) => x.ruleId === "prose-slop/em-dash")).toBeUndefined();
  });

  it("does not flag em-dash inside a tilde-fenced block", () => {
    const text = "Prose normal.\n\n~~~\ncode \u2014 ok\n~~~\n";
    const v = checkText(text, "x.md", baseOpts());
    expect(v.find((x) => x.ruleId === "prose-slop/em-dash")).toBeUndefined();
  });

  // A fence only opens a code block at the start of a line. Both fence
  // regexes used to be unanchored, so a mid-sentence run of three tildes or
  // backticks opened a "fence" that ran to the next such run anywhere later
  // in the file and blanked every word between them -- real findings in
  // ordinary prose, silently gone. This util is shared by prose-slop,
  // agent-tics and review-slop, so the loss was pack-wide.
  it("still flags an em-dash between two stray mid-sentence tilde runs", () => {
    const text =
      "A stray ~~~ marker, an em dash \u2014 here, and a second ~~~ run later.\n";
    const v = checkText(text, "x.md", baseOpts());
    expect(v.find((x) => x.ruleId === "prose-slop/em-dash")).toBeDefined();
  });

  it("a stray mid-sentence backtick run does not swallow the prose before a real fence", () => {
    const text = [
      "Write ``` to open a fence \u2014 like this.",
      "",
      "```",
      "code \u2014 ok",
      "```",
      "",
    ].join("\n");
    const v = checkText(text, "x.md", baseOpts());
    const hits = v.filter((x) => x.ruleId === "prose-slop/em-dash");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.line).toBe(1);
  });

  it("does not flag em-dash inside inline code", () => {
    const v = checkText("Use `foo — bar` notation.", "x.md", baseOpts());
    expect(v.find((x) => x.ruleId === "prose-slop/em-dash")).toBeUndefined();
  });

  it("does not flag em-dash in code files", () => {
    const v = checkText("// some — comment", "x.ts", baseOpts());
    expect(v.find((x) => x.ruleId === "prose-slop/em-dash")).toBeUndefined();
  });

  it("flags `It is important to note`", () => {
    const v = checkText("It is important to note that X.", "x.md", baseOpts());
    expect(
      v.find((x) => x.ruleId === "prose-slop/hedging-opener"),
    ).toBeDefined();
  });

  it("flags `Furthermore` opener", () => {
    const v = checkText(
      "First sentence.\n\nFurthermore, X happened.",
      "x.md",
      baseOpts(),
    );
    expect(
      v.find((x) => x.ruleId === "prose-slop/hedging-opener"),
    ).toBeDefined();
  });

  it("flags marketing adjective `seamless`", () => {
    const v = checkText("A seamless experience.", "x.md", baseOpts());
    expect(
      v.find((x) => x.ruleId === "prose-slop/marketing-adjectives"),
    ).toBeDefined();
  });

  it("flags marketing adjective `cutting-edge`", () => {
    const v = checkText("Built on cutting-edge tech.", "x.md", baseOpts());
    expect(
      v.find((x) => x.ruleId === "prose-slop/marketing-adjectives"),
    ).toBeDefined();
  });

  it("flags `delve into`", () => {
    const v = checkText("Let's delve into the details.", "x.md", baseOpts());
    expect(
      v.find((x) => x.ruleId === "prose-slop/delve-tapestry"),
    ).toBeDefined();
  });

  it("flags `leverage the power of`", () => {
    const v = checkText(
      "We leverage the power of caching.",
      "x.md",
      baseOpts(),
    );
    expect(
      v.find((x) => x.ruleId === "prose-slop/delve-tapestry"),
    ).toBeDefined();
  });

  it("does not flag `delve` as a substring of unrelated word", () => {
    const v = checkText("This was a non-issue.", "x.md", baseOpts());
    expect(
      v.find((x) => x.ruleId === "prose-slop/delve-tapestry"),
    ).toBeUndefined();
  });

  it("redundant-note is off by default", () => {
    const v = checkText("Note: this is fine", "x.md", baseOpts());
    expect(
      v.find((x) => x.ruleId === "prose-slop/redundant-note"),
    ).toBeUndefined();
  });

  it("does not flag any prose rule on code files", () => {
    const v = checkText(
      "It is important to note that seamless cutting-edge code.",
      "x.ts",
      baseOpts(),
    );
    expect(v.filter((x) => x.pack === "prose-slop")).toHaveLength(0);
  });

  it("does not flag prose rules on yaml config files", () => {
    const text =
      "# comment with em-dash — and seamless adjective\nkey: value\n";
    const v = checkText(text, "ci.yml", baseOpts());
    expect(v.filter((x) => x.pack === "prose-slop")).toHaveLength(0);
  });

  it("does not flag prose rules on json files", () => {
    const v = checkText(
      '{"note": "It is important to note something seamless"}',
      "tsconfig.json",
      baseOpts(),
    );
    expect(v.filter((x) => x.pack === "prose-slop")).toHaveLength(0);
  });
});

describe("prose-slop/hedging-opener", () => {
  const hits = (text: string) =>
    checkText(text, "x.md", baseOpts()).filter(
      (x) => x.ruleId === "prose-slop/hedging-opener",
    );

  // One row per place the opener may stand: the start of the text, after a
  // sentence end and its spaces, after a line break and its indent.
  it.each([
    ["start of the text", "Furthermore, a.", 1],
    ["after a sentence end", "A. Furthermore, b.", 1],
    ["after a sentence end and two spaces", "A!  Moreover, b.", 1],
    ["after a question mark and a line break", "A?\nNotably, b.", 1],
    ["after a question mark and a space", "A? Notably, b.", 1],
    ["at the start of a line", "A\nFurthermore, b.", 1],
    ["after a line break and an indent", "A\n   Furthermore, b.", 1],
    ["after a blank line and a tab indent", "A\n\n\tMoreover, b.", 1],
    ["in the middle of a sentence", "A and Furthermore, b.", 0],
    ["after a comma", "A, furthermore b", 0],
    ["without a space after the sentence end", "A.Furthermore, b.", 0],
    ["as part of a longer word", "A. Furthermoreover b.", 0],
  ])("%s", (_name, text, expected) => {
    expect(hits(text)).toHaveLength(expected);
  });

  // A start at every line break took the run of line breaks behind it, so a
  // text of blank lines cost the square of its length (about 7 s for 100000
  // with the former pattern). The CPU bound is far above the linear cost.
  it("checks 100000 blank lines in linear time", () => {
    const text = `${"\n".repeat(100000)}x`;
    const started = process.cpuUsage();
    const v = hits(text);
    const usage = process.cpuUsage(started);
    expect(v).toHaveLength(0);
    expect((usage.user + usage.system) / 1000).toBeLessThan(2000);
  }, 60000);
});

// Both rules are off by default and are enabled here the way a config does.
function enabledHits(ruleId: string, text: string) {
  const config = mergeConfig({ rules: { [ruleId]: { enabled: true } } });
  return checkText(text, "x.md", {
    packs: allPacks,
    config,
    packFilter: ["prose-slop"],
  })
    .filter((x) => x.ruleId === ruleId)
    .map((x) => [x.line, x.column, x.endLine, x.endColumn, x.matched]);
}

describe("prose-slop/redundant-note", () => {
  const id = "prose-slop/redundant-note";

  // A match begins at the line start or at the line break in front of the
  // keyword, whichever comes first among the whitespace before it, and ends
  // at the end of the line the note is on.
  it.each([
    ["at the start of the text", "Note: hello", [[1, 1, 1, 12, "Note: hello"]]],
    [
      "after a blank line, the match begins at the first line break",
      "para\n\nNote: x",
      [[1, 5, 3, 8, "\n\nNote: x"]],
    ],
    [
      "Please note that, indented",
      "para\n   Please note that it matters\nnext",
      [[1, 5, 2, 31, "\n   Please note that it matters"]],
    ],
    [
      "indented at the start of the text",
      "  Note: indented",
      [[1, 1, 1, 17, "  Note: indented"]],
    ],
    ["any letter case", "NOTE: caps", [[1, 1, 1, 11, "NOTE: caps"]]],
    [
      "a carriage return before the line break",
      "a\r\nNote: b",
      [[1, 3, 2, 8, "\nNote: b"]],
    ],
    [
      "two notes on consecutive lines",
      "Note: a\nNote: b",
      [
        [1, 1, 1, 8, "Note: a"],
        [1, 8, 2, 8, "\nNote: b"],
      ],
    ],
    [
      "Please note and Important after a colon",
      "Please note: x\nImportant: y",
      [
        [1, 1, 1, 15, "Please note: x"],
        [1, 15, 2, 13, "\nImportant: y"],
      ],
    ],
    [
      "blank lines after the keyword belong to the match",
      "Note:   \n\n  \nnext",
      [[1, 1, 4, 5, "Note:   \n\n  \nnext"]],
    ],
    ["after a carriage return", "x\rNote: y", [[1, 3, 1, 10, "Note: y"]]],
    ["after a line separator", "x\u2028Note: y", [[1, 3, 1, 10, "Note: y"]]],
    [
      "after a paragraph separator",
      "x\u2029Note: y",
      [[1, 3, 1, 10, "Note: y"]],
    ],
    [
      "a carriage return does not end the note",
      "Note: a\rNote: b",
      [[1, 1, 1, 16, "Note: a\rNote: b"]],
    ],
    [
      "trailing spaces stay in the note, the blank line starts the next",
      "Note: x  \n\nNote: y",
      [
        [1, 1, 1, 10, "Note: x  "],
        [1, 10, 3, 8, "\n\nNote: y"],
      ],
    ],
    [
      "a line start inside the trailing whitespace of the note before",
      "Note: x\r \nNote: y",
      [
        [1, 1, 1, 10, "Note: x\r "],
        [1, 10, 2, 8, "\nNote: y"],
      ],
    ],
    ["mid-line", "x Note: y", []],
    ["a keyword with nothing after it", "Important:", []],
    ["a keyword with only a line break after it", "Note:\n", []],
  ])("reads a note: %s", (_name, text, expected) => {
    expect(enabledHits(id, text)).toEqual(expected);
  });

  // Every line break took the run of blank lines behind it before the keyword
  // was missing, so a text of blank lines cost the square of its length (about
  // 12 s for 100000 with the former pattern). The CPU bound is far above the
  // linear cost.
  it.each([
    ["blank lines", `${"\n".repeat(100000)}x`],
    ["indented blank lines", `${"  \n".repeat(40000)}x`],
  ])(
    "checks 100000 characters of %s in linear time",
    (_name, text) => {
      const started = process.cpuUsage();
      const v = enabledHits(id, text);
      const usage = process.cpuUsage(started);
      expect(v).toEqual([]);
      expect((usage.user + usage.system) / 1000).toBeLessThan(2000);
    },
    60000,
  );
});

describe("prose-slop/tldr-at-end", () => {
  const id = "prose-slop/tldr-at-end";

  // The block must run to the end of the text, and the report sits on the last
  // occurrence of the keyword's spelling, not on the one that opened the block.
  it.each([
    ["TL;DR on its own line", "intro\n\nTL;DR\nshort", [[3, 1, 3, 6, "TL;DR"]]],
    ["a colon", "Summary:\nx", [[1, 1, 1, 8, "Summary"]]],
    ["a heading", "## Summary\nx", [[1, 4, 1, 11, "Summary"]]],
    ["four hashes", "#### Summary\nx", [[1, 6, 1, 13, "Summary"]]],
    [
      "trailing whitespace and line breaks only",
      "Summary \n\n",
      [[1, 1, 1, 8, "Summary"]],
    ],
    ["lower case", "summary:\n\nx", [[1, 1, 1, 8, "summary"]]],
    ["a space before the colon", "TLDR : \n y", [[1, 1, 1, 5, "TLDR"]]],
    [
      "after hashes and a line break, with a colon behind a space",
      "x\n ## \n Summary :\n\n  y",
      [[3, 2, 3, 9, "Summary"]],
    ],
    [
      "the last Summary is the one reported",
      "Summary\nfoo\nSummary\nbar",
      [[3, 1, 3, 8, "Summary"]],
    ],
    [
      "blank lines after the keyword",
      "Summary\n\n\nx",
      [[1, 1, 1, 8, "Summary"]],
    ],
    ["five hashes", "##### Summary\nx", []],
    ["hashes after text on the line", "intro ## Summary\nx", []],
    ["a word between the keyword and the line break", "Summary x\ny", []],
    ["a word after a colon behind the keyword", "Summary : x\ny", []],
    ["a colon and a line break last of the text", "Summary:\n", []],
    ["mid-line", "intro Summary\nx", []],
    ["nothing after the keyword", "Summary", []],
    ["only a line break after the keyword", "Summary\n", []],
    ["a line break last of the text", "a\n\n\nTLDR\n", []],
  ])("reads a block: %s", (_name, text, expected) => {
    expect(enabledHits(id, text)).toEqual(expected);
  });

  // `\s*:?\s*\n` retried the whitespace behind the keyword at every split, and
  // every line break retried the run of blank lines behind it (about 5 s for
  // 100000 with the former pattern). The CPU bound is far above the linear cost.
  it.each([
    ["blank lines", `${"\n".repeat(100000)}x`],
    ["spaces behind the keyword", `Summary${" ".repeat(100000)}x`],
    [
      "spaces on both sides of a colon",
      `Summary${" ".repeat(50000)}:${" ".repeat(50000)}x`,
    ],
  ])(
    "checks 100000 characters of %s in linear time",
    (_name, text) => {
      const started = process.cpuUsage();
      const v = enabledHits(id, text);
      const usage = process.cpuUsage(started);
      expect(v).toEqual([]);
      expect((usage.user + usage.system) / 1000).toBeLessThan(2000);
    },
    60000,
  );
});
