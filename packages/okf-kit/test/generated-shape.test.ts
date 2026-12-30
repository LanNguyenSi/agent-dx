import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadBundle } from "../src/bundle.js";
import { generatedShapeRule } from "../src/rules/generated-shape.js";
import type { BundleContext, SpecVersion } from "../src/types.js";
import { writeDoc } from "./git-helpers.js";
import { loadFixture } from "./helpers.js";

function runFixture(
  name: string,
  spec?: SpecVersion,
): ReturnType<typeof generatedShapeRule.run> {
  const ctx = loadFixture(name);
  if (spec !== undefined) ctx.specVersion = spec;
  return generatedShapeRule.run(ctx);
}

describe("generated-shape", () => {
  it("reports the malformed generated.by, the designator-less generated.at and the divergent stamp pair, once each, and nothing for the clean doc", () => {
    const findings = runFixture("spec-v02-generated");
    expect(findings).toHaveLength(3);
    const byFile = new Map(findings.map((f) => [f.file, f]));
    expect([...byFile.keys()].sort()).toEqual([
      "doc-both.md",
      "doc-by.md",
      "doc-offset.md",
    ]);
    expect(byFile.get("doc-clean.md")).toBeUndefined();

    expect(byFile.get("doc-by.md")).toMatchObject({
      ruleId: "generated-shape",
      severity: "warning",
    });
    expect(byFile.get("doc-by.md")?.message).toContain("generated.by `bot`");

    expect(byFile.get("doc-offset.md")).toMatchObject({
      ruleId: "generated-shape",
      severity: "error",
    });
    expect(byFile.get("doc-offset.md")?.message).toContain(
      "generated.at `2026-01-05T00:00:00`",
    );

    expect(byFile.get("doc-both.md")).toMatchObject({
      ruleId: "generated-shape",
      severity: "warning",
    });
    expect(byFile.get("doc-both.md")?.message).toContain(
      "`2026-01-05T00:00:00Z` and timestamp `2026-01-02T00:00:00Z`",
    );
  });

  it("the v0.2 offset requirement does not fire on a v0.1 bundle", () => {
    const findings = runFixture("spec-v02-generated", "v0.1");
    expect(findings.map((f) => f.file).sort()).toEqual([
      "doc-both.md",
      "doc-by.md",
    ]);
  });

  describe("generated.by shapes", () => {
    let dir: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-genshape-"));
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    function runWithBy(by: unknown, spec: SpecVersion = "v0.2"): number {
      fs.rmSync(dir, { recursive: true, force: true });
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-genshape-"));
      fs.writeFileSync(path.join(dir, "index.md"), "# Index\n");
      writeDoc(dir, "doc.md", {
        type: "concept",
        generated: { by, at: "2026-01-05T00:00:00Z" },
      });
      const ctx: BundleContext = loadBundle(dir);
      ctx.specVersion = spec;
      return generatedShapeRule.run(ctx).length;
    }

    it("accepts the three spec shapes", () => {
      expect(runWithBy("okf-kit/0.19.0")).toBe(0);
      expect(runWithBy("human:alice")).toBe(0);
      expect(runWithBy("process:daily-digest")).toBe(0);
    });

    it("warns for anything else, including a non-string or empty value", () => {
      expect(runWithBy("bot")).toBe(1);
      expect(runWithBy("")).toBe(1);
      expect(runWithBy(42)).toBe(1);
    });

    it("flags a malformed generated.by under v0.1 too (only a v0.2 bundle would ever carry the key)", () => {
      expect(runWithBy("bot", "v0.1")).toBe(1);
    });

    // v0.3 section 7 admits any `<scheme>:<id>` actor (`team:x` as valid as
    // `human:` or `process:`), and `<producer>/<version>` stays valid; a
    // value that is neither shape with both sides non-empty warns (`foo` has
    // neither separator, `human:` and `x/` have an empty side). The v0.2 rows
    // pin that none of this reached v0.1/v0.2: `team:x` warns there.
    it.each([
      { spec: "v0.2", by: "team:x", findings: 1 },
      { spec: "v0.2", by: "okf-kit/0.26.0", findings: 0 },
      { spec: "v0.3", by: "team:x", findings: 0 },
      { spec: "v0.3", by: "okf-kit/0.26.0", findings: 0 },
      { spec: "v0.3", by: "human:alice", findings: 0 },
      { spec: "v0.3", by: "process:daily-digest", findings: 0 },
      { spec: "v0.3", by: "foo", findings: 1 },
      { spec: "v0.3", by: "human:", findings: 1 },
      { spec: "v0.3", by: "x/", findings: 1 },
      // Either side of the separator may hold more of it.
      { spec: "v0.2", by: "/a/b", findings: 0 },
      { spec: "v0.2", by: "a//", findings: 0 },
      { spec: "v0.2", by: "a/", findings: 1 },
      { spec: "v0.3", by: "/a/b", findings: 0 },
      { spec: "v0.3", by: ":a:b", findings: 0 },
      { spec: "v0.3", by: "a::", findings: 0 },
      { spec: "v0.3", by: ":x", findings: 1 },
    ])(
      "generated.by `$by` under spec $spec yields $findings finding(s)",
      ({ spec, by, findings }) => {
        expect(runWithBy(by, spec as SpecVersion)).toBe(findings);
      },
    );

    // The scaffold placeholder: `init --spec v0.2|v0.3` writes `human:<id>`,
    // which passes the shape test above, so nothing would ask the author to
    // replace it without a dedicated warning. The check reads the id part after
    // the FIRST colon, so it fires for any scheme's placeholder under a spec
    // that admits that scheme (v0.3 `team:<id>`), never for a filled-in id, and
    // never together with the shape warning. A v0.2 `team:<id>` is out of spec
    // (a shape error), so it is NOT treated as the placeholder there.
    function findingsWithBy(by: unknown, spec: SpecVersion = "v0.2") {
      fs.rmSync(dir, { recursive: true, force: true });
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-genshape-"));
      fs.writeFileSync(path.join(dir, "index.md"), "# Index\n");
      writeDoc(dir, "doc.md", {
        type: "concept",
        generated: { by, at: "2026-01-05T00:00:00Z" },
      });
      const ctx: BundleContext = loadBundle(dir);
      ctx.specVersion = spec;
      return generatedShapeRule.run(ctx);
    }

    it.each([
      { spec: "v0.2", by: "human:<id>", kind: "placeholder" },
      { spec: "v0.2", by: "process:<id>", kind: "placeholder" },
      { spec: "v0.3", by: "human:<id>", kind: "placeholder" },
      { spec: "v0.3", by: "process:<id>", kind: "placeholder" },
      { spec: "v0.3", by: "team:<id>", kind: "placeholder" },
      { spec: "v0.2", by: "team:<id>", kind: "shape" },
      { spec: "v0.3", by: "human:alice", kind: "clean" },
      { spec: "v0.3", by: "team:squad-7", kind: "clean" },
      { spec: "v0.2", by: "human:alice", kind: "clean" },
      // The id part is everything after the FIRST colon, so a value whose id
      // merely CONTAINS `<id>` deeper in (a filled-in `human:a:<id>`) is not
      // the scaffold placeholder and gets nothing under v0.3.
      { spec: "v0.3", by: "human:a:<id>", kind: "clean" },
    ])(
      "generated.by `$by` under spec $spec is a $kind result",
      ({ spec, by, kind }) => {
        const findings = findingsWithBy(by, spec as SpecVersion);
        if (kind === "clean") {
          expect(findings).toEqual([]);
          return;
        }
        // Exactly one finding, never the placeholder and the shape warning
        // together.
        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({
          ruleId: "generated-shape",
          severity: "warning",
        });
        if (kind === "placeholder") {
          expect(findings[0].message).toContain("placeholder id `<id>`");
          expect(findings[0].message).toContain(
            "replace `<id>` with the real id",
          );
          expect(findings[0].message).not.toContain(
            "matches none of the shapes",
          );
        } else {
          expect(findings[0].message).toContain("matches none of the shapes");
          expect(findings[0].message).not.toContain("placeholder id");
        }
      },
    );

    it("both keys naming the SAME instant is a redundant mid-migration stamp, not a divergence", () => {
      fs.writeFileSync(path.join(dir, "index.md"), "# Index\n");
      writeDoc(dir, "doc.md", {
        type: "concept",
        timestamp: "2026-01-05T00:00:00Z",
        generated: { by: "okf-kit/0.19.0", at: "2026-01-05T00:00:00Z" },
      });
      expect(generatedShapeRule.run(loadBundle(dir))).toEqual([]);
    });

    it("skips reserved files (their block is reserved-files-bare's finding already) and docs without frontmatter", () => {
      fs.writeFileSync(
        path.join(dir, "log.md"),
        [
          "---",
          "generated:",
          "  by: bot",
          "  at: 2026-01-05T00:00:00",
          "---",
          "",
          "# Log",
          "",
        ].join("\n"),
      );
      fs.writeFileSync(path.join(dir, "plain.md"), "# No frontmatter\n");
      const ctx: BundleContext = loadBundle(dir);
      ctx.specVersion = "v0.2";
      expect(generatedShapeRule.run(ctx)).toEqual([]);
    });
  });

  describe("generated.at shapes", () => {
    let dir: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-genat-"));
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // A valid `generated.by` throughout, so any finding names `generated.at`.
    function runWithAt(
      at: { present: boolean; value?: unknown },
      spec: SpecVersion = "v0.2",
    ): ReturnType<typeof generatedShapeRule.run> {
      fs.rmSync(dir, { recursive: true, force: true });
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-genat-"));
      fs.writeFileSync(path.join(dir, "index.md"), "# Index\n");
      const generated: Record<string, unknown> = { by: "okf-kit/0.19.0" };
      if (at.present) generated.at = at.value;
      writeDoc(dir, "doc.md", { type: "concept", generated });
      const ctx: BundleContext = loadBundle(dir);
      ctx.specVersion = spec;
      return generatedShapeRule.run(ctx);
    }

    it("warns when the at key is absent (unchanged)", () => {
      const findings = runWithAt({ present: false });
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: "generated-shape",
        severity: "warning",
      });
      expect(findings[0].message).toContain("generated has no `at`");
    });

    it("warns when at is present but null", () => {
      const findings = runWithAt({ present: true, value: null });
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: "generated-shape",
        severity: "warning",
      });
      expect(findings[0].message).toContain("names no instant");
    });

    it("warns when at is present but an empty string", () => {
      const findings = runWithAt({ present: true, value: "" });
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: "generated-shape",
        severity: "warning",
      });
      expect(findings[0].message).toContain("names no instant");
    });

    it("warns (not the designator error) when at is a non-date string", () => {
      const findings = runWithAt({ present: true, value: "not-a-date" });
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: "generated-shape",
        severity: "warning",
      });
      expect(findings[0].message).toContain("names no instant");
      expect(findings[0].message).not.toContain("UTC designator");
    });

    it("a valid ISO date-time stays clean", () => {
      expect(
        runWithAt({ present: true, value: "2026-01-05T00:00:00Z" }),
      ).toEqual([]);
    });

    // The at value spelled RAW in the YAML, so the quoted string, the native
    // (plain) date and an explicit `!!timestamp`-tagged native Date each get
    // pinned as their own shape, not through YAML.stringify's normalization.
    function runWithRawAt(
      atLine: string,
      spec: SpecVersion,
    ): ReturnType<typeof generatedShapeRule.run> {
      fs.rmSync(dir, { recursive: true, force: true });
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-genat-"));
      fs.writeFileSync(path.join(dir, "index.md"), "# Index\n");
      fs.writeFileSync(
        path.join(dir, "doc.md"),
        [
          "---",
          "type: concept",
          "generated:",
          "  by: okf-kit/0.19.0",
          `  ${atLine}`,
          "---",
          "",
          "# Doc",
          "",
        ].join("\n"),
      );
      const ctx: BundleContext = loadBundle(dir);
      ctx.specVersion = spec;
      return generatedShapeRule.run(ctx);
    }

    // v0.3 section 5 admits a date-only `generated.at`, read as the start of
    // that UTC day; v0.1/v0.2 keep rejecting it as the designator-less value
    // it is there. A value that names no instant (month 13) is the same
    // warning under both versions, and a designator-less DATE-TIME stays the
    // v0.2 error under v0.3: the relaxation is only for the date-only shape.
    // The native Date rows pin that a real Date instance never needed a
    // designator, under either version.
    it.each([
      {
        label: "quoted date-only",
        atLine: 'at: "2026-12-13"',
        spec: "v0.2",
        findings: 1,
        severity: "error",
        message: "no explicit UTC designator",
      },
      {
        label: "quoted date-only",
        atLine: 'at: "2026-12-13"',
        spec: "v0.3",
        findings: 0,
        severity: null,
        message: null,
      },
      {
        label: "native (plain) date",
        atLine: "at: 2026-12-13",
        spec: "v0.2",
        findings: 1,
        severity: "error",
        message: "no explicit UTC designator",
      },
      {
        label: "native (plain) date",
        atLine: "at: 2026-12-13",
        spec: "v0.3",
        findings: 0,
        severity: null,
        message: null,
      },
      {
        label: "!!timestamp-tagged native Date",
        atLine: "at: !!timestamp 2026-12-13",
        spec: "v0.2",
        findings: 0,
        severity: null,
        message: null,
      },
      {
        label: "!!timestamp-tagged native Date",
        atLine: "at: !!timestamp 2026-12-13",
        spec: "v0.3",
        findings: 0,
        severity: null,
        message: null,
      },
      {
        label: "invalid date (month 13)",
        atLine: 'at: "2026-13-45"',
        spec: "v0.2",
        findings: 1,
        severity: "warning",
        message: "names no instant",
      },
      {
        label: "invalid date (month 13)",
        atLine: 'at: "2026-13-45"',
        spec: "v0.3",
        findings: 1,
        severity: "warning",
        message: "names no instant",
      },
      {
        label: "designator-less date-time",
        atLine: 'at: "2026-12-13T10:00:00"',
        spec: "v0.3",
        findings: 1,
        severity: "error",
        message: "no explicit UTC designator",
      },
      // A calendar date that does not exist (February 30) is not NaN to
      // `Date.parse`, which ROLLS IT OVER into March 2, so without
      // `dayStartUtcMs`' round-trip check v0.3 would silently accept it as
      // a stamp. It names no instant, like the month 13 above. Under v0.2
      // it keeps the designator error: there the value is not admitted as a
      // date-only stamp at all, so the round trip is not consulted. A real
      // leap day is a valid date-only stamp under v0.3.
      {
        label: "impossible calendar date (February 30)",
        atLine: 'at: "2026-02-30"',
        spec: "v0.2",
        findings: 1,
        severity: "error",
        message: "no explicit UTC designator",
      },
      {
        label: "impossible calendar date (February 30)",
        atLine: 'at: "2026-02-30"',
        spec: "v0.3",
        findings: 1,
        severity: "warning",
        message: "names no instant",
      },
      {
        label: "leap day (valid)",
        atLine: 'at: "2028-02-29"',
        spec: "v0.3",
        findings: 0,
        severity: null,
        message: null,
      },
    ])(
      "$label under spec $spec yields $findings finding(s)",
      ({ atLine, spec, findings, severity, message }) => {
        const found = runWithRawAt(atLine, spec as SpecVersion);
        expect(found).toHaveLength(findings);
        if (severity !== null) {
          expect(found[0]).toMatchObject({
            ruleId: "generated-shape",
            severity,
          });
          expect(found[0].message).toContain(message);
        }
      },
    );
  });
});
