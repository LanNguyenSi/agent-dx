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

// The documented v0.3 relaxations: entries whose v0.3 finding is allowed
// to deviate from the v0.2 one. v0.3 inherits every other v0.2 rule
// unchanged, and the parity test below enforces that for every finding NOT
// named here, whose full finding record (ruleId, severity, file, message,
// detail) must stay identical. New relaxations are added here, one entry
// each, as they are implemented; an entry may only be added, never used to
// hide an unintended difference, because the entry itself must still match
// one finding on both sides. A relaxation that no v0.2 fixture triggers
// (the `frontmatter-required` severity, the dot-path exclusion) has no entry
// here and is pinned by its own v0.3 table instead.
const V03_ALLOWED_DEVIATIONS: Array<{
  fixture: string;
  ruleId: string;
  file: string;
}> = [
  {
    // v0.3 section 8.1 relaxes the v0.2 one-key exception on the
    // bundle-root index.md: every key the spec does not define is an
    // extension key and is allowed, but the `type` key next to
    // `okf_version` in this fixture is a key the spec defines for a
    // concept document, which the bundle-root index.md may not carry
    // either, so the finding STAYS; only its message changes, from the
    // v0.2 "exactly one key" text to the v0.3 concept-key text.
    fixture: "spec-v02-violations",
    ruleId: "reserved-files-bare",
    file: "index.md",
  },
  {
    // v0.3 section 7 admits any `<scheme>:<id>` actor as `generated.by`
    // (`team:x` as valid as `human:` or `process:`). The `bot` value in
    // this fixture carries neither a colon nor a slash, so it warns under
    // v0.3 exactly as under v0.2; only the message changes, from naming
    // the three v0.2 shapes to naming the two v0.3 ones.
    fixture: "spec-v02-generated",
    ruleId: "generated-shape",
    file: "doc-by.md",
  },
];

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

  it("the same fixtures declared as v0.3 produce the identical finding list apart from the documented v0.3 relaxations (v0.3 inherits every other v0.2 rule)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-v03-parity-"));
    try {
      for (const { name, bundle } of V02_FIXTURES) {
        copyAsV03(path.join(FIXTURES_DIR, name), path.join(tmp, name));
        const asV02 = toRecords(checkFixture(name, bundle));
        const asV03 = toRecords(checkFixture(name, bundle, tmp));
        expect(asV03.length, name).toBeGreaterThan(0);
        const allowed = V03_ALLOWED_DEVIATIONS.filter(
          (d) => d.fixture === name,
        );
        const outside = (findings: Array<Record<string, unknown>>) =>
          findings.filter(
            (f) =>
              !allowed.some((d) => d.ruleId === f.ruleId && d.file === f.file),
          );
        expect(outside(asV03), name).toEqual(outside(asV02));
        for (const d of allowed) {
          const hits = (findings: Array<Record<string, unknown>>) =>
            findings.filter((f) => f.ruleId === d.ruleId && f.file === d.file);
          const v02Hits = hits(asV02);
          const v03Hits = hits(asV03);
          // The deviation may only change the MESSAGE: the finding itself
          // must exist on both sides with identical ruleId, severity and
          // file, so a relaxation can never delete a finding by accident.
          expect(v02Hits, name).toHaveLength(1);
          expect(v03Hits, name).toHaveLength(1);
          expect({ ...v03Hits[0], message: undefined }, name).toEqual({
            ...v02Hits[0],
            message: undefined,
          });
          expect(v03Hits[0].message, name).not.toBe(v02Hits[0].message);
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
