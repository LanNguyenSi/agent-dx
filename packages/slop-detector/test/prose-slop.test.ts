import { describe, it, expect } from "vitest";
import { checkText } from "../src/engine.js";
import { defaultConfig } from "../src/config.js";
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
