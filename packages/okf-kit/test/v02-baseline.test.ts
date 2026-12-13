import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCheck } from "../src/cli.js";
import type { Finding } from "../src/types.js";
import { FIXTURES_DIR } from "./helpers.js";

// Baseline pin for OKF v0.2 behavior: the COMPLETE finding list of every
// v0.2 fixture, snapshotted so adding a later spec version (and the
// helper that turns every "is this v0.2" gate into "v0.2 or later") cannot
// quietly move a v0.2 bundle's findings. Same shape as v01-baseline: an
// explicit `repoRoot` and a `runGit` stub that reports "no git answer", so
// the result depends on the fixture content alone. Unlike the v0.1
// baseline, no rule is filtered out: every v0.2 fixture was written
// against the full rule set.
//
// `bundle` is the directory handed to `check`; `repoRoot` is the directory
// the fixture's `sources` resolve against (the fixture itself).
const V02_FIXTURES: Array<{ name: string; bundle: string }> = [
  { name: "spec-v02", bundle: "spec-v02" },
  { name: "spec-v02-generated", bundle: "spec-v02-generated" },
  { name: "spec-v02-violations", bundle: "spec-v02-violations" },
  { name: "v02-mappings-footnotes", bundle: "v02-mappings-footnotes/docs" },
];

function checkFixture(name: string, bundle: string): Finding[] {
  const repoRoot = path.join(FIXTURES_DIR, name);
  return runCheck(path.join(FIXTURES_DIR, bundle), {
    repoRoot,
    runGit: () => null,
  }).findings;
}

describe("v0.2 fixture baseline", () => {
  it("pins the complete finding list of every v0.2 fixture", () => {
    const findingsByFixture: Record<
      string,
      Array<Record<string, unknown>>
    > = {};
    for (const { name, bundle } of V02_FIXTURES) {
      findingsByFixture[name] = checkFixture(name, bundle).map((finding) => ({
        ruleId: finding.ruleId,
        severity: finding.severity,
        file: finding.file,
        message: finding.message,
        ...(finding.detail === undefined
          ? {}
          : { detail: finding.detail as string }),
      }));
    }
    expect(findingsByFixture).toMatchSnapshot();
  });
});
