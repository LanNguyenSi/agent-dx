import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadBundle } from "../src/bundle.js";
import { parseSpecVersion, runCheck } from "../src/cli.js";
import { runDocsFor } from "../src/docs-for.js";
import { UsageError } from "../src/errors.js";
import { runRepoint } from "../src/repoint.js";
import { runRestamp } from "../src/restamp.js";
import type { Finding } from "../src/types.js";
import { createTmpGitRepo, writeDoc } from "./git-helpers.js";
import { FIXTURES_DIR, loadFixture, runCli } from "./helpers.js";

// OKF v0.2 spec-version detection (`okf_version` on the bundle-root
// index.md) and the `--spec` override. Static fixtures cover detection and
// the reserved-files frontmatter side; the git-backed freshness behavior of
// a v0.2 stamp lives in test/sources-fresh-generated.test.ts.

function checkFixture(name: string, spec?: string): Finding[] {
  const dir = path.join(FIXTURES_DIR, name);
  // Explicit repoRoot + a failing-runGit stub: the verdict depends on the
  // fixture content alone, never on the ambient git work tree.
  return runCheck(dir, { repoRoot: dir, runGit: () => null, spec }).findings;
}

describe("spec version detection (bundle-root index.md okf_version)", () => {
  it("detects v0.2 and v0.3 from the quoted-string form", () => {
    expect(loadFixture("spec-v02").specVersion).toBe("v0.2");
    expect(loadFixture("spec-v03").specVersion).toBe("v0.3");
  });

  it.each([
    { okfVersion: 0.2, expected: "v0.2" },
    { okfVersion: 0.3, expected: "v0.3" },
  ])(
    "accepts the YAML number form (okf_version: $okfVersion)",
    ({ okfVersion, expected }) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-spec-num-"));
      try {
        writeDoc(dir, "index.md", { okf_version: okfVersion });
        expect(loadBundle(dir).specVersion).toBe(expected);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("no key, no frontmatter, 0.1 and an unrecognized value all resolve to v0.1", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-spec-def-"));
    try {
      expect(loadFixture("valid-bundle").specVersion).toBe("v0.1");

      writeDoc(dir, "index.md", { okf_version: "0.1" });
      expect(loadBundle(dir).specVersion).toBe("v0.1");

      fs.rmSync(path.join(dir, "index.md"));
      writeDoc(dir, "index.md", { okf_version: "0.4" });
      expect(loadBundle(dir).specVersion).toBe("v0.1");

      fs.rmSync(path.join(dir, "index.md"));
      writeDoc(dir, "index.md", { okf_version: true });
      expect(loadBundle(dir).specVersion).toBe("v0.1");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("only the BUNDLE-ROOT index.md declares the version", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-spec-sub-"));
    try {
      fs.writeFileSync(path.join(dir, "index.md"), "# Root index\n");
      writeDoc(dir, "sub/index.md", { okf_version: "0.2" });
      expect(loadBundle(dir).specVersion).toBe("v0.1");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("check --spec override", () => {
  it("--spec v0.1 on a detected-v0.2 bundle reports the version block again", () => {
    // Detection alone would let the root index block through (v0.2
    // exception); the override restores the v0.1 rule for it.
    const detected = checkFixture("spec-v02").filter(
      (f) => f.ruleId === "reserved-files-bare",
    );
    expect(detected).toEqual([]);

    const overridden = checkFixture("spec-v02", "v0.1").filter(
      (f) => f.ruleId === "reserved-files-bare",
    );
    expect(overridden).toHaveLength(1);
    expect(overridden[0]).toMatchObject({
      severity: "error",
      file: "index.md",
    });
    expect(overridden[0].message).toContain("must not carry a frontmatter");
  });

  // The v0.3 relaxation of the root index.md block, driven through the
  // --spec override on a block that detection resolves to v0.2: the
  // override decides which spec generation's key set applies (detected
  // v0.2 and explicit v0.1/v0.2 still flag the v0.3-only keys, explicit
  // v0.3 accepts them).
  it.each([
    { spec: undefined, findings: 1, messageIncludes: "exactly one key" },
    {
      spec: "v0.1",
      findings: 1,
      messageIncludes: "must not carry a frontmatter",
    },
    { spec: "v0.2", findings: 1, messageIncludes: "exactly one key" },
    { spec: "v0.3", findings: 0, messageIncludes: "" },
  ])(
    "--spec ${spec} on a detected-v0.2 root index.md carrying v0.3-only keys",
    ({ spec, findings, messageIncludes }) => {
      const dir = fs.mkdtempSync(
        path.join(os.tmpdir(), "okf-kit-spec-v3keys-"),
      );
      try {
        writeDoc(dir, "index.md", {
          okf_version: "0.2",
          title: "Acme docs",
          "x-acme-owner": "team:acme-docs",
        });
        const hits = runCheck(dir, {
          repoRoot: dir,
          runGit: () => null,
          spec,
        }).findings.filter((f) => f.ruleId === "reserved-files-bare");
        expect(hits).toHaveLength(findings);
        if (messageIncludes !== "") {
          expect(hits[0].message).toContain(messageIncludes);
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // A root index.md carrying a v0.3-only key but NO `okf_version` is
  // detected as v0.1, so only `--spec v0.3` reaches the v0.3 key set, and
  // there a lone `title` is accepted: the v0.3 accept condition is about
  // the keys being no concept-document key, not about the block also
  // carrying `okf_version`.
  it.each([
    {
      spec: "v0.1",
      findings: 1,
      messageIncludes: "must not carry a frontmatter",
    },
    { spec: "v0.2", findings: 1, messageIncludes: "exactly one key" },
    { spec: "v0.3", findings: 0, messageIncludes: "" },
  ])(
    "--spec ${spec} on a detected-v0.1 root index.md carrying only `title`",
    ({ spec, findings, messageIncludes }) => {
      const dir = fs.mkdtempSync(
        path.join(os.tmpdir(), "okf-kit-spec-v3title-"),
      );
      try {
        writeDoc(dir, "index.md", { title: "Acme docs" });
        expect(loadBundle(dir).specVersion).toBe("v0.1");
        const hits = runCheck(dir, {
          repoRoot: dir,
          runGit: () => null,
          spec,
        }).findings.filter((f) => f.ruleId === "reserved-files-bare");
        expect(hits).toHaveLength(findings);
        if (messageIncludes !== "") {
          expect(hits[0].message).toContain(messageIncludes);
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each(["v0.2", "v0.3"])(
    "--spec %s on a detected-v0.1 bundle activates the v0.2 generated rules",
    (spec) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-spec-ovr-"));
      try {
        fs.writeFileSync(path.join(dir, "index.md"), "# Root index\n");
        writeDoc(dir, "doc.md", {
          type: "concept",
          generated: { by: "okf-kit/0.19.0", at: "2026-01-05T00:00:00" },
        });

        // Detected as v0.1: the offset requirement does not exist yet, and
        // the root index has no block to complain about.
        expect(
          runCheck(dir, { repoRoot: dir, runGit: () => null }).findings,
        ).toEqual([]);

        const v02 = runCheck(dir, {
          repoRoot: dir,
          runGit: () => null,
          spec,
        }).findings;
        expect(v02).toHaveLength(1);
        expect(v02[0]).toMatchObject({
          ruleId: "generated-shape",
          severity: "error",
          file: "doc.md",
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("an invalid --spec value is a UsageError from runCheck", () => {
    const dir = path.join(FIXTURES_DIR, "valid-bundle");
    expect(() => runCheck(dir, { spec: "v0.4" })).toThrow(UsageError);
    expect(() => runCheck(dir, { spec: "0.2" })).toThrow(UsageError); // bare numbers are not a flag spelling
    expect(parseSpecVersion(" v0.2 ")).toBe("v0.2");
    expect(parseSpecVersion("v0.1")).toBe("v0.1");
    expect(parseSpecVersion(" v0.3 ")).toBe("v0.3");
  });
});

describe("check --spec through the CLI", () => {
  it("reports the version block under --spec v0.1 and stays silent under --spec v0.2", () => {
    const bundle = "test/fixtures/spec-v02";
    const filtered = [
      "--repo-root",
      bundle,
      "--rule",
      "reserved-files-bare",
      "--min-severity",
      "error",
    ];

    const asV01 = runCli(["check", bundle, ...filtered, "--spec", "v0.1"]);
    expect(asV01.status).toBe(1);
    expect(asV01.stdout).toContain("index.md");

    const asV02 = runCli(["check", bundle, ...filtered, "--spec", "v0.2"]);
    expect(asV02.status).toBe(0);

    const detected = runCli(["check", bundle, ...filtered]);
    expect(detected.status).toBe(0);

    // v0.3: `--spec v0.3` is accepted and keeps the version block legal on a
    // bundle detected as v0.2; a detected-v0.3 bundle is silent by itself and
    // `--spec v0.1` brings the block back as a finding.
    const asV03 = runCli(["check", bundle, ...filtered, "--spec", "v0.3"]);
    expect(asV03.status).toBe(0);

    const v03Bundle = "test/fixtures/spec-v03";
    const v03Filtered = ["--repo-root", v03Bundle, ...filtered.slice(2)];
    expect(runCli(["check", v03Bundle, ...v03Filtered]).status).toBe(0);
    const v03AsV01 = runCli([
      "check",
      v03Bundle,
      ...v03Filtered,
      "--spec",
      "v0.1",
    ]);
    expect(v03AsV01.status).toBe(1);
    expect(v03AsV01.stdout).toContain("index.md");
  });

  it("accepts the v0.3 root-key bundle and re-flags it under --spec v0.2", () => {
    // v0.3 root-key fixture: detected as v0.3, the section 8.1 keys
    // (title, description, license) and the extension keys (any key the
    // spec does not define, `x-`-prefixed or not) are all legal
    // (exit 0); `--spec v0.2` re-applies the v0.2 one-key rule to the
    // very same block (exit 1).
    const v03KeysBundle = "test/fixtures/spec-v03-root-keys";
    const v03KeysFiltered = [
      "--repo-root",
      v03KeysBundle,
      "--rule",
      "reserved-files-bare",
      "--min-severity",
      "error",
    ];
    expect(runCli(["check", v03KeysBundle, ...v03KeysFiltered]).status).toBe(0);
    const v03KeysAsV02 = runCli([
      "check",
      v03KeysBundle,
      ...v03KeysFiltered,
      "--spec",
      "v0.2",
    ]);
    expect(v03KeysAsV02.status).toBe(1);
    expect(v03KeysAsV02.stdout).toContain("exactly one key");
  });

  it("an invalid --spec value is a usage error (exit 2)", () => {
    const result = runCli([
      "check",
      "test/fixtures/valid-bundle",
      "--spec",
      "v0.4",
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--spec must be one of v0.1, v0.2, v0.3");
  });
});

// OKF v0.3 (section 3.2, conformance 11.1): dot files and dot directories
// are not part of the bundle. `runCheck` excludes every doc whose path has
// a `.`-leading segment from ALL rules, and it does so AFTER the `--spec`
// override, so the overridden version -- not the detected one -- decides
// (the v0.2-detected + `--spec v0.3` row pins that order; the reverse
// override back to v0.1/v0.2 pins that the override, not the bundle, is
// what re-enables the checks). v0.1 and v0.2 keep checking dot paths: the
// detected-v0.2 row is the new v0.2 baseline row (the walk and the rules
// are byte-identical to before; the v01/v02 baseline snapshots pin the
// unchanged corpus). The dot doc carries a broken link as well as the
// missing frontmatter so the exclusion is shown for more than one rule,
// and the non-dot doc keeps its own finding so the filter cannot pass by
// dropping the whole doc list. Symlinks stay out of the walk in every
// version, pinned by test/links-resolve-symlinks.test.ts, unchanged here.
interface DotCase {
  case: string;
  okfVersion: "0.2" | "0.3";
  spec?: "v0.1" | "v0.2" | "v0.3";
  dotChecked: boolean;
}

const DOT_BUNDLE_FILES: Record<string, string> = {
  "doc.md": "---\ntype: concept\n---\n[nope](missing.md)\n",
  ".foo.md": "# dot file, no frontmatter\n",
  ".hidden/x.md": "# dot dir, no frontmatter\n\n[x](missing.md)\n",
  "sub/.hooks/x.md": "# nested dot dir, no frontmatter\n",
};

const DOT_CHECKED_EXPECTED = [
  "frontmatter-required .foo.md",
  "frontmatter-required .hidden/x.md",
  "frontmatter-required sub/.hooks/x.md",
  "links-resolve .hidden/x.md",
].sort();

function writeDotBundle(dir: string, okfVersion: "0.2" | "0.3"): void {
  fs.writeFileSync(
    path.join(dir, "index.md"),
    `---\nokf_version: "${okfVersion}"\n---\n# Root index\n`,
  );
  for (const [rel, content] of Object.entries(DOT_BUNDLE_FILES)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

const isDotPath = (file: string): boolean =>
  file.startsWith(".") || file.includes("/.");

const DOT_CASES: DotCase[] = [
  {
    case: "detected v0.2 checks dot paths (unchanged v0.2 baseline)",
    okfVersion: "0.2",
    dotChecked: true,
  },
  {
    case: "--spec v0.3 on the detected-v0.2 bundle ignores dot paths (filter runs after the override)",
    okfVersion: "0.2",
    spec: "v0.3",
    dotChecked: false,
  },
  {
    case: "detected v0.3 ignores dot paths",
    okfVersion: "0.3",
    dotChecked: false,
  },
  {
    case: "--spec v0.2 on the detected-v0.3 bundle checks dot paths again",
    okfVersion: "0.3",
    spec: "v0.2",
    dotChecked: true,
  },
  {
    case: "--spec v0.1 on the detected-v0.3 bundle checks dot paths again",
    okfVersion: "0.3",
    spec: "v0.1",
    dotChecked: true,
  },
];

describe("v0.3 dot-path exclusion (check --spec)", () => {
  it.each(DOT_CASES)("$case", (c) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-dotpath-"));
    try {
      writeDotBundle(dir, c.okfVersion);
      const findings = runCheck(dir, {
        repoRoot: dir,
        runGit: () => null,
        spec: c.spec,
      }).findings;
      const dotFindings = findings.filter((f) => isDotPath(f.file));
      if (c.dotChecked) {
        expect(dotFindings.map((f) => `${f.ruleId} ${f.file}`).sort()).toEqual(
          DOT_CHECKED_EXPECTED,
        );
        expect(dotFindings.every((f) => f.severity === "error")).toBe(true);
      } else {
        expect(dotFindings).toEqual([]);
      }
      // The non-dot doc keeps its own finding in every row: the exclusion
      // must never widen to the whole bundle.
      expect(
        findings
          .filter((f) => f.file === "doc.md")
          .map((f) => f.ruleId)
          .sort(),
      ).toEqual(["links-resolve"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the CLI reports the dot-file findings under --spec v0.2 and hides them under --spec v0.3", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-dotpath-cli-"));
    try {
      writeDotBundle(dir, "0.2");
      const base = ["check", dir, "--repo-root", dir];
      const asV02 = runCli([...base, "--spec", "v0.2"]);
      expect(asV02.status).toBe(1);
      expect(asV02.stdout).toContain(".hidden/x.md");
      expect(asV02.stdout).toContain("sub/.hooks/x.md");

      const asV03 = runCli([...base, "--spec", "v0.3"]);
      expect(asV03.status).toBe(1); // doc.md's own broken link stays
      expect(asV03.stdout).toContain("doc.md");
      expect(asV03.stdout).not.toContain(".hidden/x.md");
      expect(asV03.stdout).not.toContain(".foo.md");
      expect(asV03.stdout).not.toContain("sub/.hooks/x.md");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Under v0.3 a dot path is not part of the bundle for any command, not only
// for `check`: restamp would otherwise re-stamp a doc `check` never reports
// stale, and docs-for and repoint would answer for a file outside the
// bundle. Under v0.2 all three keep seeing it.
describe("dot paths outside check: restamp, docs-for and repoint", () => {
  it.each([
    { version: "0.2", seen: true },
    { version: "0.3", seen: false },
  ])(
    "a stale, cited dot doc in a v$version bundle is seen: $seen",
    ({ version, seen }) => {
      const r = createTmpGitRepo();
      try {
        const T0 = "2026-01-01T00:00:00Z";
        const T1 = "2026-01-02T00:00:00Z";
        r.commitFiles(
          [
            {
              relPath: "docs/okf/index.md",
              content: `---\nokf_version: "${version}"\n---\n\n# Index\n`,
            },
            {
              relPath: "docs/okf/.hidden/x.md",
              content: `---\ntype: concept\ntimestamp: ${T0}\nsources:\n  - src/a.ts\n---\n\n# X\n\nSee \`src/a.ts:2\`.\n`,
            },
            { relPath: "src/a.ts", content: "one\ntwo\n" },
          ],
          T0,
        );
        r.git(["tag", "base"]);
        r.commitFile("src/a.ts", "zero\none\ntwo\n", T1);
        const bundleDir = path.join(r.dir, "docs/okf");
        const restamped = runRestamp(bundleDir, {
          repoRoot: r.dir,
          now: () => Date.parse("2026-01-03T00:00:00Z"),
        }).stamped.map((s) => s.doc);
        const covering = runDocsFor(bundleDir, ["src/a.ts"], {
          repoRoot: r.dir,
        }).matches.map((m) => m.doc);
        const repointed = runRepoint(bundleDir, {
          base: "base",
          repoRoot: r.dir,
        }).rewrites.map((w) => w.doc);
        const expected = seen ? [".hidden/x.md"] : [];
        expect({ restamped, covering, repointed }).toEqual({
          restamped: expected,
          covering: expected,
          repointed: expected,
        });
      } finally {
        r.cleanup();
      }
    },
  );
});
