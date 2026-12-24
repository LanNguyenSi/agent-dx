import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadBundle } from "../src/bundle.js";
import { runCheck } from "../src/cli.js";
import {
  sourcesFreshFutureRule,
  sourcesFreshRule,
} from "../src/rules/sources-fresh.js";
import {
  createTmpGitRepo,
  docContent,
  writeDoc,
  type TmpGitRepo,
} from "./git-helpers.js";

// The OKF v0.2 `generated: { by, at }` stamp against the freshness rules:
// `generated.at` is the effective stamp when present, `timestamp` remains
// the fallback, and a re-stamp that MOVES BETWEEN the two keys must be
// judged by the same effective stamp on BOTH sides of the commit boundary
// (the historical-blob side of the re-stamp check parses old blobs, so a
// helper that only learned `generated.at` on the current-file path would
// misjudge exactly the cases pinned below).

function writeV02Index(repo: TmpGitRepo, okfVersion = "0.2"): void {
  writeDoc(repo.dir, "bundle/index.md", { okf_version: okfVersion });
}

function bundleDirOf(repo: TmpGitRepo): string {
  return path.join(repo.dir, "bundle");
}

describe("v0.2 generated.at freshness", () => {
  let repo: TmpGitRepo;

  beforeEach(() => {
    repo = createTmpGitRepo();
  });

  afterEach(() => {
    repo.cleanup();
  });

  it("a v0.2 bundle with okf_version and generated.at checks clean", () => {
    repo.commitFile(
      "source.ts",
      "export const a = 1;\n",
      "2026-01-01T00:00:00Z",
    );
    writeV02Index(repo);
    writeDoc(repo.dir, "bundle/doc.md", {
      type: "concept",
      sources: ["source.ts"],
      generated: { by: "okf-kit/0.19.0", at: "2026-01-05T00:00:00Z" },
    });

    const result = runCheck(bundleDirOf(repo), { repoRoot: repo.dir });
    expect(result.findings).toEqual([]);
    expect(result.exitCode).toBe(0);
  });

  it("the same bundle checked with --spec v0.1 reports the version block again", () => {
    repo.commitFile(
      "source.ts",
      "export const a = 1;\n",
      "2026-01-01T00:00:00Z",
    );
    writeV02Index(repo);
    writeDoc(repo.dir, "bundle/doc.md", {
      type: "concept",
      sources: ["source.ts"],
      generated: { by: "okf-kit/0.19.0", at: "2026-01-05T00:00:00Z" },
    });

    const result = runCheck(bundleDirOf(repo), {
      repoRoot: repo.dir,
      spec: "v0.1",
    });
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      ruleId: "reserved-files-bare",
      severity: "error",
      file: "index.md",
    });
  });

  it("a stale generated.at gives exactly one STALE finding", () => {
    repo.commitFile(
      "source.ts",
      "export const a = 1;\n",
      "2026-01-06T00:00:00Z",
    );
    writeV02Index(repo);
    writeDoc(repo.dir, "bundle/doc.md", {
      type: "concept",
      sources: ["source.ts"],
      generated: { by: "okf-kit/0.19.0", at: "2026-01-05T00:00:00Z" },
    });

    const findings = sourcesFreshRule.run(
      loadBundle(bundleDirOf(repo), repo.dir),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      ruleId: "sources-fresh",
      severity: "warning",
    });
    expect(findings[0].message).toContain("STALE");
    // The compared stamp is `generated.at`, so the message names that key, not
    // the v0.1 `timestamp` key.
    expect(findings[0].message).toContain("after doc `generated.at`");
    expect(findings[0].message).not.toContain("doc timestamp");
  });

  it("a future generated.at gives exactly one FUTURE-DATED finding", () => {
    repo.commitFile(
      "source.ts",
      "export const a = 1;\n",
      "2025-12-15T00:00:00Z",
    );
    writeV02Index(repo);
    repo.commitFile(
      "bundle/doc.md",
      docContent({
        type: "concept",
        sources: ["source.ts"],
        generated: { by: "okf-kit/0.19.0", at: "2026-01-02T00:00:00Z" },
      }),
      "2026-01-01T00:00:00Z",
    );

    const findings = sourcesFreshFutureRule.run(
      loadBundle(bundleDirOf(repo), repo.dir),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      ruleId: "sources-fresh-future",
      severity: "warning",
    });
    expect(findings[0].message).toContain("FUTURE-DATED");
    expect(findings[0].message).toContain("FUTURE-DATED: doc `generated.at`");
    expect(findings[0].message).not.toContain("doc timestamp");
  });

  it.each(["0.2", "0.3"])(
    "a generated.at without an offset under okf_version %s is exactly one finding (the error, not the skip notice too)",
    (okfVersion) => {
      // The doc's source was committed at the very instant the designator-less
      // stamp resolves to (UTC-forced), so neither freshness rule adds
      // anything and the full runCheck must report the single generated-shape
      // error: the future rule's designator-less skip notice is suppressed
      // precisely because the error already names the same value.
      repo.commitFile(
        "source.ts",
        "export const a = 1;\n",
        "2026-01-05T00:00:00Z",
      );
      writeV02Index(repo, okfVersion);
      writeDoc(repo.dir, "bundle/doc.md", {
        type: "concept",
        sources: ["source.ts"],
        generated: { by: "okf-kit/0.19.0", at: "2026-01-05T00:00:00" },
      });

      const result = runCheck(bundleDirOf(repo), { repoRoot: repo.dir });
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]).toMatchObject({
        ruleId: "generated-shape",
        severity: "error",
        file: "doc.md",
      });
    },
  );

  it("differing timestamp and generated.at give exactly one finding, and generated.at is the stamp the rules read", () => {
    // The source predates generated.at (Jan 5) but NOT timestamp (Jan 10 is
    // even newer), so a fresh verdict under generated.at is fresh full
    // stop; the only finding is the divergence warning.
    repo.commitFile(
      "source.ts",
      "export const a = 1;\n",
      "2025-12-20T00:00:00Z",
    );
    writeV02Index(repo);
    writeDoc(repo.dir, "bundle/doc.md", {
      type: "concept",
      sources: ["source.ts"],
      timestamp: "2026-01-10T00:00:00Z",
      generated: { by: "okf-kit/0.19.0", at: "2026-01-05T00:00:00Z" },
    });

    const result = runCheck(bundleDirOf(repo), { repoRoot: repo.dir });
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      ruleId: "generated-shape",
      severity: "warning",
    });
    expect(result.findings[0].message).toContain("name different instants");
  });

  it("a re-stamp from timestamp to a LATER generated.at counts as a re-stamp on the co-commit path", () => {
    // Doc commit 1 stamps Jan 2 (timestamp), the source lands Jan 5, doc
    // commit 2 migrates the stamp to generated.at Jan 3 -- strictly later
    // than Jan 2 (a real forward move) but still before the source. The
    // re-stamp check must read Jan 3 from the CURRENT blob's generated.at
    // and Jan 2 from the PARENT blob's timestamp -- one effective stamp per
    // side, read from different keys -- and call it re-stamped.
    repo.commitFile(
      "source.ts",
      "export const a = 1;\n",
      "2026-01-05T00:00:00Z",
    );
    writeV02Index(repo);
    repo.commitFile(
      "bundle/doc.md",
      docContent({
        type: "concept",
        sources: ["source.ts"],
        timestamp: "2026-01-02T00:00:00Z",
      }),
      "2026-01-04T00:00:00Z",
    );
    repo.commitFile(
      "bundle/doc.md",
      docContent({
        type: "concept",
        sources: ["source.ts"],
        generated: { by: "okf-kit/0.19.0", at: "2026-01-03T00:00:00Z" },
      }),
      "2026-01-06T00:00:00Z",
    );

    const findings = sourcesFreshRule.run(
      loadBundle(bundleDirOf(repo), repo.dir),
    );
    expect(findings).toEqual([]);
  });

  it("a re-stamp from timestamp to an EARLIER generated.at is a backwards move, not a re-stamp", () => {
    // Without generated.at support on the historical-blob side the current
    // value would read as "no timestamp at all" and the doc would get a
    // no-valid-timestamp notice instead of its STALE + backwards verdict.
    repo.commitFile(
      "source.ts",
      "export const a = 1;\n",
      "2026-01-03T00:00:00Z",
    );
    writeV02Index(repo);
    repo.commitFile(
      "bundle/doc.md",
      docContent({
        type: "concept",
        sources: ["source.ts"],
        timestamp: "2026-01-05T00:00:00Z",
      }),
      "2026-01-04T00:00:00Z",
    );
    repo.commitFile(
      "bundle/doc.md",
      docContent({
        type: "concept",
        sources: ["source.ts"],
        generated: { by: "okf-kit/0.19.0", at: "2026-01-02T00:00:00Z" },
      }),
      "2026-01-06T00:00:00Z",
    );

    const findings = sourcesFreshRule.run(
      loadBundle(bundleDirOf(repo), repo.dir),
    );
    expect(findings).toHaveLength(2);
    const messages = findings.map((f) => f.message).join("\n");
    expect(messages).toContain("STALE");
    // The current stamp comes from `generated.at`, so the warning names
    // that key (as STALE does), not the `timestamp` the previous value
    // came from.
    expect(messages).toContain(
      "re-stamp moved backwards: `generated.at` 2026-01-05T00:00:00.000Z -> 2026-01-02T00:00:00.000Z in the doc's last commit",
    );
    expect(messages).not.toContain("re-stamp moved backwards: timestamp");
  });

  it("a re-stamp from an earlier `generated.at` back to `timestamp` names `timestamp` in the backwards warning", () => {
    // The reverse migration: the current stamp comes from `timestamp`,
    // so the warning keeps the plain `timestamp` wording byte for byte.
    repo.commitFile(
      "source.ts",
      "export const a = 1;\n",
      "2026-01-03T00:00:00Z",
    );
    writeV02Index(repo);
    repo.commitFile(
      "bundle/doc.md",
      docContent({
        type: "concept",
        sources: ["source.ts"],
        generated: { by: "okf-kit/0.19.0", at: "2026-01-05T00:00:00Z" },
      }),
      "2026-01-04T00:00:00Z",
    );
    repo.commitFile(
      "bundle/doc.md",
      docContent({
        type: "concept",
        sources: ["source.ts"],
        timestamp: "2026-01-02T00:00:00Z",
      }),
      "2026-01-06T00:00:00Z",
    );

    const findings = sourcesFreshRule.run(
      loadBundle(bundleDirOf(repo), repo.dir),
    );
    expect(findings).toHaveLength(2);
    const messages = findings.map((f) => f.message).join("\n");
    expect(messages).toContain(
      "re-stamp moved backwards: timestamp 2026-01-05T00:00:00.000Z -> 2026-01-02T00:00:00.000Z in the doc's last commit",
    );
  });

  it("a same-instant rewrite from timestamp into generated.at is a rewrite, not a re-stamp", () => {
    // Same instant, different key: the timestamp identity carries the
    // generated-at provenance prefix, so this is the same-instant
    // notice (the stamp was touched but never moved), not "restamped".
    repo.commitFile(
      "source.ts",
      "export const a = 1;\n",
      "2026-01-02T00:00:00Z",
    );
    writeV02Index(repo);
    repo.commitFile(
      "bundle/doc.md",
      docContent({
        type: "concept",
        sources: ["source.ts"],
        timestamp: "2026-01-01T00:00:00Z",
      }),
      "2026-01-01T12:00:00Z",
    );
    repo.commitFile(
      "bundle/doc.md",
      docContent({
        type: "concept",
        sources: ["source.ts"],
        generated: { by: "okf-kit/0.19.0", at: "2026-01-01T00:00:00Z" },
      }),
      "2026-01-03T00:00:00Z",
    );

    const findings = sourcesFreshRule.run(
      loadBundle(bundleDirOf(repo), repo.dir),
    );
    expect(findings).toHaveLength(2);
    const messages = findings.map((f) => f.message).join("\n");
    expect(messages).toContain("STALE");
    // The current stamp comes from `generated.at`, so the notice names
    // that key, not the `timestamp` the previous value came from.
    expect(messages).toContain(
      're-stamp did not move the `generated.at` forward: "2026-01-01T00:00:00Z" was rewritten as "2026-01-01T00:00:00Z" in the doc\'s last commit, but both name the same instant (2026-01-01T00:00:00.000Z), so this is not a re-verification',
    );
  });

  it("a same-instant rewrite from `generated.at` back to `timestamp` keeps the `timestamp` wording", () => {
    repo.commitFile(
      "source.ts",
      "export const a = 1;\n",
      "2026-01-02T00:00:00Z",
    );
    writeV02Index(repo);
    repo.commitFile(
      "bundle/doc.md",
      docContent({
        type: "concept",
        sources: ["source.ts"],
        generated: { by: "okf-kit/0.19.0", at: "2026-01-01T00:00:00Z" },
      }),
      "2026-01-01T12:00:00Z",
    );
    repo.commitFile(
      "bundle/doc.md",
      docContent({
        type: "concept",
        sources: ["source.ts"],
        timestamp: "2026-01-01T00:00:00Z",
      }),
      "2026-01-03T00:00:00Z",
    );

    const findings = sourcesFreshRule.run(
      loadBundle(bundleDirOf(repo), repo.dir),
    );
    expect(findings).toHaveLength(2);
    const messages = findings.map((f) => f.message).join("\n");
    expect(messages).toContain(
      're-stamp did not move the timestamp forward: "2026-01-01T00:00:00Z" was rewritten as "2026-01-01T00:00:00Z" in the doc\'s last commit, but both name the same instant (2026-01-01T00:00:00.000Z), so this is not a re-verification',
    );
  });

  it("falls back to timestamp when generated.at is absent (v0.2 bundle, timestamp-only doc)", () => {
    repo.commitFile(
      "source.ts",
      "export const a = 1;\n",
      "2026-01-06T00:00:00Z",
    );
    writeV02Index(repo);
    writeDoc(repo.dir, "bundle/doc.md", {
      type: "concept",
      sources: ["source.ts"],
      timestamp: "2026-01-05T00:00:00Z",
    });

    const findings = sourcesFreshRule.run(
      loadBundle(bundleDirOf(repo), repo.dir),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0].message).toContain("STALE");
    // A `timestamp`-stamped doc keeps the pre-existing "doc timestamp" wording
    // byte-for-byte, and is never renamed to `generated.at`.
    expect(findings[0].message).toContain("after doc timestamp");
    expect(findings[0].message).not.toContain("generated.at");
  });

  // OKF v0.3 section 5 admits a DATE-only stamp, and this package gives
  // `sources-fresh-future` a real verdict for it: the instant compared is
  // the start of that UTC day, so a date after the doc's commit day is
  // FUTURE-DATED and the commit day's own date is not. The comparison reads
  // the EFFECTIVE stamp, so the v0.1 `timestamp` key (no `generated` block)
  // gets the same verdict as `generated.at` -- the `timestamp`-key rows pin
  // that. v0.1 and v0.2 keep skipping such a stamp (silently for
  // `generated.at`, since `generated-shape` reports it as an error there,
  // with the skip notice for a v0.1 `timestamp`), quoted or native-spelled
  // alike; a value that names no instant is no comparison under any version.
  // Month 13 never reached an instant even before `dayStartUtcMs` existed
  // (`Date.parse` answers it with NaN), while February 30 is what pins that
  // round trip: without it `Date.parse` rolls the value to March 2, and the
  // v0.2 `timestamp` row below would then get the skip notice of an ordinary
  // designator-less value instead of leaving through the no-instant exit that
  // `sources-fresh`' `no valid timestamp` notice reports (D-006). A real leap
  // day stays valid.
  // The doc's own commit is pinned at 2026-01-05T12:00:00Z in every row,
  // so "that day" (00:00 before the commit -> not future) and "the day
  // after" (00:00 after the commit + skew -> future) are exact boundaries.
  function dateOnlyDoc(
    atLine: string,
    by = "okf-kit/0.26.0",
    stampKey: "generated" | "timestamp" = "generated",
  ): string {
    const stamp =
      stampKey === "generated"
        ? ["generated:", `  by: ${by}`, `  at: ${atLine}`]
        : [`timestamp: ${atLine}`];
    return [
      "---",
      "type: concept",
      "sources: [source.ts]",
      ...stamp,
      "---",
      "",
      "# Doc",
      "",
    ].join("\n");
  }

  it.each([
    {
      okfVersion: "0.2",
      stampKey: "generated",
      atLine: '"2026-01-05"',
      verdict: "clean",
    },
    {
      okfVersion: "0.2",
      stampKey: "generated",
      atLine: '"2026-01-06"',
      verdict: "clean",
    },
    {
      okfVersion: "0.2",
      stampKey: "generated",
      atLine: '"2026-13-45"',
      verdict: "clean",
    },
    {
      okfVersion: "0.3",
      stampKey: "generated",
      atLine: '"2026-01-05"',
      verdict: "clean",
    },
    {
      okfVersion: "0.3",
      stampKey: "generated",
      atLine: '"2026-01-06"',
      verdict: "future",
    },
    {
      okfVersion: "0.3",
      stampKey: "generated",
      atLine: "2026-01-05",
      verdict: "clean",
    },
    {
      okfVersion: "0.3",
      stampKey: "generated",
      atLine: "2026-01-06",
      verdict: "future",
    },
    {
      okfVersion: "0.3",
      stampKey: "generated",
      atLine: '"2026-13-45"',
      verdict: "clean",
    },
    {
      okfVersion: "0.3",
      stampKey: "generated",
      atLine: '"2026-02-30"',
      verdict: "clean",
    },
    {
      okfVersion: "0.3",
      stampKey: "generated",
      atLine: '"2028-02-29"',
      verdict: "future",
    },
    {
      okfVersion: "0.3",
      stampKey: "timestamp",
      atLine: '"2026-01-06"',
      verdict: "future",
    },
    {
      okfVersion: "0.3",
      stampKey: "timestamp",
      atLine: '"2026-01-05"',
      verdict: "clean",
    },
    {
      okfVersion: "0.2",
      stampKey: "timestamp",
      atLine: '"2026-01-06"',
      verdict: "notice",
    },
    {
      okfVersion: "0.2",
      stampKey: "timestamp",
      atLine: '"2026-02-30"',
      verdict: "clean",
    },
  ])(
    "okf_version $okfVersion with $stampKey `at/stamp: $atLine` gives a $verdict verdict",
    ({ okfVersion, stampKey, atLine, verdict }) => {
      repo.commitFile(
        "source.ts",
        "export const a = 1;\n",
        "2026-01-01T00:00:00Z",
      );
      writeV02Index(repo, okfVersion);
      repo.commitFile(
        "bundle/doc.md",
        dateOnlyDoc(
          atLine,
          "okf-kit/0.26.0",
          stampKey as "generated" | "timestamp",
        ),
        "2026-01-05T12:00:00Z",
      );

      const findings = sourcesFreshFutureRule.run(
        loadBundle(bundleDirOf(repo), repo.dir),
      );
      if (verdict === "clean") {
        expect(findings).toHaveLength(0);
        return;
      }
      expect(findings).toHaveLength(1);
      if (verdict === "future") {
        expect(findings[0]).toMatchObject({
          ruleId: "sources-fresh-future",
          severity: "warning",
        });
        expect(findings[0].message).toContain("FUTURE-DATED");
        // The message names the key the compared effective stamp came from:
        // `generated.at` for a generated-key doc, `timestamp` for a
        // timestamp-key doc.
        const stampWord =
          stampKey === "generated" ? "`generated.at`" : "timestamp";
        expect(findings[0].message).toContain(
          `FUTURE-DATED: doc ${stampWord} `,
        );
        // The date-only stamp is compared as 00:00:00.000Z of its own day.
        expect(findings[0].message).toContain(
          `${atLine.replaceAll('"', "")}T00:00:00.000Z`,
        );
      } else {
        expect(findings[0]).toMatchObject({
          ruleId: "sources-fresh-future",
          severity: "notice",
        });
        expect(findings[0].message).toContain("future-dated check skipped");
      }
    },
  );

  // The STALE-path counterpart of the table above: an impossible DATE-only
  // stamp must never be judged through the day `Date.parse` rolls it into.
  // `stampValueToMs` (src/util.ts) reads every date-only effective stamp
  // through `dayStartUtcMs`'s round trip under EVERY spec version (D-006), so
  // `sources-fresh` reports such a doc with the same `no valid timestamp`
  // notice it gives an unparseable one -- never STALE against the rolled day
  // (the row whose source lands on 2026-03-05 or 2026-05-04), and never clean
  // either, which is what it used to read whenever the source predated the
  // rolled day (the rows whose source is committed on 2026-01-15).
  // `generated.at` is the effective stamp when present, so the
  // same value spelled in the v0.2 key gets the same notice, under v0.2 (where
  // `generated-shape` separately errors on the date-only shape -- a different
  // rule, not run here) as under v0.3 (where the shape itself is admitted).
  // The valid control rows pin the other half: a real date-only day -- quoted
  // or native, including a leap day -- keeps naming its UTC day start and
  // still gets a STALE or a fresh verdict, exactly as before.
  it.each([
    {
      okfVersion: "0.3",
      stampKey: "generated",
      atLine: '"2026-02-30"',
      sourceCommit: "2026-01-15T00:00:00Z",
      verdict: "notice",
    },
    {
      okfVersion: "0.2",
      stampKey: "generated",
      atLine: '"2026-02-30"',
      sourceCommit: "2026-01-15T00:00:00Z",
      verdict: "notice",
    },
    {
      okfVersion: "0.3",
      stampKey: "generated",
      atLine: '"2026-04-31"',
      sourceCommit: "2026-05-04T00:00:00Z",
      verdict: "notice",
    },
    {
      okfVersion: "0.3",
      stampKey: "generated",
      atLine: "2025-02-29",
      sourceCommit: "2025-03-04T00:00:00Z",
      verdict: "notice",
    },
    {
      okfVersion: "0.3",
      stampKey: "timestamp",
      atLine: '"2026-02-30"',
      sourceCommit: "2026-03-05T00:00:00Z",
      verdict: "notice",
    },
    {
      okfVersion: "0.3",
      stampKey: "generated",
      atLine: '"2028-02-29"',
      sourceCommit: "2028-03-01T00:00:00Z",
      verdict: "stale",
    },
    {
      okfVersion: "0.2",
      stampKey: "generated",
      atLine: '"2026-01-05"',
      sourceCommit: "2026-01-01T00:00:00Z",
      verdict: "clean",
    },
  ])(
    "sources-fresh on okf_version $okfVersion with $stampKey `at/stamp: $atLine` gives a $verdict verdict",
    ({ okfVersion, stampKey, atLine, sourceCommit, verdict }) => {
      repo.commitFile("source.ts", "export const a = 1;\n", sourceCommit);
      writeV02Index(repo, okfVersion);
      repo.commitFile(
        "bundle/doc.md",
        dateOnlyDoc(
          atLine,
          "okf-kit/0.26.0",
          stampKey as "generated" | "timestamp",
        ),
        "2026-01-05T12:00:00Z",
      );

      const findings = sourcesFreshRule.run(
        loadBundle(bundleDirOf(repo), repo.dir),
      );

      if (verdict === "notice") {
        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({
          ruleId: "sources-fresh",
          severity: "notice",
          file: "doc.md",
        });
        expect(findings[0].message).toContain("no valid timestamp");
        expect(findings[0].message).not.toContain("STALE");
        return;
      }
      if (verdict === "stale") {
        expect(findings).toHaveLength(1);
        expect(findings[0].message).toContain("STALE");
        const stampWord =
          stampKey === "generated" ? "`generated.at`" : "timestamp";
        expect(findings[0].message).toContain(`after doc ${stampWord} `);
        expect(findings[0].message).toContain(
          `${atLine.replaceAll('"', "")}T00:00:00.000Z`,
        );
        return;
      }
      expect(findings).toEqual([]);
    },
  );

  it("a v0.3 bundle with a date-only generated.at and a team:x actor checks clean", () => {
    repo.commitFile(
      "source.ts",
      "export const a = 1;\n",
      "2026-01-01T00:00:00Z",
    );
    writeV02Index(repo, "0.3");
    repo.commitFile(
      "bundle/doc.md",
      dateOnlyDoc('"2026-01-05"', "team:x"),
      "2026-01-05T12:00:00Z",
    );

    const result = runCheck(bundleDirOf(repo), { repoRoot: repo.dir });
    expect(result.findings).toEqual([]);
    expect(result.exitCode).toBe(0);
  });

  it("the same bundle declared as v0.2 reports the date-only stamp (error) and team:x (warning)", () => {
    repo.commitFile(
      "source.ts",
      "export const a = 1;\n",
      "2026-01-01T00:00:00Z",
    );
    writeV02Index(repo, "0.2");
    repo.commitFile(
      "bundle/doc.md",
      dateOnlyDoc('"2026-01-05"', "team:x"),
      "2026-01-05T12:00:00Z",
    );

    const result = runCheck(bundleDirOf(repo), { repoRoot: repo.dir });
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0]).toMatchObject({
      ruleId: "generated-shape",
      severity: "warning",
    });
    expect(result.findings[0].message).toContain("generated.by `team:x`");
    expect(result.findings[1]).toMatchObject({
      ruleId: "generated-shape",
      severity: "error",
    });
    expect(result.findings[1].message).toContain("no explicit UTC designator");
  });
});
