import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCheck } from "../src/cli.js";
import { frontmatterRequiredRule } from "../src/rules/frontmatter-required.js";
import { loadFixture } from "./helpers.js";

describe("frontmatter-required", () => {
  it("finds zero violations in valid-bundle", () => {
    const ctx = loadFixture("valid-bundle");
    expect(frontmatterRequiredRule.run(ctx)).toEqual([]);
  });

  it("flags a missing frontmatter block", () => {
    const findings = frontmatterRequiredRule.run(
      loadFixture("missing-frontmatter"),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      ruleId: "frontmatter-required",
      severity: "error",
      file: "doc.md",
    });
  });

  it("flags unparseable YAML in the frontmatter block", () => {
    const findings = frontmatterRequiredRule.run(loadFixture("malformed-yaml"));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      ruleId: "frontmatter-required",
      severity: "error",
      file: "doc.md",
    });
    // Pin the parse-error branch specifically (distinct from the
    // missing-block and missing-type messages) so deleting it can't pass.
    expect(findings[0].message).toContain("not parseable");
    expect(typeof findings[0].detail).toBe("string");
    expect(findings[0].detail).not.toBe("");
  });

  it("flags an empty `type` value", () => {
    const findings = frontmatterRequiredRule.run(loadFixture("empty-type"));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      ruleId: "frontmatter-required",
      severity: "error",
      file: "doc.md",
    });
  });
});

// OKF v0.3 (section 3.2, conformance 11.1): a `.md` file without a
// frontmatter block or without a non-empty `type` is NOT a concept, and a
// validator SHOULD warn -- the v0.1/v0.2 structural error becomes a
// warning, with a message naming "not a concept". An unparseable block
// stays an error: that is a malformed block, not the absence of one.
// Driven through `runCheck` (the entry the CLI calls) on temp bundles,
// one row per input combination. The v0.1 error baseline stays pinned by
// the fixtures above and the v01-baseline snapshot; the v0.2 error
// baseline gets its own rows here because the v0.3 severity switch must
// not move it.
interface V03Case {
  case: string;
  okfVersion: "0.2" | "0.3" | undefined; // root index.md declaration; undefined = plain root index (detected v0.1)
  files: Record<string, string>;
  spec?: "v0.1" | "v0.2" | "v0.3";
  expected: Array<{
    file: string;
    severity: "error" | "warning";
    includes: string[];
    excludes?: string[];
    detail?: boolean;
  }>;
  clean?: boolean; // the whole bundle checks clean, not just this rule
}

const V03_CASES: V03Case[] = [
  {
    case: "README.md without a frontmatter block is a warning under v0.3",
    okfVersion: "0.3",
    files: { "README.md": "# readme, no frontmatter\n" },
    expected: [
      {
        file: "README.md",
        severity: "warning",
        includes: ["Missing frontmatter", "not a concept"],
      },
    ],
  },
  {
    case: "the same bundle declared v0.2 by --spec keeps the error",
    okfVersion: "0.3",
    files: { "README.md": "# readme, no frontmatter\n" },
    spec: "v0.2",
    expected: [
      {
        file: "README.md",
        severity: "error",
        includes: ["Missing frontmatter"],
        excludes: ["not a concept"],
      },
    ],
  },
  {
    case: "a detected-v0.2 bundle keeps the error for a missing block",
    okfVersion: "0.2",
    files: { "README.md": "# readme, no frontmatter\n" },
    expected: [
      {
        file: "README.md",
        severity: "error",
        includes: ["Missing frontmatter"],
        excludes: ["not a concept"],
      },
    ],
  },
  {
    case: "frontmatter without `type` is a warning under v0.3",
    okfVersion: "0.3",
    files: { "doc.md": "---\ntitle: Doc\n---\n# Doc\n" },
    expected: [
      {
        file: "doc.md",
        severity: "warning",
        includes: ["`type`", "not a concept"],
      },
    ],
  },
  {
    case: "a whitespace-only `type` is a warning under v0.3",
    okfVersion: "0.3",
    files: { "doc.md": '---\ntype: "   "\n---\n# Doc\n' },
    expected: [
      {
        file: "doc.md",
        severity: "warning",
        includes: ["`type`", "not a concept"],
      },
    ],
  },
  {
    case: "a detected-v0.2 bundle keeps the error for a missing `type`",
    okfVersion: "0.2",
    files: { "doc.md": "---\ntitle: Doc\n---\n# Doc\n" },
    expected: [
      {
        file: "doc.md",
        severity: "error",
        includes: ["`type` must be present"],
        excludes: ["not a concept"],
      },
    ],
  },
  {
    case: "an unparseable block stays an error under v0.3",
    okfVersion: "0.3",
    files: { "doc.md": "---\ntype: [unclosed\n---\n# Doc\n" },
    expected: [
      {
        file: "doc.md",
        severity: "error",
        includes: ["not parseable"],
        detail: true,
      },
    ],
  },
  {
    case: "a normal concept produces no finding under v0.3",
    okfVersion: "0.3",
    files: { "doc.md": "---\ntype: concept\ntitle: Doc\n---\n# Doc\n" },
    expected: [],
    clean: true,
  },
];

describe("frontmatter-required under v0.3 (a file without block or type is not a concept)", () => {
  it.each(V03_CASES)("$case", (c) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-fm-v03-"));
    try {
      fs.writeFileSync(
        path.join(dir, "index.md"),
        c.okfVersion === undefined
          ? "# Root index\n"
          : `---\nokf_version: "${c.okfVersion}"\n---\n# Root index\n`,
      );
      for (const [rel, content] of Object.entries(c.files)) {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content);
      }
      const result = runCheck(dir, {
        repoRoot: dir,
        runGit: () => null,
        spec: c.spec,
      });
      const hits = result.findings
        .filter((f) => f.ruleId === "frontmatter-required")
        .sort((a, b) => a.file.localeCompare(b.file));
      const want = [...c.expected].sort((a, b) => a.file.localeCompare(b.file));
      expect(hits.map((f) => f.file)).toEqual(want.map((w) => w.file));
      for (const [i, w] of want.entries()) {
        expect(hits[i].severity).toBe(w.severity);
        for (const s of w.includes) expect(hits[i].message).toContain(s);
        for (const s of w.excludes ?? [])
          expect(hits[i].message).not.toContain(s);
        if (w.detail === true) {
          expect(typeof hits[i].detail).toBe("string");
          expect(hits[i].detail).not.toBe("");
        }
      }
      if (c.clean) expect(result.findings).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
