import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { IGNORE_REASONS, ROW_STATES } from "../../src/closure/index.js";

const read = (rel: string): string =>
  fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

describe("docs/closure.md", () => {
  const doc = read("../../docs/closure.md");
  const flatDoc = doc.replace(/\s+/g, " ");

  it("names every ignore reason and every row state", () => {
    for (const reason of IGNORE_REASONS) expect(doc).toContain(`\`${reason}\``);
    for (const state of ROW_STATES) expect(doc).toContain(`\`${state}\``);
  });

  it("names the shared-selector reason and the limit it stands for", () => {
    expect(doc).toContain("`shared-selector`");
    expect(doc).toContain("Which test was red");
    const flat = doc.replace(/\s+/g, " ");
    expect(flat).toContain("Per-test selectors are not supported");
    expect(flat).toContain("The check compares strings only");
    expect(flat).toContain(
      "closure cannot tell the tests behind one selector apart",
    );
    expect(flat).toContain(
      "bound to another non-static row (`shared-selector`)",
    );
    // the prose that names the reason points at the lint rule that raises it
    expect(flatDoc).toContain(
      "The `red-first-shared-selector` lint rule flags the same overlap",
    );
    // the prose that makes the reason apply to a red-first row is pinned itself
    expect(flatDoc).toContain("The row needs a selector of its own");
    expect(flatDoc).toContain(
      "whose selector another non-static row shares is `unproven` with reason `shared-selector`",
    );
  });

  it("is linked from the README and the changelog names the verb", () => {
    expect(read("../../README.md")).toContain("docs/closure.md");
    expect(read("../../CHANGELOG.md")).toContain("spec-gate closure");
  });

  it("states how a red-first row's evidence is produced, as a test-only commit", () => {
    expect(flatDoc).toContain(
      "the tests of the row are committed in a commit that changes no production file, before the commit that turns them green, and the red run is recorded at that test-only commit",
    );
    expect(flatDoc).toContain(
      "Its last counted `fail` then names the test-only commit and the counted `pass` names the implementation commit or a descendant of it",
    );
  });

  it("makes the merge method keep those commits and names not-on-head as the symptom of a squash or a rebase merge", () => {
    expect(flatDoc).toContain(
      "The merge method is therefore part of the evidence and not of the report: the work must reach the default branch by a merge commit (or a fast-forward), which keeps the test-only commit of a `red-first` row, and every commit its envelopes name, reachable from the head. A squash drops those commits out of that history, and a rebase merge replaces them by new commits with other ids",
    );
    expect(flatDoc).toContain(
      "The symptom of both is `not-on-head`: every envelope recorded at a commit of the branch is listed as ignored with that reason",
    );
    expect(flatDoc).toContain(
      "The row falls to `unproven` with reason `no-counted-evidence` when nothing was recorded at a commit the head holds, and with reason `no-red` when only a `pass` was recorded again at the commit that landed or later",
    );
  });
});
