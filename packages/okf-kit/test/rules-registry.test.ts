import { describe, expect, it } from "vitest";
import { allRules } from "../src/rules/index.js";

describe("rules registry", () => {
  it("maps to exactly the sixteen expected rule ids", () => {
    const ids = allRules.map((rule) => rule.id).sort();
    expect(ids).toEqual([
      "citation-drift",
      "citations-resolve",
      "doc-too-large",
      "footnotes-resolve",
      "frontmatter-refs-resolve",
      "frontmatter-required",
      "generated-shape",
      "links-resolve",
      "no-absolute-links",
      "prose-line-references",
      "reserved-files-bare",
      "reserved-files-structure",
      "sources-fresh",
      "sources-fresh-future",
      "sources-shape",
      "target-too-large",
    ]);
  });

  it("keeps target-too-large last, because it reports what the rules before it recorded", () => {
    expect(allRules[allRules.length - 1].id).toBe("target-too-large");
  });
});
