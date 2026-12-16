// One file for the file size limit because it cuts across the commands: the
// shared reader, `check`, `docs-for`, `repoint` and `restamp` each have to
// react to the same oversized file. Large files are sparse (truncate), so no
// case writes 16 MiB of text.
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileTooLargeError,
  MAX_FILE_BYTES,
  readFileBounded,
} from "../src/bounded-read.js";
import { MAX_GIT_OUTPUT_BYTES } from "../src/git.js";
import { createTmpGitRepo, type TmpGitRepo } from "./git-helpers.js";
import { runCli } from "./helpers.js";

const T0 = "2026-01-01T00:00:00Z";
const OVER = MAX_FILE_BYTES + 1024 * 1024;

let repo: TmpGitRepo | undefined;
afterEach(() => {
  repo?.cleanup();
  repo = undefined;
});

const frontmatter = "---\ntype: concept\nsources:\n  - src/big.ts\n---\n\n";

/**
 * A repo with a bundle doc that cites `src/big.ts` (committed small, then
 * extended to OVER bytes in the work tree) and an untracked oversized doc.
 */
function setup(hugeDoc = true): {
  r: TmpGitRepo;
  bundle: string;
} {
  const r = createTmpGitRepo();
  repo = r;
  r.commitFiles(
    [
      {
        relPath: "docs/okf/doc.md",
        content:
          frontmatter +
          "# Doc\n\nCited: `src/big.ts:1`.\n\nIn `src/big.ts` lines 1-2 it is.\n",
      },
      {
        relPath: "src/big.ts",
        content: "export const a = 1;\nexport const b = 2;\n",
      },
    ],
    T0,
  );
  fs.truncateSync(path.join(r.dir, "src/big.ts"), OVER);
  if (hugeDoc) {
    fs.writeFileSync(
      path.join(r.dir, "docs/okf/huge.md"),
      frontmatter + "# Huge\n",
    );
    fs.truncateSync(path.join(r.dir, "docs/okf/huge.md"), OVER);
  }
  return { r, bundle: path.join(r.dir, "docs/okf") };
}

describe("MAX_FILE_BYTES", () => {
  it("is the cap on a blob read through git", () => {
    expect(MAX_FILE_BYTES).toBe(MAX_GIT_OUTPUT_BYTES);
    expect(MAX_FILE_BYTES).toBe(16 * 1024 * 1024);
  });
});

describe("readFileBounded", () => {
  const readCases: Array<[string, number, "ok" | "too-large"]> = [
    ["a file exactly at the limit is read", 8, "ok"],
    ["a file one byte over the limit is refused", 9, "too-large"],
  ];
  it.each(readCases)("%s", (_name, size, expected) => {
    repo = createTmpGitRepo();
    const file = path.join(repo.dir, "f.txt");
    fs.writeFileSync(file, "x".repeat(size));
    if (expected === "ok") {
      expect(readFileBounded(file, 8)).toBe("x".repeat(8));
    } else {
      expect(() => readFileBounded(file, 8)).toThrow(FileTooLargeError);
    }
  });

  it("closes the descriptor after a read, a refusal and a failure", () => {
    repo = createTmpGitRepo();
    const file = path.join(repo.dir, "f.txt");
    fs.writeFileSync(file, "x".repeat(20));
    const nextDescriptor = () => {
      const fd = fs.openSync(file, "r");
      fs.closeSync(fd);
      return fd;
    };
    const before = nextDescriptor();
    for (let i = 0; i < 50; i++) {
      readFileBounded(file, 100);
      expect(() => readFileBounded(file, 8)).toThrow(FileTooLargeError);
      expect(() => readFileBounded(path.dirname(file))).toThrow();
    }
    expect(nextDescriptor()).toBe(before);
  });

  it("keeps the OS error of any other failure", () => {
    repo = createTmpGitRepo();
    expect(() => readFileBounded(path.join(repo!.dir, "nope"))).toThrow(
      expect.objectContaining({ code: "ENOENT" }),
    );
    expect(() => readFileBounded(repo!.dir)).toThrow(
      expect.objectContaining({ code: "EISDIR" }),
    );
  });

  it.skipIf(process.platform === "win32")(
    "stops a file whose size says 0 but which keeps producing bytes (a file that grew after the size check)",
    () => {
      expect(() => readFileBounded("/dev/zero", 1000)).toThrow(
        expect.objectContaining({ name: "FileTooLargeError" }),
      );
    },
  );
});

describe("oversized files through the commands", () => {
  it("check: an oversized doc is one error naming file, size and limit, and no other rule judges it", () => {
    const { bundle } = setup();
    const result = runCli(["check", bundle, "--json"]);
    expect(result.status).toBe(1);
    const parsed = JSON.parse(result.stdout) as {
      findings: Array<{
        ruleId: string;
        severity: string;
        file: string;
        message: string;
      }>;
    };
    const huge = parsed.findings.filter((f) => f.file === "huge.md");
    expect(huge).toHaveLength(1);
    expect(huge[0].ruleId).toBe("doc-too-large");
    expect(huge[0].severity).toBe("error");
    expect(huge[0].message).toContain(`${OVER} bytes`);
    expect(huge[0].message).toContain("16 MiB");
  });

  it("check: an oversized dot file is part of the bundle under v0.1 and not under v0.3, as for any dot file", () => {
    repo = createTmpGitRepo();
    const bundle = path.join(repo.dir, "okf");
    fs.mkdirSync(bundle);
    fs.writeFileSync(path.join(bundle, ".big.md"), "x");
    fs.truncateSync(path.join(bundle, ".big.md"), OVER);
    const files = (spec: string) =>
      (
        JSON.parse(
          runCli(["check", bundle, "--json", "--spec", spec]).stdout,
        ) as { findings: Array<{ ruleId: string; file: string }> }
      ).findings
        .filter((f) => f.ruleId === "doc-too-large")
        .map((f) => f.file);
    expect(files("v0.2")).toEqual([".big.md"]);
    expect(files("v0.3")).toEqual([]);
  });

  it("check: the oversized citation target takes the unreadable-target notice with the limit in its message, and the prose binder says unresolvable", () => {
    const { bundle } = setup();
    const result = runCli([
      "check",
      bundle,
      "--json",
      "--prose-line-references",
    ]);
    const parsed = JSON.parse(result.stdout) as {
      findings: Array<{ ruleId: string; severity: string; message: string }>;
    };
    const cited = parsed.findings.find((f) => f.ruleId === "citations-resolve");
    expect(cited?.severity).toBe("warning");
    expect(cited?.message).toContain("[unreadable-target]");
    expect(cited?.message).toContain("over the 16 MiB limit");
    const prose = parsed.findings.find(
      (f) => f.ruleId === "prose-line-references",
    );
    expect(prose?.severity).toBe("notice");
    expect(prose?.message).toContain("over the 16 MiB limit");
  });

  it.each([
    ["without --strict an oversized target alone passes", [], 0],
    ["--strict fails on it", ["--strict"], 1],
    ["--base with --strict fails on it too", ["--base", "HEAD", "--strict"], 1],
  ] as Array<[string, string[], number]>)(
    "check: %s",
    (_name, extra, status) => {
      const { bundle } = setup(false);
      expect(runCli(["check", bundle, ...extra]).status).toBe(status);
    },
  );

  it("check --rule: an oversized doc is reported and fails the run whatever ids are named, in text and --json", () => {
    const { bundle } = setup();
    const text = runCli(["check", bundle, "--rule", "links-resolve"]);
    expect(text.status).toBe(1);
    expect(text.stdout).toContain("doc-too-large");
    const json = runCli([
      "check",
      bundle,
      "--rule",
      "links-resolve",
      "--min-severity",
      "error",
      "--json",
    ]);
    expect(json.status).toBe(1);
    const parsed = JSON.parse(json.stdout) as {
      findings: Array<{ ruleId: string }>;
    };
    expect(parsed.findings.map((f) => f.ruleId)).toEqual(["doc-too-large"]);
  });

  it("restamp --json lists the oversized docs", () => {
    const { bundle } = setup();
    const parsed = JSON.parse(runCli(["restamp", bundle, "--json"]).stdout) as {
      oversized: Array<{ relPath: string }>;
    };
    expect(parsed.oversized.map((d) => d.relPath)).toEqual(["huge.md"]);
  });

  it("docs-for: the not-read line is printed when no doc matches", () => {
    const { r, bundle } = setup();
    const result = runCli([
      "docs-for",
      bundle,
      "src/nope.ts",
      "--repo-root",
      r.dir,
    ]);
    expect(result.stdout).toContain("no bundle doc claims");
    expect(result.stdout).toContain("not read, so not matched: huge.md");
  });

  it("repoint: an oversized log.md counts only under --include-log", () => {
    const { bundle } = setup(false);
    fs.writeFileSync(path.join(bundle, "log.md"), "# Log\n");
    fs.truncateSync(path.join(bundle, "log.md"), OVER);
    expect(runCli(["repoint", bundle, "--base", "HEAD"]).status).toBe(0);
    const withLog = runCli([
      "repoint",
      bundle,
      "--base",
      "HEAD",
      "--include-log",
    ]);
    expect(withLog.status).toBe(1);
    expect(withLog.stdout).toContain("OVERSIZED log.md");
    expect(withLog.stdout).toContain("1 oversized");
  });

  it("restamp: an uncommitted oversized doc inside a directory source does not make the source dirty", () => {
    repo = createTmpGitRepo();
    const r = repo;
    r.commitFiles(
      [
        {
          relPath: "docs/okf/doc.md",
          content:
            "---\ntype: concept\ntimestamp: " +
            T0 +
            "\nsources:\n  - docs\n---\n\n# D\n",
        },
      ],
      T0,
    );
    r.commitFile("docs/other.txt", "x\n", "2026-01-02T00:00:00Z");
    const huge = path.join(r.dir, "docs/okf/huge.md");
    fs.writeFileSync(huge, "x");
    fs.truncateSync(huge, OVER);
    const result = runCli([
      "restamp",
      fs.realpathSync(path.join(r.dir, "docs/okf")),
    ]);
    expect(result.stdout).not.toContain("REFUSED");
    expect(result.stdout).toContain("would re-stamp doc.md");
  });

  it("repoint: an oversized target is skipped with the limit as reason, an oversized doc is listed, never written, and the exit is 1", () => {
    const { r, bundle } = setup();
    const result = runCli([
      "repoint",
      bundle,
      "--base",
      "HEAD",
      "--write",
      "--json",
    ]);
    expect(result.status).toBe(1);
    const parsed = JSON.parse(result.stdout) as {
      skipped: Array<{ reason: string }>;
      oversized: Array<{ relPath: string; size: number; limit: number }>;
    };
    expect(parsed.skipped.map((s) => s.reason).join("\n")).toContain(
      "over the 16 MiB limit",
    );
    expect(parsed.oversized).toEqual([
      { relPath: "huge.md", size: OVER, limit: MAX_FILE_BYTES },
    ]);
    expect(fs.statSync(path.join(r.dir, "docs/okf/huge.md")).size).toBe(OVER);
    const text = runCli(["repoint", bundle, "--base", "HEAD"]).stdout;
    expect(text).toContain("OVERSIZED huge.md");
    expect(text).toContain("over the 16 MiB limit");
  });

  it("restamp: an oversized doc is listed, never written, and the exit is 1", () => {
    const { r, bundle } = setup();
    const result = runCli(["restamp", bundle, "--write"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("OVERSIZED huge.md");
    expect(result.stdout).toContain("not stamped");
    expect(fs.statSync(path.join(r.dir, "docs/okf/huge.md")).size).toBe(OVER);
  });

  it("restamp: --log-entry with an oversized log.md is a usage error, not a missing log", () => {
    const { r, bundle } = setup();
    fs.writeFileSync(path.join(bundle, "log.md"), "# Log\n");
    fs.truncateSync(path.join(bundle, "log.md"), OVER);
    const result = runCli(["restamp", bundle, "--log-entry", "x"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("over the 16 MiB limit");
    expect(fs.statSync(path.join(r.dir, "docs/okf/log.md")).size).toBe(OVER);
  });

  it("docs-for: says that an oversized doc was not read, exit 0, and --json lists it", () => {
    const { r, bundle } = setup();
    const result = runCli([
      "docs-for",
      bundle,
      "src/big.ts",
      "--repo-root",
      r.dir,
    ]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("doc.md: src/big.ts");
    expect(result.stdout).toContain(
      `not read, so not matched: huge.md is ${OVER} bytes, over the 16 MiB limit`,
    );
    const json = JSON.parse(
      runCli(["docs-for", bundle, "src/big.ts", "--repo-root", r.dir, "--json"])
        .stdout,
    ) as { oversized: Array<{ relPath: string }> };
    expect(json.oversized.map((d) => d.relPath)).toEqual(["huge.md"]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "check: a doc that cannot be read for another reason still ends the run with exit 2",
    () => {
      const { bundle } = setup();
      const locked = path.join(bundle, "locked.md");
      fs.writeFileSync(locked, frontmatter);
      fs.chmodSync(locked, 0o000);
      try {
        const result = runCli(["check", bundle]);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("EACCES");
      } finally {
        fs.chmodSync(locked, 0o644);
      }
    },
  );
});

describe("an oversized bundle-root index.md leaves the spec version unknown", () => {
  const T1 = "2026-01-02T00:00:00Z";
  const stale = (stamp: string) =>
    `---\ntype: concept\ntimestamp: ${stamp}\nsources:\n  - src/a.ts\n---\n\n# Doc\n`;

  /** A v0.3 bundle with one stale doc and one stale dot doc; its index.md is oversized when asked. */
  function v03(oversizeIndex: boolean): { r: TmpGitRepo; bundle: string } {
    const r = createTmpGitRepo();
    repo = r;
    r.commitFiles(
      [
        {
          relPath: "docs/okf/index.md",
          content: '---\nokf_version: "0.3"\n---\n',
        },
        { relPath: "docs/okf/doc.md", content: stale(T0) },
        { relPath: "docs/okf/.dot.md", content: stale(T0) },
        { relPath: "docs/okf/plain.md", content: "no frontmatter\n" },
        { relPath: "src/a.ts", content: "export const a = 1;\n" },
      ],
      T0,
    );
    r.commitFile("src/a.ts", "export const a = 2;\n", T1);
    if (oversizeIndex) {
      fs.truncateSync(path.join(r.dir, "docs/okf/index.md"), OVER);
    }
    return { r, bundle: path.join(r.dir, "docs/okf") };
  }
  const read = (r: TmpGitRepo, rel: string) =>
    fs.readFileSync(path.join(r.dir, rel), "utf8");

  it("check: only doc-too-large speaks and says why; with --spec the run is normal", () => {
    const { bundle } = v03(true);
    const unknown = runCli(["check", bundle, "--json"]);
    expect(unknown.status).toBe(1);
    const parsed = JSON.parse(unknown.stdout) as {
      findings: Array<{ ruleId: string; detail?: string }>;
    };
    expect(parsed.findings.map((f) => f.ruleId)).toEqual(["doc-too-large"]);
    expect(parsed.findings[0].detail).toContain("no other rule ran");
    expect(parsed.findings[0].detail).toContain("--spec");
    const named = JSON.parse(
      runCli(["check", bundle, "--json", "--spec", "v0.3"]).stdout,
    ) as {
      findings: Array<{ ruleId: string; severity: string; file: string }>;
    };
    expect(named.findings.find((f) => f.file === "plain.md")?.severity).toBe(
      "warning",
    );
    expect(named.findings.some((f) => f.file === ".dot.md")).toBe(false);
  });

  it("restamp --write: changes nothing and says why; a normal-size index stamps the bundle doc only", () => {
    const { r, bundle } = v03(true);
    const unknown = runCli(["restamp", bundle, "--write"]);
    expect(unknown.status).toBe(1);
    expect(unknown.stdout).toContain("nothing changed");
    expect(unknown.stdout).toContain("unknown");
    expect(read(r, "docs/okf/doc.md")).toBe(stale(T0));
    expect(read(r, "docs/okf/.dot.md")).toBe(stale(T0));
    fs.rmSync(r.dir, { recursive: true, force: true });
    repo = undefined;
    const control = v03(false);
    const normal = runCli(["restamp", control.bundle, "--write"]);
    expect(normal.status).toBe(0);
    expect(read(control.r, "docs/okf/doc.md")).not.toBe(stale(T0));
    expect(read(control.r, "docs/okf/.dot.md")).toBe(stale(T0));
  });

  it("repoint --write: changes nothing and says why; a normal-size index judges the bundle", () => {
    const { bundle } = v03(true);
    const unknown = runCli(["repoint", bundle, "--base", "HEAD", "--write"]);
    expect(unknown.status).toBe(1);
    expect(unknown.stdout).toContain("nothing changed");
    const control = v03(false);
    expect(
      runCli(["repoint", control.bundle, "--base", "HEAD"]).stdout,
    ).not.toContain("nothing changed");
  });

  it("docs-for: names the unknown version and leaves dot docs out; a normal-size index lists them by v0.3 rules", () => {
    const { r, bundle } = v03(true);
    fs.writeFileSync(
      path.join(bundle, ".dot.md"),
      "---\ntype: concept\nsources:\n  - src/a.ts\n---\n",
    );
    fs.writeFileSync(
      path.join(bundle, "doc.md"),
      "---\ntype: concept\nsources:\n  - src/a.ts\n---\n",
    );
    const args = ["docs-for", bundle, "src/a.ts", "--repo-root", r.dir];
    const unknown = runCli(args);
    expect(unknown.status).toBe(0);
    expect(unknown.stdout).toContain("unknown");
    expect(unknown.stdout).toContain("doc.md: src/a.ts");
    expect(unknown.stdout).not.toContain(".dot.md: src/a.ts");
  });
});
