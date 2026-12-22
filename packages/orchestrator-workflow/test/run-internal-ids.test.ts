import { describe, expect, it } from "vitest";

import { readAsset } from "../src/assets.js";

// Issue #337: identifiers the run files assign leak from briefings into
// committed code, tests and commit messages, where they read as broken
// references. evidence-and-probes.md names these identifiers; the templates'
// ID formats are what is pinned here, not the prompt sentences that forbid
// the identifiers.

describe("run-internal identifier formats are assigned by the run templates", () => {
  it("the templates assign the ID formats the reference names", () => {
    expect(readAsset("templates/02-tasks.md")).toMatch(/\bT-\d{3}\b/);
    expect(readAsset("templates/03-decisions.md")).toMatch(/\bD-\d{3}\b/);
    expect(readAsset("templates/05-review-findings.md")).toContain(
      "review-method[<round>]",
    );
  });
});
