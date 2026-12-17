import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkFiles, checkText } from "../src/engine.js";
import { defaultConfig, mergeConfig } from "../src/config.js";
import { allPacks } from "../src/packs/registry.js";
import {
  createSentenceWindows,
  sentenceWindowBoundaryWorkCount,
  sentenceWindowContextWorkCount,
} from "../src/packs/review-slop.js";

const baseOpts = () => ({
  packs: allPacks,
  config: defaultConfig(),
  packFilter: ["review-slop"],
});

describe("review-slop", () => {
  describe("finding-id (Markdown)", () => {
    it("fires on a bare finding-id token", () => {
      const v = checkText("See F1 for the fix.", "docs/NOTES.md", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeDefined();
    });

    it("fires on a lettered finding-id token", () => {
      const v = checkText(
        "Addressed in F2a of the review.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeDefined();
    });

    it("fires twice on a slash-joined finding-id crossover line", () => {
      const v = checkText(
        "F2/F5 crossover: both fixed together.",
        "docs/NOTES.md",
        baseOpts(),
      );
      const hits = v.filter((x) => x.ruleId === "review-slop/finding-id");
      expect(hits).toHaveLength(2);
      expect(hits.map((h) => h.matched).sort()).toEqual(["F2", "F5"]);
    });

    it("fires inside a 'finding'-prefixed id", () => {
      const v = checkText(
        "Fixed per finding F5 above.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeDefined();
    });

    it("negative: an 8-hex tracker id does not fire", () => {
      const v = checkText(
        "See tracker task e904f25a for context.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeUndefined();
    });

    it("negative: version numbers do not fire", () => {
      const v = checkText(
        "Upgraded to v1.2.3 (was 1.0).",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeUndefined();
    });

    it("negative: a two-digit F-number does not fire", () => {
      const v = checkText(
        "Pressed F16 to open the debug menu; F22 and F12 do nothing here.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeUndefined();
    });

    it("negative: an F-number immediately followed by a hyphenated year does not fire", () => {
      const v = checkText(
        "Filed under F1-2026 in the archive.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeUndefined();
    });

    it("negative: a finding-id-shaped key name inside a fenced code block does not fire", () => {
      const text = ["```json", '{ "F1": "value" }', "```"].join("\n");
      const v = checkText(text, "docs/NOTES.md", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeUndefined();
    });

    it("negative: a finding-id-shaped key name inside a tilde-fenced code block does not fire", () => {
      const text = ["~~~json", '{ "F1": "value" }', "~~~"].join("\n");
      const v = checkText(text, "docs/NOTES.md", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeUndefined();
    });
  });

  describe("finding-id: severity-letter form", () => {
    it("fires on a severity-letter id gated by a 'review' context word", () => {
      const v = checkText(
        "Still open: (M1) needs another pass before review.",
        "docs/NOTES.md",
        baseOpts(),
      );
      const hit = v.find((x) => x.ruleId === "review-slop/finding-id");
      expect(hit).toBeDefined();
      expect(hit?.matched).toBe("M1");
    });

    it("fires on a severity-letter id gated by a 'finding' context word", () => {
      const v = checkText(
        "See finding L2 for detail.",
        "docs/NOTES.md",
        baseOpts(),
      );
      const hit = v.find((x) => x.ruleId === "review-slop/finding-id");
      expect(hit).toBeDefined();
      expect(hit?.matched).toBe("L2");
    });

    it("fires on a severity-letter id gated by a 'fixed' context word", () => {
      const v = checkText(
        "C4 was fixed in this pass.",
        "docs/NOTES.md",
        baseOpts(),
      );
      const hit = v.find((x) => x.ruleId === "review-slop/finding-id");
      expect(hit).toBeDefined();
      expect(hit?.matched).toBe("C4");
    });

    it("fires on a severity-letter id gated by a 'round' context word", () => {
      const v = checkText(
        "Addressed H3 in this round.",
        "docs/NOTES.md",
        baseOpts(),
      );
      const hit = v.find((x) => x.ruleId === "review-slop/finding-id");
      expect(hit).toBeDefined();
      expect(hit?.matched).toBe("H3");
    });

    it.each([
      ["reviewed", "C4 was reviewed and closed."],
      ["reviews", "The reviews closed C4."],
      ["reviewing", "Reviewing C4 uncovered the regression."],
    ])("fires on a severity-letter id gated by '%s'", (_inflection, text) => {
      const v = checkText(text, "docs/NOTES.md", baseOpts());
      const hit = v.find((x) => x.ruleId === "review-slop/finding-id");
      expect(hit).toBeDefined();
      expect(hit?.matched).toBe("C4");
    });

    it("negative: 'the M1 chip' without a gating context word does not fire", () => {
      const v = checkText(
        "Runs fine on the M1 chip.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeUndefined();
    });

    it("negative: 'an L2 cache' without a gating context word does not fire", () => {
      const v = checkText(
        "Tuned for an L2 cache line size.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeUndefined();
    });

    it("negative: '<H1>' in JSX-shaped prose without a gating context word does not fire", () => {
      const v = checkText(
        "Rendered as <H1>Title</H1> in the component.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeUndefined();
    });

    it("negative: a bare 'H1' heading mention without a gating context word does not fire", () => {
      const v = checkText(
        "# H1\n\nThe largest heading level in HTML.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeUndefined();
    });

    it("negative: a severity-letter id immediately followed by a hyphenated year does not fire", () => {
      const v = checkText(
        "Filed under M1-2026 during review.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeUndefined();
    });

    it("does not double up: the F form stays ungated regardless of context", () => {
      const v = checkText(
        "Runs fine on the F1 track.",
        "docs/NOTES.md",
        baseOpts(),
      );
      const hit = v.find((x) => x.ruleId === "review-slop/finding-id");
      expect(hit).toBeDefined();
      expect(hit?.matched).toBe("F1");
    });

    it("fires on a severity-letter id gated inside a TS line comment", () => {
      const text = [
        "function build() {",
        "  // Closed M1 after the second review pass.",
        "  return true;",
        "}",
      ].join("\n");
      const v = checkText(text, "src/build.ts", baseOpts());
      const hit = v.find((x) => x.ruleId === "review-slop/finding-id");
      expect(hit).toBeDefined();
      expect(hit?.matched).toBe("M1");
    });

    it("fires on a severity-letter id gated inside an it() title", () => {
      const text =
        'it("L2 finding: keeps the cache warm", () => { expect(1).toBe(1); });';
      const v = checkText(text, "src/cache.test.ts", baseOpts());
      const hit = v.find((x) => x.ruleId === "review-slop/finding-id");
      expect(hit).toBeDefined();
      expect(hit?.matched).toBe("L2");
    });

    it("the context word is matched case-insensitively", () => {
      const v = checkText(
        "Filed M1 during Review.",
        "docs/NOTES.md",
        baseOpts(),
      );
      const hit = v.find((x) => x.ruleId === "review-slop/finding-id");
      expect(hit).toBeDefined();
      expect(hit?.matched).toBe("M1");
    });

    it("documented limitation: a bug-fix sentence naming a chip/cache-shaped id still fires (see review.allow)", () => {
      // The gate only checks whether a review-process word shares the
      // sentence, not whether the sentence is actually about a review
      // finding -- so an ordinary bug-fix sentence that happens to name
      // an Apple chip generation is a known, accepted false positive
      // rather than a bug. `review.allow` (or `review.allowPaths`) is
      // the intended escape hatch for a line like this one, not a
      // smarter gate.
      const v = checkText(
        "This fix makes the M1 build reproducible.",
        "docs/NOTES.md",
        baseOpts(),
      );
      const hit = v.find((x) => x.ruleId === "review-slop/finding-id");
      expect(hit).toBeDefined();
      expect(hit?.matched).toBe("M1");
    });

    it("negative: a two-digit severity-letter token does not fire (pins the word boundary and single-digit shape)", () => {
      const v = checkText(
        "Filed M12 during review.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeUndefined();
    });

    it("fires on a lettered severity-letter token (pins the optional lowercase letter)", () => {
      const v = checkText(
        "Filed M2a during review.",
        "docs/NOTES.md",
        baseOpts(),
      );
      const hit = v.find((x) => x.ruleId === "review-slop/finding-id");
      expect(hit).toBeDefined();
      expect(hit?.matched).toBe("M2a");
    });

    it("negative: a review-process word in a previous, period-terminated sentence does not count for the severity form", () => {
      const v = checkText(
        "Some review findings landed earlier. Runs fine on the M1 chip.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeUndefined();
    });

    it("negative: a severity-letter id plus a review word inside a fenced code block does not fire", () => {
      const text = ["```json", '{ "M1": "review" }', "```"].join("\n");
      const v = checkText(text, "docs/NOTES.md", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeUndefined();
    });

    it("negative: a severity-letter id plus a review word inside inline code does not fire", () => {
      const v = checkText(
        "See `M1 review` for detail.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeUndefined();
    });
  });

  describe("round-reference (Markdown)", () => {
    it("fires on a round-plus-digit reference", () => {
      const v = checkText(
        "Fixed in round 2 of the review.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeDefined();
    });

    it("fires on a bare round-letter token", () => {
      // A bare `R3` needs a review-process context word in the same
      // sentence (an isolated `R3` reads as a Cloudflare bucket, a
      // model name suffix, etc. -- see the "negative: a bare round-letter
      // token with no review context" test below).
      const v = checkText(
        "Landed the fix at R3 after review.",
        "docs/NOTES.md",
        baseOpts(),
      );
      const hit = v.find((x) => x.ruleId === "review-slop/round-reference");
      expect(hit).toBeDefined();
      expect(hit?.matched).toBe("R3");
    });

    it.each([
      ["reviewed", "R3 was reviewed."],
      ["reviews", "The team reviews R3."],
      ["reviewing", "Reviewing R3 found the regression."],
    ])(
      "fires on a bare round-letter token gated by '%s'",
      (_inflection, text) => {
        const v = checkText(text, "docs/NOTES.md", baseOpts());
        const hit = v.find((x) => x.ruleId === "review-slop/round-reference");
        expect(hit).toBeDefined();
        expect(hit?.matched).toBe("R3");
      },
    );

    it.each([
      ["reviewed", "round 2 is being reviewed."],
      ["reviews", "The team reviews round 2."],
      ["reviewing", "Reviewing round 2 found the regression."],
    ])(
      "fires on a round-plus-digit reference gated by '%s'",
      (_inflection, text) => {
        const v = checkText(text, "docs/NOTES.md", baseOpts());
        const hit = v.find((x) => x.ruleId === "review-slop/round-reference");
        expect(hit).toBeDefined();
        expect(hit?.matched).toBe("round 2");
      },
    );

    it("negative: a review inflection without a round or finding token stays clean", () => {
      const v = checkText(
        "The reviews page is current.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(v).toHaveLength(0);
    });

    it("negative: a bare round-letter token with no review context does not fire", () => {
      const v = checkText(
        "Cloudflare R2 storage backs the CDN.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeUndefined();
    });

    it("negative: a hyphen-adjacent bare token with no review context does not fire", () => {
      const v = checkText(
        "Benchmarked against DeepSeek-R1 on the same prompts.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeUndefined();
    });

    it("fires on a review-cycle-plus-digit phrase", () => {
      const v = checkText(
        "This is the review round 1 fixes commit.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeDefined();
    });

    it("negative: a digitless 'review round' phrase does not fire", () => {
      // The kit's own shipped vocabulary uses this exact digitless phrase
      // (e.g. `assets/agents/reviewer.md`'s "review round" prose) to name
      // its own review-round mechanism generically; only a *specific
      // numbered* round is run-local evidence, so the pack never fires on
      // this phrase at all, at any severity, regardless of context words.
      const v = checkText(
        "Deferred to the next review round.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeUndefined();
    });

    it("negative: a hyphenated round-N cross-reference does not fire (round-word requires whitespace)", () => {
      const v = checkText(
        "See the round-2 review discussion below.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeUndefined();
    });

    it("negative: 'round 2' with no review-process context in the sentence does not fire", () => {
      const v = checkText(
        "## Round 2\n\nThe DNS retry runs round 2 of the backoff schedule.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeUndefined();
    });

    it("fires when the context word is one soft-wrapped line above the match, in the same paragraph (dogfood regression)", () => {
      // A hand-wrapped Markdown paragraph (no blank line) puts the
      // context word ("findings") on the line above the match; a single
      // `\n` inside a paragraph must not truncate the sentence window,
      // or this regresses to the bug this pack's own dogfood run over
      // `docs/okf/log.md` found: a context word one wrapped line away
      // was wrongly invisible.
      const text =
        "The changed-files-only scan now reports 7 and 16 block findings\n(down from round 1's 21 and 29), while still reporting more.";
      const v = checkText(text, "docs/NOTES.md", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeDefined();
    });

    it("negative: a context word in a different (blank-line-separated) paragraph does not count", () => {
      const text =
        "Some review findings landed earlier.\n\nSeparately, round 2 of the DNS retry ran fine.";
      const v = checkText(text, "docs/NOTES.md", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeUndefined();
    });

    it("negative: round-trip does not fire", () => {
      const v = checkText(
        "Measures the round-trip latency.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeUndefined();
    });

    it("negative: Math.round( does not fire", () => {
      const v = checkText(
        "Calls Math.round(value) to normalize.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeUndefined();
    });

    it("negative: 'rounds' as a bare plural noun does not fire", () => {
      const v = checkText(
        "We ran two rounds of interviews.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeUndefined();
    });

    it("negative: a round-letter-shaped resistor label inside a fenced code block does not fire", () => {
      const text = ["```", "R1 --- 220 ohm --- GND", "```"].join("\n");
      const v = checkText(text, "docs/NOTES.md", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeUndefined();
    });
  });

  // The context window is ONE sentence: bounded by `.`, `!`, `?`, a blank
  // line, a heading line, or the start of a list item. Each bound is pinned
  // separately here, because each one is the difference between a precise
  // rule and one that borrows a context word from unrelated neighbouring
  // prose.
  describe("round-reference: what bounds the context sentence", () => {
    it("negative: a context word in a PREVIOUS sentence of the same paragraph does not count", () => {
      // One physical line, two sentences: only the `.` separates the
      // context words ("reviewer", "fix") from the bare token.
      const text =
        "The reviewer asked for a fix. The R2 bucket holds the artifacts.";
      const v = checkText(text, "docs/NOTES.md", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeUndefined();
    });

    it("negative: a heading's own words do not leak into the period-less bullets under it", () => {
      const text = [
        "## Review rounds",
        "- moved storage into the R2 bucket",
        "- benchmarked DeepSeek-R1 on the same prompts",
      ].join("\n");
      const v = checkText(text, "docs/NOTES.md", baseOpts());
      expect(
        v.filter((x) => x.ruleId === "review-slop/round-reference"),
      ).toHaveLength(0);
    });

    it("negative: one bullet's words do not leak into the next bullet", () => {
      const text = [
        "- the reviewer signed this one off",
        "- storage moved to R2",
      ].join("\n");
      const v = checkText(text, "docs/NOTES.md", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeUndefined();
    });

    it("negative: a heading line above does not lend its words to the prose line below it", () => {
      const text = ["## Review notes", "round 2 changed the wording"].join(
        "\n",
      );
      const v = checkText(text, "docs/NOTES.md", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeUndefined();
    });

    it("negative: a blank line between the context word and the token ends the window", () => {
      const text = [
        "The reviewer asked for changes",
        "",
        "round 2 changed the wording",
      ].join("\n");
      const v = checkText(text, "docs/NOTES.md", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeUndefined();
    });

    it("negative: a heading line below does not lend its words to the prose line above it", () => {
      const text = [
        "We should keep round 2 wording here",
        "## Review notes",
      ].join("\n");
      const v = checkText(text, "docs/NOTES.md", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeUndefined();
    });

    it("fires on a bare token inside a list item whose own text carries the context word", () => {
      const text = ["## Storage", "- the review moved artifacts into R2"].join(
        "\n",
      );
      const v = checkText(text, "docs/NOTES.md", baseOpts());
      const hit = v.find((x) => x.ruleId === "review-slop/round-reference");
      expect(hit).toBeDefined();
      expect(hit?.matched).toBe("R2");
    });

    it("fires when the context word is on a wrapped list item's first line and the match on its continuation line", () => {
      // A list item's own soft-wrapped continuation line is part of the same
      // sentence (its leading indent is not a new list-item start), so the
      // context word one line up still counts.
      const text = [
        "- the reviewer asked for a storage change, so we",
        "  moved the artifacts into R2",
      ].join("\n");
      const v = checkText(text, "docs/NOTES.md", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeDefined();
    });

    it("fires on a bare token whose sentence carries `rounds` as its context word", () => {
      const text = "Over several rounds we settled on R3 for the storage tier.";
      const v = checkText(text, "docs/NOTES.md", baseOpts());
      const hit = v.find((x) => x.ruleId === "review-slop/round-reference");
      expect(hit).toBeDefined();
      expect(hit?.matched).toBe("R3");
    });
  });

  describe("handoff-phrase (Markdown)", () => {
    it("fires (warn) on a workspace-handoff phrase", () => {
      const v = checkText(
        "Read per the acme-corp handoffs before starting.",
        "docs/NOTES.md",
        baseOpts(),
      );
      const hit = v.find((x) => x.ruleId === "review-slop/handoff-phrase");
      expect(hit).toBeDefined();
      expect(hit?.severity).toBe("warn");
    });

    it("negative: an unrelated sentence does not fire", () => {
      const v = checkText(
        "Read the install guide before starting.",
        "docs/NOTES.md",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/handoff-phrase"),
      ).toBeUndefined();
    });
  });

  describe("severities", () => {
    it("finding-id and round-reference default to block, handoff-phrase to warn", () => {
      const text = "F1 landed in review round 2, per the acme-corp handoffs.";
      const v = checkText(text, "docs/NOTES.md", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id")?.severity,
      ).toBe("block");
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference")?.severity,
      ).toBe("block");
      expect(
        v.find((x) => x.ruleId === "review-slop/handoff-phrase")?.severity,
      ).toBe("warn");
    });
  });

  describe("TS/JS source comments", () => {
    it("fires on a finding id inside a line comment", () => {
      const text = [
        "function fix() {",
        "  // Mutation-check intent (F1, review R1)",
        "  return true;",
        "}",
      ].join("\n");
      const v = checkText(text, "src/fix.ts", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeDefined();
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeDefined();
    });

    it("fires on a round reference inside a block comment", () => {
      const text = [
        "/**",
        " * review round 2 finding F5",
        " */",
        "function fix() {}",
      ].join("\n");
      const v = checkText(text, "src/fix.ts", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeDefined();
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeDefined();
    });

    it("negative: an 8-hex tracker id in a comment does not fire", () => {
      const text = ["// tracked as e904f25a", "function fix() {}"].join("\n");
      const v = checkText(text, "src/fix.ts", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeUndefined();
    });

    it("a non-TS/JS code file (e.g. .py) is not scanned", () => {
      const text = "# F1 round 2 per the acme-corp handoffs";
      const v = checkText(text, "src/fix.py", baseOpts());
      expect(v).toHaveLength(0);
    });
  });

  describe("test titles", () => {
    it("fires on a finding id in an it() title", () => {
      const text =
        'it("F1: mutation-check intent", () => { expect(1).toBe(1); });';
      const v = checkText(text, "src/fix.test.ts", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeDefined();
    });

    it("fires twice on a describe.skip crossover title", () => {
      const text =
        'describe.skip("F2/F5 crossover:", () => { it("x", () => {}); });';
      const v = checkText(text, "src/fix.test.ts", baseOpts());
      const hits = v.filter((x) => x.ruleId === "review-slop/finding-id");
      expect(hits).toHaveLength(2);
    });

    it("fires on a finding id in a curried it.each(table)(title, fn) title", () => {
      const text =
        'it.each(table)("F1: kills the mutant", ({ x }) => { expect(x).toBe(1); });';
      const v = checkText(text, "src/fix.test.ts", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeDefined();
    });

    it("fires on a finding id in a curried it.each`table`(title, fn) tagged-template title", () => {
      const text = [
        "it.each`",
        "  a    | b",
        "  ${1} | ${2}",
        '`("F1: kills the mutant", ({ a }) => { expect(a).toBe(1); });',
      ].join("\n");
      const v = checkText(text, "src/fix.test.ts", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeDefined();
    });

    it("fires on a round reference in an it.only.each(table)(title) title", () => {
      const text =
        'it.only.each(table)("review round 2 regression", () => {});';
      const v = checkText(text, "src/fix.test.ts", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeDefined();
    });

    it("fires on a finding id in an it.skip.each`table`(title) title", () => {
      const text = [
        "it.skip.each`",
        "  a",
        "  ${1}",
        '`("F3: skipped", () => {});',
      ].join("\n");
      const v = checkText(text, "src/fix.test.ts", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeDefined();
    });

    it("fires on a finding id in an it.concurrent(title) title", () => {
      const text = 'it.concurrent("F4: runs alongside", async () => {});';
      const v = checkText(text, "src/fix.test.ts", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeDefined();
    });

    it("fires on a finding id in a curried test.for(cases)(title) title", () => {
      const text =
        'test.for(cases)("F5: each case", ([a]) => { expect(a).toBe(1); });';
      const v = checkText(text, "src/fix.test.ts", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeDefined();
    });

    it("negative: a curried .each on a callee that is not a test entry point does not fire", () => {
      const text = 'helpers.each(table)("F1: not a test title", () => {});';
      const v = checkText(text, "src/fix.test.ts", baseOpts());
      expect(v).toHaveLength(0);
    });

    it("fires on a round reference in a test() title", () => {
      const text = 'test("review round 1 fixes the bug", () => {});';
      const v = checkText(text, "src/fix.test.ts", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeDefined();
    });

    it("negative: an ordinary title with no review tokens does not fire", () => {
      const text = 'it("computes the total", () => { expect(1).toBe(1); });';
      const v = checkText(text, "src/fix.test.ts", baseOpts());
      expect(v).toHaveLength(0);
    });

    it("negative: a finding-id token in a non-test string literal (not a title) does not fire", () => {
      const text = 'const key = "F1";';
      const v = checkText(text, "src/fix.ts", baseOpts());
      expect(v).toHaveLength(0);
    });
  });

  describe("commit-message file", () => {
    it("fires on --stdin-path COMMIT_MSG carrying finding ids and round references", () => {
      const text = [
        "fix: address review feedback",
        "",
        "Fixes F1 and F2a from review round 2.",
      ].join("\n");
      const v = checkText(text, "COMMIT_MSG", baseOpts());
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeDefined();
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeDefined();
    });

    it("fires on a real .git/COMMIT_EDITMSG path", () => {
      const v = checkText(
        "fix: apply F1 from round 2",
        ".git/COMMIT_EDITMSG",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeDefined();
    });

    it("fires on a .commitmsg path", () => {
      const v = checkText(
        "fix: apply F1 from round 2",
        "tmp/msg.commitmsg",
        baseOpts(),
      );
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeDefined();
    });

    it("negative: an ordinary commit message with no review tokens does not fire", () => {
      const v = checkText(
        "fix: correct the off-by-one in the paginator",
        "COMMIT_MSG",
        baseOpts(),
      );
      expect(v).toHaveLength(0);
    });
  });

  describe("review.allow suppresses a match", () => {
    it("an allow pattern excuses the matched span, and only the matched span", () => {
      const withAllow = mergeConfig({ review: { allow: ["F1"] } });
      const text = "F1 and F2 both need review.";
      const vAllowed = checkText(text, "docs/NOTES.md", {
        packs: allPacks,
        config: withAllow,
        packFilter: ["review-slop"],
      });
      expect(vAllowed.find((x) => x.matched === "F1")).toBeUndefined();
      expect(vAllowed.find((x) => x.matched === "F2")).toBeDefined();

      const withoutAllow = defaultConfig();
      const vBlocked = checkText(text, "docs/NOTES.md", {
        packs: allPacks,
        config: withoutAllow,
        packFilter: ["review-slop"],
      });
      expect(vBlocked.find((x) => x.matched === "F1")).toBeDefined();
    });

    // A match is excused by one span that holds all of it; spans that only
    // cover it between them do not excuse it.
    it.each([
      ["one span holds the match", ["F1"], 0],
      [
        "a wide span and a narrow one that starts later",
        ["see F1 ok", "e F"],
        0,
      ],
      ["two spans cover it between them", ["see F", "1 ok"], 1],
      ["a span after the match", ["ok"], 1],
      ["a span ends inside the match", ["see F"], 1],
    ])("allow spans around F1: %s", (_name, allow, expected) => {
      const v = checkText("see F1 ok", "docs/NOTES.md", {
        packs: allPacks,
        config: mergeConfig({ review: { allow } }),
        packFilter: ["review-slop"],
      });
      expect(
        v.filter((x) => x.ruleId === "review-slop/finding-id"),
      ).toHaveLength(expected);
    });

    // Each match was compared with every span, so many of both cost their
    // product. The CPU bound is far above the linear cost.
    it("checks 40000 matches against 40000 spans in linear time", () => {
      const text = `${"zz ".repeat(40000)}${"F1 ".repeat(40000)}`;
      const started = process.cpuUsage();
      const v = checkText(text, "docs/NOTES.md", {
        packs: allPacks,
        config: mergeConfig({ review: { allow: ["zz"] } }),
        packFilter: ["review-slop"],
      });
      const usage = process.cpuUsage(started);
      expect(
        v.filter((x) => x.ruleId === "review-slop/finding-id"),
      ).toHaveLength(40000);
      expect((usage.user + usage.system) / 1000).toBeLessThan(2000);
    }, 60000);

    it("an allow pattern can excuse a match that spans a line break", () => {
      // `\bround\s+\d+\b` matches across a line break (`\s+` includes
      // `\n`); the allow-span computation used to run per line, so it
      // could never cover a match like this one. Scanned over the whole
      // text instead, the allow pattern can excuse it too.
      const text = "Fixed per review round\n2 needs no further action.";
      const withAllow = mergeConfig({ review: { allow: ["round\\n2"] } });
      const vAllowed = checkText(text, "docs/NOTES.md", {
        packs: allPacks,
        config: withAllow,
        packFilter: ["review-slop"],
      });
      expect(
        vAllowed.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeUndefined();

      const withoutAllow = defaultConfig();
      const vBlocked = checkText(text, "docs/NOTES.md", {
        packs: allPacks,
        config: withoutAllow,
        packFilter: ["review-slop"],
      });
      expect(
        vBlocked.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeDefined();
    });

    it("an allow pattern excuses a whole source comment (comment surface)", () => {
      // On the two code surfaces the allow check is per comment / per title,
      // not per span: a pattern matching anywhere in the comment excuses
      // every match inside it, which is why the pattern here deliberately
      // does not overlap the token it excuses.
      const text = ["// Mutation-check intent (F1)", "function fix() {}"].join(
        "\n",
      );
      const withAllow = mergeConfig({
        review: { allow: ["Mutation-check intent"] },
      });
      const vAllowed = checkText(text, "src/fix.ts", {
        packs: allPacks,
        config: withAllow,
        packFilter: ["review-slop"],
      });
      expect(vAllowed).toHaveLength(0);

      const vBlocked = checkText(text, "src/fix.ts", baseOpts());
      expect(vBlocked.find((x) => x.matched === "F1")).toBeDefined();
    });

    it("an allow pattern excuses a whole test title (test-title surface)", () => {
      const text = 'it("F1: keeps the earlier fix", () => {});';
      const withAllow = mergeConfig({
        review: { allow: ["keeps the earlier fix"] },
      });
      const vAllowed = checkText(text, "src/fix.test.ts", {
        packs: allPacks,
        config: withAllow,
        packFilter: ["review-slop"],
      });
      expect(vAllowed).toHaveLength(0);

      const vBlocked = checkText(text, "src/fix.test.ts", baseOpts());
      expect(vBlocked.find((x) => x.matched === "F1")).toBeDefined();
    });

    // The verdict of one text must not stand in for another text of the same
    // file: both orders are covered, so neither "first verdict wins" nor
    // "last verdict wins" passes.
    const allowOnlyMarked = () =>
      mergeConfig({ review: { allow: ["excused here"] } });

    it("two comments of one file: only the excused one is skipped", () => {
      for (const [first, second] of [
        ["// excused here (F1)", "// not excused (F2)"],
        ["// not excused (F2)", "// excused here (F1)"],
      ]) {
        const text = [first, "const a = 1;", second, "const b = 2;"].join("\n");
        const v = checkText(text, "src/fix.ts", {
          packs: allPacks,
          config: allowOnlyMarked(),
          packFilter: ["review-slop"],
        });
        expect(v.map((x) => x.matched)).toEqual(["F2"]);
      }
    });

    it("two test titles of one file: only the excused one is skipped", () => {
      for (const [first, second] of [
        ['it("F1 excused here", () => {});', 'it("F2 not excused", () => {});'],
        ['it("F2 not excused", () => {});', 'it("F1 excused here", () => {});'],
      ]) {
        const v = checkText([first, second].join("\n"), "src/fix.test.ts", {
          packs: allPacks,
          config: allowOnlyMarked(),
          packFilter: ["review-slop"],
        });
        expect(v.map((x) => x.matched)).toEqual(["F2"]);
      }
    });
  });

  describe("review.allowPaths (CHANGELOG default)", () => {
    it("a CHANGELOG.md path is clean by default even with review tokens", () => {
      const text = "- Fixed F1 in round 2 (review round 1 fixes).";
      const v = checkText(text, "packages/foo/CHANGELOG.md", baseOpts());
      expect(v).toHaveLength(0);
    });

    it("emptying review.allowPaths makes the same CHANGELOG.md text flag", () => {
      const emptied = mergeConfig({ review: { allowPaths: [] } });
      const text = "- Fixed F1 in round 2.";
      const v = checkText(text, "packages/foo/CHANGELOG.md", {
        packs: allPacks,
        config: emptied,
        packFilter: ["review-slop"],
      });
      expect(
        v.find((x) => x.ruleId === "review-slop/finding-id"),
      ).toBeDefined();
      expect(
        v.find((x) => x.ruleId === "review-slop/round-reference"),
      ).toBeDefined();
    });

    it("a non-default allowPaths glob is honored", () => {
      const custom = mergeConfig({
        review: { allowPaths: ["**/NOTES.md"] },
      });
      const v = checkText("F1 in round 2", "docs/NOTES.md", {
        packs: allPacks,
        config: custom,
        packFilter: ["review-slop"],
      });
      expect(v).toHaveLength(0);
    });

    it("a leading './' in a configured allowPaths glob still matches", () => {
      const custom = mergeConfig({
        review: { allowPaths: ["./docs/NOTES.md"] },
      });
      const v = checkText("F1 in round 2", "docs/NOTES.md", {
        packs: allPacks,
        config: custom,
        packFilter: ["review-slop"],
      });
      expect(v).toHaveLength(0);
    });

    it("a hand-built ResolvedConfig omitting `review` entirely still applies the CHANGELOG default", () => {
      const withoutReview = {
        packs: { ...defaultConfig().packs },
        ruleOverrides: {},
        ignorePaths: [],
        treatAsProse: [],
        treatAsCode: [],
      };
      const v = checkText(
        "- Fixed F1 in round 2 (review round 1 fixes).",
        "packages/foo/CHANGELOG.md",
        { packs: allPacks, config: withoutReview, packFilter: ["review-slop"] },
      );
      expect(v).toHaveLength(0);
    });
  });

  describe("off by default", () => {
    it("review-slop does not run without --pack review-slop", () => {
      const v = checkText(
        "F1 landed in round 2, per the acme-corp handoffs.",
        "docs/NOTES.md",
        { packs: allPacks, config: defaultConfig() },
      );
      expect(v.filter((x) => x.pack === "review-slop")).toHaveLength(0);
    });

    it("packs.review-slop: true in config also enables it without --pack", () => {
      const enabled = mergeConfig({ packs: { "review-slop": true } });
      const v = checkText("F1 landed in round 2.", "docs/NOTES.md", {
        packs: allPacks,
        config: enabled,
      });
      expect(v.filter((x) => x.pack === "review-slop").length).toBeGreaterThan(
        0,
      );
    });
  });
});

// ─────────────────────── sentence window: equality and cost ───────────────────
//
// The pack used to find a match's sentence by walking outward from both edges
// of the match until a boundary turned up. On a text with no boundary in it
// (`R1 R1 R1 ...`, a 200 KB log of bare round tokens) each walk ran the whole
// text, so the cost of a scan was quadratic in the file. The window is now
// read off a per-scan index of the boundary positions. What follows pins the
// two shapes against each other span by span, and pins the cost by counting
// work instead of timing it.

// A verbatim copy of the window this pack used before the boundary index: the
// two outward walks and the newline classification they called. `work`, when
// given, counts the character positions the walks inspected, which is what the
// cost test below uses to show that this shape really was quadratic.
const REF_HEADING_LINE = /^ {0,3}#{1,6}(?:\s|$)/;
const REF_LIST_ITEM_LINE = /^ {0,3}(?:[-*+][ \t]|\d{1,9}[.)][ \t])/;

function refLineStart(text: string, i: number): number {
  return text.lastIndexOf("\n", i) + 1;
}

function refLineEnd(text: string, i: number): number {
  const nl = text.indexOf("\n", i);
  return nl === -1 ? text.length : nl;
}

function refIsWindowBoundaryNewline(text: string, i: number): boolean {
  if (text[i] !== "\n") return false;
  if (text[i - 1] === "\n" || text[i + 1] === "\n") return true;
  if (
    i > 0 &&
    REF_HEADING_LINE.test(text.slice(refLineStart(text, i - 1), i))
  ) {
    return true;
  }
  const nextLine = text.slice(i + 1, refLineEnd(text, i + 1));
  return REF_HEADING_LINE.test(nextLine) || REF_LIST_ITEM_LINE.test(nextLine);
}

function referenceWindowBounds(
  text: string,
  start: number,
  end: number,
  work?: { chars: number },
): [number, number] {
  let begin = start;
  while (begin > 0) {
    if (work) work.chars++;
    const ch = text[begin - 1];
    if (ch === "." || ch === "!" || ch === "?") break;
    if (refIsWindowBoundaryNewline(text, begin - 1)) break;
    begin--;
  }
  let stop = end;
  while (stop < text.length) {
    if (work) work.chars++;
    const ch = text[stop];
    if (ch === "." || ch === "!" || ch === "?") break;
    if (refIsWindowBoundaryNewline(text, stop)) break;
    stop++;
  }
  return [begin, stop];
}

function referenceWindow(
  text: string,
  start: number,
  end: number,
  work?: { chars: number },
): string {
  const [begin, stop] = referenceWindowBounds(text, start, end, work);
  return text.slice(begin, stop);
}

/** The pack's own patterns, spelled here so the generated texts are compared at the spans the rules actually produce. */
const REFERENCE_PATTERNS = [
  /\bR\d{1,2}\b/g,
  /\bround\s+\d+\b/gi,
  /\bF\d[a-z]?\b(?!-\d)/g,
  /\b[HMLC]\d[a-z]?\b(?!-\d)/g,
  /\bper\s+the\s+[a-z][\w-]*\s+handoffs?\b/gi,
];

/**
 * Every span worth comparing on one text: the two empty spans at the text's
 * ends, the whole text, every position at widths 1, 2 and 5 (so a span can sit
 * exactly on a boundary, contain one, or sit at either end of the text), plus
 * the spans the rules' own patterns produce.
 */
function spansToCompare(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [
    [0, 0],
    [text.length, text.length],
    [0, text.length],
  ];
  for (let i = 0; i <= text.length; i++) {
    for (const width of [1, 2, 5]) {
      spans.push([i, Math.min(i + width, text.length)]);
    }
  }
  for (const re of REFERENCE_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      spans.push([m.index, m.index + m[0].length]);
      if (m.index === re.lastIndex) re.lastIndex++;
    }
  }
  return spans;
}

function expectWindowsEqual(text: string): void {
  const windows = createSentenceWindows(text);
  for (const [start, end] of spansToCompare(text)) {
    const [begin, stop] = windows.bounds(start, end);
    expect(
      text.slice(begin, stop),
      `span ${start}..${end} of ${JSON.stringify(text)}`,
    ).toBe(referenceWindow(text, start, end));
  }
}

describe("review-slop sentence window", () => {
  const HANDWRITTEN_TEXTS = [
    "", // the empty text
    ".", // a single boundary, nothing else
    "\n\n\n", // only blank lines
    "R1", // the whole text is the match
    "Keep R1", // match at the end, no trailing boundary
    "R1 is at the start", // match at the start
    "Reviewed R1.", // "." closes the window
    "Reviewed R1!", // "!" closes the window
    "Reviewed R1?", // "?" closes the window
    "First. Reviewed R1. Second.", // "." on both sides
    "R1.5", // a boundary exactly at the match's end
    "soft R1 wrap\nstill one sentence R2 here", // a soft wrap is not a boundary
    "one R1\n\ntwo R2", // a blank line is a boundary
    "## Review rounds\nR1 under the heading", // the heading line itself
    "R1 before a heading\n## Next heading", // a heading line after the match
    "- bullet R1\n- next bullet R2", // a list item after the match
    "* bullet R1\n+ other bullet R2", // the other two bullet markers
    "1. ordered R1\n2) parenthesized R2", // both ordered-list markers
    "   - indented R1", // three spaces is still a list item
    "    four spaces R1 is not a list item", // four spaces is not
    "CRLF R1 line\r\n\r\nCRLF blank line R2\r\n", // CRLF, blank line included
    "CRLF R1\r\nsoft wrap R2\r\nend", // CRLF soft wraps
    "round 2 across\na wrapped line R3", // a match containing a newline
    "review round 2\n\n- bullet R3", // every boundary kind in one text
    "per the acme handoffs R1 review",
    "M1 sits with the review word",
  ];

  it("agrees with the outward walks on hand-written texts", () => {
    for (const text of HANDWRITTEN_TEXTS) expectWindowsEqual(text);
  });

  // A tiny seeded PRNG (mulberry32): the corpus has to be the same on every
  // run, so a failing span can be reproduced.
  function seededRandom(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const WINDOW_TOKENS = [
    "R1 ",
    "round 2 ",
    "review",
    ".",
    "!",
    "?",
    "\n",
    "# ",
    "- ",
    "x",
    "\r\n",
  ];

  function generatedTexts(count: number): string[] {
    const texts: string[] = [];
    for (let seed = 1; seed <= count; seed++) {
      const rnd = seededRandom(seed);
      const tokens = 4 + Math.floor(rnd() * 24);
      let text = "";
      for (let k = 0; k < tokens; k++) {
        text += WINDOW_TOKENS[Math.floor(rnd() * WINDOW_TOKENS.length)];
      }
      texts.push(text);
    }
    return texts;
  }

  it("agrees with the outward walks on a seeded generated corpus", () => {
    const texts = generatedTexts(6000);
    expect(texts.length).toBeGreaterThanOrEqual(5000);
    let compared = 0;
    for (const text of texts) {
      const windows = createSentenceWindows(text);
      for (const [start, end] of spansToCompare(text)) {
        const [begin, stop] = windows.bounds(start, end);
        expect(
          text.slice(begin, stop),
          `span ${start}..${end} of seed corpus text ${JSON.stringify(text)}`,
        ).toBe(referenceWindow(text, start, end));
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(500_000);
  }, 120_000);

  it("keeps the round-reference output the outward walks produced on a seeded corpus", () => {
    // The rules' own patterns and context word sets, applied to the reference
    // window, against the rules' own output on the same texts.
    const patterns: Array<[RegExp, RegExp]> = [
      [
        /\bround\s+\d+\b/gi,
        /\b(review(?:e[dr]|s|ing)?|fix(?:e[ds]|ing)?|finding[s]?)\b/i,
      ],
      [
        /\bR\d{1,2}\b/g,
        /\b(review(?:e[dr]|s|ing)?|round[s]?|fix(?:e[ds]|ing)?|finding[s]?)\b/i,
      ],
    ];
    for (const text of generatedTexts(400)) {
      const expected: string[] = [];
      for (const [re, contextRe] of patterns) {
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text)) !== null) {
          if (
            contextRe.test(
              referenceWindow(text, m.index, m.index + m[0].length),
            )
          )
            expected.push(m[0]);
          if (m.index === re.lastIndex) re.lastIndex++;
        }
      }
      const actual = checkText(text, "docs/NOTES.md", baseOpts())
        .filter((v) => v.ruleId === "review-slop/round-reference")
        .map((v) => v.matched);
      expect(actual.sort(), JSON.stringify(text)).toEqual(expected.sort());
    }
  });

  // One scan of one text, with the work the window code did on the way.
  function scanCost(text: string) {
    const boundaryBefore = sentenceWindowBoundaryWorkCount();
    const contextBefore = sentenceWindowContextWorkCount();
    const violations = checkText(text, "docs/NOTES.md", baseOpts());
    return {
      violations,
      boundary: sentenceWindowBoundaryWorkCount() - boundaryBefore,
      context: sentenceWindowContextWorkCount() - contextBefore,
    };
  }

  it("stays within a small multiple of the text length on a boundary-less 200 KB text", () => {
    for (const kb of [25, 200]) {
      const n = kb * 1024;
      const text = "R1 ".repeat(Math.ceil(n / 3)).slice(0, n);
      expect(text.length).toBe(n);
      const { violations, boundary, context } = scanCost(text);
      // No review-context word in it, so every match is filtered out: the
      // whole cost of the scan is the window code.
      expect(violations).toEqual([]);
      // One pass collecting the boundary positions (none) plus one context
      // regex run over the single distinct window: about 2n.
      expect(boundary + context).toBeLessThanOrEqual(4 * n);
      expect(boundary + context).toBeGreaterThanOrEqual(n);
    }
  }, 120_000);

  it("would have exceeded n^2 / 10 on 20 KB with the outward walks", () => {
    // The same input, measured on the implementation this replaced, so the
    // bound above is known to discriminate rather than to be simply loose.
    const n = 20 * 1024;
    const text = "R1 ".repeat(Math.ceil(n / 3)).slice(0, n);
    const work = { chars: 0 };
    const re = /\bR\d{1,2}\b/g;
    let matches = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      matches++;
      referenceWindowBounds(text, m.index, m.index + m[0].length, work);
    }
    expect(matches).toBeGreaterThan(1000);
    expect(work.chars).toBeGreaterThan((n * n) / 10);
  });

  it("pays for the boundary index once per scan of a text, not once per match", () => {
    const text =
      "Reviewed R1. Reviewed R2. Reviewed R3. Reviewed R4. Reviewed R5. Reviewed R6. Reviewed R7. Reviewed R8.";
    const n = text.length;
    const { violations, boundary, context } = scanCost(text);
    expect(violations).toHaveLength(8);
    // 8 matches: a boundary index per match would cost about 8n, and one
    // index per scan costs n plus the steps of its binary searches.
    expect(boundary).toBeGreaterThanOrEqual(n);
    expect(boundary).toBeLessThanOrEqual(n + 100);
    // Each of the 8 sentences is a distinct window, so the context regex sees
    // each of them exactly once: the text minus the boundary characters.
    expect(context).toBeGreaterThanOrEqual(n - 20);
    expect(context).toBeLessThanOrEqual(n);
  });

  it("keeps no window state between scans of the same text", () => {
    const text = "Reviewed R1. Reviewed R2. Reviewed R3.";
    const first = scanCost(text);
    const second = scanCost(text);
    // A cache kept across scans would make the second one cheaper.
    expect(second.boundary).toBe(first.boundary);
    expect(second.context).toBe(first.context);
  });

  it("keys a cached context verdict by the whole window, not by where it starts", () => {
    // Two `round`-pattern matches, both with no boundary before them, but the
    // second one's own span swallows the blank line that closes the first
    // one's window: same `begin`, different `stop`, different verdict. Keyed by
    // `begin` alone, the second match would inherit the first's negative
    // verdict and go unreported.
    const text = "round 1 round\n\n2 review";
    const windows = createSentenceWindows(text);
    const hasContext = (sentence: string) => /\breview\b/i.test(sentence);
    expect(windows.verdict(0, 7, hasContext)).toBe(false);
    expect(windows.verdict(8, 16, hasContext)).toBe(true);
    const v = checkText(text, "docs/NOTES.md", baseOpts());
    expect(v.map((x) => [x.ruleId, x.matched])).toEqual([
      ["review-slop/round-reference", "round\n\n2"],
    ]);
  });
});

// A text with several hundred thousand matches ends the run with a RangeError
// when the matches are spread into the arguments of `push`: the findings of
// one file must not cost the findings of the others.
describe("review-slop: a text with 250000 matches", () => {
  const many = (unit: string) => unit.repeat(250000);
  const findingIds = (v: Array<{ ruleId: string }>) =>
    v.filter((x) => x.ruleId === "review-slop/finding-id");

  it.each([
    ["Markdown text", "docs/NOTES.md", () => many("F1 ")],
    [
      "a line comment in a TypeScript file",
      "src/a.ts",
      () => `// ${many("F1 ")}\n`,
    ],
    [
      "a test title in a TypeScript file",
      "src/a.test.ts",
      () => `it("${many("F1 ")}", () => {});\n`,
    ],
  ])(
    "checkText finds them all in %s",
    (_name, path, build) => {
      expect(findingIds(checkText(build(), path, baseOpts()))).toHaveLength(
        250000,
      );
    },
    60000,
  );

  it("checkFiles reports them and still scans the other files", () => {
    const dir = mkdtempSync(join(tmpdir(), "slop-many-matches-"));
    try {
      const big = join(dir, "NOTES.md");
      const small = join(dir, "OTHER.md");
      writeFileSync(big, many("F1 "));
      writeFileSync(small, "See F2 for the fix.\n");
      const summary = checkFiles([big, small], {
        packs: allPacks,
        config: defaultConfig(),
        packFilter: ["review-slop"],
      });
      expect(summary.filesScanned).toBe(2);
      expect(findingIds(summary.violations)).toHaveLength(250001);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});
