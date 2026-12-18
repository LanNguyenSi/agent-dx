import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

// The guard lives at the agent-dx repo root, two directories above this
// package (packages/orchestrator-workflow/test/..) -- see its own
// `--root` option, added for exactly this: pointing the guard at a
// disposable fixture tree instead of copying files into this repo.
const SCRIPT_PATH = fileURLToPath(
  new URL("../../../scripts/check-release-changelogs.mjs", import.meta.url),
);

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "check-release-changelogs-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: root,
  });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writePackage(
  name: string,
  version: string,
  changelog: string | undefined,
  opts: { private?: boolean } = {},
) {
  const dir = join(root, "packages", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name, version, ...opts }, null, 2) + "\n",
  );
  if (changelog !== undefined) {
    writeFileSync(join(dir, "CHANGELOG.md"), changelog);
  }
}

function writeLogMd(content: string) {
  const dir = join(root, "packages", "orchestrator-workflow", "docs", "okf");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "log.md"), content);
}

function commitAll(message: string): string {
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: root });
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
}

// `expect` defaults to "" (opt out of rule 5, checked-package-scope):
// these fixtures use throwaway package names ("widget") that never match
// the real repo's default expectation list, so without opting out every
// test here would spuriously fail rule 5. Pass `expect: null` to omit
// --expect entirely and exercise the script's own default
// (EXPECTED_CHECKED_PACKAGES); pass a csv string to exercise rule 5
// against this fixture's own package names.
function run(args: string[], opts: { expect?: string | null } = {}) {
  const expect = opts.expect === undefined ? "" : opts.expect;
  const expectArgs = expect === null ? [] : ["--expect", expect];
  return spawnSync(
    "node",
    [SCRIPT_PATH, "--root", root, ...expectArgs, ...args],
    { encoding: "utf8" },
  );
}

const CLEAN_CHANGELOG = (version: string) =>
  `# Changelog\n\n## [Unreleased]\n\n## [${version}] - 2026-09-15\n\n- did a thing\n`;

// The packages check-release-changelogs.mjs's EXPECTED_CHECKED_PACKAGES
// pins by default (see the list-equality test below). Used only by the checked-package-scope tests below,
// which run with `expect: null` to exercise that real default list
// against a --root fixture that mirrors its package names.
const PINNED_PACKAGES = [
  "agent-primitives",
  "friction-log",
  "okf-kit",
  "orchestrator-workflow",
  "slop-detector",
  "spec-gate",
];

function writeAllPinnedPackages() {
  for (const name of PINNED_PACKAGES) {
    writePackage(name, "1.0.0", CLEAN_CHANGELOG("1.0.0"));
  }
}

describe("check-release-changelogs.mjs", () => {
  it("exits 0 on a clean fixture with no --base", () => {
    writePackage("widget", "1.0.0", CLEAN_CHANGELOG("1.0.0"));
    const result = run([]);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/OK \(1 package/);
  });

  it("exits 0 on a clean fixture checked against --base", () => {
    writePackage("widget", "1.0.0", CLEAN_CHANGELOG("1.0.0"));
    const base = commitAll("base");
    const result = run(["--base", base]);
    expect(result.status).toBe(0);
  });

  it("rule 1 (version-heading): fails when the top heading does not match package.json's version", () => {
    writePackage(
      "widget",
      "1.0.1",
      CLEAN_CHANGELOG("1.0.0"), // heading still says 1.0.0
    );
    const result = run([]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/\[version-heading\]/);
  });

  it("rule 1 (version-heading): accepts a hyphenated prerelease heading, matching parseSemver's identifier class", () => {
    // VERSION_HEADING_RE and parseSemver share PRERELEASE_IDENTIFIER_CHARS
    // ([0-9A-Za-z.-]); before that constant existed, VERSION_HEADING_RE
    // only accepted [\w.] and silently failed to match a heading whose
    // prerelease tag contained a hyphen, even though the same version
    // parsed fine through parseSemver.
    writePackage("widget", "1.0.0-alpha-1", CLEAN_CHANGELOG("1.0.0-alpha-1"));
    const result = run([]);
    expect(result.status).toBe(0);
  });

  it("rule 1 (version-heading): a hyphenated prerelease heading that does not match package.json still fails", () => {
    writePackage(
      "widget",
      "1.0.0-alpha-2",
      CLEAN_CHANGELOG("1.0.0-alpha-1"), // heading says a different prerelease
    );
    const result = run([]);
    expect(result.status).toBe(1);
    // Asserted against the mismatch message itself, not just the rule
    // tag: under a mutant that narrows the shared prerelease class back
    // to [\w.] (dropping the hyphen), the heading no longer matches at
    // all and the guard falls through to the "no heading found" finding
    // instead, which also carries the [version-heading] tag and would
    // satisfy a tag-only assertion without the mutant being caught.
    expect(result.stderr).toMatch(
      /top CHANGELOG heading is \[1\.0\.0-alpha-1\] but package\.json version is 1\.0\.0-alpha-2/,
    );
  });

  it("rule 1 (version-heading): accepts a hyphenated build-metadata heading", () => {
    writePackage("widget", "1.0.0+build-1", CLEAN_CHANGELOG("1.0.0+build-1"));
    const result = run([]);
    expect(result.status).toBe(0);
  });

  it("rule 1 (version-heading): a hyphenated build-metadata heading that does not match package.json still fails", () => {
    writePackage("widget", "1.0.0+build-2", CLEAN_CHANGELOG("1.0.0+build-1"));
    const result = run([]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(
      /top CHANGELOG heading is \[1\.0\.0\+build-1\] but package\.json version is 1\.0\.0\+build-2/,
    );
  });

  it("rule 1 (version-heading): an underscore build tag is not accepted", () => {
    writePackage("widget", "1.0.0+build_1", CLEAN_CHANGELOG("1.0.0+build_1"));
    const result = run([]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/no "## \[x\.y\.z\]" release heading found/);
  });

  it("rule 1 (version-heading): an underscore prerelease heading is no longer accepted (semver forbids it; parseSemver already rejected it)", () => {
    writePackage("widget", "1.0.0-alpha_1", CLEAN_CHANGELOG("1.0.0-alpha_1"));
    const result = run([]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/no "## \[x\.y\.z\]" release heading found/);
  });

  it("rule 1 (version-heading): an empty prerelease heading fails", () => {
    writePackage(
      "widget",
      "1.0.0-alpha",
      "# Changelog\n\n## [Unreleased]\n\n## [1.0.0-]\n\n- did a thing\n",
    );
    const result = run([]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/no "## \[x\.y\.z\]" release heading found/);
  });

  it("rule 1 (version-heading): a heading-shaped string inside a paragraph is not the top heading (the regex is line-anchored)", () => {
    // Pins VERSION_HEADING_RE's `^` anchor: without it the mid-line
    // `## [9.9.9]` below would be taken as the top release heading and
    // rule 1 would report a 9.9.9 vs 1.0.0 mismatch instead of passing.
    writePackage(
      "widget",
      "1.0.0",
      "# Changelog\n\n## [Unreleased]\n\nSee the note under ## [9.9.9] in the archive.\n\n## [1.0.0]\n\n- did a thing\n",
    );
    const result = run([]);
    expect(result.status).toBe(0);
    expect(result.stderr).not.toMatch(/\[version-heading\]/);
  });

  it("rule 2 (fresh-unreleased): fails when the version increased but [Unreleased] is still populated", () => {
    writePackage(
      "widget",
      "1.0.0",
      "# Changelog\n\n## [Unreleased]\n\n- leftover bullet\n\n## [1.0.0] - 2026-09-15\n\n- did a thing\n",
    );
    const base = commitAll("base at 1.0.0 with same content");
    // Head: version bump to 1.1.0, but the [Unreleased] bullet from the
    // previous cut was never moved.
    writePackage(
      "widget",
      "1.1.0",
      "# Changelog\n\n## [Unreleased]\n\n- leftover bullet\n\n## [1.1.0] - 2026-09-15\n\n- did another thing\n",
    );
    const result = run(["--base", base]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/\[fresh-unreleased\]/);
  });

  it("rule 2 direction guard: does NOT fire when head is an older version than base, even with a populated [Unreleased]", () => {
    // Reproduces the review's exact regression case: base 0.35.0, head
    // 0.34.0, [Unreleased] populated. A head OLDER than base must never
    // be treated as a fresh release cut.
    writePackage(
      "widget",
      "0.35.0",
      "# Changelog\n\n## [Unreleased]\n\n- leftover bullet\n\n## [0.35.0] - 2026-09-15\n\n- did a thing\n",
    );
    const base = commitAll("base at 0.35.0");
    writePackage(
      "widget",
      "0.34.0",
      "# Changelog\n\n## [Unreleased]\n\n- leftover bullet\n\n## [0.34.0] - 2026-09-15\n\n- did a thing\n",
    );
    const result = run(["--base", base]);
    expect(result.status).toBe(0);
    expect(result.stderr).not.toMatch(/\[fresh-unreleased\]/);
  });

  it("rule 3 (log-line-citation): fails on a CHANGELOG.md:<n> mention in the active log, anchored or not; prose and a heading citation pass", () => {
    const rows: { mention: string; status: number }[] = [
      { mention: "See CHANGELOG.md:12 for details.", status: 1 },
      { mention: "See CHANGELOG.md:12-14 for details.", status: 1 },
      { mention: 'See CHANGELOG.md:12#"did a thing" for details.', status: 1 },
      { mention: "See CHANGELOG.md:12-14#[1.0.0] for details.", status: 1 },
      { mention: "The heading moved to lines 12 through 14.", status: 0 },
      { mention: "See CHANGELOG.md:#[1.0.0] for details.", status: 0 },
    ];
    for (const row of rows) {
      writePackage("widget", "1.0.0", CLEAN_CHANGELOG("1.0.0"));
      writeLogMd(`# Bundle log\n\n${row.mention}\n`);
      const result = run([]);
      expect(result.status, row.mention).toBe(row.status);
      if (row.status === 1) {
        expect(result.stderr, row.mention).toMatch(/\[log-line-citation\]/);
      }
    }
  });

  it("rule 2 direction guard: fires on a prerelease bump rc.9 -> rc.10 (numeric segment compare, not lexical)", () => {
    // Lexical string compare would rank "rc.10" below "rc.9" ('1' < '9'),
    // wrongly treating this as no increase. Segment-wise numeric compare
    // must rank rc.10 above rc.9.
    writePackage(
      "widget",
      "1.0.0-rc.9",
      "# Changelog\n\n## [Unreleased]\n\n- leftover bullet\n\n## [1.0.0-rc.9] - 2026-09-15\n\n- did a thing\n",
    );
    const base = commitAll("base at 1.0.0-rc.9");
    writePackage(
      "widget",
      "1.0.0-rc.10",
      "# Changelog\n\n## [Unreleased]\n\n- leftover bullet\n\n## [1.0.0-rc.10] - 2026-09-15\n\n- did a thing\n",
    );
    const result = run(["--base", base]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/\[fresh-unreleased\]/);
  });

  it("rule 2 direction guard: does NOT fire on a prerelease step-down rc.10 -> rc.9", () => {
    writePackage(
      "widget",
      "1.0.0-rc.10",
      "# Changelog\n\n## [Unreleased]\n\n- leftover bullet\n\n## [1.0.0-rc.10] - 2026-09-15\n\n- did a thing\n",
    );
    const base = commitAll("base at 1.0.0-rc.10");
    writePackage(
      "widget",
      "1.0.0-rc.9",
      "# Changelog\n\n## [Unreleased]\n\n- leftover bullet\n\n## [1.0.0-rc.9] - 2026-09-15\n\n- did a thing\n",
    );
    const result = run(["--base", base]);
    expect(result.status).toBe(0);
    expect(result.stderr).not.toMatch(/\[fresh-unreleased\]/);
  });

  it("rule 2 direction guard: does NOT fire when only build metadata differs (+build1 -> +build2)", () => {
    // Build metadata carries no precedence per semver; equal x.y.z with
    // different build tags must never register as an increase, even
    // with a populated [Unreleased] left in place.
    writePackage(
      "widget",
      "1.0.0+build1",
      "# Changelog\n\n## [Unreleased]\n\n- leftover bullet\n\n## [1.0.0+build1] - 2026-09-15\n\n- did a thing\n",
    );
    const base = commitAll("base at 1.0.0+build1");
    writePackage(
      "widget",
      "1.0.0+build2",
      "# Changelog\n\n## [Unreleased]\n\n- leftover bullet\n\n## [1.0.0+build2] - 2026-09-15\n\n- did a thing\n",
    );
    const result = run(["--base", base]);
    expect(result.status).toBe(0);
    expect(result.stderr).not.toMatch(/\[fresh-unreleased\]/);
    expect(result.stderr).not.toMatch(/\[version-heading\]/);
  });

  it("rule 4 (empty-release-section): fails when the top heading has no body", () => {
    writePackage(
      "widget",
      "1.0.0",
      "# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2026-09-15\n",
    );
    const result = run([]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/\[empty-release-section\]/);
  });

  it("exit 2 on an unresolvable --base", () => {
    writePackage("widget", "1.0.0", CLEAN_CHANGELOG("1.0.0"));
    const result = run(["--base", "deadbeef"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/does not resolve to a commit/);
  });

  it("exit 2 when --base looks like a flag", () => {
    writePackage("widget", "1.0.0", CLEAN_CHANGELOG("1.0.0"));
    const result = run(["--base", "--bogus"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/looks like a flag/);
  });

  it("exit 2 on an unrecognized flag", () => {
    writePackage("widget", "1.0.0", CLEAN_CHANGELOG("1.0.0"));
    const result = run(["--nope"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/unrecognized argument/);
  });

  it("exit 2 when --expect is given with no value", () => {
    writePackage("widget", "1.0.0", CLEAN_CHANGELOG("1.0.0"));
    const result = run(["--expect"], { expect: null });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/--expect requires/);
  });

  // Repository-controlled text (a directory name, a version) must not be
  // able to start a new line of the guard's output, because a line that
  // begins with `::error::` is a GitHub workflow command.
  describe("line breaks and % in names stay inside one output line", () => {
    const annotationRows: Array<{
      label: string;
      name: string;
      version: string;
      encoded: string;
    }> = [
      {
        label: "LF in a package directory name",
        name: "wid\n::error::forged",
        version: "1.0.1",
        encoded: "wid%0A::error::forged",
      },
      {
        label: "CR in a package directory name",
        name: "wid\r::error::forged",
        version: "1.0.1",
        encoded: "wid%0D::error::forged",
      },
      {
        label: "% in a package directory name",
        name: "pct%41",
        version: "1.0.1",
        encoded: "pct%2541",
      },
      {
        label: "LF in a package version",
        name: "widget",
        version: "1.0.1\n::error::forged",
        encoded: "1.0.1%0A::error::forged",
      },
      {
        label: "NEL (U+0085) in a package directory name",
        name: "wid\u0085x",
        version: "1.0.1",
        encoded: "wid\\u0085x",
      },
      {
        label: "U+2028 in a package directory name",
        name: "wid\u2028x",
        version: "1.0.1",
        encoded: "wid\\u2028x",
      },
      {
        label: "ESC in a package directory name",
        name: "wid\x1b[2J",
        version: "1.0.1",
        encoded: "wid\\x1b[2J",
      },
    ];

    for (const row of annotationRows) {
      it(`::error:: data part encodes it (${row.label})`, () => {
        writePackage(row.name, row.version, CLEAN_CHANGELOG("1.0.0"));
        const result = run([]);
        expect(result.status).toBe(1);
        const lines = result.stderr.split("\n").filter((l) => l !== "");
        // One finding line plus the summary line; nothing forged.
        expect(lines).toHaveLength(2);
        expect(lines[0]).toMatch(/^::error::/);
        expect(lines[0]).toContain(row.encoded);
        expect(lines[1]).toBe("check-release-changelogs: 1 finding(s)");
      });
    }

    const plainRows: Array<[string, string, string]> = [
      ["LF", "wid\n::error::forged", "wid\\n::error::forged"],
      ["CR", "wid\r::error::forged", "wid\\r::error::forged"],
      ["ESC", "wid\x1b[2J", "wid\\x1b[2J"],
      ["NEL (U+0085)", "wid\u0085x", "wid\\u0085x"],
      ["U+2028", "wid\u2028x", "wid\\u2028x"],
      ["legacy ##[ command", "wid##[error]x", "wid#\\x23[error]x"],
    ];

    for (const [label, name, shown] of plainRows) {
      it(`plain skip line shows ${label} in a directory name as an escape`, () => {
        writePackage(name, "1.0.0", undefined);
        const result = run([]);
        expect(result.status).toBe(0);
        const lines = result.stdout.split("\n").filter((l) => l !== "");
        expect(lines).toContain(
          `check-release-changelogs: skipping (no CHANGELOG.md): ${shown}`,
        );
        expect(result.stdout).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
      });
    }

    it("private skip line shows a line feed in the directory name as an escape", () => {
      writePackage("wid\n::error::forged", "1.0.0", undefined, {
        private: true,
      });
      const result = run([]);
      expect(result.status).toBe(0);
      const lines = result.stdout.split("\n");
      expect(lines).toContain(
        "check-release-changelogs: skipping (private): wid\\n::error::forged",
      );
    });

    // Version strings that do not parse as semver reach the plain fallback
    // line with the package name, the base version and the head version.
    const fallbackRows: Array<[string, string, string, string, string]> = [
      ["package name", "wid\n::error::n", "v1", "v2", "wid\\n::error::n"],
      ["base version", "widget", "b\n::error::b", "1.0.1", "b\\n::error::b"],
      ["head version", "widget", "1.0.0", "h\n::error::h", "h\\n::error::h"],
    ];
    for (const [label, name, baseV, headV, shown] of fallbackRows) {
      it(`semver fallback line shows a line feed in the ${label} as an escape`, () => {
        writePackage(name, baseV, CLEAN_CHANGELOG("1.0.0"));
        const base = commitAll("base");
        writePackage(name, headV, CLEAN_CHANGELOG("1.0.0"));
        const result = run(["--base", base]);
        const lines = result.stdout.split("\n");
        expect(lines.filter((l) => l.startsWith("::"))).toEqual([]);
        expect(
          lines.some(
            (l) => l.includes("as strict semver") && l.includes(shown),
          ),
        ).toBe(true);
      });
    }

    it("a line feed in --base: exit 2 with one message line", () => {
      writePackage("widget", "1.0.0", CLEAN_CHANGELOG("1.0.0"));
      const result = run(["--base", "x\n::error::forged"]);
      expect(result.status).toBe(2);
      const first = result.stderr.split("\n")[0];
      expect(first).toContain("x\\n::error::forged");
      expect(
        result.stderr.split("\n").filter((l) => l.startsWith("::")),
      ).toEqual([]);
    });

    it("an uncaught error prints one ::error:: line and exits 1", () => {
      writePackage("widget", "1.0.0", CLEAN_CHANGELOG("1.0.0"));
      writeFileSync(
        join(root, "packages", "widget", "package.json"),
        "{\n::error::forged\n",
      );
      const result = run([]);
      expect(result.status).toBe(1);
      const lines = result.stderr.split("\n").filter((l) => l !== "");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(
        /^::error::check-release-changelogs\.mjs: uncaught error: /,
      );
      expect(lines[0]).toContain("%0A");
    });
  });

  describe("rule 5 (checked-package-scope)", () => {
    // These tests pass `expect: null` (omit --expect entirely) so
    // the script falls back to its own default expectation list
    // (EXPECTED_CHECKED_PACKAGES, mirrored by PINNED_PACKAGES) against a --root fixture that
    // mirrors those exact package names. This is also what discriminates
    // a mutant that empties EXPECTED_CHECKED_PACKAGES: with an empty
    // list rule 5 never fires (see the --expect "" opt-out test below),
    // so exercising the *default* (no --expect at all) is required to
    // catch that regression.

    it("the script's EXPECTED_CHECKED_PACKAGES equals PINNED_PACKAGES exactly", () => {
      const src = readFileSync(SCRIPT_PATH, "utf8");
      const m = src.match(/const EXPECTED_CHECKED_PACKAGES = \[([^\]]*)\]/);
      expect(m).not.toBeNull();
      const names = [...m![1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
      expect(names).toEqual([...PINNED_PACKAGES]);
    });

    it.each(PINNED_PACKAGES)(
      "fails when pinned package %s's CHANGELOG.md is deleted",
      (name) => {
        writeAllPinnedPackages();
        rmSync(join(root, "packages", name, "CHANGELOG.md"));
        const result = run([], { expect: null });
        expect(result.status).toBe(1);
        expect(result.stderr).toMatch(/\[checked-package-scope\]/);
        expect(result.stderr).toContain(name);
      },
    );

    it("fails when a pinned package's CHANGELOG.md is deleted", () => {
      writeAllPinnedPackages();
      rmSync(join(root, "packages", "agent-primitives", "CHANGELOG.md"));
      const result = run([], { expect: null });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/\[checked-package-scope\]/);
      expect(result.stderr).toMatch(/agent-primitives/);
    });

    it("fails when a pinned package is flipped to private", () => {
      writeAllPinnedPackages();
      writePackage("okf-kit", "1.0.0", CLEAN_CHANGELOG("1.0.0"), {
        private: true,
      });
      const result = run([], { expect: null });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/\[checked-package-scope\]/);
      expect(result.stderr).toMatch(/okf-kit/);
      expect(result.stdout).toMatch(/skipping \(private\): okf-kit/);
    });

    it("reports a package.json without a version through the fallback notice instead of crashing", () => {
      writeAllPinnedPackages();
      const base = commitAll("base with a versioned okf-kit");
      writeFileSync(
        join(root, "packages", "okf-kit", "package.json"),
        JSON.stringify({ name: "okf-kit" }, null, 2) + "\n",
      );
      const result = run(["--base", base], { expect: null });
      expect(result.status).toBe(1);
      expect(result.stderr + result.stdout).not.toMatch(/TypeError/);
      expect(result.stderr + result.stdout).toMatch(
        /version-heading|could not parse/,
      );
    });

    it("still passes when a seventh, unpinned package with its own CHANGELOG is present", () => {
      writeAllPinnedPackages();
      writePackage("extra-package", "1.0.0", CLEAN_CHANGELOG("1.0.0"));
      const result = run([], { expect: null });
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/OK \(7 package/);
    });

    it('--expect "" opts out: an empty expectation list never fires, even with every pinned package missing', () => {
      writePackage("widget", "1.0.0", CLEAN_CHANGELOG("1.0.0"));
      const result = run([]); // default run(): expect: "" (opt-out)
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(
        /skipping rule 5 \(checked-package-scope\): --expect is empty/,
      );
    });

    it("--expect <csv> checks a fixture's own package names", () => {
      writePackage("alpha", "1.0.0", CLEAN_CHANGELOG("1.0.0"));
      // "beta" is pinned via --expect but never written: must fail.
      const result = run([], { expect: "alpha,beta" });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/\[checked-package-scope\]/);
      expect(result.stderr).toMatch(/beta/);
    });
  });
});
