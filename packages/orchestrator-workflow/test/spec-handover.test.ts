import { describe, expect, it } from "vitest";

import { readAsset as readRawAsset } from "../src/assets.js";

const readAsset = (path: string) => readRawAsset(path);
const unwrap = (text: string) => text.replace(/\s+/g, " ");

const SPEC_MARKER = "<!-- spec: ref = none -->";
const SPEC_MARKER_BOUND =
  "<!-- spec: ref = <spec-dir>@<commit>, digest = sha256:<hex> -->";
const INTERRUPT_FIELD =
  "interrupt_reason: none | contradicts-acceptance | unsolvable | too-many-open-questions";

/**
 * A run whose `00-goal.md` carries a bound spec marker treats the named
 * spec as fixed; a run without the marker, or with `ref = none`, behaves
 * exactly as before. These pins hold the marker line (byte-exact, position
 * below the outward block, exactly one per template), the interrupt
 * vocabulary (exactly the three values plus `none`, byte-identical in both
 * implementer contract copies), the reviewer's spec-check duty (lint,
 * digest, not-run rule), the SKILL.md route, and the definition site.
 */
describe("the spec marker in 00-goal.md", () => {
  const goalTemplate = readAsset("templates/00-goal.md");
  const lines = goalTemplate.split(/\r?\n/);

  it("carries the spec marker line byte-exactly, wrapper included", () => {
    expect(goalTemplate).toContain(SPEC_MARKER);
    const markerLines = lines.filter((line) => line === SPEC_MARKER);
    expect(markerLines).toHaveLength(1);
  });

  it("sits directly below the outward comment block, which keeps its lines", () => {
    expect(lines[6]).toBe("<!-- outward: classes = none -->");
    expect(lines[14]).toBe(SPEC_MARKER);
    const operatorRequest = lines.findIndex((line) =>
      line.startsWith("## Operator Request"),
    );
    expect(operatorRequest).toBeGreaterThan(14);
  });

  it("carries a one-line comment directly below the marker, not a second marker", () => {
    expect(lines[15].startsWith("<!--")).toBe(true);
    expect(lines[15].endsWith("-->")).toBe(true);
    expect(lines[15]).not.toContain("<!-- spec:");
    expect(lines.filter((line) => line.trimStart().startsWith("<!-- spec:")))
      .toHaveLength(1);
  });
});

/**
 * The interrupt vocabulary is exactly `none` plus the three values, at
 * every site that spells it: both implementer output contract copies and
 * the definition site in spec-handover.md. An enum value lost at any one
 * site fails here even if the copies stay identical to each other.
 */
describe("the interrupt_reason vocabulary", () => {
  const contractsMd = readAsset("skill/references/contracts.md");
  const implementerMd = readAsset("agents/implementer.md");
  const specHandover = readAsset("skill/references/spec-handover.md");

  it("is spelled byte-exactly in both contract copies and the definition site", () => {
    for (const [name, text] of [
      ["contracts.md", contractsMd],
      ["implementer.md", implementerMd],
      ["spec-handover.md", specHandover],
    ] as const) {
      expect(text, `${name} lost or renamed the interrupt_reason field`).toContain(
        INTERRUPT_FIELD,
      );
    }
  });

  it("enumerates exactly none plus the three reasons, no more and no less", () => {
    const values = INTERRUPT_FIELD.split(":")[1]
      .split("|")
      .map((value) => value.trim());
    expect(values).toEqual([
      "none",
      "contradicts-acceptance",
      "unsolvable",
      "too-many-open-questions",
    ]);
    for (const missing of values) {
      const thinned = `interrupt_reason: ${values
        .filter((value) => value !== missing)
        .join(" | ")}`;
      for (const text of [contractsMd, implementerMd, specHandover]) {
        expect(
          text
            .split(/\r?\n/)
            .some((line) => line.trim() === thinned),
          `a thinned interrupt_reason enum survives (${missing} missing)`,
        ).toBe(false);
      }
    }
  });

  it("both implementer output contracts carry the identical field (raw, not line-unwrapped)", () => {
    const extractInterruptLine = (raw: string): string => {
      const match = raw.match(/^interrupt_reason: .+$/m);
      expect(match, "interrupt_reason field not found").toBeTruthy();
      return (match as RegExpMatchArray)[0];
    };
    const contractsLine = extractInterruptLine(contractsMd);
    const implementerLine = extractInterruptLine(implementerMd);
    expect(contractsLine.length).toBeGreaterThan(20);
    expect(contractsLine).toBe(implementerLine);
    expect(implementerLine).toBe(INTERRUPT_FIELD);
  });

  it("the implementer prompt states the no-edit rule for a spec-bound run", () => {
    expect(unwrap(implementerMd)).toContain(
      "a spec that contradicts its acceptance, is unsolvable, or leaves too many open questions is not edited",
    );
  });
});

/**
 * The reviewer duty is lint, digest, and the not-run rule, in
 * tool-agnostic wording with the spec-gate command only as an example, and
 * with no new reviewer output field.
 */
describe("the reviewer's spec-check duty", () => {
  const reviewerMd = unwrap(readAsset("agents/reviewer.md"));

  it("names the final lint and the digest at the head, with the marker's digest as the standard", () => {
    expect(reviewerMd).toContain("spec-bound run");
    expect(reviewerMd).toContain("final lint");
    expect(reviewerMd).toContain("digest");
    expect(reviewerMd).toContain("other than the marker's, is a finding");
  });

  it("requires the red-first red run to fail for the stated reason beyond fail_match", () => {
    expect(reviewerMd).toContain("beyond its `fail_match`");
  });

  it("makes a spec check that could not run a high finding, never a pass", () => {
    expect(reviewerMd).toContain(
      "A spec check that could not run is a high finding",
    );
  });
});

/**
 * SKILL.md routes to the definition site; the definition site carries the
 * marker's bound form.
 */
describe("the route and the definition site", () => {
  const skillMd = readAsset("skill/SKILL.md");
  const specHandover = readAsset("skill/references/spec-handover.md");

  it("SKILL.md routes to the spec-handover reference", () => {
    expect(skillMd).toContain("references/spec-handover.md");
  });

  it("the definition site spells the bound marker form byte-exactly", () => {
    expect(specHandover).toContain(SPEC_MARKER_BOUND);
  });

  it("the definition site blocks a malformed or duplicated marker", () => {
    expect(unwrap(specHandover)).toContain("blocks the run");
  });
});
