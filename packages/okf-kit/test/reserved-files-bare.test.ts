import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadBundle } from "../src/bundle.js";
import { reservedFilesBareRule } from "../src/rules/reserved-files-bare.js";
import { writeDoc } from "./git-helpers.js";
import { loadFixture } from "./helpers.js";

describe("reserved-files-bare", () => {
  it("finds zero violations in valid-bundle", () => {
    const ctx = loadFixture("valid-bundle");
    expect(reservedFilesBareRule.run(ctx)).toEqual([]);
  });

  it("flags a reserved file that carries a frontmatter block", () => {
    const findings = reservedFilesBareRule.run(
      loadFixture("frontmatter-on-reserved"),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      ruleId: "reserved-files-bare",
      severity: "error",
      file: "index.md",
    });
  });

  it("under v0.2, accepts a bundle-root index.md whose one key is okf_version", () => {
    // The fixture detects itself as v0.2 through the very block under test.
    const ctx = loadFixture("spec-v02");
    expect(ctx.specVersion).toBe("v0.2");
    expect(reservedFilesBareRule.run(ctx)).toEqual([]);
  });

  it("under v0.2, still flags a key next to okf_version and blocks on log.md and a non-root index.md", () => {
    const findings = reservedFilesBareRule.run(
      loadFixture("spec-v02-violations"),
    );
    expect(findings).toHaveLength(3);
    const byFile = Object.fromEntries(findings.map((f) => [f.file, f.message]));
    expect(Object.keys(byFile).sort()).toEqual([
      "index.md",
      "log.md",
      "sub/index.md",
    ]);
    // The root index violated the v0.2-only exception; the other two are
    // reserved files that may never carry a block at all.
    expect(byFile["index.md"]).toContain("exactly one key, `okf_version`");
    expect(byFile["log.md"]).toContain("must not carry a frontmatter block");
    expect(byFile["sub/index.md"]).toContain(
      "must not carry a frontmatter block",
    );
  });

  it("under v0.1, any frontmatter on any reserved file stays a finding, version block included", () => {
    const ctx = loadFixture("spec-v02");
    ctx.specVersion = "v0.1"; // --spec v0.1 override of a detected-v0.2 bundle
    const findings = reservedFilesBareRule.run(ctx);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      severity: "error",
      file: "index.md",
    });
    expect(findings[0].message).toContain("must not carry a frontmatter block");
  });

  it("under v0.3, accepts a root index.md with the section 8.1 keys plus extension keys", () => {
    // okf_version, title, description, license, one plain extension key
    // and two extension keys in the recommended x-<producer>-<name> form
    // at once: an extension key is any key the spec does not define
    // (section 4.1), so `owner` is one just like the `x-` keys.
    const ctx = loadFixture("spec-v03-root-keys");
    expect(ctx.specVersion).toBe("v0.3");
    expect(reservedFilesBareRule.run(ctx)).toEqual([]);
  });

  // Key-by-key matrix of the v0.3 relaxation. Each row is one input
  // combination; the bundle is written to a temp dir and loaded, so the
  // rule sees exactly the spec version detection resolves from the block
  // under test (the --spec override path is pinned in
  // spec-version.test.ts). Under v0.3 any key the spec does not define is
  // allowed (section 4.1), so the error rows are the ones carrying a key
  // the spec defines for concept documents.
  const rootKeyMatrix: Array<{
    label: string;
    version: "0.1" | "0.2" | "0.3";
    keys: Record<string, unknown>;
    expected:
      "clean" | "v02" | "hint" | { unexpected: string[]; notNamed?: string[] };
  }> = [
    {
      label: "v0.3 root with title",
      version: "0.3",
      keys: { okf_version: "0.3", title: "Acme docs" },
      expected: "clean",
    },
    {
      label: "v0.3 root with description",
      version: "0.3",
      keys: { okf_version: "0.3", description: "Tables and metrics." },
      expected: "clean",
    },
    {
      label: "v0.3 root with license",
      version: "0.3",
      keys: { okf_version: "0.3", license: "CC-BY-4.0" },
      expected: "clean",
    },
    {
      label: "v0.3 root with one extension key",
      version: "0.3",
      keys: { okf_version: "0.3", "x-acme-owner": "team:acme-docs" },
      expected: "clean",
    },
    {
      label: "v0.3 root with title plus an extension key",
      version: "0.3",
      keys: {
        okf_version: "0.3",
        title: "Acme docs",
        "x-acme-owner": "team:acme-docs",
      },
      expected: "clean",
    },
    {
      label: "v0.3 root with a plain extension key (no `x-`)",
      version: "0.3",
      keys: { okf_version: "0.3", owner: "acme" },
      expected: "clean",
    },
    {
      label: "v0.3 root mixing allowed keys with the concept key `type`",
      version: "0.3",
      keys: { okf_version: "0.3", title: "Acme docs", type: "index" },
      expected: { unexpected: ["type"], notNamed: ["title"] },
    },
    // Every key the v0.3 spec defines for concept documents (sections 4.1,
    // 5 and 10.2), one row each, is rejected on the bundle root.
    ...[
      "type",
      "resource",
      "tags",
      "sources",
      "generated",
      "verified",
      "status",
      "superseded_by",
      "stale_after",
      "runtime",
      "parameters",
      "computation",
      "executor",
      "attester",
    ].map((key) => ({
      label: `v0.3 root with the concept key \`${key}\``,
      version: "0.3" as const,
      keys: { okf_version: "0.3", [key]: "x" },
      expected: { unexpected: [key] },
    })),
    {
      label: "v0.2 root with title keeps the v0.2 finding",
      version: "0.2",
      keys: { okf_version: "0.2", title: "Acme docs" },
      expected: "v02",
    },
    {
      label: "v0.2 root with an extension key keeps the v0.2 finding",
      version: "0.2",
      keys: { okf_version: "0.2", "x-acme-owner": "team:acme-docs" },
      expected: "v02",
    },
    {
      label:
        "an unrecognized okf_version gets the version hint next to other keys",
      version: "0.1",
      keys: { okf_version: "0.30", title: "Acme docs" },
      expected: "hint",
    },
  ];

  it.each(rootKeyMatrix)("the root index.md key matrix: $label", (row) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-rfb-root-"));
    try {
      writeDoc(dir, "index.md", row.keys);
      const ctx = loadBundle(dir);
      expect(ctx.specVersion).toBe(`v${row.version}`);
      const findings = reservedFilesBareRule.run(ctx);
      if (row.expected === "clean") {
        expect(findings).toEqual([]);
        return;
      }
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        severity: "error",
        file: "index.md",
      });
      if (row.expected === "v02") {
        expect(findings[0].message).toContain("exactly one key, `okf_version`");
        return;
      }
      if (row.expected === "hint") {
        // An `okf_version` this tool does not recognize gets the value-
        // naming hint whatever else the block carries, instead of the
        // generic "must not carry a frontmatter block" text.
        expect(findings[0].message).toContain("okf_version: 0.30");
        expect(findings[0].message).toContain(
          "not a recognized OKF spec version",
        );
        expect(findings[0].message).toContain("0.1, 0.2, 0.3");
        expect(findings[0].message).not.toContain("must not carry");
        return;
      }
      expect(findings[0].message).toContain(
        "except the ones the OKF v0.3 spec defines for concept documents",
      );
      // Scope the key assertions to the "unexpected key(s):" clause: the
      // rejected concept-key list earlier in the message names `type`
      // etc. by design.
      const unexpectedClause = findings[0].message.split("unexpected ")[1];
      expect(unexpectedClause, findings[0].message).toBeDefined();
      const clause = unexpectedClause ?? "";
      for (const key of row.expected.unexpected) {
        expect(clause).toContain(`\`${key}\``);
      }
      for (const key of row.expected.notNamed ?? []) {
        expect(clause).not.toContain(`\`${key}\``);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("under v0.3, a root index.md whose frontmatter does not parse stays a finding", () => {
    // The block is present but its keys cannot be read, so it cannot
    // qualify as "only permitted keys" either; the guard is the same one
    // the v0.2 exception has.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-rfb-bad-"));
    try {
      fs.writeFileSync(
        path.join(dir, "index.md"),
        "---\nokf_version: [unclosed\n---\n\n# Root index\n",
      );
      const ctx = loadBundle(dir);
      expect(ctx.specVersion).toBe("v0.1");
      ctx.specVersion = "v0.3"; // --spec v0.3 of a block detection cannot read
      const findings = reservedFilesBareRule.run(ctx);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        severity: "error",
        file: "index.md",
      });
      expect(findings[0].message).toContain(
        "except the ones the OKF v0.3 spec defines for concept documents",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // The relaxation touches ONLY the bundle-root index.md. These rows pin
  // that every other reserved file keeps the generic v0.1/v0.2 finding
  // under v0.3, unchanged.
  // An unrecognized `okf_version` there gets the generic finding too, not
  // the bundle-root version hint.
  const otherReservedUnderV03: Array<{
    label: string;
    extraPath: string;
    what: string;
    keys: Record<string, unknown>;
  }> = [
    {
      label: "a subdirectory index.md",
      extraPath: "sub/index.md",
      what: "a title key",
      keys: { title: "Not a bundle key here" },
    },
    {
      label: "log.md",
      extraPath: "log.md",
      what: "a title key",
      keys: { title: "Not a bundle key here" },
    },
    {
      label: "a subdirectory index.md",
      extraPath: "sub/index.md",
      what: "an unrecognized okf_version",
      keys: { okf_version: "0.9" },
    },
    {
      label: "log.md",
      extraPath: "log.md",
      what: "an unrecognized okf_version next to a title",
      keys: { okf_version: "0.9", title: "Not a bundle key here" },
    },
  ];

  it.each(otherReservedUnderV03)(
    "under v0.3, $extraPath ($label) with $what keeps the generic finding",
    ({ extraPath, keys }) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-rfb-other-"));
      try {
        writeDoc(dir, "index.md", { okf_version: "0.3" });
        writeDoc(dir, extraPath, keys);
        const ctx = loadBundle(dir);
        expect(ctx.specVersion).toBe("v0.3");
        const findings = reservedFilesBareRule.run(ctx);
        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({
          severity: "error",
          file: extraPath,
        });
        expect(findings[0].message).toContain(
          "must not carry a frontmatter block",
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
