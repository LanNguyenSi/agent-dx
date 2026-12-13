import fs from "node:fs";
import os from "node:os";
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

function checkFixture(
  name: string,
  bundle: string,
  root: string = FIXTURES_DIR,
): Finding[] {
  const repoRoot = path.join(root, name);
  return runCheck(path.join(root, bundle), {
    repoRoot,
    runGit: () => null,
  }).findings;
}

function toRecords(findings: Finding[]): Array<Record<string, unknown>> {
  return findings.map((finding) => ({
    ruleId: finding.ruleId,
    severity: finding.severity,
    file: finding.file,
    message: finding.message,
    ...(finding.detail === undefined
      ? {}
      : { detail: finding.detail as string }),
  }));
}

/** Copies a fixture tree, rewriting every `okf_version: "0.2"` declaration to `"0.3"`. */
function copyAsV03(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) {
      copyAsV03(src, dst);
    } else {
      fs.writeFileSync(
        dst,
        fs
          .readFileSync(src, "utf8")
          .replaceAll('okf_version: "0.2"', 'okf_version: "0.3"'),
      );
    }
  }
}

describe("v0.2 fixture baseline", () => {
  it("pins the complete finding list of every v0.2 fixture", () => {
    const findingsByFixture: Record<
      string,
      Array<Record<string, unknown>>
    > = {};
    for (const { name, bundle } of V02_FIXTURES) {
      findingsByFixture[name] = toRecords(checkFixture(name, bundle));
    }
    expect(findingsByFixture).toMatchSnapshot();
  });

  it("the same fixtures declared as v0.3 produce the identical finding list (v0.3 inherits every v0.2 rule)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-v03-parity-"));
    try {
      for (const { name, bundle } of V02_FIXTURES) {
        copyAsV03(path.join(FIXTURES_DIR, name), path.join(tmp, name));
        const asV03 = checkFixture(name, bundle, tmp);
        expect(toRecords(asV03), name).toEqual(
          toRecords(checkFixture(name, bundle)),
        );
        expect(asV03.length, name).toBeGreaterThan(0);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
