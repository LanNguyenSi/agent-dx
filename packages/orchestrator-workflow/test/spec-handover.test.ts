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
    expect(
      lines.filter((line) => line.trimStart().startsWith("<!-- spec:")),
    ).toHaveLength(1);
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
      expect(
        text,
        `${name} lost or renamed the interrupt_reason field`,
      ).toContain(INTERRUPT_FIELD);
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
          text.split(/\r?\n/).some((line) => line.trim() === thinned),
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

  it("carries the definition-site field as its own full line, not a prefix", () => {
    const match = specHandover.match(/^interrupt_reason: .+$/m);
    expect(match, "interrupt_reason field not found").toBeTruthy();
    expect((match as RegExpMatchArray)[0]).toBe(INTERRUPT_FIELD);
  });

  it("binds the field to a blocked status in both contract copies", () => {
    expect(unwrap(implementerMd)).toContain(
      "set only with `status: blocked` in a spec-bound run",
    );
    expect(unwrap(contractsMd)).toContain(
      "is set only together with `status: blocked` in a spec-bound run",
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

  it("names the final lint and the digest as one check at the head", () => {
    expect(reviewerMd).toContain("spec-bound run");
    expect(reviewerMd).toContain(
      "run the spec tool's final lint and its digest at the head",
    );
  });

  it("makes a final-lint error or a foreign digest a high finding", () => {
    expect(reviewerMd).toContain(
      "a final-lint error at the head, or a digest other than the marker's, is a high finding that blocks acceptance, waivable only with the recorded rationale the review gate requires for a high",
    );
  });

  it("names the spec-gate default-ref placeholder as the target-branch ref", () => {
    expect(reviewerMd).toContain("--default-ref <target-branch-ref>");
  });

  it("requires the red-first red run to fail for the stated reason beyond fail_match", () => {
    expect(reviewerMd).toContain("beyond its `fail_match`");
  });

  it("makes a spec check that could not run a high finding, never a pass", () => {
    expect(reviewerMd).toContain(
      'A spec check that could not run is a high finding (named "spec check not run"), never a pass.',
    );
  });
});

/**
 * The definition site repeats the reviewer's severity rule, explains the
 * `--default-ref` placeholder once, keeps the interrupted run as history
 * the spec tool supersedes, and names the orchestrator as the closure
 * actor. Each rule is pinned as a whole clause, not a single word.
 */
describe("the definition site repeats the reviewer and closure rules", () => {
  const specHandover = unwrap(readAsset("skill/references/spec-handover.md"));

  it("makes a final-lint error or a foreign digest a high finding", () => {
    expect(specHandover).toContain(
      "A final-lint error at the head, or a digest other than the marker's, is a high finding that blocks acceptance, waivable only with the recorded rationale the review gate requires for a high.",
    );
  });

  it("keeps the not-run rule a high finding with the high waiver path", () => {
    expect(specHandover).toContain(
      'is a high finding named "spec check not run": it blocks acceptance the way any high does, and the orchestrator may waive it only with the recorded rationale the review gate requires for a high',
    );
  });

  it("explains the placeholder once, as the target branch's full ref", () => {
    expect(specHandover).toContain("--default-ref <target-branch-ref>");
    expect(specHandover).toContain(
      "The `<target-branch-ref>` placeholder is the full git ref name of the target branch",
    );
  });

  it("keeps the interrupted run as history that the spec tool supersedes", () => {
    expect(specHandover).toContain(
      "the interrupted run keeps its `00-goal.md` marker and its run files as the history of what was tried",
    );
    expect(specHandover).toContain(
      "it is the spec tool, not the kit, that marks the old spec superseded in the new spec run",
    );
    expect(specHandover).toContain("an unbound run always returns `none`");
  });

  it("names the orchestrator as the closure actor recording into the handoff", () => {
    expect(specHandover).toContain(
      "the orchestrator runs that tool's final approval check at the head and records its output in `06-handoff.md` as recorded evidence",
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
    expect(unwrap(specHandover)).toContain(
      "more than one `spec` line, or a line that is neither `none` nor the bound form, blocks the run rather than being ignored",
    );
  });
});

/**
 * The section below Closure states how red-first evidence is produced and what
 * the merge method must keep, so a builder writing the work produces evidence
 * the spec tool's closing check counts. Each fact is pinned as a whole clause;
 * the section ends by naming the spec tool's closure docs as the site of the
 * counting, and by leaving who writes the commit undecided.
 */
describe("the red-first evidence and merge facts below the closure section", () => {
  const specHandover = readAsset("skill/references/spec-handover.md");
  const HEADING = "### Red-first evidence across the merge";
  const closureSection = unwrap(
    specHandover.slice(specHandover.indexOf(HEADING)),
  );

  it("the subsection exists, below the closure section it belongs to", () => {
    expect(specHandover).toContain(HEADING);
    expect(specHandover.indexOf(HEADING)).toBeGreaterThan(
      specHandover.indexOf("### Closure"),
    );
  });

  it("states that a red-first row's tests arrive in a test-only commit first", () => {
    expect(closureSection).toContain(
      "the tests a `red-first` test-plan row needs are committed on their own, in a commit that changes no production file, before the commit that turns them green, and the red run is recorded at that commit",
    );
  });

  it("requires the merge to keep those commits reachable and names the squash symptom", () => {
    expect(closureSection).toContain(
      "the merge of the work must keep those commits reachable from the default branch: a merge commit and a rebase do, a squash does not",
    );
    expect(closureSection).toContain(
      "the closing check lists the red envelope as ignored `not-on-head`, which leaves the row unproven",
    );
  });

  it("points the counting at the spec tool's closure docs and names no commit author", () => {
    expect(closureSection).toContain(
      "is the spec tool's and is stated once in its closure docs",
    );
    expect(closureSection).toContain(
      "which role writes that test-only commit is not decided here",
    );
  });
});
