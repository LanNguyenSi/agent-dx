import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadBundle } from "../src/bundle.js";
import {
  citationsResolveRule,
  computeFencedSpans,
} from "../src/rules/citations-resolve.js";
import { proseLineReferencesRule } from "../src/rules/prose-line-references.js";
import type { Finding } from "../src/types.js";
import { FIXTURES_DIR, loadFixture, runCli } from "./helpers.js";

/**
 * Ported from agent-grounding's `scripts/okf-citations-resolve.test.mjs`
 * (PR #185, node:test) to vitest, exercising `citationsResolveRule` (a
 * `Rule`, not the original's standalone `run(root)`) against equivalent
 * fixtures. Fixture roots double as the "repo root" for path resolution,
 * matching the original tests' FIXTURE_ROOT / CONT_FIXTURE_ROOT split:
 *   - test/fixtures/citations-resolve-main/ (docs/okf/sample.md + src/):
 *     one good citation plus one drifted citation per warn rule.
 *   - test/fixtures/citations-resolve-continuations/ (its own docs/okf +
 *     src/): the three continuation-citation forms.
 * Not ported: the original's parseArgs tests. Those exercised the
 * standalone script's own `--root`/`--json`/`--fail-on-warn` argument
 * parser, which has no equivalent here; citations-resolve is a Rule
 * plugged into okf-kit's existing `check` command and its existing
 * `--repo-root`/`--json`/`--strict` flags, unchanged.
 */

const MAIN_ROOT = path.join(FIXTURES_DIR, "citations-resolve-main");
const CONT_ROOT = path.join(FIXTURES_DIR, "citations-resolve-continuations");
const SHORT_FORM_ROOT = path.join(FIXTURES_DIR, "citations-resolve-short-form");
const ANCHOR_ROOT = path.join(FIXTURES_DIR, "citations-resolve-anchor");
const ANCHOR2_ROOT = path.join(FIXTURES_DIR, "citations-resolve-anchor2");
const ANCHOR_MALFORMED_ROOT = path.join(
  FIXTURES_DIR,
  "citations-resolve-anchor-malformed",
);
const HEADING_SECTION_ROOT = path.join(
  FIXTURES_DIR,
  "citations-resolve-heading-section",
);

function loadMain() {
  return loadFixture("citations-resolve-main/docs/okf", MAIN_ROOT);
}

function loadCont() {
  return loadFixture("citations-resolve-continuations/docs/okf", CONT_ROOT);
}

function loadShortForm() {
  return loadFixture("citations-resolve-short-form/docs/okf", SHORT_FORM_ROOT);
}

function loadAnchor() {
  return loadFixture("citations-resolve-anchor/docs/okf", ANCHOR_ROOT);
}

function loadAnchor2() {
  return loadFixture("citations-resolve-anchor2/docs/okf", ANCHOR2_ROOT);
}

function loadAnchorMalformed() {
  return loadFixture(
    "citations-resolve-anchor-malformed/docs/okf",
    ANCHOR_MALFORMED_ROOT,
  );
}

function loadHeadingSection() {
  return loadFixture(
    "citations-resolve-heading-section/docs/okf",
    HEADING_SECTION_ROOT,
  );
}

/** A finding's message always starts with `` `<citation>`: `` (see pushDrift/pushAmbiguous). */
function findingFor(
  findings: Finding[],
  citation: string,
): Finding | undefined {
  const prefix = `\`${citation}\`: `;
  return findings.find((f) => f.message.startsWith(prefix));
}

describe("citations-resolve", () => {
  it("scans the fixture doc and returns all five expected findings, no false positives", () => {
    const ctx = loadMain();
    expect(ctx.docs.map((d) => d.relPath)).toEqual(["sample.md"]);

    const findings = citationsResolveRule.run(ctx);
    expect(findings).toHaveLength(5);
    expect(findings.every((f) => f.severity === "warning")).toBe(true);
  });

  it("good citation on real, non-blank content produces no finding", () => {
    const findings = citationsResolveRule.run(loadMain());
    expect(findingFor(findings, "src/target.ts:1")).toBeUndefined();
  });

  it("drifted citation landing on a blank line is flagged blank-start-line", () => {
    const findings = citationsResolveRule.run(loadMain());
    const f = findingFor(findings, "src/target.ts:4");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[blank-start-line]");
    expect(f?.detail).toBe("resolvedTo: src/target.ts");
  });

  it("citation landing on a lone closing brace is flagged closing-brace-start-line", () => {
    const findings = citationsResolveRule.run(loadMain());
    const f = findingFor(findings, "src/target.ts:3");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[closing-brace-start-line]");
  });

  it("citation past end of file is flagged range-exceeds-file", () => {
    const findings = citationsResolveRule.run(loadMain());
    const f = findingFor(findings, "src/target.ts:50");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[range-exceeds-file]");
  });

  it("citation into a nonexistent file is flagged missing-file", () => {
    const findings = citationsResolveRule.run(loadMain());
    const f = findingFor(findings, "does-not-exist.ts:1");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[missing-file]");
    expect(f?.detail).toBeUndefined();
  });

  it("markdown target only gets the blank-start-line check, not closing-brace", () => {
    const findings = citationsResolveRule.run(loadMain());
    const f = findingFor(findings, "src/note.md:1");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[blank-start-line]");
  });

  it("negative control: a citation manually corrected to the real post-drift line resolves clean", () => {
    // `src/target.ts:4` (blank) is the drifted citation in the main fixture;
    // the content that actually moved there sits at line 5 (`export
    // function bar() {`). A disposable fixture citing line 5 instead must
    // produce no finding for that citation, confirming the rule reacts to
    // the cited line's real content rather than a fixed offset from the
    // drifted fixture.
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-negctl-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "src/target.ts"),
        [
          "export function foo() {",
          "  return 1;",
          "}",
          "",
          "export function bar() {",
          "  return 2;",
          "}",
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/sample.md"),
        [
          "---",
          "type: reference",
          "sources:",
          "  - src/target.ts",
          "---",
          "",
          "Corrected citation: `src/target.ts:5`.",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);
      expect(findingFor(findings, "src/target.ts:5")).toBeUndefined();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // -- Continuation citations (`:N`, -`M`/–`M`, (`N`)) -----------------------

  it("continuations: fresh single-line continuation on real content produces no finding", () => {
    const findings = citationsResolveRule.run(loadCont());
    expect(
      findingFor(findings, "src/target.ts:2 (continuation)"),
    ).toBeUndefined();
  });

  it("continuations: fresh single-line continuation landing on a blank line is flagged", () => {
    const findings = citationsResolveRule.run(loadCont());
    const f = findingFor(findings, "src/target.ts:4 (continuation)");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[blank-start-line]");
    expect(f?.detail).toBe("resolvedTo: src/target.ts");
  });

  it("continuations: dash-form range end landing on a closing brace is NOT flagged (legitimate range end)", () => {
    const findings = citationsResolveRule.run(loadCont());
    expect(
      findingFor(findings, "src/target.ts:1-3 (continuation)"),
    ).toBeUndefined();
  });

  it("continuations: colon-form range end landing on a closing brace is NOT flagged (legitimate range end)", () => {
    const findings = citationsResolveRule.run(loadCont());
    expect(
      findingFor(findings, "src/target.ts:5-7 (continuation)"),
    ).toBeUndefined();
  });

  it("continuations: dash-form range end past the end of file is flagged range-exceeds-file", () => {
    const findings = citationsResolveRule.run(loadCont());
    const f = findingFor(findings, "src/target.ts:1-50 (continuation)");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[range-exceeds-file]");
  });

  it("continuations: paren-form fresh continuation on a closing brace IS flagged (not an extension)", () => {
    const findings = citationsResolveRule.run(loadCont());
    const f = findingFor(findings, "src/target.ts:3 (continuation)");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[closing-brace-start-line]");
  });

  it("continuations: a citedPath with a '..' segment is rejected without being resolved", () => {
    const findings = citationsResolveRule.run(loadCont());
    const f = findingFor(findings, "../evil.ts:1");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[path-traversal-rejected]");
    expect(f?.detail).toBeUndefined();
  });

  it("continuations: a continuation right after a rejected citation is silently skipped, not misattributed", () => {
    const findings = citationsResolveRule.run(loadCont());
    // The doc's trailing `:4` immediately follows the rejected
    // `../evil.ts:1` citation, which resets `governing` to null. Deliberately
    // the blank line in src/target.ts, not real content: if the reset didn't
    // happen, `:4` would wrongly inherit the still-set src/target.ts
    // governing from the earlier `src/target.ts:1` citation and produce a
    // SECOND "blank-start-line" finding for this exact citation -- an
    // earlier, unrelated fixture paragraph legitimately produces one finding
    // with this exact citation string, so the count must stay at exactly
    // one, not grow to two.
    const matches = findings.filter((f) =>
      f.message.startsWith("`src/target.ts:4 (continuation)`: "),
    );
    expect(matches).toHaveLength(1);
    expect(findings).toHaveLength(7);
  });

  it("continuations: a full citation with an inverted embedded range (end before start) is flagged inverted-range", () => {
    const findings = citationsResolveRule.run(loadCont());
    const f = findingFor(findings, "src/target.ts:5-3");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[inverted-range]");
  });

  it("continuations: a cont-ext atom extending a range to before its start is flagged inverted-range, not silently accepted", () => {
    const findings = citationsResolveRule.run(loadCont());
    // Before the range-bound-only fix (ported from the original), cont-ext
    // re-ran the full checkTarget against the (real-content) start line and
    // never checked the range's own shape at all, so an inverted split
    // range like this one silently passed with no finding.
    const f = findingFor(findings, "src/target.ts:5-3 (continuation)");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[inverted-range]");
  });

  it("continuations: a cont-ext atom extending a blank-start range does not re-flag the already-reported start line", () => {
    const findings = citationsResolveRule.run(loadCont());
    // `src/target.ts:4`-`6`: the full citation "4" alone already reports
    // blank-start-line. The cont-ext "6" extension must not re-run the full
    // start-line check against the same blank line 4 and report it a second
    // time as "src/target.ts:4-6 (continuation)".
    expect(
      findingFor(findings, "src/target.ts:4-6 (continuation)"),
    ).toBeUndefined();
    const startFindings = findings.filter((f) =>
      f.message.startsWith("`src/target.ts:4`: "),
    );
    expect(startFindings).toHaveLength(1);
    expect(startFindings[0].message).toContain("[blank-start-line]");
  });

  it("continuations fixture: exactly the seven expected findings, no extras", () => {
    const ctx = loadCont();
    expect(ctx.docs.map((d) => d.relPath)).toEqual(["continuations.md"]);

    const findings = citationsResolveRule.run(ctx);
    expect(findings).toHaveLength(7);
    expect(findings.filter((f) => f.severity === "notice")).toHaveLength(0);
  });

  // -- EXCLUDED_DIRS: this rule's own fixtures never pollute basename search -

  it("EXCLUDED_DIRS: a decoy file inside a directory named like the fixtures dir is never picked up by the repo-wide basename search", () => {
    // Without excluding a directory named `okf-citations-resolve-fixtures`,
    // the bare-basename citation below would resolve ambiguously (two
    // `shared.ts` files under tmpRoot): the real target under src/, and a
    // decoy under a directory sharing the excluded fixtures directory name.
    // With the exclusion, only the real target is found, so resolution is
    // clean (no finding, nothing ambiguous).
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-excldirs-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
      fs.mkdirSync(
        path.join(tmpRoot, "scripts/okf-citations-resolve-fixtures"),
        {
          recursive: true,
        },
      );
      fs.writeFileSync(
        path.join(tmpRoot, "src/shared.ts"),
        "export const x = 1;\n",
      );
      fs.writeFileSync(
        path.join(tmpRoot, "scripts/okf-citations-resolve-fixtures/shared.ts"),
        "export const decoy = 1;\n",
      );
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "title: Excluded-dir fixture",
          "---",
          "",
          "Bare-basename citation resolved via repo-wide search: `shared.ts:1`.",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);
      expect(findings).toHaveLength(0);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // -- repoRoot handling --------------------------------------------------

  it("emits exactly one bundle-level notice when repoRoot is not a git work tree", () => {
    const plainDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-kit-citations-plain-"),
    );
    try {
      fs.writeFileSync(
        path.join(plainDir, "doc.md"),
        ["---", "type: reference", "---", "", "`src/x.ts:1`.", ""].join("\n"),
      );

      const ctx = loadBundle(plainDir, undefined);
      const findings = citationsResolveRule.run(ctx);

      expect(findings).toHaveLength(1);
      expect(findings[0].ruleId).toBe("citations-resolve");
      expect(findings[0].severity).toBe("notice");
      expect(findings[0].message).toContain("not inside a git work tree");
    } finally {
      fs.rmSync(plainDir, { recursive: true, force: true });
    }
  });

  it("finds zero violations on a bundle with no citations", () => {
    // valid-bundle's docs contain no `path:N` citations at all, so this is
    // clean regardless of repo root; repoRoot is still passed (a real dir)
    // since an unset one short-circuits to the "skipped" notice above.
    const ctx = loadFixture("valid-bundle", FIXTURES_DIR);
    expect(citationsResolveRule.run(ctx)).toEqual([]);
  });

  // -- unresolved-ambiguous coverage ---------------------------------------

  it("unresolved-ambiguous: two same-basename candidates produce a notice tagged [unresolved-ambiguous] with candidates in detail, and --strict alone does not fail on it", () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-ambig-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src/a"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src/b"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "src/a/shared.ts"),
        "export const a = 1;\n",
      );
      fs.writeFileSync(
        path.join(tmpRoot, "src/b/shared.ts"),
        "export const b = 1;\n",
      );
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "title: Ambiguous-basename fixture",
          "---",
          "",
          "Bare-basename citation with two same-named candidates: `shared.ts:1`.",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);
      const f = findingFor(findings, "shared.ts:1");
      expect(f).toBeDefined();
      expect(f?.severity).toBe("notice");
      expect(f?.message).toContain("[unresolved-ambiguous]");
      expect(f?.detail).toMatch(/^candidates: /);
      expect(f?.detail).toContain("src/a/shared.ts");
      expect(f?.detail).toContain("src/b/shared.ts");

      // runCheck's exitCode only counts errors, and warnings under
      // --strict (see cli.ts): a notice never counts toward either, so a
      // bundle whose only finding is this unresolved-ambiguous notice must
      // still exit 0 even with --strict.
      const strictRun = runCli([
        "check",
        path.join(tmpRoot, "docs/okf"),
        "--repo-root",
        tmpRoot,
        "--strict",
      ]);
      expect(strictRun.status).toBe(0);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("leading-slash source: a `sources` entry spelled `/src/a/shared.ts` is repo-relative and disambiguates a bare-basename citation", () => {
    // The doc's `sources` entry is the first resolution step for a
    // citation it matches. A leading slash is repo-relative there, exactly
    // as sources-shape and docs-for resolve it, never the filesystem root.
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-slashsrc-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src/a"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src/b"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "src/a/shared.ts"),
        "export const a = 1;\nexport const a2 = 2;\n",
      );
      fs.writeFileSync(
        path.join(tmpRoot, "src/b/shared.ts"),
        "export const b = 1;\n",
      );
      const writeDocWithSource = (source: string): void => {
        fs.writeFileSync(
          path.join(tmpRoot, "docs/okf/doc.md"),
          [
            "---",
            "type: reference",
            "title: Leading-slash source fixture",
            "sources:",
            `  - ${source}`,
            "---",
            "",
            "Bare-basename citation of the second line: `shared.ts:2`.",
            "",
          ].join("\n"),
        );
      };

      writeDocWithSource("/src/a/shared.ts");
      const findings = citationsResolveRule.run(
        loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot),
      );
      expect(findingFor(findings, "shared.ts:2")).toBeUndefined();

      // Control: the same spelling pointing at the one-line file resolves
      // there too, so the citation now runs past the end of that file.
      writeDocWithSource("/src/b/shared.ts");
      const controlFindings = citationsResolveRule.run(
        loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot),
      );
      const f = findingFor(controlFindings, "shared.ts:2");
      expect(f).toBeDefined();
      expect(f?.message).not.toContain("[unresolved-ambiguous]");
      expect(f?.detail).toBe("resolvedTo: src/b/shared.ts");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // -- unreadable target -----------------------------------------------

  const isUnsupportedForChmod =
    process.platform === "win32" || process.getuid?.() === 0;

  it.skipIf(isUnsupportedForChmod)(
    "unreadable target: a chmod 000 file is reported as a notice tagged [unreadable-target] with the OS error code in detail, not a thrown error",
    () => {
      const tmpRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), "okf-citations-resolve-unreadable-"),
      );
      const targetPath = path.join(tmpRoot, "src/secret.ts");
      try {
        fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
        fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
        fs.writeFileSync(targetPath, "export const a = 1;\n");
        fs.chmodSync(targetPath, 0o000);
        fs.writeFileSync(
          path.join(tmpRoot, "docs/okf/doc.md"),
          [
            "---",
            "type: reference",
            "title: Unreadable-target fixture",
            "sources:",
            "  - src/secret.ts",
            "---",
            "",
            "Citation into a file this process cannot read: `src/secret.ts:1`.",
            "",
          ].join("\n"),
        );

        const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
        const findings = citationsResolveRule.run(ctx);
        const f = findingFor(findings, "src/secret.ts:1");
        expect(f).toBeDefined();
        expect(f?.severity).toBe("notice");
        expect(f?.message).toContain("[unreadable-target]");
        expect(f?.detail).toContain("errorCode:");
      } finally {
        fs.chmodSync(targetPath, 0o644); // restore so rmSync can clean up
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
  );

  // -- root-README shadowing ---------------------------------------------

  it("path resolution: a bare filename citation prefers the nearest ancestor directory over a same-named file at the repo root (shadowing)", () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-shadow-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "packages/pkg/docs/okf"), {
        recursive: true,
      });
      // Root-level README.md: short, so a wrong resolution here would trip
      // range-exceeds-file for a citation meant for the package README.
      fs.writeFileSync(
        path.join(tmpRoot, "README.md"),
        Array.from({ length: 5 }, (_, i) => `root line ${i + 1}`).join("\n") +
          "\n",
      );
      // Package-level README.md: long enough to cover the cited range.
      fs.writeFileSync(
        path.join(tmpRoot, "packages/pkg/README.md"),
        Array.from({ length: 20 }, (_, i) => `pkg line ${i + 1}`).join("\n") +
          "\n",
      );
      fs.writeFileSync(
        path.join(tmpRoot, "packages/pkg/docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "title: README shadowing fixture",
          "---",
          "",
          "Bare filename citation meaning this package's own README: `README.md:10-12`.",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(
        path.join(tmpRoot, "packages/pkg/docs/okf"),
        tmpRoot,
      );
      const findings = citationsResolveRule.run(ctx);
      expect(findingFor(findings, "README.md:10-12")).toBeUndefined();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // -- hard-wrapped path in prose ----------------------------------------

  it("hard-wrapped prose: a filename split across a line break by the wrap does not produce a phantom missing-file citation for its tail", () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-wrap-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "src/run-state-lifecycle-and-markers.md"),
        "line 1\nline 2\n",
      );
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "title: Hard-wrap fixture",
          "---",
          "",
          "See the details in src/run-state-lifecycle-and-",
          "markers.md:1 for more.",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);
      // Without the guard, CITATION_RE matches the phantom tail
      // "markers.md:1" on its own (a bare filename that does not exist)
      // and reports it as missing-file.
      expect(findingFor(findings, "markers.md:1")).toBeUndefined();
      expect(findings).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

/**
 * Short-form (paragraph-bound) citations: a bare (no backtick) colon-range
 * `:N-M`, collected only when serial-connective-gated (see
 * isSerialConnectivePreceded), bound unconditionally to the last full
 * `path:N-M` citation named earlier in the same paragraph (see
 * citations-resolve.ts's "Short-form citations" doc block). The bare
 * paren-form `(N-M)` is not collected at all -- see that doc block for
 * why. Fixture: test/fixtures/citations-resolve-short-form/
 * (docs/okf/short-form.md + src/target.test.ts, src/note.md).
 */
describe("citations-resolve: short-form citations", () => {
  it("AC1: a comma-gated short-form citation binds to the last-named target and resolves cleanly on real content", () => {
    const findings = citationsResolveRule.run(loadShortForm());
    expect(
      findingFor(findings, "src/target.test.ts:9-13 (short-form)"),
    ).toBeUndefined();
  });

  it("AC2: a paren-gated short-form range into a test file starting on a non-describe/it line is flagged test-range-start-not-head", () => {
    const findings = citationsResolveRule.run(loadShortForm());
    const f = findingFor(findings, "src/target.test.ts:5-6 (short-form)");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("warning");
    expect(f?.message).toContain("[test-range-start-not-head]");
  });

  it('AC2: a paren-gated short-form range into a test file ending on a line that is not a matching "});" is flagged test-range-end-not-closing, as a NOTICE (correct start, plausibly a deliberate partial citation)', () => {
    const findings = citationsResolveRule.run(loadShortForm());
    const f = findingFor(findings, "src/target.test.ts:4-5 (short-form)");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("notice");
    expect(f?.message).toContain("[test-range-end-not-closing]");
  });

  it("a comma-gated short-form citation with a bad start line IS held to the test-file describe/it boundary check", () => {
    // `:11-11` cites a single content line inside the second describe/it
    // block that is not itself a describe/it head -- sampling this rule's
    // own dogfood corpus showed whole-block citations shifted by a
    // constant offset, not a "detail location" convention -- a wrong
    // start line is strong drift evidence, so it is a warning.
    const findings = citationsResolveRule.run(loadShortForm());
    const f = findingFor(findings, "src/target.test.ts:11-11 (short-form)");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("warning");
    expect(f?.message).toContain("[test-range-start-not-head]");
  });

  it("colon-form short-form range whose block-boundary drifted onto ordinary content is flagged (shape: a sub-block citation shifted by a constant offset, nested inside a wider compound-list citation)", () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-colon-drift-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "src/target.test.ts"),
        [
          'import { describe, expect, it } from "vitest";',
          "",
          'describe("alpha", () => {',
          '  it("does a", () => {',
          "    expect(1).toBe(1);",
          "  });",
          "});",
          "",
          'describe("beta", () => {',
          '  it("does b", () => {',
          "    expect(2).toBe(2);",
          "  });",
          "});",
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "sources:",
          "  - src/target.test.ts",
          "---",
          "",
          "Names the target once: `src/target.test.ts:3-13`, covering both",
          "blocks below in one compound list; the second block's own sub-",
          "citation is shifted +2 by a formatter run, landing inside it",
          "instead of on its head, :5-9.",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);
      const f = findingFor(findings, "src/target.test.ts:5-9 (short-form)");
      expect(f).toBeDefined();
      expect(f?.severity).toBe("warning");
      expect(f?.message).toContain("[test-range-start-not-head]");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("a short-form citation with no full citation earlier in its own paragraph is reported short-form-unbound, as a NOTICE, not silently skipped", () => {
    const findings = citationsResolveRule.run(loadShortForm());
    const f = findingFor(findings, "99-101 (short-form)");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("notice");
    expect(f?.message).toContain(
      "no full `path:N` citation earlier in this paragraph to bind to",
    );
    expect(f?.message).toContain("[short-form-unbound]");
  });

  it("markdown target: a short-form range whose boundary lines are real prose produces no notice", () => {
    const findings = citationsResolveRule.run(loadShortForm());
    expect(
      findingFor(findings, "src/note.md:2-4 (short-form)"),
    ).toBeUndefined();
  });

  it("markdown target: a short-form range starting on a bare bracket line is a NOTICE, not a warning", () => {
    const findings = citationsResolveRule.run(loadShortForm());
    const f = findingFor(findings, "src/note.md:1-3 (short-form)");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("notice");
    expect(f?.message).toContain("[markdown-range-boundary-bracket-or-fence]");
  });

  it("the fixture doc produces exactly the five expected findings, no extras", () => {
    // (5-6) test-range-start-not-head [warning], (4-5) test-range-end-not-closing
    // [notice], :11-11 test-range-start-not-head [warning], (99-101)
    // short-form-unbound [notice], note.md (1-3) markdown-range-boundary
    // -bracket-or-fence [notice].
    const findings = citationsResolveRule.run(loadShortForm());
    expect(findings).toHaveLength(5);
    expect(findings.filter((f) => f.severity === "warning")).toHaveLength(2);
    expect(findings.filter((f) => f.severity === "notice")).toHaveLength(3);
  });

  it("paragraph boundary: a short-form citation in a LATER paragraph does not inherit an earlier paragraph's target", () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-shortform-paragraph-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "src/target.ts"),
        ["line one", "line two", "line three", ""].join("\n"),
      );
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "sources:",
          "  - src/target.ts",
          "---",
          "",
          "First paragraph names the target: `src/target.ts:1-2`.",
          "",
          "Second, later paragraph never names a target of its own: (:1-2).",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);
      const f = findingFor(findings, "1-2 (short-form)");
      expect(f).toBeDefined();
      expect(f?.message).toContain("[short-form-unbound]");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("AC1 negative control: a short-form citation shifted by +2 from its correct line lands on a closing brace and is flagged", () => {
    // Simulates the shape this rule closes: a formatter run shifts
    // a short-form citation's target lines with no file name attached to
    // re-anchor it. The correct citation here would be `(:1-2)` (the
    // function signature and its body); shifted +2 it now reads `(:3-4)`,
    // landing on the closing brace and the following blank line.
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-shortform-shift-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "src/target.ts"),
        [
          "export function foo() {",
          "  return 1;",
          "}",
          "",
          "export function bar() {",
          "  return 2;",
          "}",
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "sources:",
          "  - src/target.ts",
          "---",
          "",
          "Short-form binding demonstration: `src/target.ts:1-2` names the",
          "target. Simulating a prettier-run shift of +2 lines, the same",
          "short-form citation now reads (:3-4), landing on the function's",
          "closing brace instead of its body.",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);
      const f = findingFor(findings, "src/target.ts:3-4 (short-form)");
      expect(f).toBeDefined();
      expect(f?.severity).toBe("warning");
      expect(f?.message).toContain("[closing-brace-start-line]");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("reserved files (log.md): short-form matching is skipped entirely, even for a gate-passing range that would otherwise be flagged", () => {
    // log.md narrates history with "old :N-M -> new :X-Y" prose (not
    // serial-connective-gated in reality, so it would already be excluded
    // by the gate alone); this test uses an "and"-gated range instead so
    // it pins the reserved-file carve-out (doc.isReserved) as its own,
    // separate mechanism, not merely a side effect of the gate.
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-shortform-reserved-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "src/target.ts"),
        ["line one", "", "line three", ""].join("\n"),
      );
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/log.md"),
        [
          "- 2026-01-01: moved a block from `src/target.ts:1-1`, and :2-2 to new position.",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);
      expect(ctx.docs.find((d) => d.relPath === "log.md")?.isReserved).toBe(
        true,
      );
      expect(findings.filter((f) => f.message.includes("short-form"))).toEqual(
        [],
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("markdown target: an and-gated short-form range starting on a bracket line is a NOTICE", () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-shortform-md-colon-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "src/note.md"),
        ["]", "Second line of prose.", "Third line of prose.", ""].join("\n"),
      );
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "sources:",
          "  - src/note.md",
          "---",
          "",
          "Markdown target, colon-form bracket start: `src/note.md:1-3`",
          "establishes the target, and :1-3 is the flagged sub-citation.",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);
      const f = findingFor(findings, "src/note.md:1-3 (short-form)");
      expect(f).toBeDefined();
      expect(f?.severity).toBe("notice");
      expect(f?.message).toContain(
        "[markdown-range-boundary-bracket-or-fence]",
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // -- Code-span / table exclusion, one independent test per exclusion -----
  // (previously one combined fixture; splitting into four pins each
  // exclusion in isolation. The combined fixture's own examples turned out
  // not to exercise computeFencedSpans or computeInlineCodeSpans at all: its
  // fenced block used a backtick fence, already redundantly covered by
  // computeInlineCodeSpans's backtick-pairing regex (the two fence
  // delimiters paired as one giant inline span), and its inline-code
  // example's range sat directly against the closing backtick, already
  // caught by collectShortFormMatches's own pre-existing adjacent-backtick
  // guard. Deleting either computeFencedSpans or computeInlineCodeSpans left
  // the full suite green. The fenced case below uses a tilde `~~~` fence
  // (not backtick-shaped, so computeInlineCodeSpans cannot incidentally
  // cover it) and the inline-code case uses a range with prose on both
  // sides of it inside the span, not touching either backtick.)

  it("a bare range inside a TILDE-fenced code block is never collected as a short-form citation", () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-shortform-fenced-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "title: Tilde-fenced exclusion fixture",
          "---",
          "",
          "~~~text",
          "lines, :10-20 drifted",
          "and :55-99 covers scores",
          "~~~",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);
      expect(findings).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("a bare range inside an indented code block is never collected as a short-form citation", () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-shortform-indented-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "title: Indented code exclusion fixture",
          "---",
          "",
          "Paragraph before.",
          "",
          "    ranges, :30-40 here",
          "",
          "Paragraph after.",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);
      expect(findings).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("a bare range inside a Markdown table cell is never collected as a short-form citation", () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-shortform-table-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "title: Table row exclusion fixture",
          "---",
          "",
          "| col | value |",
          "| --- | --- |",
          "| a, :5-9 | 1 |",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);
      expect(findings).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("a bare range inside an inline code span, NOT directly touching either backtick, is never collected as a short-form citation", () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-shortform-inline-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "title: Inline code exclusion fixture",
          "---",
          "",
          "Inline code span with a bare range in the middle: `cols, :5-9 shown`.",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);
      expect(findings).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // -- Fence-opening exception (start AND, per this round's fix, end) ------
  // Neither branch of the exception had a fixture before this round:
  // replacing `startIsFence && !isFenceOpeningLine(...)` with plain
  // `startIsFence` also left the full suite green.

  it("a short-form range spanning a whole fenced code block, from its own genuine opening delimiter to its own matching closing delimiter, produces no boundary notice at either end", () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-shortform-fence-open-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "src/fenced.md"),
        [
          "Intro line.",
          "",
          "```ts",
          "const x = 1;",
          "```",
          "",
          "Outro line.",
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "sources:",
          "  - src/fenced.md",
          "---",
          "",
          "Fence-opening exception: `src/fenced.md:1-7` names the target, and",
          "the sub-citation spanning the whole fenced block by its own",
          "delimiters is (:3-5).",
          "",
          "Fence-closing-as-start: `src/fenced.md:1-7` names the target",
          "again, and the sub-citation starting on the fence's closing",
          "delimiter instead of its opening one is (:5-7).",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);

      expect(
        findingFor(findings, "src/fenced.md:3-5 (short-form)"),
      ).toBeUndefined();

      const f = findingFor(findings, "src/fenced.md:5-7 (short-form)");
      expect(f).toBeDefined();
      expect(f?.severity).toBe("notice");
      expect(f?.message).toContain(
        "[markdown-range-boundary-bracket-or-fence]",
      );
      expect(f?.message).toContain("range start is a bare bracket/fence line");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("the fence-closing exemption matches only the start fence's own closer: an info-string or shorter marker inside the fence is NOT exempt", () => {
    // isMatchingFenceClosingLine must replay the real closer rule (same
    // character, at least as long, nothing but trailing whitespace), not
    // mere line-prefix equality: a range ending on the opener's OWN closer
    // is exempt, one ending on a same-length marker still carrying an info
    // string (line 5, which does not close the fence) is not, and one
    // ending on a shorter marker inside a longer fence is not either.
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-fence-close-exact-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "src/fenced-close.md"),
        [
          "Intro line.",
          "",
          "``` js title",
          "body",
          "``` extra",
          "```",
          "",
          "```` md",
          "body",
          "```",
          "````",
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "sources:",
          "  - src/fenced-close.md",
          "---",
          "",
          "Own closer: `src/fenced-close.md:1-11` names the target, and the",
          "sub-citation from the opener to its own closing delimiter is (:3-6).",
          "",
          "Info-string marker: `src/fenced-close.md:1-11` names the target,",
          "and the sub-citation ending on the info-string marker that does",
          "not close the fence is (:3-5).",
          "",
          "Shorter marker: `src/fenced-close.md:1-11` names the target, and",
          "the sub-citation ending on the shorter marker inside the longer",
          "fence is (:8-10).",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);

      expect(
        findingFor(findings, "src/fenced-close.md:3-6 (short-form)"),
      ).toBeUndefined();

      const infoString = findingFor(
        findings,
        "src/fenced-close.md:3-5 (short-form)",
      );
      expect(infoString).toBeDefined();
      expect(infoString?.severity).toBe("notice");
      expect(infoString?.message).toContain(
        "[markdown-range-boundary-bracket-or-fence]",
      );
      expect(infoString?.message).toContain(
        "range end is a bare bracket/fence",
      );

      const shorter = findingFor(
        findings,
        "src/fenced-close.md:8-10 (short-form)",
      );
      expect(shorter).toBeDefined();
      expect(shorter?.message).toContain("range end is a bare bracket/fence");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("a range starting on a `` ``` js `` marker that is fence CONTENT (not an opener) draws the boundary notice", () => {
    // MD_FENCE_DELIM_RE sees a marker line even with an info string, and
    // isFenceOpeningLine says this one is not an opener: line 2 sits inside
    // the longer fence opened on line 1, so citing from it is citing a
    // fence line as if it were prose.
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-fence-content-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "src/fenced-content.md"),
        ["```` md", "``` js", "body", "````", ""].join("\n"),
      );
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "sources:",
          "  - src/fenced-content.md",
          "---",
          "",
          "Non-opener start: `src/fenced-content.md:1-4` names the target,",
          "and the sub-citation starting on the marker line inside the fence",
          "is (:2-3).",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);

      const f = findingFor(findings, "src/fenced-content.md:2-3 (short-form)");
      expect(f).toBeDefined();
      expect(f?.severity).toBe("notice");
      expect(f?.message).toContain(
        "[markdown-range-boundary-bracket-or-fence]",
      );
      expect(f?.message).toContain("range start is a bare bracket/fence line");
      expect(f?.message).toContain("``` js");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // -- Serial-connective gate (structural, replaces the earlier value-shape
  // -- and containment/adjacency gates -- see the "Short-form citations"
  // -- doc block in citations-resolve.ts) ----------------------------------

  it("comma-, paren-, and and-preceded siblings all bind, while a sibling with no serial connective before it is never collected at all", () => {
    // One source file with two blank lines (3 and 4) so a bound candidate
    // that lands on one produces a real blank-start-line warning -- proof
    // the candidate was actually checked against real content, not merely
    // that the gate silently let it through. Four paragraphs, one full
    // citation each, one candidate each, only the connective preceding the
    // candidate varies.
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-shortform-connective-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "src/target.ts"),
        ["line one", "line two", "", "", "line five", ""].join("\n"),
      );
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "sources:",
          "  - src/target.ts",
          "---",
          "",
          "Comma-preceded: `src/target.ts:1-5` names the target, :3-3 is",
          "comma-preceded and binds.",
          "",
          "Paren-preceded: `src/target.ts:1-5` names the target again, and",
          "this time the range (:4-4) is paren-preceded and binds.",
          "",
          "And-preceded: `src/target.ts:1-5` names the target once more,",
          "and :3-4 is and-preceded and binds.",
          "",
          "No connective: `src/target.ts:1-5` names the target yet again",
          "but :4-5 is not preceded by a serial connective and is never",
          "collected.",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);

      const comma = findingFor(findings, "src/target.ts:3-3 (short-form)");
      expect(comma).toBeDefined();
      expect(comma?.severity).toBe("warning");
      expect(comma?.message).toContain("[blank-start-line]");

      const paren = findingFor(findings, "src/target.ts:4-4 (short-form)");
      expect(paren).toBeDefined();
      expect(paren?.severity).toBe("warning");
      expect(paren?.message).toContain("[blank-start-line]");

      const and = findingFor(findings, "src/target.ts:3-4 (short-form)");
      expect(and).toBeDefined();
      expect(and?.severity).toBe("warning");
      expect(and?.message).toContain("[blank-start-line]");

      // The no-connective candidate (:4-5) is dropped before binding is
      // ever attempted: no finding at all, not even short-form-unbound.
      expect(
        findingFor(findings, "src/target.ts:4-5 (short-form)"),
      ).toBeUndefined();
      expect(findingFor(findings, "4-5 (short-form)")).toBeUndefined();
      expect(findings).toHaveLength(3);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('advisor\'s measured probe: a real `path:3-7` citation followed by plain-English "covers phases (1-2), (2-4), and (5-6)" produces no finding, and --strict exits 0', () => {
    // Bare `(N-M)` is never collected as a short-form citation candidate at
    // all -- the regex requires a leading `:`. This is the exact false
    // positive that defeated the previous round's containment/adjacency
    // gate: a doc with `src/t.test.ts:3-7` followed by a compound
    // paren-form list produced two false test-range-start-not-head
    // warnings there ((1-2) bound as "adjacent", (5-6) bound as
    // "contained"). Dropping paren-form collection removes the false
    // positive without any gate to get wrong.
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-shortform-advisor-probe-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "src/t.test.ts"),
        [
          'import { describe, expect, it } from "vitest";',
          "",
          'describe("group", () => {',
          '  it("does x", () => {',
          "    expect(1).toBe(1);",
          "  });",
          "});",
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "sources:",
          "  - src/t.test.ts",
          "---",
          "",
          "The `src/t.test.ts:3-7` block covers phases (1-2), (2-4), and",
          "(5-6).",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);
      expect(findings).toEqual([]);

      const strictRun = runCli([
        "check",
        path.join(tmpRoot, "docs/okf"),
        "--repo-root",
        tmpRoot,
        "--strict",
      ]);
      expect(strictRun.status).toBe(0);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('reviewer\'s original probe: a real `path:3-7` citation plus plain-English "Follow steps (2-4) to reproduce" produces no finding, and --strict exits 0', () => {
    // (2-4) is a bare paren-form range, never a short-form candidate at
    // all under this round's design -- not bound, not reported unbound,
    // just never collected.
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-shortform-reviewer-probe-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "src/t.test.ts"),
        [
          'import { describe, expect, it } from "vitest";',
          "",
          'describe("group", () => {',
          '  it("does x", () => {',
          "    expect(1).toBe(1);",
          "  });",
          "});",
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "sources:",
          "  - src/t.test.ts",
          "---",
          "",
          "The `src/t.test.ts:3-7` block is covered. Follow steps (2-4) to",
          "reproduce.",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);
      expect(findings).toEqual([]);

      const strictRun = runCli([
        "check",
        path.join(tmpRoot, "docs/okf"),
        "--repo-root",
        tmpRoot,
        "--strict",
      ]);
      expect(strictRun.status).toBe(0);
      expect(strictRun.stdout).not.toContain("WARN");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // -- Unmatched backtick (single-line inline-code confinement) ------------

  it("an unmatched backtick earlier in the paragraph does not pair across a line break with an unrelated later backtick run, silently swallowing a short-form range in between", () => {
    // Reviewer probe: a stray, unpartnered backtick on one line used to pair
    // greedily with the *next* backtick run anywhere later in the document
    // (computeInlineCodeSpans previously matched across newlines), treating
    // everything between the two -- including an unrelated short-form range
    // on a later line -- as one giant inline code span. Confining the
    // pairing regex to a single line means a backtick with no partner on
    // its own line produces no span at all.
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-shortform-stray-backtick-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "src/a.ts"),
        [
          "export function foo() {",
          "  return 1;",
          "}",
          "",
          "",
          "export function bar() {",
          "  return 2;",
          "}",
          "// trailer",
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "sources:",
          "  - src/a.ts",
          "---",
          "",
          "Names `src/a.ts:1-4`. An unmatched ` backtick here, then, :5-9",
          "drifted, then `code`.",
          "",
        ].join("\n"),
      );

      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      const findings = citationsResolveRule.run(ctx);
      const f = findingFor(findings, "src/a.ts:5-9 (short-form)");
      expect(f).toBeDefined();
      expect(f?.severity).toBe("warning");
      expect(f?.message).toContain("[blank-start-line]");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("citations-resolve: anchored citations", () => {
  it("scans the fixture doc and returns exactly the four expected anchor findings", () => {
    const ctx = loadAnchor();
    const findings = citationsResolveRule.run(ctx);
    const anchorRuleIds = [
      "anchor-heading-does-not-enclose",
      "anchor-heading-mismatch",
      "anchor-heading-not-found",
      "anchor-not-found-in-range",
    ];
    const anchorFindings = findings.filter((f) =>
      anchorRuleIds.some((id) => f.message.includes(`[${id}]`)),
    );
    expect(anchorFindings).toHaveLength(4);
    expect(anchorFindings.every((f) => f.severity === "warning")).toBe(true);
  });

  it("heading anchor that encloses the whole range produces no finding", () => {
    const findings = citationsResolveRule.run(loadAnchor());
    expect(findingFor(findings, "src/CHANGELOG.md:7-8#2.0.0")).toBeUndefined();
  });

  it("bracket-wrapped heading anchor (`#[2.0.0]`) is equivalent to the bare form", () => {
    const findings = citationsResolveRule.run(loadAnchor());
    expect(findingFor(findings, "src/CHANGELOG.md:8-9#2.0.0")).toBeUndefined();
  });

  it("heading anchor whose range crosses into the next release section is flagged anchor-heading-does-not-enclose", () => {
    const findings = citationsResolveRule.run(loadAnchor());
    const f = findingFor(findings, "src/CHANGELOG.md:9-19#2.0.0");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("warning");
    expect(f?.message).toContain("[anchor-heading-does-not-enclose]");
    // Pins a concrete piece of the message text (offending line number and
    // heading text), not just "a finding exists" -- so a mutation that
    // removes the enclosure walk but keeps some other unrelated finding
    // alive on this citation would still fail this assertion. The message
    // also names the anchor itself now, so a mutation that drops the anchor
    // text from this specific message (while leaving the label alone) is
    // caught too.
    expect(f?.message).toContain('anchor "2.0.0"');
    expect(f?.message).toContain(
      'next heading "[1.0.0] - 2026-01-01" at line 15',
    );
  });

  it("heading anchor naming the wrong release is flagged anchor-heading-mismatch", () => {
    const findings = citationsResolveRule.run(loadAnchor());
    const f = findingFor(findings, "src/CHANGELOG.md:13-13#1.0.0");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("warning");
    expect(f?.message).toContain("[anchor-heading-mismatch]");
    expect(f?.message).toContain('does not contain anchor "1.0.0"');
  });

  it("heading anchor with no heading preceding the cited range is flagged anchor-heading-not-found", () => {
    const findings = citationsResolveRule.run(loadAnchor());
    const f = findingFor(findings, "src/CHANGELOG.md:1-1#2.0.0");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("warning");
    expect(f?.message).toContain("[anchor-heading-not-found]");
    expect(f?.message).toContain('anchor "2.0.0"');
  });

  it("string anchor found inside the cited range produces no finding", () => {
    const findings = citationsResolveRule.run(loadAnchor());
    expect(
      findingFor(findings, 'src/note.md:2-2#"Second line"'),
    ).toBeUndefined();
  });

  it("string anchor not found inside the cited range is flagged anchor-not-found-in-range", () => {
    const findings = citationsResolveRule.run(loadAnchor());
    const f = findingFor(findings, 'src/note.md:2-3#"nonexistent phrase"');
    expect(f).toBeDefined();
    expect(f?.severity).toBe("warning");
    expect(f?.message).toContain("[anchor-not-found-in-range]");
    expect(f?.message).toContain('anchor "nonexistent phrase"');
  });

  it("an ordinary anchorless citation is unaffected: same behavior as before anchors existed", () => {
    const findings = citationsResolveRule.run(loadAnchor());
    expect(findingFor(findings, "src/note.md:1")).toBeUndefined();
  });
});

describe("citations-resolve: heading-section citations", () => {
  it("a whole-section citation whose heading exists exactly once and whose section is non-empty produces no finding", () => {
    const findings = citationsResolveRule.run(loadHeadingSection());
    expect(findingFor(findings, "src/CHANGELOG.md:#2.0.0")).toBeUndefined();
  });

  it("a missing heading is flagged heading-section-not-found", () => {
    const findings = citationsResolveRule.run(loadHeadingSection());
    const f = findingFor(findings, "src/CHANGELOG.md:#9.9.9");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("warning");
    expect(f?.message).toContain("[heading-section-not-found]");
    expect(f?.message).toContain('contains "9.9.9"');
  });

  it("a heading matching more than one heading in the target is flagged heading-section-ambiguous, not silently the first hit", () => {
    const findings = citationsResolveRule.run(loadHeadingSection());
    const f = findingFor(findings, "src/CHANGELOG.md:#1.0.0");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("warning");
    expect(f?.message).toContain("[heading-section-ambiguous]");
    expect(f?.message).toContain('2 headings contain "1.0.0"');
  });

  it("a section with no non-blank content before the next heading is flagged heading-section-empty", () => {
    const findings = citationsResolveRule.run(loadHeadingSection());
    const f = findingFor(findings, "src/CHANGELOG.md:#0.9.0");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("warning");
    expect(f?.message).toContain("[heading-section-empty]");
  });

  it("a level-3 heading name is never matched, capped out by the level-2 search", () => {
    const findings = citationsResolveRule.run(loadHeadingSection());
    const f = findingFor(findings, "src/CHANGELOG.md:#Fixed");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("warning");
    expect(f?.message).toContain("[heading-section-not-found]");
  });

  it("a `#`-led line inside a fenced code block in the target is not collected as a heading", () => {
    const findings = citationsResolveRule.run(loadHeadingSection());
    const f = findingFor(findings, "src/CHANGELOG.md:#fakeheading");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("warning");
    expect(f?.message).toContain("[heading-section-not-found]");
  });

  it("the same fence does not act as a section boundary: the section still reaches content after it", () => {
    const findings = citationsResolveRule.run(loadHeadingSection());
    expect(
      findingFor(findings, 'src/CHANGELOG.md:#2.0.0#"delta"'),
    ).toBeUndefined();
  });

  it("a content anchor present on exactly one line of the section produces no finding", () => {
    const findings = citationsResolveRule.run(loadHeadingSection());
    expect(
      findingFor(
        findings,
        'src/CHANGELOG.md:#2.0.0#"important detail noted once here"',
      ),
    ).toBeUndefined();
  });

  it("a content anchor absent from the section is flagged heading-section-content-anchor-not-found", () => {
    const findings = citationsResolveRule.run(loadHeadingSection());
    const f = findingFor(
      findings,
      'src/CHANGELOG.md:#2.0.0#"nonexistent phrase xyz"',
    );
    expect(f).toBeDefined();
    expect(f?.severity).toBe("warning");
    expect(f?.message).toContain("[heading-section-content-anchor-not-found]");
  });

  it("a content anchor present on more than one line of the section is flagged heading-section-content-anchor-ambiguous", () => {
    const findings = citationsResolveRule.run(loadHeadingSection());
    const f = findingFor(findings, 'src/CHANGELOG.md:#2.0.0#"TODO"');
    expect(f).toBeDefined();
    expect(f?.severity).toBe("warning");
    expect(f?.message).toContain("[heading-section-content-anchor-ambiguous]");
    expect(f?.message).toContain("occurs on 2 lines");
  });

  // Section-scoped counting, not a global count across the whole target
  // (see countAnchorOccurrences in citations-resolve.ts): "cross-section
  // marker phrase" occurs once inside the 2.0.0 section and once in the
  // 1.0.0 section, so a section-scoped count against 2.0.0 is exactly 1
  // (no finding) -- a global-count mutant would see 2 and report
  // heading-section-content-anchor-ambiguous instead.
  it("a content anchor present once in the cited section and once in a different section resolves against the cited section only", () => {
    const findings = citationsResolveRule.run(loadHeadingSection());
    expect(
      findingFor(
        findings,
        'src/CHANGELOG.md:#2.0.0#"cross-section marker phrase"',
      ),
    ).toBeUndefined();
  });

  // The other direction of the same pin: "outside-only phrase" occurs only
  // in the 1.0.0 section, never inside 2.0.0, so a section-scoped count
  // against 2.0.0 is 0 (heading-section-content-anchor-not-found) -- a
  // global-count mutant would see 1 (present somewhere in the target) and
  // report no finding at all.
  it("a content anchor present only outside the cited section is not found", () => {
    const findings = citationsResolveRule.run(loadHeadingSection());
    const f = findingFor(
      findings,
      'src/CHANGELOG.md:#2.0.0#"outside-only phrase"',
    );
    expect(f).toBeDefined();
    expect(f?.severity).toBe("warning");
    expect(f?.message).toContain("[heading-section-content-anchor-not-found]");
  });

  it("an unterminated content-anchor quote is reported as heading-section-malformed, not silently dropped", () => {
    const findings = citationsResolveRule.run(loadHeadingSection());
    const f = findingFor(findings, 'src/CHANGELOG.md:#2.0.0#"unclosed');
    expect(f).toBeDefined();
    expect(f?.severity).toBe("notice");
    expect(f?.message).toContain("[heading-section-malformed]");
  });

  it("an unquoted third segment is reported as heading-section-malformed, not silently dropped", () => {
    const findings = citationsResolveRule.run(loadHeadingSection());
    const f = findingFor(findings, "src/CHANGELOG.md:#2.0.0#extra");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("notice");
    expect(f?.message).toContain("[heading-section-malformed]");
  });

  it("a non-.md target is never matched by the strict form, and is reported as heading-section-malformed instead", () => {
    const findings = citationsResolveRule.run(loadHeadingSection());
    const f = findingFor(findings, "package.json:#version");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("notice");
    expect(f?.message).toContain("[heading-section-malformed]");
  });

  it("a bare path#heading without the colon is not a citation (an ordinary link target written in prose)", () => {
    const findings = citationsResolveRule.run(loadHeadingSection());
    // The slug matches no heading on purpose: a grammar that accepted the
    // bare form would report heading-section-not-found here.
    expect(
      findingFor(findings, "src/CHANGELOG.md#app-secrets"),
    ).toBeUndefined();
    expect(
      findings.filter((f) => f.message.includes("app-secrets")),
    ).toHaveLength(0);
  });

  it("a non-lowercase .MD extension is reported as heading-section-malformed, not resolved", () => {
    const findings = citationsResolveRule.run(loadHeadingSection());
    const f = findingFor(findings, "src/CHANGELOG.MD:#2.0.0");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("notice");
    expect(f?.message).toContain("[heading-section-malformed]");
  });

  it("an empty content anchor is reported as heading-section-malformed, not matched against every line", () => {
    const findings = citationsResolveRule.run(loadHeadingSection());
    const f = findingFor(findings, 'src/CHANGELOG.md:#2.0.0#""');
    expect(f).toBeDefined();
    expect(f?.severity).toBe("notice");
    expect(f?.message).toContain("[heading-section-malformed]");
  });

  it("scans the fixture doc and returns exactly the expected drift findings, no false positives", () => {
    const findings = citationsResolveRule.run(loadHeadingSection());
    expect(findings).toHaveLength(13);
    expect(findings.filter((f) => f.severity === "warning")).toHaveLength(8);
    expect(findings.filter((f) => f.severity === "notice")).toHaveLength(5);
  });

  // Negative control (see the "Heading-section citations" doc block in
  // citations-resolve.ts): a release entry inserted at the TOP of a
  // CHANGELOG shifts every absolute line number below it. The existing
  // line-range `#anchor` form still needs re-pointing when that happens (a
  // citation that used to correctly enclose its section can end up
  // enclosed by the newly-inserted section instead); the new heading-only
  // form does not, because it never carries a line number at all.
  it("inserting a release entry at the top of the CHANGELOG changes nothing for a heading-section citation, but still drifts a line-range #anchor citation into the wrong section", () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-heading-negctl-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });

      const before = [
        "# Changelog",
        "",
        "## [2.0.0] - 2026-01-02",
        "",
        "### Added",
        "",
        "- alpha",
        "- beta",
        "- gamma",
        "",
        "## [1.0.0] - 2026-01-01",
        "",
        "### Added",
        "",
        "- epsilon",
        "",
      ].join("\n");

      const after = [
        "# Changelog",
        "",
        "## [3.0.0] - 2026-02-01",
        "",
        "### Added",
        "",
        "- delta",
        "- epsilon2",
        "",
        "## [2.0.0] - 2026-01-02",
        "",
        "### Added",
        "",
        "- alpha",
        "- beta",
        "- gamma",
        "",
        "## [1.0.0] - 2026-01-01",
        "",
        "### Added",
        "",
        "- epsilon",
        "",
      ].join("\n");

      const doc = [
        "---",
        "type: reference",
        "title: Negative control fixture",
        "sources:",
        "  - src/CHANGELOG.md",
        "---",
        "",
        "# Negative control",
        "",
        "Line-range, heading-anchored: `src/CHANGELOG.md:7-9#2.0.0`.",
        "",
        "Whole-section, heading-only: `src/CHANGELOG.md:#2.0.0`.",
        "",
      ].join("\n");
      fs.writeFileSync(path.join(tmpRoot, "docs/okf/negctl.md"), doc);

      fs.writeFileSync(path.join(tmpRoot, "src/CHANGELOG.md"), before);
      const beforeFindings = citationsResolveRule.run(
        loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot),
      );
      expect(
        findingFor(beforeFindings, "src/CHANGELOG.md:7-9#2.0.0"),
      ).toBeUndefined();
      expect(
        findingFor(beforeFindings, "src/CHANGELOG.md:#2.0.0"),
      ).toBeUndefined();

      fs.writeFileSync(path.join(tmpRoot, "src/CHANGELOG.md"), after);
      const afterFindings = citationsResolveRule.run(
        loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot),
      );
      // Heading-section citation: unaffected by the insertion above it.
      expect(
        findingFor(afterFindings, "src/CHANGELOG.md:#2.0.0"),
      ).toBeUndefined();
      // Line-range #anchor citation: now lands inside the newly-inserted
      // 3.0.0 section instead, and is flagged.
      const drifted = findingFor(afterFindings, "src/CHANGELOG.md:7-9#2.0.0");
      expect(drifted).toBeDefined();
      expect(drifted?.message).toContain("[anchor-heading-mismatch]");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // Interplay with CITATION_RE (see the "Heading-section citations" doc
  // block and collectHeadingSectionMatches in citations-resolve.ts):
  // CITATION_RE must not scan inside a heading-section citation's own
  // quoted content anchor. A content anchor that happens to contain
  // something shaped like a full `path:N` citation is prose the reader
  // wrote about a citation, not a second, independent citation of its own.
  it("CITATION_RE does not scan inside a heading-section citation's quoted content anchor", () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-heading-interplay-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });

      const changelog = [
        "# Changelog",
        "",
        "## [2.0.0] - 2026-01-02",
        "",
        "### Added",
        "- see other.md:12 now for details",
        "",
        "## [1.0.0] - 2026-01-01",
        "",
        "### Added",
        "- epsilon",
        "",
      ].join("\n");
      fs.writeFileSync(path.join(tmpRoot, "src/CHANGELOG.md"), changelog);

      const doc = [
        "---",
        "type: reference",
        "title: Interplay fixture",
        "sources:",
        "  - src/CHANGELOG.md",
        "---",
        "",
        "# Interplay",
        "",
        "A heading-section citation whose quoted content anchor contains",
        "text shaped like a full citation:",
        '`src/CHANGELOG.md:#2.0.0#"see other.md:12 now for details"`.',
        "",
      ].join("\n");
      fs.writeFileSync(path.join(tmpRoot, "docs/okf/interplay.md"), doc);

      const findings = citationsResolveRule.run(
        loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot),
      );
      // The heading-section citation itself resolves cleanly (the content
      // anchor text does occur, verbatim, on one line of the section).
      expect(
        findingFor(
          findings,
          'src/CHANGELOG.md:#2.0.0#"see other.md:12 now for details"',
        ),
      ).toBeUndefined();
      // No independent full citation was ever parsed for "other.md:12" --
      // `other.md` does not exist in this fixture, so a leaked match would
      // surface as its own missing-file finding.
      expect(findingFor(findings, "other.md:12")).toBeUndefined();
      expect(findings).toHaveLength(0);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

// Fixes from the first review round on anchored citations, exercised
// against their own fixture bundle (citations-resolve-anchor2) rather than
// growing the pinned fixture above, whose exact finding count and line
// numbers several existing assertions already depend on.
describe("citations-resolve: anchored citations (fence, charset, and quoting edge cases)", () => {
  it("a fenced code block's `#`-led comment line in the target is not mistaken for a heading", () => {
    const findings = citationsResolveRule.run(loadAnchor2());
    expect(findingFor(findings, "src/fenced.md:1-10#3.0.0")).toBeUndefined();
  });

  it("a heading-anchored citation starting after a fenced `#`-led comment still finds the real heading above the fence", () => {
    const findings = citationsResolveRule.run(loadAnchor2());
    expect(findingFor(findings, "src/fenced.md:10-10#3.0.0")).toBeUndefined();
  });

  it("the same target content without fence markers really does end the section at the `#`-led line", () => {
    const findings = citationsResolveRule.run(loadAnchor2());
    const f = findingFor(findings, "src/fenced-plain.md:1-8#3.0.0");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[anchor-heading-does-not-enclose]");
    expect(f?.message).toContain('anchor "3.0.0"');
    expect(f?.message).toContain('next heading "not a heading" at line 5');
  });

  it("a heading anchor at the end of a sentence does not swallow the trailing period", () => {
    const findings = citationsResolveRule.run(loadAnchor2());
    expect(findingFor(findings, "src/CHANGELOG.md:5-6#2.0.0")).toBeUndefined();
  });

  it("a hyphenated heading anchor is captured whole, not truncated at the hyphen", () => {
    const findings = citationsResolveRule.run(loadAnchor2());
    const f = findingFor(findings, "src/CHANGELOG.md:5-7#2.0.0-rc1");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[anchor-heading-mismatch]");
    expect(f?.message).toContain('anchor "2.0.0-rc1"');
  });

  it("a hyphenated, non-numeric heading anchor is also captured whole", () => {
    const findings = citationsResolveRule.run(loadAnchor2());
    const f = findingFor(findings, "src/CHANGELOG.md:6-7#some-anchor");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[anchor-heading-mismatch]");
    expect(f?.message).toContain('anchor "some-anchor"');
  });

  it("a malformed (unterminated) quoted anchor does not swallow a later citation across a line break", () => {
    const findings = citationsResolveRule.run(loadAnchor2());
    const f = findingFor(findings, "src/note.md:10-11");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[range-exceeds-file]");
  });

  it("a bracket-wrapped anchor is stripped before comparison against a heading with no brackets of its own", () => {
    const findings = citationsResolveRule.run(loadAnchor2());
    expect(findingFor(findings, "src/CHANGELOG.md:11#3.0.0")).toBeUndefined();
  });

  it("a single-line heading-anchored citation (no dash range) resolves correctly", () => {
    const findings = citationsResolveRule.run(loadAnchor2());
    expect(findingFor(findings, "src/CHANGELOG.md:5#2.0.0")).toBeUndefined();
  });

  it("a string anchor against a non-Markdown target, found", () => {
    const findings = citationsResolveRule.run(loadAnchor2());
    expect(
      findingFor(findings, 'src/code.ts:1#"verifyVerdict"'),
    ).toBeUndefined();
  });

  it("a string anchor against a non-Markdown target, not found", () => {
    const findings = citationsResolveRule.run(loadAnchor2());
    const f = findingFor(findings, 'src/code.ts:2#"verifyVerdict"');
    expect(f).toBeDefined();
    expect(f?.message).toContain("[anchor-not-found-in-range]");
    expect(f?.message).toContain('anchor "verifyVerdict"');
  });

  it("an anchored full citation's short-form sibling in the same paragraph still binds and is checked", () => {
    const findings = citationsResolveRule.run(loadAnchor2());
    const f = findingFor(findings, "src/CHANGELOG.md:20-21 (short-form)");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[range-exceeds-file]");
  });

  // The fence scanner every fence-aware check here (computeFencedSpans,
  // computeFencedLineIndices, isFenceOpeningLine) draws from is a single
  // shared state machine (see scanFenceLines in the source); these two
  // cases exercise the target-side twin (computeFencedLineIndices, via the
  // anchor heading search) against a TILDE fence and an UNTERMINATED fence
  // respectively -- both already covered for the backtick, terminated case
  // above (`src/fenced.md`). A mutation that broke the tilde or
  // "till end of file" derivation specifically (while leaving the backtick
  // case intact) would turn either of these two red without touching any
  // other test in this file.
  it("a heading-anchored citation past a TILDE-fenced `#`-led comment still finds the real heading above the fence", () => {
    const findings = citationsResolveRule.run(loadAnchor2());
    expect(
      findingFor(findings, "src/fenced-tilde.md:10-10#5.0.0"),
    ).toBeUndefined();
  });

  it("a heading-anchored citation landing deep inside an UNTERMINATED fence still finds the real heading above it", () => {
    const findings = citationsResolveRule.run(loadAnchor2());
    expect(
      findingFor(findings, "src/fenced-unterminated.md:7-8#6.0.0"),
    ).toBeUndefined();
  });
});

// anchor-malformed: a `#` immediately follows a citation's range but the
// text after it does not parse as either anchor form (unbalanced quotes, a
// backtick inside a quoted anchor, or nothing at all after the `#`). See
// the "Anchored citations" doc block above `parseAnchor` in the source.
describe("citations-resolve: anchor-malformed", () => {
  it("a backtick inside a quoted anchor is flagged anchor-malformed (notice), citation still checked anchorless", () => {
    const findings = citationsResolveRule.run(loadAnchorMalformed());
    const f = findingFor(findings, "src/short.md:3-3");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("notice");
    expect(f?.message).toContain("[anchor-malformed]");
  });

  it("nothing after the `#` at the end of a line is flagged anchor-malformed too", () => {
    const findings = citationsResolveRule.run(loadAnchorMalformed());
    const f = findingFor(findings, "src/note.md:2");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("notice");
    expect(f?.message).toContain("[anchor-malformed]");
  });

  it("an unterminated quoted anchor (elsewhere in this suite, citations-resolve-anchor2) is flagged anchor-malformed too", () => {
    const findings = citationsResolveRule.run(loadAnchor2());
    const f = findingFor(findings, "src/note.md:1");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("notice");
    expect(f?.message).toContain("[anchor-malformed]");
  });

  it("negative control: a valid anchor produces no anchor-malformed finding", () => {
    const findings = citationsResolveRule.run(loadAnchorMalformed());
    expect(findingFor(findings, 'src/short.md:1#"intro"')).toBeUndefined();
  });

  it("negative control: an ordinary anchorless citation (no `#` at all) produces no anchor-malformed finding", () => {
    const findings = citationsResolveRule.run(loadAnchorMalformed());
    expect(findingFor(findings, "src/note.md:1")).toBeUndefined();
  });

  it("negative control: a `#` in prose with no preceding citation range produces no citation-shaped finding at all", () => {
    const findings = citationsResolveRule.run(loadAnchorMalformed());
    // The prior test proves a *valid* anchor stays quiet; this one proves
    // the rule does not fire just because *some* citation exists earlier
    // in the doc either -- no finding of any kind should reference this
    // stray, non-citation `#`, since CITATION_RE never matches it at all
    // (there is no `path:N` immediately before it).
    expect(findings.some((f) => f.message.includes("mark headings"))).toBe(
      false,
    );
  });

  it("exactly the three malformed citations in this fixture are flagged anchor-malformed, nothing else", () => {
    const findings = citationsResolveRule.run(loadAnchorMalformed());
    const anchorMalformed = findings.filter((f) =>
      f.message.includes("[anchor-malformed]"),
    );
    const labels = anchorMalformed
      .map((f) => f.message.match(/^`([^`]+)`/)?.[1])
      .sort();
    expect(labels).toEqual(
      ["src/note.md:2", "src/short.md:2-2", "src/short.md:3-3"].sort(),
    );
  });

  it("an out-of-scope absolute-path citation with a malformed anchor produces no anchor-malformed finding", () => {
    const findings = citationsResolveRule.run(loadAnchorMalformed());
    expect(
      findings.some((f) => f.message.startsWith("`/abs/path.md:1-2`")),
    ).toBe(false);
  });

  it("a `..`-segment citation with a malformed anchor is rejected as path-traversal only, not also flagged anchor-malformed", () => {
    const findings = citationsResolveRule.run(loadAnchorMalformed());
    const matches = findings.filter((f) =>
      f.message.startsWith("`../outside.md:1-2`"),
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]?.message).toContain("[path-traversal-rejected]");
  });

  it("the raw fragment reported for a heading-form typo stops at the first whitespace, not at unrelated later prose", () => {
    const findings = citationsResolveRule.run(loadAnchorMalformed());
    const f = findingFor(findings, "src/short.md:2-2");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[anchor-malformed]");
    expect(f?.message).toContain('raw: ":~:text=hello"');
    expect(f?.message).not.toContain("unrelated prose");
  });
});

// Fixture: test/fixtures/citations-resolve-require-anchors/ (docs/okf/
// require-anchors.md + src/). Exercises the `--require-anchors` opt-in
// (see the "Anchor strictness (opt-in)" doc block in
// src/rules/citations-resolve.ts): anchor-required, anchor-not-on-last-line,
// anchor-not-unique-in-range, and the test-file block-boundary check
// applied to a full citation's own range.
const REQUIRE_ANCHORS_ROOT = path.join(
  FIXTURES_DIR,
  "citations-resolve-require-anchors",
);

function loadRequireAnchors(allow: string[] = []) {
  const ctx = loadFixture(
    "citations-resolve-require-anchors/docs/okf",
    REQUIRE_ANCHORS_ROOT,
  );
  return { ...ctx, requireAnchors: { allow } };
}

describe("citations-resolve: --require-anchors opt-in", () => {
  it("without the opt-in, none of the four new checks fire even though every fixture condition is present", () => {
    const ctx = loadFixture(
      "citations-resolve-require-anchors/docs/okf",
      REQUIRE_ANCHORS_ROOT,
    );
    const findings = citationsResolveRule.run(ctx);
    // test-range-start-not-head/test-range-end-not-closing are not
    // opt-in checks at all (see checkShortFormTarget) and this fixture
    // has no short-form citation to trigger either one; they are omitted
    // here rather than asserted as "never fires under the opt-in", which
    // would not be testing anything this fixture can actually exercise.
    const newRuleIds = [
      "anchor-required",
      "anchor-not-on-last-line",
      "anchor-not-unique-in-range",
      "test-range-straddles-block",
    ];
    const hits = findings.filter((f) =>
      newRuleIds.some((id) => f.message.includes(`[${id}]`)),
    );
    expect(hits).toEqual([]);
  });

  it("anchor-required: an unanchored full citation into an in-repo file is flagged once the opt-in is on", () => {
    const findings = citationsResolveRule.run(loadRequireAnchors());
    const f = findingFor(findings, "src/target.ts:2");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[anchor-required]");
    expect(f?.severity).toBe("warning");
  });

  it("anchor-required: an unanchored full citation into an allowlisted target is not flagged", () => {
    const findings = citationsResolveRule.run(
      loadRequireAnchors(["README.md"]),
    );
    const hit = findings.find((f) => f.message.startsWith("`README.md:1`"));
    expect(hit).toBeUndefined();
  });

  it("anchor-required: without the target on the allowlist, the same citation is flagged", () => {
    const findings = citationsResolveRule.run(loadRequireAnchors());
    const hit = findings.find(
      (f) =>
        f.message.startsWith("`README.md:1`") &&
        f.message.includes("[anchor-required]"),
    );
    expect(hit).toBeDefined();
  });

  it("anchor-required: an anchored full citation is never flagged, opt-in or not", () => {
    const findings = citationsResolveRule.run(loadRequireAnchors());
    const hit = findings.find((f) =>
      f.message.startsWith('`src/note.md:2#"Second line"`'),
    );
    expect(hit).toBeUndefined();
  });

  it("anchor-not-on-last-line: a string anchor found once, not on the range's last line, is flagged", () => {
    const findings = citationsResolveRule.run(loadRequireAnchors());
    const f = findingFor(findings, 'src/note.md:1-2#"First line"');
    expect(f).toBeDefined();
    expect(f?.message).toContain("[anchor-not-on-last-line]");
    expect(f?.message).toContain("line 1");
    expect(f?.message).toContain("(2)");
    expect(f?.severity).toBe("warning");
  });

  it("anchor-not-unique-in-range: a string anchor occurring twice in its own range is flagged, not anchor-not-on-last-line", () => {
    const findings = citationsResolveRule.run(loadRequireAnchors());
    const matches = findings.filter((f) =>
      f.message.startsWith('`src/target.ts:1-4#"dup marker"`'),
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]?.message).toContain("[anchor-not-unique-in-range]");
    expect(matches[0]?.message).toContain("occurs on 2 lines");
    expect(matches[0]?.severity).toBe("warning");
  });

  it("test-range-straddles-block: a full citation's range crossing into a different block's head line is flagged, opt-in only", () => {
    // This citation is also unanchored, so it separately gets an
    // anchor-required finding (see the test above); findingFor only
    // returns the first match for its citation prefix, so this asserts
    // against the specific straddle finding by rule id instead.
    const findings = citationsResolveRule.run(loadRequireAnchors());
    const matches = findings.filter((f) =>
      f.message.startsWith("`src/target.test.ts:4-10`"),
    );
    const straddle = matches.find((f) =>
      f.message.includes("[test-range-straddles-block]"),
    );
    expect(straddle).toBeDefined();
    expect(straddle?.severity).toBe("warning");
    expect(matches.some((f) => f.message.includes("[anchor-required]"))).toBe(
      true,
    );
  });

  it("test-range-straddles-block: a range ending on an it( head line is flagged", () => {
    // Also unanchored (separately gets anchor-required); assert against
    // the straddle finding by rule id, same reasoning as the test above.
    const findings = citationsResolveRule.run(loadRequireAnchors());
    const matches = findings.filter((f) =>
      f.message.startsWith("`src/straddle.test.ts:6-8`"),
    );
    const straddle = matches.find((f) =>
      f.message.includes("[test-range-straddles-block]"),
    );
    expect(straddle).toBeDefined();
    expect(straddle?.message).toContain("line 8");
    expect(straddle?.severity).toBe("warning");
  });

  it("test-range-straddles-block: a range containing an it( head line strictly inside (not the last line) is flagged", () => {
    const findings = citationsResolveRule.run(loadRequireAnchors());
    const matches = findings.filter((f) =>
      f.message.startsWith("`src/straddle.test.ts:6-9`"),
    );
    const straddle = matches.find((f) =>
      f.message.includes("[test-range-straddles-block]"),
    );
    expect(straddle).toBeDefined();
    expect(straddle?.message).toContain("line 8");
  });

  it("test-range-straddles-block: a range starting on a describe( head and staying inside its body is not flagged", () => {
    const findings = citationsResolveRule.run(loadRequireAnchors());
    const matches = findings.filter((f) =>
      f.message.startsWith("`src/straddle.test.ts:13-14`"),
    );
    expect(
      matches.some((f) => f.message.includes("[test-range-straddles-block]")),
    ).toBe(false);
  });

  it("test-range-straddles-block: a range entirely inside an it( body is not flagged", () => {
    const findings = citationsResolveRule.run(loadRequireAnchors());
    const matches = findings.filter((f) =>
      f.message.startsWith("`src/straddle.test.ts:21-22`"),
    );
    expect(
      matches.some((f) => f.message.includes("[test-range-straddles-block]")),
    ).toBe(false);
  });

  it("test-range-straddles-block: a non-test .ts target with a real top-level it( head inside the range is never checked", () => {
    const findings = citationsResolveRule.run(loadRequireAnchors());
    const matches = findings.filter((f) =>
      f.message.startsWith("`src/straddle-plain.ts:1-5`"),
    );
    expect(
      matches.some((f) => f.message.includes("[test-range-straddles-block]")),
    ).toBe(false);
  });

  it("test-range-straddles-block: a range running into a top-level test.each( head is flagged", () => {
    const findings = citationsResolveRule.run(loadRequireAnchors());
    const matches = findings.filter((f) =>
      f.message.startsWith("`src/straddle.test.ts:31-36`"),
    );
    expect(
      matches.some((f) => f.message.includes("[test-range-straddles-block]")),
    ).toBe(true);
  });

  it("anchor-not-on-last-line: a trailing comment line is content, so an anchor above it is flagged and an anchor on it is not", () => {
    const findings = citationsResolveRule.run(loadRequireAnchors());
    const above = findingFor(
      findings,
      'src/last-line.test.ts:11-14#"expect(marker).toBe(2)"',
    );
    expect(above).toBeDefined();
    expect(above?.message).toContain("[anchor-not-on-last-line]");
    expect(
      findingFor(findings, 'src/last-line.test.ts:11-14#"// trailing note"'),
    ).toBeUndefined();
  });

  it("anchor-required: a * glob allow pattern exempts a matching citedPath and nothing else", () => {
    const findings = citationsResolveRule.run(loadRequireAnchors(["*note.md"]));
    expect(findingFor(findings, "src/note.md:1-1")).toBeUndefined();
    const readme = findings.find(
      (f) =>
        f.message.startsWith("`README.md:1`") &&
        f.message.includes("[anchor-required]"),
    );
    expect(readme).toBeDefined();
    const exact = citationsResolveRule.run(loadRequireAnchors(["note.md"]));
    const stillFlagged = findingFor(exact, "src/note.md:1-1");
    expect(stillFlagged?.message).toContain("[anchor-required]");
  });

  it("test-range-straddles-block: a whole describe block citation, including its own nested it( heads, is not flagged", () => {
    // Guards against a false positive an AST-based reference check does
    // not produce: citing a whole `describe` that contains nested `it(`s
    // is not a straddle, the nested heads are exactly what the citation
    // is about.
    const findings = citationsResolveRule.run(loadRequireAnchors());
    const matches = findings.filter((f) =>
      f.message.startsWith("`src/straddle.test.ts:25-33`"),
    );
    expect(
      matches.some((f) => f.message.includes("[test-range-straddles-block]")),
    ).toBe(false);
  });

  it("test-range-straddles-block and anchor-not-found-in-range are both reported for the same citation when both problems are present", () => {
    // Before this round's fix, checkFullTarget returned the straddle
    // problem and never ran the anchor check at all, silently dropping
    // the anchor-not-found-in-range finding for any citation that also
    // straddled.
    const findings = citationsResolveRule.run(loadRequireAnchors());
    const matches = findings.filter((f) =>
      f.message.startsWith(
        '`src/straddle.test.ts:6-9#"typo text not present"`',
      ),
    );
    expect(
      matches.some((f) => f.message.includes("[test-range-straddles-block]")),
    ).toBe(true);
    expect(
      matches.some((f) => f.message.includes("[anchor-not-found-in-range]")),
    ).toBe(true);
  });

  it("anchor-not-on-last-line: a whole it( block citation ending on a bare `});` line is not flagged when the anchor is on the last real content line before it", () => {
    const findings = citationsResolveRule.run(loadRequireAnchors());
    const matches = findings.filter((f) =>
      f.message.startsWith(
        '`src/last-line.test.ts:4-7#"expect(value).toBe(1)"`',
      ),
    );
    expect(
      matches.some((f) => f.message.includes("[anchor-not-on-last-line]")),
    ).toBe(false);
  });

  it("anchor-not-on-last-line: the same whole it( block citation is flagged when the anchor is two content lines up instead of on the last content line", () => {
    const findings = citationsResolveRule.run(loadRequireAnchors());
    const f = findingFor(
      findings,
      'src/last-line.test.ts:4-7#"const value = 1"',
    );
    expect(f).toBeDefined();
    expect(f?.message).toContain("[anchor-not-on-last-line]");
    expect(f?.message).toContain("last content line");
  });

  it("anchor-not-on-last-line: a range ending on a real content line still requires the anchor on that exact line (no boilerplate carve-out applies)", () => {
    const findings = citationsResolveRule.run(loadRequireAnchors());
    const f = findingFor(
      findings,
      'src/last-line.test.ts:5-6#"const value = 1"',
    );
    expect(f).toBeDefined();
    expect(f?.message).toContain("[anchor-not-on-last-line]");
    expect(f?.message).toContain("(6)");
  });

  it("the opt-in checks are exempt for a reserved citing doc (log.md), the same carve-out already given to short-form matching", () => {
    const ctx = loadRequireAnchors();
    const logDoc = ctx.docs.find((d) => d.relPath.endsWith("log.md"));
    expect(logDoc).toBeDefined();
    expect(logDoc?.isReserved).toBe(true);
    const findings = citationsResolveRule.run(ctx);
    const logFindings = findings.filter((f) => f.file === logDoc?.relPath);
    const optInRuleIds = [
      "anchor-required",
      "anchor-not-on-last-line",
      "anchor-not-unique-in-range",
      "test-range-straddles-block",
    ];
    const hits = logFindings.filter((f) =>
      optInRuleIds.some((id) => f.message.includes(`[${id}]`)),
    );
    expect(hits).toEqual([]);
    // Sanity check: the same two citations, cited from the non-reserved
    // require-anchors.md doc, DO produce opt-in findings -- confirming
    // this test's absence of findings is the reserved-doc exemption, not
    // a fixture mistake that would silence them everywhere.
    const nonReservedHits = findings.filter(
      (f) =>
        f.file !== logDoc?.relPath &&
        optInRuleIds.some((id) => f.message.includes(`[${id}]`)),
    );
    expect(nonReservedHits.length).toBeGreaterThan(0);
  });
});

// Fixture: test/fixtures/citations-resolve-require-anchors-continuations/
// (docs/okf/require-anchors-continuations.md + src/target.ts). Exercises
// `anchor-required-continuation` (see `pushAnchorRequiredContinuation` and
// the "Anchor strictness (opt-in)" doc block in
// src/rules/citations-resolve.ts), the fifth --require-anchors check: a
// continuation (all three backtick forms) or a bound short-form citation
// chained off an in-repo full citation is flagged once the opt-in is on,
// even when its governing full citation is itself already anchored (an
// anchor on the full citation does not cover a later continuation of it).
// Also pins the status quo the task's spec originally assumed was already
// covered: in DEFAULT mode, a continuation that drifts onto a blank line
// or past EOF is still caught by the existing mechanical checks, while a
// continuation that merely drifts onto still-plausible content produces
// nothing at all -- exactly the gap this check closes only when opted in.
const REQUIRE_ANCHORS_CONT_ROOT = path.join(
  FIXTURES_DIR,
  "citations-resolve-require-anchors-continuations",
);

function loadRequireAnchorsCont(requireAnchors = false) {
  const ctx = loadFixture(
    "citations-resolve-require-anchors-continuations/docs/okf",
    REQUIRE_ANCHORS_CONT_ROOT,
  );
  return requireAnchors ? { ...ctx, requireAnchors: { allow: [] } } : ctx;
}

describe("citations-resolve: anchor-required-continuation (--require-anchors opt-in)", () => {
  it("default mode: exactly the two pre-existing mechanical findings, nothing new", () => {
    const findings = citationsResolveRule.run(loadRequireAnchorsCont());
    const messages = findings.map((f) => f.message).sort();
    expect(messages).toEqual(
      [
        "`src/target.ts:4 (continuation)`: start line is blank [blank-start-line]",
        "`src/target.ts:6-50 (continuation)`: citation exceeds file length (19 line(s)) [range-exceeds-file]",
      ].sort(),
    );
  });

  it("default mode: a clean colon-, dash-, and paren-form continuation off an anchored full citation produce no finding at all", () => {
    const findings = citationsResolveRule.run(loadRequireAnchorsCont());
    expect(
      findingFor(findings, "src/target.ts:2 (continuation)"),
    ).toBeUndefined();
    expect(
      findingFor(findings, "src/target.ts:5-7 (continuation)"),
    ).toBeUndefined();
    expect(
      findingFor(findings, "src/target.ts:10 (continuation)"),
    ).toBeUndefined();
  });

  it("--require-anchors: a colon-form fresh continuation off an anchored full citation is flagged anchor-required-continuation", () => {
    const findings = citationsResolveRule.run(loadRequireAnchorsCont(true));
    const f = findingFor(findings, "src/target.ts:2 (continuation)");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("warning");
    expect(f?.message).toContain("[anchor-required-continuation]");
    expect(f?.message).toContain("continuation `:2`");
    expect(f?.message).toContain(
      "is chained to the governing citation `src/target.ts:1`",
    );
    expect(f?.message).toContain("lift it into a full");
  });

  it("--require-anchors: a dash-form cont-ext continuation off an anchored full citation is flagged, naming its own raw form", () => {
    const findings = citationsResolveRule.run(loadRequireAnchorsCont(true));
    const f = findingFor(findings, "src/target.ts:5-7 (continuation)");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[anchor-required-continuation]");
    expect(f?.message).toContain("continuation -`7`");
    expect(f?.message).toContain(
      "is chained to the governing citation `src/target.ts:5`",
    );
  });

  it("--require-anchors: a paren-form fresh continuation off an anchored full citation is flagged, naming its own raw form", () => {
    const findings = citationsResolveRule.run(loadRequireAnchorsCont(true));
    const f = findingFor(findings, "src/target.ts:10 (continuation)");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[anchor-required-continuation]");
    expect(f?.message).toContain("continuation (`10`)");
    expect(f?.message).toContain(
      "is chained to the governing citation `src/target.ts:9`",
    );
  });

  it("--require-anchors: a continuation drifted onto a blank line gets BOTH the existing blank-start-line finding and anchor-required-continuation", () => {
    const findings = citationsResolveRule.run(loadRequireAnchorsCont(true));
    const matches = findings.filter((f) =>
      f.message.startsWith("`src/target.ts:4 (continuation)`"),
    );
    expect(matches.some((f) => f.message.includes("[blank-start-line]"))).toBe(
      true,
    );
    const anchorReq = matches.find((f) =>
      f.message.includes("[anchor-required-continuation]"),
    );
    expect(anchorReq).toBeDefined();
    expect(anchorReq?.message).toContain(
      "is chained to the governing citation `src/target.ts:2`",
    );
  });

  it("--require-anchors: a continuation drifted past EOF gets BOTH the existing range-exceeds-file finding and anchor-required-continuation", () => {
    const findings = citationsResolveRule.run(loadRequireAnchorsCont(true));
    const matches = findings.filter((f) =>
      f.message.startsWith("`src/target.ts:6-50 (continuation)`"),
    );
    expect(
      matches.some((f) => f.message.includes("[range-exceeds-file]")),
    ).toBe(true);
    const anchorReq = matches.find((f) =>
      f.message.includes("[anchor-required-continuation]"),
    );
    expect(anchorReq).toBeDefined();
    expect(anchorReq?.message).toContain(
      "is chained to the governing citation `src/target.ts:6`",
    );
  });

  it("--require-anchors: a bound short-form citation off an anchored full range citation is also flagged, for the identical reason a backtick continuation is", () => {
    const findings = citationsResolveRule.run(loadRequireAnchorsCont(true));
    const f = findingFor(findings, "src/target.ts:17-19 (short-form)");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[anchor-required-continuation]");
    expect(f?.message).toContain("continuation :17-19");
    expect(f?.message).toContain(
      "is chained to the governing citation `src/target.ts:17-19`",
    );
  });

  it("--require-anchors: an anchored full citation with no continuation at all is never flagged anchor-required-continuation or anchor-required", () => {
    const findings = citationsResolveRule.run(loadRequireAnchorsCont(true));
    const matches = findings.filter((f) =>
      f.message.startsWith('`src/target.ts:13#"qux"`'),
    );
    expect(matches).toEqual([]);
  });

  it("--require-anchors: a cont-ext chained off a preceding cont-fresh (not directly off the full citation) names the message honestly", () => {
    const findings = citationsResolveRule.run(loadRequireAnchorsCont(true));
    const fresh = findingFor(findings, "src/target.ts:18 (continuation)");
    expect(fresh).toBeDefined();
    expect(fresh?.message).toContain("[anchor-required-continuation]");
    expect(fresh?.message).toContain("continuation `:18`");
    expect(fresh?.message).toContain(
      "is chained to the governing citation `src/target.ts:17`",
    );
    const ext = findingFor(findings, "src/target.ts:18-19 (continuation)");
    expect(ext).toBeDefined();
    expect(ext?.message).toContain("[anchor-required-continuation]");
    expect(ext?.message).toContain("continuation -`19`");
    // The honest wording: this chains off the cont-fresh at line 18, not
    // literally an "extension" of the ORIGINAL full citation's own range
    // (line 17) -- `governingRange` still names the full citation (see
    // `pushAnchorRequiredContinuation`'s doc comment), so the message says
    // "chained to", never claims to be extending line 17 into 18-19.
    expect(ext?.message).toContain(
      "is chained to the governing citation `src/target.ts:17`",
    );
    expect(ext?.message).not.toContain("extends");
  });

  it("--require-anchors fixture: exactly the ten expected findings, no extras", () => {
    const findings = citationsResolveRule.run(loadRequireAnchorsCont(true));
    const ruleIds = findings
      .map((f) => f.message.match(/\[([\w-]+)\]$/)?.[1])
      .sort();
    expect(ruleIds).toEqual(
      [
        "anchor-required-continuation",
        "anchor-required-continuation",
        "anchor-required-continuation",
        "anchor-required-continuation",
        "anchor-required-continuation",
        "anchor-required-continuation",
        "anchor-required-continuation",
        "anchor-required-continuation",
        "blank-start-line",
        "range-exceeds-file",
      ].sort(),
    );
  });
});

// Fixture: test/fixtures/citations-resolve-require-anchors-continuation-exemptions/
// (docs/okf/exemptions.md, docs/okf/log.md + src/target.ts). Pins the two
// exemptions `pushAnchorRequiredContinuation` carries (see its doc comment
// in src/rules/citations-resolve.ts): a `requireAnchors.allow` pattern
// matched against the GOVERNING citation's own citedPath, and the
// reserved-citing-doc carve-out folded into `requireAnchorsForDoc` by the
// caller -- plus the two "no governing citation at all" cases (an
// out-of-scope leading-`/` citation, and an unresolvable one) that reset
// `governing` to null before the continuation is ever reached, so there is
// nothing for `anchor-required-continuation` to fire against either.
const REQUIRE_ANCHORS_CONT_EXEMPT_ROOT = path.join(
  FIXTURES_DIR,
  "citations-resolve-require-anchors-continuation-exemptions",
);

function loadRequireAnchorsContExempt(allow: string[] = []) {
  const ctx = loadFixture(
    "citations-resolve-require-anchors-continuation-exemptions/docs/okf",
    REQUIRE_ANCHORS_CONT_EXEMPT_ROOT,
  );
  return { ...ctx, requireAnchors: { allow } };
}

describe("citations-resolve: anchor-required-continuation's own exemptions", () => {
  it("requireAnchors.allow matching the governing citation's path exempts its continuation, same as anchor-required", () => {
    const exempt = citationsResolveRule.run(
      loadRequireAnchorsContExempt(["src/target.ts"]),
    );
    const exemptHit = exempt.filter(
      (f) =>
        f.file.endsWith("exemptions.md") &&
        f.message.includes("[anchor-required-continuation]"),
    );
    expect(exemptHit).toEqual([]);

    // Negative control: without the allow pattern, the very same
    // continuation IS flagged -- proves the absence above is the allow
    // exemption actually working, not a fixture that never fires at all
    // (this is the reviewer probe A mutant target: deleting the allow
    // check in `pushAnchorRequiredContinuation` leaves this control
    // passing but the exempt case above failing).
    const baseline = citationsResolveRule.run(loadRequireAnchorsContExempt());
    const baselineHit = baseline.filter(
      (f) =>
        f.file.endsWith("exemptions.md") &&
        f.message.includes("[anchor-required-continuation]"),
    );
    expect(baselineHit.length).toBe(1);
    expect(baselineHit[0]?.message).toContain("continuation `:2`");
  });

  it("a reserved citing doc (log.md) is exempt from anchor-required-continuation, not just the other opt-in checks", () => {
    const findings = citationsResolveRule.run(loadRequireAnchorsContExempt());
    const logHits = findings.filter(
      (f) =>
        f.file.endsWith("log.md") &&
        f.message.includes("[anchor-required-continuation]"),
    );
    expect(logHits).toEqual([]);

    // Negative control: the identical citation+continuation pair, cited
    // from the non-reserved exemptions.md doc instead, DOES produce the
    // finding -- proves the log.md absence above is the reserved-doc
    // exemption, not a fixture that never fires (reviewer probe B mutant
    // target: swapping `requireAnchorsForDoc` for `requireAnchors` at the
    // three call sites drops this carve-out but leaves the control
    // passing).
    const nonReservedHits = findings.filter(
      (f) =>
        f.file.endsWith("exemptions.md") &&
        f.message.includes("[anchor-required-continuation]"),
    );
    expect(nonReservedHits.length).toBeGreaterThan(0);
  });

  it("an out-of-scope (leading-`/`) governing citation leaves its continuation with nothing to validate against: no finding", () => {
    const findings = citationsResolveRule.run(loadRequireAnchorsContExempt());
    // /etc/app.yml is out of scope (leading `/`) and produces no finding of
    // its own either; assert there is no anchor-required-continuation
    // anywhere naming it as a governing citation.
    expect(
      findings.some((f) =>
        f.message.includes("chained to the governing citation `/etc/app.yml"),
      ),
    ).toBe(false);
  });

  it("a missing-file governing citation leaves its continuation with nothing to validate against: no anchor-required-continuation finding", () => {
    const findings = citationsResolveRule.run(loadRequireAnchorsContExempt());
    expect(
      findings.some((f) =>
        f.message.includes(
          "chained to the governing citation `does-not-exist.ts",
        ),
      ),
    ).toBe(false);
    // The missing-file citation itself is still reported (unrelated to
    // this rule) -- confirms the fixture actually exercises the
    // missing-file path rather than accidentally resolving.
    expect(findings.some((f) => f.message.includes("[missing-file]"))).toBe(
      true,
    );
  });
});

// The single fence state machine (scanFenceLines) every fence-aware check in
// this rule shares must follow the real CommonMark fence rules, which the
// local scanner used to get wrong in four ways: an info string containing a
// space was never recognised as an opener, a longer fence was closed by any
// line merely starting with three fence characters (ignoring both the fence
// length and any trailing text), and the same character had to match. Each
// case below drives the target-side anchor heading search (computeFencedLineIndices)
// over a target whose only level-1/level-2 heading sits ABOVE a fence holding
// a `# not a heading` line: if the fence is not scanned correctly, that `#`
// line is mistaken for the nearest enclosing heading and the citation below
// the fence comes back anchor-heading-mismatch.
describe("citations-resolve: CommonMark fence scanning (scanFenceLines)", () => {
  function runFenceCase(
    name: string,
    targetLines: string[],
    citation: string,
  ): Finding[] {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-fence-"),
    );
    try {
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, `src/${name}`),
        targetLines.join("\n") + "\n",
      );
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          `title: Fence scanning fixture ${name}`,
          "---",
          "",
          `Heading anchor past a fence in \`src/${name}:${citation}\`.`,
          "",
        ].join("\n"),
      );
      const ctx = loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot);
      return citationsResolveRule.run(ctx);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  it("opens a fence whose info string contains spaces", () => {
    const findings = runFenceCase(
      "fence-info.md",
      [
        "## [3.0.0] - 2026-03-01",
        "",
        "``` js title foo",
        "# not a heading",
        "echo hi",
        "```",
        "",
        "More content.",
      ],
      "8-8#3.0.0",
    );
    expect(findingFor(findings, "src/fence-info.md:8-8#3.0.0")).toBeUndefined();
  });

  it("does not close a longer fence on a shorter marker of the same character", () => {
    const findings = runFenceCase(
      "fence-long.md",
      [
        "## [3.0.0] - 2026-03-01",
        "",
        "````md",
        "```",
        "# not a heading",
        "```",
        "````",
        "More content.",
      ],
      "8-8#3.0.0",
    );
    expect(findingFor(findings, "src/fence-long.md:8-8#3.0.0")).toBeUndefined();
  });

  it("does not close a fence on a same-length marker carrying text", () => {
    const findings = runFenceCase(
      "fence-trailing.md",
      [
        "## [3.0.0] - 2026-03-01",
        "",
        "```",
        "``` js",
        "# not a heading",
        "```",
        "",
        "More content.",
      ],
      "8-8#3.0.0",
    );
    expect(
      findingFor(findings, "src/fence-trailing.md:8-8#3.0.0"),
    ).toBeUndefined();
  });

  it("opens and closes a tilde fence with an info string containing spaces", () => {
    const findings = runFenceCase(
      "fence-tilde.md",
      [
        "## [3.0.0] - 2026-03-01",
        "",
        "~~~ text extra",
        "# not a heading",
        "echo hi",
        "~~~",
        "",
        "More content.",
      ],
      "8-8#3.0.0",
    );
    expect(
      findingFor(findings, "src/fence-tilde.md:8-8#3.0.0"),
    ).toBeUndefined();
  });

  it("does not close a backtick fence on a tilde marker (the closer must reuse the fence's character)", () => {
    const findings = runFenceCase(
      "fence-mismatched.md",
      [
        "## [3.0.0] - 2026-03-01",
        "",
        "```",
        "~~~",
        "# not a heading",
        "```",
        "",
        "More content.",
      ],
      "8-8#3.0.0",
    );
    expect(
      findingFor(findings, "src/fence-mismatched.md:8-8#3.0.0"),
    ).toBeUndefined();
  });

  it("does not open a backtick fence whose info string contains a backtick (CommonMark: that line is a paragraph)", () => {
    // Treated as an opener, this line would fence everything after it, the
    // `#` line would be skipped, and the citation below would resolve
    // against the release heading. As a paragraph (the required reading),
    // the `#` line is the nearest enclosing heading and the anchor does not
    // match it.
    const findings = runFenceCase(
      "fence-backtick-info.md",
      [
        "## [3.0.0] - 2026-03-01",
        "",
        "```foo`bar",
        "# not a heading",
        "",
        "More content.",
      ],
      "6-6#3.0.0",
    );
    const f = findingFor(findings, "src/fence-backtick-info.md:6-6#3.0.0");
    expect(f).toBeDefined();
    expect(f?.message).toContain("[anchor-heading-mismatch]");
    expect(f?.message).toContain("not a heading");
  });

  it("opens a fence on a 4-space-indented marker (this scanner trims; the indent is ignored)", () => {
    // Documents the deliberate difference from CommonMark and from
    // reserved-files-structure (which caps the indent at 0-3 spaces): this
    // file trims each line before matching fences, so indentation never
    // changes which lines are fenced. Under the CommonMark reading a 4-space
    // marker is indented code, not a fence, so the unindented `#` line below
    // would be a real heading and the citation would come back
    // anchor-heading-mismatch.
    const findings = runFenceCase(
      "fence-indented.md",
      [
        "## [3.0.0] - 2026-03-01",
        "",
        "    ```",
        "# not a heading",
        "    ```",
        "",
        "More content.",
      ],
      "7-7#3.0.0",
    );
    expect(
      findingFor(findings, "src/fence-indented.md:7-7#3.0.0"),
    ).toBeUndefined();
  });

  it("still opens a tilde fence whose info string contains a backtick", () => {
    const findings = runFenceCase(
      "fence-tilde-backtick.md",
      [
        "## [3.0.0] - 2026-03-01",
        "",
        "~~~ a`b",
        "# not a heading",
        "~~~",
        "",
        "More content.",
      ],
      "7-7#3.0.0",
    );
    expect(
      findingFor(findings, "src/fence-tilde-backtick.md:7-7#3.0.0"),
    ).toBeUndefined();
  });
});

describe("computeFencedSpans (citing-doc side)", () => {
  it("does not open a fence on a backtick marker whose info string contains a backtick", () => {
    const content = ["intro", "```foo`bar", "```"].join("\n");
    // The info-string line is a paragraph, not a delimiter: only the bare
    // marker on the last line opens a fence (unterminated, running to the
    // end). An opener taken on line 2 would instead span lines 2-3.
    const line2Start = "intro\n".length;
    const line3Start = line2Start + "```foo`bar\n".length;
    expect(computeFencedSpans(content)).toEqual([[line3Start, content.length]]);
  });
});

describe("citations-resolve: log.md step-5 per-entry scoping", () => {
  // log.md is append-at-top, so a full path written in a NEWER entry (top
  // of the file) is "earlier in the doc" than every older entry. Step 5
  // ("nearest earlier citation in the same doc") must therefore scan, for
  // log.md only, the entry that contains the bare citation, never the whole
  // doc: one new entry's `src/a/foo.ts` must not re-resolve (or keep
  // resolving) an old entry's bare `foo.ts` against it. Other docs keep the
  // whole-doc scan.
  const SRC = ["const a = 1;", "const b = 2;", "const c = 3;", ""].join("\n");

  function writeTwoFooFiles(tmpRoot: string) {
    fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
    for (const dir of ["src/a", "src/b"]) {
      fs.mkdirSync(path.join(tmpRoot, dir), { recursive: true });
      fs.writeFileSync(path.join(tmpRoot, dir, "foo.ts"), SRC);
    }
  }

  function writeLog(tmpRoot: string, lines: string[]) {
    fs.writeFileSync(path.join(tmpRoot, "docs/okf/log.md"), lines.join("\n"));
  }

  it("a full path in a newer log.md entry does not re-resolve an older entry's bare citation", () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-log-scope-"),
    );
    try {
      writeTwoFooFiles(tmpRoot);

      const OLD_ENTRY = [
        "## 2026-10-24",
        "",
        "- 2026-10-24T10:00:00Z, patched `foo.ts:1`, then its tail (`999`).",
        "",
      ];
      const NEW_ENTRY = [
        "## 2026-10-25",
        "",
        "- 2026-10-25T18:33:20Z, added `src/a/foo.ts:1` wiring.",
        "",
      ];

      writeLog(tmpRoot, [...NEW_ENTRY, ...OLD_ENTRY]);
      const withNewEntry = citationsResolveRule.run(
        loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot),
      );
      writeLog(tmpRoot, OLD_ENTRY);
      const withoutNewEntry = citationsResolveRule.run(
        loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot),
      );

      // The regression: adding the newer entry must change nothing.
      expect(withNewEntry).toEqual(withoutNewEntry);
      // And the old entry is still checked: with two foo.ts files the bare
      // citation reaches step 6 and lands as ambiguous (an unresolved
      // notice, not a silently re-resolved file), rather than vanishing.
      const f = findingFor(withoutNewEntry, "foo.ts:1");
      expect(f).toBeDefined();
      expect(f?.message).toContain("[unresolved-ambiguous]");
      expect(
        findingFor(withNewEntry, "foo.ts:999 (continuation)"),
      ).toBeUndefined();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("a bare citation in the SAME entry as its full path still resolves through step 5", () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-log-same-entry-"),
    );
    try {
      writeTwoFooFiles(tmpRoot);
      writeLog(tmpRoot, [
        "## 2026-10-25",
        "",
        "- 2026-10-25T10:00:00Z, patched `src/a/foo.ts:1` and `foo.ts:999` in one entry.",
        "",
      ]);

      const findings = citationsResolveRule.run(
        loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot),
      );
      // Step 5 is narrowed to the entry, not removed from log.md: within
      // one entry the "last full path mentioned" convention still binds,
      // so `foo.ts:999` resolves to src/a/foo.ts (not the step-6 ambiguity
      // the two same-named files would otherwise give) and drifts.
      const f = findingFor(findings, "foo.ts:999");
      expect(f).toBeDefined();
      expect(f?.message).toContain("[range-exceeds-file]");
      expect(f?.detail).toBe("resolvedTo: src/a/foo.ts");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it.each([
    ["a nested `- ` bullet", "  - nested note, patched `foo.ts:999` too."],
    ["an indented `#` line", "  # note: patched `foo.ts:999` too."],
  ])(
    "%s is a continuation line of its entry, not a new one, so step 5 still reaches the entry's full path",
    (_label, continuationLine) => {
      const tmpRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), "okf-citations-resolve-log-indent-"),
      );
      try {
        writeTwoFooFiles(tmpRoot);
        writeLog(tmpRoot, [
          "## 2026-10-25",
          "",
          "- 2026-10-25T10:00:00Z, patched `src/a/foo.ts:1` first,",
          continuationLine,
          "",
        ]);

        const findings = citationsResolveRule.run(
          loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot),
        );
        // An entry starts at a `- ` or `#` at COLUMN 0 only. An indented
        // one would cut the scope short, leave `src/a/foo.ts:1` out of it
        // and let the bare `foo.ts:999` fall to the two-file ambiguity.
        const f = findingFor(findings, "foo.ts:999");
        expect(f).toBeDefined();
        expect(f?.message).toContain("[range-exceeds-file]");
        expect(f?.detail).toBe("resolvedTo: src/a/foo.ts");
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
  );

  it("a non-log doc keeps the whole-doc step 5 across paragraphs and list items", () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-nonlog-scope-"),
    );
    try {
      writeTwoFooFiles(tmpRoot);
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "---",
          "",
          "Section one names `src/a/foo.ts:1` here.",
          "",
          "- An unrelated bullet line in between.",
          "",
          "Section three later cites `foo.ts:999`, still whole-doc step 5.",
          "",
        ].join("\n"),
      );

      const findings = citationsResolveRule.run(
        loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot),
      );
      // The bullet line above is exactly the boundary that would cut the
      // scan off if log.md's per-entry scope leaked to other docs; the
      // binding survives it here, pinning the whole-doc behaviour.
      const f = findingFor(findings, "foo.ts:999");
      expect(f).toBeDefined();
      expect(f?.message).toContain("[range-exceeds-file]");
      expect(f?.detail).toBe("resolvedTo: src/a/foo.ts");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("citations-resolve: log.md continuation per-entry scoping", () => {
  // Same append-at-top geometry as the step-5 scoping above, applied to the
  // continuation `governing` state: in log.md only, a continuation chains
  // off a full citation only within the entry that citation sits in, so a
  // full path in a newer entry must not govern a bare continuation tail in
  // an older entry below it. Other docs keep the document-wide chain.
  const SRC = ["const a = 1;", "const b = 2;", "const c = 3;", ""].join("\n");

  function writeFoo(tmpRoot: string) {
    fs.mkdirSync(path.join(tmpRoot, "src/a"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, "src/a/foo.ts"), SRC);
  }

  function writeLog(tmpRoot: string, lines: string[]) {
    fs.writeFileSync(path.join(tmpRoot, "docs/okf/log.md"), lines.join("\n"));
  }

  it("a full path in a newer log.md entry does not govern an older entry's bare continuation tail", () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-cont-scope-"),
    );
    try {
      writeFoo(tmpRoot);
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });

      // The older entry carries ONLY a bare continuation tail: no full
      // citation of its own, so on its own it has nothing to chain to.
      const OLD_ENTRY = [
        "## 2026-10-24",
        "",
        "- 2026-10-24T10:00:00Z, patched the tail of an old note (`999`).",
        "",
      ];
      const NEW_ENTRY = [
        "## 2026-10-25",
        "",
        "- 2026-10-25T18:33:20Z, added `src/a/foo.ts:1` wiring.",
        "",
      ];

      writeLog(tmpRoot, [...NEW_ENTRY, ...OLD_ENTRY]);
      const withNewEntry = citationsResolveRule.run(
        loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot),
      );
      writeLog(tmpRoot, OLD_ENTRY);
      const withoutNewEntry = citationsResolveRule.run(
        loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot),
      );

      // The regression: adding the newer entry must change nothing. Before
      // the per-entry governing reset the tail chained to `src/a/foo.ts:1`
      // and reported `src/a/foo.ts:999 (continuation)` [range-exceeds-file].
      expect(withNewEntry).toEqual(withoutNewEntry);
      expect(
        findingFor(withNewEntry, "src/a/foo.ts:999 (continuation)"),
      ).toBeUndefined();
      expect(
        findingFor(withoutNewEntry, "src/a/foo.ts:999 (continuation)"),
      ).toBeUndefined();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("a continuation in the SAME log.md entry as its full citation is still checked", () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-cont-same-entry-"),
    );
    try {
      writeFoo(tmpRoot);
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      writeLog(tmpRoot, [
        "## 2026-10-25",
        "",
        "- 2026-10-25T10:00:00Z, patched `src/a/foo.ts:1`, tail (`999`).",
        "",
      ]);

      const findings = citationsResolveRule.run(
        loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot),
      );
      // Per entry, not per file: within one entry the chain survives, so
      // the tail is checked against src/a/foo.ts and drifts past its
      // 3-line end.
      const f = findingFor(findings, "src/a/foo.ts:999 (continuation)");
      expect(f).toBeDefined();
      expect(f?.message).toContain("[range-exceeds-file]");
      expect(f?.detail).toBe("resolvedTo: src/a/foo.ts");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it.each([
    [
      "in the same entry as its start",
      [
        "## 2026-10-25",
        "",
        "- 2026-10-25T10:00:00Z, patched `src/a/foo.ts:1`-`999` in one go.",
        "",
      ],
      true,
    ],
    [
      "behind an entry boundary",
      [
        "## 2026-10-25",
        "",
        "- 2026-10-25T18:33:20Z, added `src/a/foo.ts:1` wiring.",
        "- 2026-10-24T10:00:00Z, an older note ends on a dangling -`999`.",
        "",
      ],
      false,
    ],
  ])(
    "a split range whose end sits %s",
    (_label, logLines: string[], extendsRange: boolean) => {
      const tmpRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), "okf-citations-resolve-cont-split-"),
      );
      try {
        writeFoo(tmpRoot);
        fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
        writeLog(tmpRoot, logLines);

        const findings = citationsResolveRule.run(
          loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot),
        );
        // The end extends the start within one entry and drifts past the
        // 3-line file; behind an entry boundary there is no start to extend,
        // so the tail is skipped like one at the very top of a doc.
        const f = findingFor(findings, "src/a/foo.ts:1-999 (continuation)");
        if (extendsRange) {
          expect(f).toBeDefined();
          expect(f?.message).toContain("[range-exceeds-file]");
          expect(f?.detail).toBe("resolvedTo: src/a/foo.ts");
        } else {
          expect(f).toBeUndefined();
        }
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
  );

  it("a non-log doc keeps document-wide continuation chaining across entry-shaped lines", () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "okf-citations-resolve-cont-nonlog-"),
    );
    try {
      writeFoo(tmpRoot);
      fs.mkdirSync(path.join(tmpRoot, "docs/okf"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "docs/okf/doc.md"),
        [
          "---",
          "type: reference",
          "---",
          "",
          "Section one names `src/a/foo.ts:1` here.",
          "",
          "- A later bullet cites only its tail (`999`), still chained.",
          "",
        ].join("\n"),
      );

      const findings = citationsResolveRule.run(
        loadBundle(path.join(tmpRoot, "docs/okf"), tmpRoot),
      );
      // The column-0 bullet line is exactly the entry boundary that would
      // cut the chain off if log.md's per-entry governing reset leaked to
      // other docs; the chain survives it here, pinning document-wide
      // behaviour for non-log docs.
      const f = findingFor(findings, "src/a/foo.ts:999 (continuation)");
      expect(f).toBeDefined();
      expect(f?.message).toContain("[range-exceeds-file]");
      expect(f?.detail).toBe("resolvedTo: src/a/foo.ts");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

/**
 * `.php` and the five Drupal module-file extensions (`.module`, `.install`,
 * `.inc`, `.theme`, `.profile`) as citation targets, the PHPUnit `*Test.php`
 * test-block grammar, and the `.twig` / `.phpx` look-alikes that must stay
 * unrecognised. `.php` joined every extension set the way `.go` and `.tsx`
 * did (see citations-resolve-go.test.ts and citations-resolve-tsx.test.ts);
 * the fixture repo is test/fixtures/citations-resolve-php/, a Drupal-ish
 * tree: `web/modules/custom/mymodule/src/Example.php` (a class and a method,
 * one lone `}` line, 18 lines long), the same module's `.module`/`.install`/
 * `.inc` files and `web/themes/custom/mytheme/`'s `.theme`/`.profile` files
 * (each 9 lines, needle comment on line 7, lone closing `}` on line 9),
 * `tests/src/Functional/ExampleTest.php` (setUp, two test methods one of
 * which has a nested `if`, a static data provider, four more test-method
 * heads covering every modifier form plus the modifier-less one, a method
 * closing on `} // end`, methods marked by `#[Test]` or `@test` in every
 * accepted form, and the look-alikes that are not markers), `src/foo.test.php` (the lower-case name that is
 * not the `*Test.php` convention) and `docs/okf/sample.md` naming them, the
 * out-of-scope look-alikes and the drifted citations.
 */
describe("citations-resolve PHP and Drupal-extension targets", () => {
  const PHP_ROOT = path.join(FIXTURES_DIR, "citations-resolve-php");
  const MOD = "web/modules/custom/mymodule";
  const THEME = "web/themes/custom/mytheme";
  const EXAMPLE = `${MOD}/src/Example.php`;
  const TEST_FILE = `${MOD}/tests/src/Functional/ExampleTest.php`;

  function loadPhp(requireAnchors = false) {
    const ctx = loadFixture("citations-resolve-php/docs/okf", PHP_ROOT);
    return requireAnchors ? { ...ctx, requireAnchors: { allow: [] } } : ctx;
  }

  /** Every finding (of any kind) whose label is this exact citation. */
  function phpFindingsFor(findings: Finding[], citation: string): Finding[] {
    const prefix = `\`${citation}\`: `;
    return findings.filter((f) => f.message.startsWith(prefix));
  }

  /** `extension-unrecognised` findings, optionally narrowed to one citation. */
  function noticesFor(findings: Finding[], citation?: string): Finding[] {
    const all = findings.filter((f) =>
      f.message.includes("[extension-unrecognised]"),
    );
    return citation === undefined
      ? all
      : all.filter((f) => f.message.startsWith(`\`${citation}\`: `));
  }

  // AC1: a valid `.php` citation passes, and the two failure modes produce
  // the same findings they produce for a `.ts` target.
  it("a correct .php range on real content produces no finding", () => {
    const findings = citationsResolveRule.run(loadPhp());
    expect(phpFindingsFor(findings, `${EXAMPLE}:13-16`)).toHaveLength(0);
  });

  it("an anchored .php citation whose needle sits on the cited line produces no finding", () => {
    const findings = citationsResolveRule.run(loadPhp());
    expect(
      phpFindingsFor(findings, `${EXAMPLE}:13-16#"needle in greeting"`),
    ).toHaveLength(0);
  });

  it("a .php range whose end line is wrong fails like a .ts one", () => {
    const findings = citationsResolveRule.run(loadPhp());
    const f = findingFor(findings, `${EXAMPLE}:13-999`);
    expect(f).toBeDefined();
    expect(f?.message).toContain("[range-exceeds-file]");
    expect(f?.message).toContain("citation exceeds file length");
    expect(f?.severity).toBe("warning");
  });

  it("a .php anchor outside the cited range fails like a .ts one", () => {
    const findings = citationsResolveRule.run(loadPhp());
    const f = findingFor(findings, `${EXAMPLE}:12-13#"needle in greeting"`);
    expect(f).toBeDefined();
    expect(f?.message).toContain("[anchor-not-found-in-range]");
    expect(f?.severity).toBe("warning");
  });

  it("a missing .php file is reported as missing", () => {
    const findings = citationsResolveRule.run(loadPhp());
    const f = findingFor(findings, `${MOD}/src/Missing.php:5`);
    expect(f).toBeDefined();
    expect(f?.message).toContain("[missing-file]");
  });

  it("a .php citation starting on a lone `}` line is flagged closing-brace-start-line, like a .go one", () => {
    // PHP blocks close on `}`, so the closing-only start-line grammar
    // applies unchanged; the class's own closing brace ends a range
    // normally, exactly as `}` does in Go.
    const findings = citationsResolveRule.run(loadPhp());
    const f = findingFor(findings, `${EXAMPLE}:16`);
    expect(f).toBeDefined();
    expect(f?.message).toContain("[closing-brace-start-line]");
    expect(f?.severity).toBe("warning");
    expect(phpFindingsFor(findings, `${EXAMPLE}:8-18`)).toHaveLength(0);
  });

  // AC1: a citation of each of the five Drupal extensions is resolved, so no
  // `extension-unrecognised` notice exists for any of them.
  it("a citation of each of the five Drupal module-file extensions resolves, with no extension-unrecognised notice for any of them", () => {
    const findings = citationsResolveRule.run(loadPhp());
    const targets = [
      `${MOD}/mymodule.module`,
      `${MOD}/mymodule.install`,
      `${MOD}/mymodule.inc`,
      `${THEME}/mytheme.theme`,
      `${THEME}/mytheme.profile`,
    ];
    for (const target of targets) {
      expect(
        phpFindingsFor(findings, `${target}:6-9`),
        `expected no finding for ${target}:6-9`,
      ).toHaveLength(0);
      expect(
        noticesFor(findings, `${target}:6-9`),
        `expected no notice for ${target}:6-9`,
      ).toHaveLength(0);
    }
    // Anchored too: the same five, needle comment on the cited line.
    for (const [target, needle] of [
      [`${MOD}/mymodule.module`, "needle in mymodule_help"],
      [`${MOD}/mymodule.install`, "needle in mymodule_install"],
      [`${MOD}/mymodule.inc`, "needle in mymodule_counter"],
      [`${THEME}/mytheme.theme`, "needle in mytheme_preprocess_page"],
      [`${THEME}/mytheme.profile`, "needle in mytheme_install_tasks"],
    ] as const) {
      expect(
        phpFindingsFor(findings, `${target}:6-9#"${needle}"`),
        `expected no finding for ${target} anchored`,
      ).toHaveLength(0);
    }
  });

  // The positive companion of the test above, and the one that actually
  // pins CITATION_RE's alternation: a citation the extension set refuses is
  // not even noticed (the `extension-unrecognised` scan is the
  // RECOGNISED_EXTS complement, which no CITATION_RE-only mutant touches),
  // so "no finding" alone would pass. Each extension must report the same
  // drift finding a `.ts` target reports for the same mistake.
  it("a wrong end line is reported for each of the five Drupal module-file extensions, so each is really checked", () => {
    const findings = citationsResolveRule.run(loadPhp());
    for (const target of [
      `${MOD}/mymodule.module`,
      `${MOD}/mymodule.install`,
      `${MOD}/mymodule.inc`,
      `${THEME}/mytheme.theme`,
      `${THEME}/mytheme.profile`,
    ]) {
      const f = findingFor(findings, `${target}:6-999`);
      expect(f, `expected ${target}:6-999 to be flagged`).toBeDefined();
      expect(f?.message).toContain("[range-exceeds-file]");
      expect(f?.message).toContain("citation exceeds file length");
      expect(f?.severity).toBe("warning");
    }
  });

  // AC1 (closing-brace start lines, the five Drupal extensions): each of the
  // five is in CLOSING_ONLY_EXTS, so a citation of one starting on its lone
  // closing `}` line (line 9 in every one of them) is the same drift
  // signature a `.php` or `.go` target gives. One finding per file, no more:
  // an extension dropped from CLOSING_ONLY_EXTS loses its finding, and the
  // citation stays otherwise clean (a recognised extension, real lines), so
  // this test is what pins each of the five entries individually.
  it("a citation of each of the five Drupal extensions starting on its lone closing `}` line is flagged closing-brace-start-line", () => {
    const findings = citationsResolveRule.run(loadPhp());
    for (const target of [
      `${MOD}/mymodule.module`,
      `${MOD}/mymodule.install`,
      `${MOD}/mymodule.inc`,
      `${THEME}/mytheme.theme`,
      `${THEME}/mytheme.profile`,
    ]) {
      const all = phpFindingsFor(findings, `${target}:9`);
      expect(all, `expected exactly one finding for ${target}:9`).toHaveLength(
        1,
      );
      expect(all[0]?.message, `${target}:9 message`).toContain(
        "[closing-brace-start-line]",
      );
      expect(all[0]?.message, `${target}:9 message`).toContain(
        'start line is only a closing brace/bracket ("}")',
      );
      expect(all[0]?.severity).toBe("warning");
    }
  });

  // AC2: `.twig` is out of scope and `.phpx` is not `.php`; each fires
  // exactly one notice naming its own extension, in both the
  // directory-qualified and the directory-less range form.
  it(".twig and .phpx citations still produce exactly one extension-unrecognised notice each", () => {
    const findings = citationsResolveRule.run(loadPhp());
    for (const [citation, ext] of [
      [`${THEME}/templates/page.twig:3`, ".twig"],
      ["foo.twig:3-4", ".twig"],
      [`${MOD}/src/foo.phpx:3`, ".phpx"],
      ["foo.phpx:3-4", ".phpx"],
    ] as const) {
      const all = phpFindingsFor(findings, citation);
      expect(all, `expected exactly one finding for ${citation}`).toHaveLength(
        1,
      );
      expect(all[0]?.message).toContain("[extension-unrecognised]");
      expect(all[0]?.message).toContain(`"${ext}"`);
      expect(all[0]?.message).toContain("the citation is not checked");
      expect(all[0]?.severity).toBe("notice");
    }
  });

  it("a longer extension that starts with a recognised one is never truncated to it", () => {
    // `.phpt` must not be read as `.php` (the same backtracking trap the
    // prose rule's `(?!\w)` lookahead guards against; CITATION_RE's required
    // `:` is what refuses it here), `.include` not `.inc`, a real Drupal
    // `.themes` file not `.theme`, and `foo.php.bak` is a `.bak` file.
    const findings = citationsResolveRule.run(loadPhp());
    for (const [citation, ext] of [
      [`${MOD}/src/foo.phpt:3`, ".phpt"],
      [`${MOD}/src/foo.php.bak:3`, ".bak"],
      [`${MOD}/mymodule.include:3`, ".include"],
      [`${THEME}/mytheme.themes:3`, ".themes"],
    ] as const) {
      const all = phpFindingsFor(findings, citation);
      expect(all, `expected exactly one finding for ${citation}`).toHaveLength(
        1,
      );
      expect(all[0]?.message).toContain(`"${ext}"`);
      expect(all[0]?.severity).toBe("notice");
    }
  });

  it("no fixture citation of a recognised PHP-family extension is noticed as unrecognised", () => {
    // The complement of the two tests above: every `extension-unrecognised`
    // notice this fixture produces names one of the six out-of-scope
    // extensions, never `.php`, `.module`, `.install`, `.inc`, `.theme` or
    // `.profile`.
    const findings = citationsResolveRule.run(loadPhp());
    const outOfScope = new Set([
      ".twig",
      ".phpx",
      ".phpt",
      ".bak",
      ".include",
      ".themes",
    ]);
    const noticed = noticesFor(findings).map(
      (f) => (f.message.match(/extension "(\.[^"]+)"/) ?? [])[1],
    );
    expect(noticed).toHaveLength(8);
    expect(noticed.every((ext) => outOfScope.has(ext ?? ""))).toBe(true);
  });

  // AC1 (test heads): a `*Test.php` target gets PHP's own head and closing
  // grammar -- a `function testXxx(` head closing on `}` -- held by the same
  // short-form whole-block rule the JS and Go grammars are, with the same
  // warning/notice split.
  it("a short-form range covering a whole PHPUnit test method is clean: PHP gets its own head/closing grammar", () => {
    const findings = citationsResolveRule.run(loadPhp());
    for (const citation of [
      `${TEST_FILE}:17-19 (short-form)`,
      `${TEST_FILE}:21-25 (short-form)`,
      `${TEST_FILE}:21-26 (short-form)`,
    ]) {
      expect(
        phpFindingsFor(findings, citation),
        `expected no ${citation}`,
      ).toHaveLength(0);
    }
  });

  it("a *Test.php short-form range starting off the method head is flagged test-range-start-not-head", () => {
    const findings = citationsResolveRule.run(loadPhp());
    const f = findingFor(findings, `${TEST_FILE}:18-19 (short-form)`);
    expect(f).toBeDefined();
    expect(f?.message).toContain("[test-range-start-not-head]");
    expect(f?.message).toContain('"function testXxx("');
    expect(f?.severity).toBe("warning");
  });

  it("a *Test.php short-form range ending mid-method is flagged test-range-end-not-closing, as a NOTICE", () => {
    const findings = citationsResolveRule.run(loadPhp());
    const f = findingFor(findings, `${TEST_FILE}:17-18 (short-form)`);
    expect(f).toBeDefined();
    expect(f?.message).toContain("[test-range-end-not-closing]");
    expect(f?.message).toContain('closing "}" line');
    expect(f?.severity).toBe("notice");
  });

  it("setUp() and a data provider are not test-method heads, so a range starting on either is drift", () => {
    const findings = citationsResolveRule.run(loadPhp());
    for (const citation of [
      `${TEST_FILE}:13-15 (short-form)`,
      `${TEST_FILE}:28-30 (short-form)`,
    ]) {
      const f = findingFor(findings, citation);
      expect(f, `expected ${citation} to be flagged`).toBeDefined();
      expect(f?.message).toContain("[test-range-start-not-head]");
      expect(f?.severity).toBe("warning");
    }
  });

  // AC2: the head grammar's optional-modifier group is the full set, not just
  // `public`: `static`, `final` and `protected` heads and a head with NO
  // modifier at all are heads too, so a short-form range over each of those
  // whole methods (`public static function testA(`, `final public function
  // testB(`, `protected function testC(`, bare `function testD(`) is clean.
  // Narrowing the group to `(?:public)` turns the `static`, `final` and
  // `protected` heads into `test-range-start-not-head` warnings and fails
  // this test; making the group mandatory (`*` to `+`) fails it on the
  // modifier-less head; dropping it outright is caught by the
  // `public function testGreeting(` case above -- so every shape of the
  // group, and the no-modifier shape, is pinned.
  it("a static, final, protected or modifier-less test-method head is a head too, so each whole-method short-form range over them is clean", () => {
    const findings = citationsResolveRule.run(loadPhp());
    for (const citation of [
      `${TEST_FILE}:32-34 (short-form)`,
      `${TEST_FILE}:36-38 (short-form)`,
      `${TEST_FILE}:40-42 (short-form)`,
      `${TEST_FILE}:44-46 (short-form)`,
    ]) {
      expect(
        phpFindingsFor(findings, citation),
        `expected no ${citation}`,
      ).toHaveLength(0);
    }
  });

  // AC4: the closing line must be exactly `}` once trimmed, not merely start
  // with one: a method whose brace line carries a trailing comment
  // (`} // end`) is not a closing line, so a range ending there is the same
  // drift notice a mid-method end is. Loosening PHP_TEST_CLOSING_LINE_RE from
  // `/^\}$/` to `/^\}/` accepts it and fails this test.
  it("a *Test.php short-form range ending on a commented closing line (`} // end`) is flagged test-range-end-not-closing", () => {
    const findings = citationsResolveRule.run(loadPhp());
    const f = findingFor(findings, `${TEST_FILE}:48-50 (short-form)`);
    expect(f).toBeDefined();
    expect(f?.message).toContain("[test-range-end-not-closing]");
    expect(f?.message).toContain('closing "}" line');
    expect(f?.message).toContain('"} // end"');
    expect(f?.severity).toBe("notice");
  });

  // AC3: PHP_TEST_FILE_RE is matched case-sensitively, because the PHPUnit
  // convention is a capital `Test` on a class name: `foo.test.php` is that
  // convention's own negative control, an ordinary PHP target that is never
  // held to the test grammar -- so a short-form range starting on its one
  // ordinary method line is clean, exactly as in Example.php above. Giving
  // PHP_TEST_FILE_RE the `i` flag makes this file a test file and turns that
  // range into a `test-range-start-not-head` warning, failing this test.
  it("a lower-case .test.php file is not a *Test.php file, so the PHP test grammar never applies to it", () => {
    const findings = citationsResolveRule.run(loadPhp());
    for (const citation of [
      `${MOD}/src/foo.test.php:9-11`,
      `${MOD}/src/foo.test.php:9-11 (short-form)`,
    ]) {
      expect(
        phpFindingsFor(findings, citation),
        `expected no ${citation}`,
      ).toHaveLength(0);
    }
    expect(
      findings.filter(
        (f) =>
          f.message.includes("foo.test.php") &&
          f.message.includes("[test-range-"),
      ),
      `expected no test-range-* finding for ${MOD}/src/foo.test.php`,
    ).toHaveLength(0);
  });

  // A method PHPUnit treats as a test because it is marked (a `Test`
  // attribute or an `@test` docblock tag) is a head whatever it is named; the
  // head line is its `function` line.
  it.each([
    ["#[Test] on the head line", 52, 54],
    ["#[Test] on the line above", 57, 59],
    ["a fully qualified attribute", 62, 64],
    ["a grouped attribute, Test last", 67, 69],
    ["#[Test] with a docblock between it and the head", 75, 77],
    ["an @test docblock", 84, 86],
    [
      "an @test docblock with an attribute line between it and the head",
      92,
      94,
    ],
    ["#[Test] with a blank line before the head", 155, 157],
    ["an attribute whose string argument holds a `]`", 160, 162],
  ])(
    "a short-form range over a whole method marked by %s is clean",
    (_label, from, to) => {
      const findings = citationsResolveRule.run(loadPhp());
      expect(
        phpFindingsFor(findings, `${TEST_FILE}:${from}-${to} (short-form)`),
      ).toHaveLength(0);
    },
  );

  it.each([
    ["#[TestDox(...)]", 97, 99],
    ["#[TestWith([...])]", 102, 104],
    ["#[Depends(...)]", 107, 109],
    ["#[Group('test')]", 112, 114],
    ["a // @test line comment", 117, 119],
    ["an @test in a plain block comment", 124, 126],
    ["an @testdox tag", 131, 133],
    ["a marker separated by a property line", 138, 140],
    ["a multi-line attribute (documented limit)", 144, 146],
    ["a Test name nested inside another attribute's arguments", 149, 151],
    ["a look-alike #[SmokeTest] attribute", 165, 167],
    ["a one-line #[Test] property directly above", 170, 172],
    ["a # @test line comment", 175, 177],
    ["a one-line #[Test] constant directly above", 180, 182],
  ])(
    "a method with %s is not a head: a short-form range on its function line is test-range-start-not-head",
    (_label, from, to) => {
      const findings = citationsResolveRule.run(loadPhp());
      const f = findingFor(findings, `${TEST_FILE}:${from}-${to} (short-form)`);
      expect(f).toBeDefined();
      expect(f?.message).toContain("[test-range-start-not-head]");
      expect(f?.message).toContain("test-method head line");
      expect(f?.message).toContain('"function testXxx("');
      expect(f?.severity).toBe("warning");
    },
  );

  it("the head line is the function line: a range starting on the attribute or the docblock line of a marked method is test-range-start-not-head", () => {
    const findings = citationsResolveRule.run(loadPhp());
    for (const [from, to] of [
      [56, 59],
      [79, 86],
    ] as const) {
      const f = findingFor(findings, `${TEST_FILE}:${from}-${to} (short-form)`);
      expect(f, `expected ${from}-${to} to be flagged`).toBeDefined();
      expect(f?.message).toContain("[test-range-start-not-head]");
      expect(f?.severity).toBe("warning");
    }
  });

  it("a non-test .php target is never held to the test grammar: its short-form range on an ordinary method head is clean", () => {
    const findings = citationsResolveRule.run(loadPhp());
    expect(
      phpFindingsFor(findings, `${EXAMPLE}:13-16 (short-form)`),
    ).toHaveLength(0);
  });

  // The straddle companion, opt-in like the other grammars: a sibling method
  // head at the range's own indent is a straddle, a nested one is not.
  it("under --require-anchors the straddle check selects the PHP grammar too: a range running into the next test method is flagged, a whole method and a class-level range are not", () => {
    const findings = citationsResolveRule.run(loadPhp(true));
    const straddle = (citation: string): number =>
      phpFindingsFor(findings, citation).filter((f) =>
        f.message.includes("[test-range-straddles-block]"),
      ).length;
    expect(straddle(`${TEST_FILE}:17-21`)).toBe(1);
    expect(straddle(`${TEST_FILE}:17-19`)).toBe(0);
    // The class-level range starts at indent 0, so every method head inside
    // it is nested deeper and skipped.
    expect(straddle(`${TEST_FILE}:8-26`)).toBe(0);
    // A marked method whose name does not start with `test` is a sibling
    // head too: a range from one marked method into the next straddles.
    expect(straddle(`${TEST_FILE}:57-62`)).toBe(1);
    expect(straddle(`${TEST_FILE}:57-59`)).toBe(0);
    // A range may begin on the marker lines of its own method: the head it
    // contains is its own, not another block's.
    expect(straddle(`${TEST_FILE}:56-59`)).toBe(0);
    expect(straddle(`${TEST_FILE}:79-86`)).toBe(0);
    expect(straddle(`${TEST_FILE}:153-157`)).toBe(0);
    // A class-level range spanning every marked method.
    expect(straddle(`${TEST_FILE}:8-184`)).toBe(0);
    // Starting on the marker lines of one marked method and running into
    // the next marked method still straddles.
    expect(straddle(`${TEST_FILE}:56-62`)).toBe(1);
    // A range beginning on the line directly above a marked method's
    // attribute line (a property line) straddles into it.
    expect(straddle(`${TEST_FILE}:183-187`)).toBe(1);
    expect(straddle(`${TEST_FILE}:184-187`)).toBe(0);
    expect(straddle(`${TEST_FILE}:79-94`)).toBe(1);
  });

  it("under --require-anchors a .php anchor on the range's last content line is clean", () => {
    const findings = citationsResolveRule.run(loadPhp(true));
    expect(
      phpFindingsFor(findings, `${EXAMPLE}:13-16#"return 'hello';"`),
    ).toHaveLength(0);
  });

  it("the fixture doc produces exactly the expected findings, no extras", () => {
    const findings = citationsResolveRule.run(loadPhp());
    expect(findings).toHaveLength(43);
    expect(findings.filter((f) => f.severity === "warning")).toHaveLength(33);
    expect(findings.filter((f) => f.severity === "notice")).toHaveLength(10);
  });
});

describe("citations-resolve and prose-line-references: where a candidate is looked up", () => {
  // One world per test, `<tmp>/World`, with the repository root and the
  // bundle in it, and `<tmp>/names` for other names of the same directories.
  // Every file has one line and is cited at line 9, so a finding names the
  // file a citation was bound to: a path below `<tmp>/World` in the tables
  // below, or the reason why there is none.
  const MISSING = "missing";
  const NOT_CHECKED = "not checked";
  const AMBIGUOUS = "ambiguous";

  interface Scenario {
    name: string;
    root: string;
    bundle: string;
    files: string[];
    /** Symbolic links: path to target, relative to the link or `<World>/...`. */
    links?: Record<string, string>;
    /** Per doc: the cited names, and the outcome each of them must have. */
    docs: Record<string, Record<string, string>>;
    sources?: string[];
    /** Extra paragraphs of a doc, and the findings of `citations-resolve` on them. */
    extra?: Record<string, { text: string[]; findings: [string, string][] }>;
    /** Files outside the bound that a link in an outside bundle leads to. */
    followed?: string[];
    /** Spellings of `SPELLINGS` that do not apply. */
    without?: string[];
  }

  interface Place {
    /** The real paths, and the directory for other names. */
    world: string;
    names: string;
    root: string;
    bundle: string;
    scenario: Scenario;
  }

  const inWorldAlias = (p: Place, dir: string) => {
    const alias = path.join(p.names, "alias");
    if (!fs.existsSync(alias)) fs.symlinkSync(p.world, alias);
    return path.join(alias, dir);
  };
  const linkTo = (p: Place, name: string, dir: string) => {
    fs.symlinkSync(dir, path.join(p.names, name));
    return path.join(p.names, name);
  };
  const otherCase = (p: Place, dir: string) =>
    path.join(path.dirname(p.world), "wORLD", dir);

  /** The root and the bundle directory as the caller types them. */
  const SPELLINGS: Record<string, (p: Place) => [string, string]> = {
    plain: (p) => [p.root, p.bundle],
    "bundle through a link above the root": (p) => [
      p.root,
      inWorldAlias(p, p.scenario.bundle),
    ],
    "root through a link above it": (p) => [
      inWorldAlias(p, p.scenario.root),
      p.bundle,
    ],
    "both through a link above the root": (p) => [
      inWorldAlias(p, p.scenario.root),
      inWorldAlias(p, p.scenario.bundle),
    ],
    "root through a link to it": (p) => [linkTo(p, "root", p.root), p.bundle],
    "bundle through a link to it": (p) => [
      p.root,
      linkTo(p, "bundle", p.bundle),
    ],
    "bundle through a link to its parent": (p) => [
      p.root,
      path.join(
        linkTo(p, "parent", path.dirname(p.bundle)),
        path.basename(p.bundle),
      ),
    ],
    "bundle in another case": (p) => [p.root, otherCase(p, p.scenario.bundle)],
    "root in another case": (p) => [otherCase(p, p.scenario.root), p.bundle],
  };

  const OKF = "repo/pkg/docs/okf";
  const SCENARIOS: Scenario[] = [
    {
      // Every name but the first two has a twin elsewhere in the root, so
      // the search by name cannot stand in for the climb.
      name: "bundle inside the root",
      root: "repo",
      bundle: OKF,
      files: [
        `${OKF}/sub/next.ts`,
        "repo/pkg/docs/parent.ts",
        "repo/other/parent.ts",
        "repo/pkg/package.ts",
        "repo/other/package.ts",
        "repo/top.ts",
        "repo/other/top.ts",
        "above.ts",
      ],
      docs: {
        "sub/doc.md": {
          "next.ts": `${OKF}/sub/next.ts`,
          "parent.ts": "repo/pkg/docs/parent.ts",
          "package.ts": "repo/pkg/package.ts",
          "top.ts": "repo/top.ts",
          "above.ts": MISSING,
        },
      },
    },
    {
      name: "bundle inside the root, `..` in a source and a prior mention",
      root: "repo",
      bundle: OKF,
      files: ["source.ts", "prior.ts", "repo/readme.ts"],
      sources: ["../source.ts"],
      docs: { "doc.md": { "source.ts": MISSING, "prior.ts": MISSING } },
      extra: {
        "doc.md": {
          text: ["First `../prior.ts:1`."],
          findings: [["../prior.ts:1", "path-traversal-rejected"]],
        },
      },
    },
    {
      name: "bundle inside the root, links out of the root",
      root: "repo",
      bundle: OKF,
      files: ["out/secret.ts", "out/in/secret.ts", `${OKF}/plain.ts`],
      links: {
        [`${OKF}/file.ts`]: "../../../../out/secret.ts",
        [`${OKF}/dir`]: "<World>/out",
        [`${OKF}/gone`]: "<World>/gone",
        [`${OKF}/same.ts`]: "plain.ts",
        "repo/pkg/docs/up.ts": "../../../out/secret.ts",
      },
      // Enters the bundle by its alias when the bundle is typed through one.
      sources: [`../../names/alias/${OKF}/file.ts`],
      docs: {
        "doc.md": {
          "file.ts": NOT_CHECKED,
          "up.ts": NOT_CHECKED,
          "dir/secret.ts": NOT_CHECKED,
          "dir/in/secret.ts": NOT_CHECKED,
          "dir/none/secret.ts": NOT_CHECKED,
          "gone/secret.ts": NOT_CHECKED,
          "none/secret.ts": MISSING,
          "same.ts": `${OKF}/plain.ts`,
        },
      },
    },
    {
      name: "bundle equal to the root",
      root: "repo",
      bundle: "repo",
      files: ["repo/top.ts", "repo/other/top.ts", "above.ts", "out/secret.ts"],
      links: { "repo/dir": "<World>/out", "repo/gone": "<World>/gone" },
      docs: {
        "sub/doc.md": { "top.ts": "repo/top.ts", "above.ts": MISSING },
        "doc.md": {
          "dir/secret.ts": NOT_CHECKED,
          "dir/none/secret.ts": NOT_CHECKED,
          "gone/secret.ts": NOT_CHECKED,
        },
      },
    },
    {
      // The parent directories are the ones of the spelled path (pkg), not
      // the ones of the directory behind the link (deep).
      name: "bundle spelled through a link inside the root",
      root: "repo",
      bundle: "repo/pkg/link/okf",
      files: [
        "repo/deep/two/okf/next.ts",
        "repo/pkg/parent.ts",
        "repo/other/parent.ts",
        "repo/deep/real.ts",
        "repo/other/real.ts",
      ],
      links: { "repo/pkg/link": "../deep/two" },
      docs: {
        "doc.md": {
          "next.ts": "repo/deep/two/okf/next.ts",
          "parent.ts": "repo/pkg/parent.ts",
          "real.ts": AMBIGUOUS,
        },
      },
      // These two reach the bundle past the link inside the root.
      without: [
        "bundle through a link to it",
        "bundle through a link to its parent",
      ],
    },
    {
      name: "bundle that is a link inside the root",
      root: "repo",
      bundle: "repo/pkg/sub",
      files: ["repo/pkg/okf/next.ts"],
      links: { "repo/pkg/sub": "okf" },
      docs: { "doc.md": { "next.ts": "repo/pkg/okf/next.ts" } },
    },
    {
      // The names start with the root's and the bundle's name: inside is
      // judged by path components, not by a string prefix.
      name: "bundle outside the root",
      root: "repo",
      bundle: "repo-kb",
      files: [
        "repo/top.ts",
        "repo-kb/sub/next.ts",
        "repo-kb/near.ts",
        "repo-kb/near.md",
        "repo-kb/deep/source.ts",
        "repo-kb/deep/prior.ts",
        "repo-kb-private/secret.ts",
        "above.ts",
        "above.md",
        "above-source.ts",
        "out/followed.ts",
      ],
      links: { "repo-kb/dir": "../out" },
      sources: ["../repo-kb/deep/source.ts", "../above-source.ts"],
      docs: {
        "sub/doc.md": {
          "next.ts": "repo-kb/sub/next.ts",
          "near.ts": "repo-kb/near.ts",
          "above.ts": MISSING,
          "top.ts": "repo/top.ts",
          "source.ts": "repo-kb/deep/source.ts",
          "above-source.ts": MISSING,
          "prior.ts": "repo-kb/deep/prior.ts",
          "secret.ts": MISSING,
        },
        "doc.md": { "dir/followed.ts": "out/followed.ts" },
      },
      extra: {
        "sub/doc.md": {
          text: [
            "First `../repo-kb/deep/prior.ts:1`.",
            "First `../repo-kb-private/secret.ts:1`.",
            "Heading `near.md:#Nope`.",
            "Heading `above.md:#Nope`.",
          ],
          findings: [
            ["../repo-kb/deep/prior.ts:1", "path-traversal-rejected"],
            ["../repo-kb-private/secret.ts:1", "path-traversal-rejected"],
            ["near.md:#Nope", "repo-kb/near.md"],
            ["above.md:#Nope", MISSING],
          ],
        },
      },
      followed: ["out/followed.ts"],
    },
    {
      name: "root below the bundle",
      root: "kb/code",
      bundle: "kb",
      files: ["kb/near.ts", "kb/code/inner.ts", "above.ts", "out/secret.ts"],
      links: { "kb/code/leak.ts": "../../out/secret.ts" },
      docs: {
        "code/sub/doc.md": {
          "inner.ts": "kb/code/inner.ts",
          "leak.ts": NOT_CHECKED,
          "near.ts": MISSING,
          "above.ts": MISSING,
        },
        "doc.md": {
          "near.ts": "kb/near.ts",
          "inner.ts": "kb/code/inner.ts",
          "code/leak.ts": NOT_CHECKED,
          "above.ts": MISSING,
        },
      },
    },
    {
      name: "root that does not exist",
      root: "none",
      bundle: "kb",
      files: ["kb/near.ts", "above.ts"],
      docs: {
        "sub/doc.md": { "near.ts": "kb/near.ts", "above.ts": MISSING },
      },
      without: ["root through a link to it"],
    },
    {
      name: "root that is a link inside the bundle",
      root: "kb/code",
      bundle: "kb",
      files: ["real/inner.ts", "out/secret.ts"],
      links: { "kb/code": "../real", "real/leak.ts": "../out/secret.ts" },
      docs: {
        "doc.md": {
          "code/inner.ts": "real/inner.ts",
          "code/leak.ts": NOT_CHECKED,
        },
      },
      // With the root itself typed through another name, a citation through
      // this link is a link followed inside a bundle outside the root.
      without: [
        "root through a link above it",
        "root through a link to it",
        "root in another case",
      ],
    },
  ];

  let tmp: string;

  beforeEach(() => {
    tmp = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "okf-citations-bound-")),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function build(scenario: Scenario): Place {
    const world = path.join(tmp, "World");
    const names = path.join(tmp, "names");
    fs.mkdirSync(names);
    for (const [name, target] of Object.entries(scenario.links ?? {})) {
      const link = path.join(world, name);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(target.replace("<World>", world), link);
    }
    const write = (file: string, content: string) => {
      const full = path.join(world, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    };
    for (const file of scenario.files) write(file, "one line\n");
    // The directory a link leads to must exist before a doc goes through it.
    for (const [doc, cited] of Object.entries(scenario.docs)) {
      write(
        path.join(scenario.bundle, doc),
        [
          "---\ntype: reference",
          ...(scenario.sources
            ? ["sources:", ...scenario.sources.map((s) => `  - ${s}`)]
            : []),
          "---\n",
          ...(scenario.extra?.[doc]?.text ?? []).map((line) => `${line}\n`),
          ...Object.keys(cited).map(
            (name) => `See \`${name}:9\` and (:8-9).\n\n\`${name}\` line 9.\n`,
          ),
        ].join("\n"),
      );
    }
    return {
      world,
      names,
      root: path.join(world, scenario.root),
      bundle: path.join(world, scenario.bundle),
      scenario,
    };
  }

  /**
   * Where the kernel ends up for `p`, link by link, also when a part does not
   * exist; without `last`, a link in the last part is not followed.
   */
  function destination(p: string, last: boolean): string {
    const queue = path.resolve(p).split(path.sep).filter(Boolean);
    let at: string = path.sep;
    while (queue.length > 0) {
      const next = path.join(at, queue.shift() as string);
      let target: string | null = null;
      try {
        if (last || queue.length > 0) target = fs.readlinkSync(next);
      } catch {
        // Not a link, or not there.
      }
      if (target === null) at = next;
      else {
        queue.unshift(...target.split(path.sep).filter(Boolean));
        if (path.isAbsolute(target)) at = path.sep;
      }
    }
    // The name on disk, on a file system that does not distinguish case.
    let rest = last ? "" : path.basename(at);
    for (let dir = last ? at : path.dirname(at); ; dir = path.dirname(dir)) {
      try {
        return path.join(fs.realpathSync.native(dir), rest);
      } catch {
        rest = path.join(path.basename(dir), rest);
      }
    }
  }

  /** Runs `run` and records every path it hands to a lookup function. */
  function recordLookups<T>(run: () => T): {
    result: T;
    touched: { p: string; real: string }[];
  } {
    const touched: { p: string; last: boolean }[] = [];
    const record =
      (original: (...args: unknown[]) => unknown, last: boolean) =>
      (...args: unknown[]) => {
        // A walk that does not stop must fail the test, not hang it.
        if (touched.length > 5_000) throw new Error("runaway lookups");
        if (typeof args[0] === "string") touched.push({ p: args[0], last });
        return original.apply(fs, args);
      };
    const table = fs as unknown as Record<
      string,
      ((...args: unknown[]) => unknown) & { native?: unknown }
    >;
    const native = fs.realpathSync.native as (...args: unknown[]) => unknown;
    for (const name of [
      "lstatSync",
      "readlinkSync",
      "existsSync",
      "statSync",
      "realpathSync",
      "accessSync",
      "openSync",
      "readFileSync",
      "readdirSync",
    ]) {
      const last = name !== "lstatSync" && name !== "readlinkSync";
      const original = table[name];
      vi.spyOn(table, name).mockImplementation(record(original, last));
    }
    table.realpathSync.native = record(native, true);
    let result: T;
    try {
      result = run();
    } finally {
      table.realpathSync.native = native;
      vi.restoreAllMocks();
      table.realpathSync.native = native;
    }
    return {
      result,
      touched: touched.map(({ p, last }) => ({
        p,
        real: destination(p, last),
      })),
    };
  }

  const isBelow = (dir: string, p: string) =>
    p === dir || p.startsWith(dir === path.sep ? dir : dir + path.sep);

  /** What a finding says about its target: a path below the world, or why not. */
  function outcome(f: Finding, world: string, root: string): string {
    const resolved =
      f.detail?.match(/^resolvedTo: (.*)$/)?.[1] ??
      f.message.match(/bound to `([^`]+)`/)?.[1];
    if (resolved !== undefined) {
      return path.relative(
        world,
        destination(path.resolve(root, resolved), true),
      );
    }
    if (/\[missing-file\]|does not resolve to a real file/.test(f.message)) {
      // Nothing about a file that exists but was not looked at.
      expect(f.detail).toBeUndefined();
      expect(f.message).not.toMatch(/line\(s\)/);
      return MISSING;
    }
    if (f.message.includes("leaves the repository, not checked")) {
      expect(f.detail).toBeUndefined();
      return NOT_CHECKED;
    }
    if (f.message.includes("ambiguous")) return AMBIGUOUS;
    return f.message.match(/\[([^\]]+)\]$/)?.[1] ?? f.message;
  }

  const table = SCENARIOS.flatMap((scenario) =>
    Object.keys(SPELLINGS)
      .filter((spelling) => !scenario.without?.includes(spelling))
      .map((spelling) => [scenario.name, spelling, scenario] as const),
  );

  it.for(table)("%s: %s", ([, spelling, scenario], ctx) => {
    const place = build(scenario);
    if (
      spelling.endsWith("in another case") &&
      !fs.existsSync(otherCase(place, "."))
    ) {
      // This file system distinguishes case: the other spelling names a
      // different directory, so the case question does not arise.
      ctx.skip();
      return;
    }
    const [root, bundle] = SPELLINGS[spelling](place);
    const bundleCtx = loadBundle(bundle, root);
    bundleCtx.proseLineReferences = { strict: false };
    const { result, touched } = recordLookups(() => ({
      citations: citationsResolveRule.run(bundleCtx),
      prose: proseLineReferencesRule.run(bundleCtx),
    }));

    const seen = (findings: Finding[]) =>
      findings
        .map((f) => {
          const line = f.message.match(/\(doc line (\d+)\)/)?.[1];
          const text = line
            ? fs
                .readFileSync(path.join(bundle, f.file ?? ""), "utf8")
                .split("\n")[Number(line) - 1]
            : f.message;
          const what = text.match(/`([^`]+)`/)?.[1];
          return `${f.file} ${what} -> ${outcome(f, place.world, root)}`;
        })
        .sort();
    const expected = (forms: (name: string) => string[], extra: boolean) =>
      Object.entries(scenario.docs)
        .flatMap(([doc, cited]) => [
          ...Object.entries(cited).flatMap(([name, to]) =>
            forms(name).map((form) => `${doc} ${form} -> ${to}`),
          ),
          ...(extra ? (scenario.extra?.[doc]?.findings ?? []) : []).map(
            ([what, to]) => `${doc} ${what} -> ${to}`,
          ),
        ])
        .sort();
    expect(seen(result.citations)).toEqual(
      expected((name) => [`${name}:9`, `${name}:8-9 (short-form)`], true),
    );
    expect(seen(result.prose)).toEqual(expected((name) => [name], false));

    // Looked at: what really lies inside the root or the directory of a
    // bundle outside it, and the directories the two are spelled through.
    const followed = (scenario.followed ?? []).map((f) =>
      path.join(place.world, f),
    );
    const bounds = [
      destination(place.root, true),
      ...(isBelow(place.root, place.bundle)
        ? []
        : [destination(place.bundle, true)]),
    ];
    const strayed = touched.filter(
      ({ p, real }) =>
        !(
          bounds.some((bound) => isBelow(bound, real)) ||
          followed.includes(real) ||
          isBelow(p, root) ||
          isBelow(p, bundle)
        ),
    );
    expect(touched.length).toBeGreaterThan(0);
    expect(strayed).toEqual([]);
  });

  it.each([
    [
      "bundle inside the root",
      "bundle through a link above the root",
      {
        "parent.ts:9": "../../names/alias/repo/pkg/docs/parent.ts",
        "package.ts:9": "../../names/alias/repo/pkg/package.ts",
      },
    ],
    [
      "bundle inside the root",
      "bundle through a link to its parent",
      {
        "parent.ts:9": "../../names/parent/parent.ts",
        "package.ts:9": "pkg/package.ts",
      },
    ],
    [
      // Both the directory and its parent are known under two names.
      "bundle that is a link inside the root",
      "bundle through a link to its parent",
      { "next.ts:9": "../../names/parent/sub/next.ts" },
    ],
    [
      "bundle outside the root",
      "bundle through a link above the root",
      { "near.ts:9": "../../names/alias/repo-kb/near.ts" },
    ],
    [
      "bundle outside the root",
      "both through a link above the root",
      { "source.ts:9": "../repo-kb/deep/source.ts" },
    ],
  ] as const)(
    "a finding prints a resolved file as the bundle path spells it, where that spelling reaches it: %s, %s",
    (name, spelling, printed) => {
      const place = build(
        SCENARIOS.find((scenario) => scenario.name === name) as Scenario,
      );
      const [root, bundle] = SPELLINGS[spelling](place);
      const findings = citationsResolveRule.run(loadBundle(bundle, root));
      for (const [citation, file] of Object.entries(printed)) {
        expect(findingFor(findings, citation)?.detail).toBe(
          `resolvedTo: ${file}`,
        );
      }
    },
  );
});
