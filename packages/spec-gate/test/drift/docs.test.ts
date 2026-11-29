import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (rel: string): string =>
  fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

describe("docs/drift.md", () => {
  const doc = read("../../docs/drift.md");

  it("names the report format, the gaps and the refusal codes", () => {
    for (const token of [
      "`spec-gate-drift/1`",
      "`discovery-not-read`",
      "`unknown-argument`",
      "`to-invalid`",
      "`git-input-invalid`",
      "`to-not-a-commit`",
      "`base-untrusted`",
      "`to-before-base`",
      "`to-not-on-default`",
      "`nongoal-path-not-canonical`",
      "`nongoal-glob-unsupported`",
      "`binding-path-not-canonical`",
      "`binding-path-glob`",
      "`review_only`",
      "`interrupt_candidates`",
    ]) {
      expect(doc, token).toContain(token);
    }
  });

  it("documents the CLI, the report, the exit codes and what is not checked", () => {
    for (const heading of [
      "## CLI",
      "## Preconditions",
      "## Report",
      "## Exit codes",
      "## What is not checked",
    ]) {
      expect(doc, heading).toContain(heading);
    }
    expect(doc).toMatch(/\| 0 \|/);
    expect(doc).toMatch(/\| 1 \|/);
    expect(doc).toMatch(/\| 2 \|/);
  });

  it("is linked from the README and the changelog names the verb", () => {
    expect(read("../../README.md")).toContain("docs/drift.md");
    expect(read("../../CHANGELOG.md")).toContain("spec-gate drift");
  });
});
