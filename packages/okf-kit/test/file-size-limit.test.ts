// One file for the file size limit because it cuts across the commands: the
// shared reader, `check`, `docs-for`, `repoint` and `restamp` each have to
// react to the same oversized file. Large files are sparse (truncate), so no
// case writes 16 MiB of text.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FileTooLargeError,
  MAX_FILE_BYTES,
  readFileBounded,
} from "../src/bounded-read.js";
import { loadBundle } from "../src/bundle.js";
import { resolveBaseCommit } from "../src/citation-drift.js";
import {
  MAX_GIT_OUTPUT_BYTES,
  readBlob,
  runGit,
  runGitRaw,
} from "../src/git.js";
import {
  citationDriftRule,
  citationsResolveRule,
  proseLineReferencesRule,
  targetTooLargeRule,
} from "../src/rules/index.js";
import type { BundleContext, Rule } from "../src/types.js";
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

  it("closes every descriptor it opens, after a read, a refusal and a failure", () => {
    repo = createTmpGitRepo();
    const file = path.join(repo.dir, "f.txt");
    fs.writeFileSync(file, "x".repeat(20));
    const realOpen = fs.openSync.bind(fs);
    const realClose = fs.closeSync.bind(fs);
    const opened: number[] = [];
    const closed: number[] = [];
    const openSpy = vi.spyOn(fs, "openSync").mockImplementation(((
      ...args: Parameters<typeof fs.openSync>
    ) => {
      const fd = realOpen(...args);
      opened.push(fd);
      return fd;
    }) as typeof fs.openSync);
    const closeSpy = vi.spyOn(fs, "closeSync").mockImplementation(((
      fd: number,
    ) => {
      closed.push(fd);
      realClose(fd);
    }) as typeof fs.closeSync);
    try {
      readFileBounded(file, 100);
      expect(() => readFileBounded(file, 8)).toThrow(FileTooLargeError);
      expect(() => readFileBounded(path.dirname(file))).toThrow();
    } finally {
      openSpy.mockRestore();
      closeSpy.mockRestore();
    }
    expect(opened).toHaveLength(3);
    expect([...closed].sort()).toEqual([...opened].sort());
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

  it("check: an oversized cited file is one error per file and citing doc, reported by target-too-large only", () => {
    const { bundle } = setup(false);
    const result = runCli([
      "check",
      bundle,
      "--json",
      "--prose-line-references",
      "--base",
      "HEAD",
    ]);
    expect(result.status).toBe(1);
    const parsed = JSON.parse(result.stdout) as {
      findings: Array<{
        ruleId: string;
        severity: string;
        file: string;
        message: string;
      }>;
    };
    expect(
      parsed.findings
        .map((f) => f.ruleId)
        .filter((id) => id !== "sources-fresh"),
    ).toEqual(["target-too-large"]);
    const target = parsed.findings.find((f) => f.ruleId === "target-too-large");
    expect(target).toMatchObject({
      ruleId: "target-too-large",
      severity: "error",
      file: "doc.md",
    });
    expect(target?.message).toContain("`src/big.ts`");
    expect(target?.message).toContain(`${OVER} bytes`);
    expect(target?.message).toContain("16 MiB");
  });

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
    expect(parsed.findings.map((f) => f.ruleId).sort()).toEqual([
      "doc-too-large",
      "target-too-large",
    ]);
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

  it.each([
    ["root log.md", "log.md", [], false],
    ["root log.md with --include-log", "log.md", ["--include-log"], true],
    ["nested log.md", "sub/log.md", [], false],
    ["nested log.md with --include-log", "sub/log.md", ["--include-log"], true],
    [
      "nested index.md with --include-log",
      "sub/index.md",
      ["--include-log"],
      false,
    ],
  ] as Array<[string, string, string[], boolean]>)(
    "repoint: an oversized %s",
    (_name, rel, extra, listed) => {
      const { bundle } = setup(false);
      fs.mkdirSync(path.dirname(path.join(bundle, rel)), { recursive: true });
      fs.writeFileSync(path.join(bundle, rel), "# X\n");
      fs.truncateSync(path.join(bundle, rel), OVER);
      const parsed = JSON.parse(
        runCli(["repoint", bundle, "--base", "HEAD", "--json", ...extra])
          .stdout,
      ) as { oversized: Array<{ relPath: string }> };
      expect(parsed.oversized.map((d) => d.relPath)).toEqual(
        listed ? [rel] : [],
      );
    },
  );

  it("repoint: an oversized doc alone is listed, never written, and the exit is 1", () => {
    const { r, bundle } = setup();
    fs.writeFileSync(path.join(bundle, "doc.md"), frontmatter + "# Doc\n");
    const result = runCli(["repoint", bundle, "--base", "HEAD", "--write"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("OVERSIZED huge.md");
    expect(result.stdout).not.toContain("cited in");
    expect(fs.statSync(path.join(r.dir, "docs/okf/huge.md")).size).toBe(OVER);
  });

  it("repoint: an oversized cited file alone is listed, nothing is changed, and the exit is 1", () => {
    const { bundle } = setup(false);
    const before = fs.readFileSync(path.join(bundle, "doc.md"), "utf8");
    const result = runCli(["repoint", bundle, "--base", "HEAD", "--write"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("OVERSIZED src/big.ts (cited in doc.md)");
    expect(result.stdout).toContain("1 oversized");
    expect(fs.readFileSync(path.join(bundle, "doc.md"), "utf8")).toBe(before);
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

  it("repoint: an oversized target and an oversized doc are listed, never written, and the exit is 1", () => {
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
      oversized: Array<{ relPath: string; size: number; limit: number }>;
      oversizedTargets: Array<{ doc: string; target: string; size: number }>;
    };
    expect(parsed.oversizedTargets).toEqual([
      {
        doc: "doc.md",
        target: "src/big.ts",
        size: OVER,
        limit: MAX_FILE_BYTES,
      },
    ]);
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

/**
 * The same oversized target in every way a bundle can reach it, run with every
 * filter and option that narrows a run: none may turn it into a pass.
 */
describe("an oversized cited file fails check whatever the citation, filter or option", () => {
  type Kind = "line" | "anchor" | "heading" | "moved" | "prose" | "footnote";
  const body = (text: string) => frontmatter + "# Doc\n\n" + text;
  const docFor: Record<Kind, string> = {
    line: body("Cited: `src/big.ts:1`.\n"),
    anchor: body('Cited: `src/big.ts:1#"export const a = 1;"`.\n'),
    heading: body("Cited: `src/big.md:#Title`.\n"),
    moved: body("Cited: `src/big.ts:2`.\n"),
    prose: body("In `src/big.ts` lines 1-2 it is.\n"),
    // Line numbers in a footnote definition, on the file its `sources` entry names (spec v0.2).
    footnote:
      "---\ntype: concept\nsources:\n  - id: n\n    resource: src/big.ts\n---\n\n# Doc\n\nClaim.[^n]\n\n[^n]: Lines `L1-2`.\n",
  };
  const targetOf = (kind: Kind) =>
    kind === "heading" ? "src/big.md" : "src/big.ts";
  function scenario(kind: Kind): string {
    const r = createTmpGitRepo();
    repo = r;
    r.commitFiles(
      [
        { relPath: "docs/okf/doc.md", content: docFor[kind] },
        ...(kind === "footnote"
          ? [
              {
                relPath: "docs/okf/index.md",
                content: '---\nokf_version: "0.2"\n---\n\n# Index\n',
              },
            ]
          : []),
        {
          relPath: targetOf(kind),
          content:
            kind === "heading"
              ? "# Title\n\nText.\n"
              : "export const a = 1;\nexport const b = 2;\n",
        },
      ],
      T0,
    );
    const big = path.join(r.dir, targetOf(kind));
    if (kind === "moved") {
      fs.writeFileSync(
        big,
        "export const z = 0;\nexport const a = 1;\nexport const b = 2;\n",
      );
    }
    fs.truncateSync(big, OVER);
    return path.join(r.dir, "docs/okf");
  }
  const kinds: Kind[] = [
    "line",
    "anchor",
    "heading",
    "moved",
    "prose",
    "footnote",
  ];
  /** The rule that reads the target of each shape: the filter that would hide its own finding. */
  const reader: Record<Kind, string> = {
    line: "citations-resolve",
    anchor: "citations-resolve",
    heading: "citations-resolve",
    moved: "citation-drift",
    prose: "prose-line-references",
    footnote: "citations-resolve",
  };
  const filtersFor = (kind: Kind): string[][] => [
    [],
    ["--rule", reader[kind]],
    ["--rule", "links-resolve", "--min-severity", "error"],
  ];
  const options: string[][] = [[], ["--strict"]];
  it.each(kinds)(
    "%s",
    (kind) => {
      const bundle = scenario(kind);
      for (const filter of filtersFor(kind)) {
        for (const option of options) {
          const args = [
            "check",
            bundle,
            "--prose-line-references",
            "--base",
            "HEAD",
            ...filter,
            ...option,
          ];
          const label = args.slice(2).join(" ");
          const json = runCli([...args, "--json"]);
          expect(json.status, label).toBe(1);
          const targets = (
            JSON.parse(json.stdout) as {
              findings: Array<{
                ruleId: string;
                file: string;
                message: string;
              }>;
            }
          ).findings.filter((f) => f.ruleId === "target-too-large");
          // One finding for the file and its citing doc, whichever rules read it.
          expect(targets.length, label).toBe(1);
          expect(targets[0].file, label).toBe("doc.md");
          expect(targets[0].message, label).toContain(`\`${targetOf(kind)}\``);
          if (filter.length === 0) expect(runCli(args).status, label).toBe(1);
        }
      }
    },
    60_000,
  );
});

/**
 * Who is named for an oversized cited file: each doc that cites it in the
 * working tree now, once, under the path as cited, whatever the doc cited at
 * the ref.
 */
describe("an oversized cited file is reported once for each doc that cites it now", () => {
  const cite = (...targets: string[]) =>
    frontmatter +
    "# Doc\n\n" +
    targets.map((t) => `Cited: \`${t}:1\`.\n`).join("\n");
  type Docs = Record<string, string>;
  type Named = Array<[doc: string, target: string]>;
  const rows: Array<[name: string, atRef: Docs, now: Docs, named: Named]> = [
    [
      "a doc that dropped its citation since the ref is not named",
      { "doc.md": cite("src/big.ts", "src/small.ts") },
      { "doc.md": cite("src/small.ts") },
      [],
    ],
    [
      "a citation that moved to another doc names only that doc",
      {
        "doc.md": cite("src/big.ts", "src/small.ts"),
        "other.md": cite("src/small.ts"),
      },
      {
        "doc.md": cite("src/small.ts"),
        "other.md": cite("src/small.ts", "src/big.ts"),
      },
      [["other.md", "src/big.ts"]],
    ],
    [
      "two docs that cite it are each named",
      { "doc.md": cite("src/big.ts"), "other.md": cite("src/big.ts") },
      {},
      [
        ["doc.md", "src/big.ts"],
        ["other.md", "src/big.ts"],
      ],
    ],
    [
      "a doc that cites two files, one of them twice, names each once",
      { "doc.md": cite("src/big.ts", "src/link.ts", "src/big.ts") },
      {},
      [
        ["doc.md", "src/big.ts"],
        ["doc.md", "src/link.ts"],
      ],
    ],
    [
      "a file cited through a symlink is named once, as cited",
      { "doc.md": cite("src/link.ts") },
      {},
      [["doc.md", "src/link.ts"]],
    ],
  ];
  it.each(rows)("%s", (_name, atRef, now, named) => {
    const r = createTmpGitRepo();
    repo = r;
    const source = "export const a = 1;\nexport const b = 2;\n";
    r.commitFiles(
      [
        ...Object.entries(atRef).map(([name, content]) => ({
          relPath: `docs/okf/${name}`,
          content,
        })),
        { relPath: "src/big.ts", content: source },
        { relPath: "src/small.ts", content: source },
      ],
      T0,
    );
    fs.symlinkSync("big.ts", path.join(r.dir, "src/link.ts"));
    r.git(["add", "src/link.ts"]);
    r.gitAt(["commit", "--quiet", "-m", "link"], T0);
    const bundle = path.join(r.dir, "docs/okf");
    for (const [name, content] of Object.entries(now)) {
      fs.writeFileSync(path.join(bundle, name), content);
    }
    fs.truncateSync(path.join(r.dir, "src/big.ts"), OVER);
    const exit = named.length > 0 ? 1 : 0;

    const check = runCli(["check", bundle, "--base", "HEAD", "--json"]);
    const findings = (
      JSON.parse(check.stdout) as {
        findings: Array<{ ruleId: string; file: string; message: string }>;
      }
    ).findings.filter((f) => f.ruleId === "target-too-large");
    expect(
      findings.map((f) => [
        f.file,
        /Cited file `([^`]+)`/.exec(f.message)?.[1],
      ]),
    ).toEqual(named);
    expect(check.status).toBe(exit);

    const repoint = runCli(["repoint", bundle, "--base", "HEAD", "--json"]);
    const listed = (
      JSON.parse(repoint.stdout) as {
        oversizedTargets: Array<{ doc: string; target: string }>;
      }
    ).oversizedTargets;
    expect(listed.map((t) => [t.doc, t.target])).toEqual(named);
    expect(repoint.status).toBe(exit);
  });

  // `check` runs every rule, so through the CLI another rule's record hides a
  // rule that reads a cited file and records nothing: each one alone here.
  const alone: Array<[string, Rule, (ctx: BundleContext) => void]> = [
    ["citations-resolve", citationsResolveRule, () => {}],
    [
      "citation-drift",
      citationDriftRule,
      (ctx) => {
        ctx.citationDrift = resolveBaseCommit(ctx.repoRoot!, "HEAD");
      },
    ],
    [
      "prose-line-references",
      proseLineReferencesRule,
      (ctx) => {
        ctx.proseLineReferences = {};
      },
    ],
  ];
  it.each(alone)(
    "%s run alone records the file it did not read",
    (_id, rule, arm) => {
      const { r, bundle } = setup(false);
      const ctx = loadBundle(bundle, r.dir);
      arm(ctx);
      expect(rule.run(ctx)).toEqual([]);
      expect(targetTooLargeRule.run(ctx).map((f) => f.file)).toEqual([
        "doc.md",
      ]);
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
    fs.writeFileSync(path.join(bundle, "huge.md"), "x");
    fs.truncateSync(path.join(bundle, "huge.md"), OVER);
    const unknown = runCli(["check", bundle, "--json"]);
    expect(unknown.status).toBe(1);
    const parsed = JSON.parse(unknown.stdout) as {
      findings: Array<{ ruleId: string; file: string; detail?: string }>;
    };
    expect(parsed.findings.map((f) => f.ruleId)).toEqual([
      "doc-too-large",
      "doc-too-large",
    ]);
    const byFile = new Map(parsed.findings.map((f) => [f.file, f.detail]));
    expect(byFile.get("index.md")).toContain("no other rule ran");
    expect(byFile.get("index.md")).toContain("--spec");
    expect(byFile.get("huge.md")).toBeUndefined();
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
    expect(unknown.stdout).toContain("bring index.md under the limit");
    expect(unknown.stdout).not.toContain("--spec");
    const asJson = JSON.parse(runCli(["restamp", bundle, "--json"]).stdout) as {
      specUnknown?: string;
    };
    expect(asJson.specUnknown).toContain("unknown");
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

  it("repoint --write: changes nothing, even a drifted citation, and says why; a normal-size index re-points it", () => {
    const citing = "---\ntype: concept\n---\n\nSee `src/c.ts:2`.\n";
    const drifted = (oversizeIndex: boolean) => {
      const x = v03(oversizeIndex);
      x.r.commitFiles(
        [
          { relPath: "docs/okf/cite.md", content: citing },
          {
            relPath: "src/c.ts",
            content: "export const a = 1;\nexport const b = 2;\n",
          },
        ],
        T1,
      );
      fs.writeFileSync(
        path.join(x.r.dir, "src/c.ts"),
        "export const z = 0;\nexport const a = 1;\nexport const b = 2;\n",
      );
      return x;
    };
    const { r, bundle } = drifted(true);
    const unknown = runCli(["repoint", bundle, "--base", "HEAD", "--write"]);
    expect(unknown.status).toBe(1);
    expect(unknown.stdout).toContain("nothing changed");
    expect(unknown.stdout).toContain("bring index.md under the limit");
    expect(unknown.stdout).not.toContain("--spec");
    const asJson = JSON.parse(
      runCli(["repoint", bundle, "--base", "HEAD", "--json"]).stdout,
    ) as { specUnknown?: string };
    expect(asJson.specUnknown).toContain("unknown");
    expect(read(r, "docs/okf/cite.md")).toBe(citing);
    fs.rmSync(r.dir, { recursive: true, force: true });
    repo = undefined;
    const control = drifted(false);
    const normal = runCli([
      "repoint",
      control.bundle,
      "--base",
      "HEAD",
      "--write",
    ]);
    expect(normal.stdout).not.toContain("nothing changed");
    expect(read(control.r, "docs/okf/cite.md")).toContain("`src/c.ts:3`");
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
    const asJson = JSON.parse(runCli([...args, "--json"]).stdout) as {
      specUnknown?: string;
    };
    expect(asJson.specUnknown).toContain("unknown");
    // Control: a normal-size index.md gives the same matches and no such line.
    fs.truncateSync(path.join(bundle, "index.md"), 0);
    fs.writeFileSync(
      path.join(bundle, "index.md"),
      '---\nokf_version: "0.3"\n---\n',
    );
    const control = runCli(args);
    expect(control.stdout).toContain("doc.md: src/a.ts");
    expect(control.stdout).not.toContain(".dot.md: src/a.ts");
    expect(control.stdout).not.toContain("unknown");
  });

  it("an oversized nested index.md does not make the version unknown: other rules run and restamp still stamps", () => {
    const { r, bundle } = v03(false);
    fs.mkdirSync(path.join(bundle, "sub"));
    fs.writeFileSync(path.join(bundle, "sub/index.md"), "x");
    fs.truncateSync(path.join(bundle, "sub/index.md"), OVER);
    const parsed = JSON.parse(runCli(["check", bundle, "--json"]).stdout) as {
      findings: Array<{ ruleId: string; file: string }>;
    };
    const ids = parsed.findings.map((f) => f.ruleId);
    expect(ids).toContain("doc-too-large");
    expect(ids).toContain("frontmatter-required");
    const restamp = runCli(["restamp", bundle, "--write"]);
    expect(restamp.stdout).not.toContain("nothing changed");
    expect(read(r, "docs/okf/doc.md")).not.toBe(stale(T0));
  });
});

/**
 * The file size limit met at the BASE COMMIT: `citation-drift` reads the base
 * blob (`git cat-file blob <base>:<path>`) and must say which of the three
 * reasons a blob read came back empty. One line why these tests live here:
 * the committed oversized sparse blob fixture lives in this file, and the
 * "did not exist at <ref>" wording they must not disturb is already pinned
 * by "does not judge a citation whose cited file did not exist at the ref"
 * in test/citation-drift.test.ts.
 */
describe("a blob over the limit at the base commit", () => {
  const T1 = "2026-01-02T00:00:00Z";
  const SOURCE = "export const a = 1;\nexport const b = 2;\n";
  const DOC = "---\ntype: concept\n---\n\n# Doc\n\nCited: `src/big.ts:1-2`.\n";

  const skippedOf = (
    base: string,
    bundle: string,
  ): Array<{ reason: string; count: number }> => {
    const result = runCli(["repoint", bundle, "--base", base, "--json"]);
    expect(result.status).toBe(0);
    return (
      JSON.parse(result.stdout) as {
        skipped: Array<{ reason: string; count: number }>;
      }
    ).skipped;
  };

  /**
   * A repo whose `base`-tagged commit holds an over-the-limit `src/big.ts`
   * (sparse) and this doc citing it; at the tip `src/big.ts` is small again
   * and the doc is unchanged, so only the base blob is over the limit.
   */
  function overAtBase(): TmpGitRepo {
    const r = createTmpGitRepo();
    repo = r;
    r.commitFiles(
      [
        { relPath: "docs/okf/doc.md", content: DOC },
        { relPath: "src/big.ts", content: SOURCE },
      ],
      T0,
    );
    fs.truncateSync(path.join(r.dir, "src/big.ts"), OVER);
    r.git(["add", "src/big.ts"]);
    r.gitAt(["commit", "--quiet", "-m", "big"], T1);
    r.git(["tag", "base"]);
    r.commitFile("src/big.ts", SOURCE, T1);
    return r;
  }

  it("repoint skips the source as over the named limit, not as missing, and check says nothing", () => {
    const r = overAtBase();
    const bundle = path.join(r.dir, "docs/okf");
    expect(skippedOf("base", bundle)).toEqual([
      {
        reason: "src/big.ts is over the 16 MiB file size limit at base",
        count: 1,
      },
    ]);
    const check = runCli(["check", bundle, "--base", "base", "--json"]);
    expect(check.status).toBe(0);
    const findings = (
      JSON.parse(check.stdout) as {
        findings: Array<{ ruleId: string; message: string }>;
      }
    ).findings;
    expect(findings.filter((f) => f.message.includes("big.ts"))).toEqual([]);
  });

  const docAtBaseRows: Array<
    [name: string, atBase: (r: TmpGitRepo) => void, reason: string]
  > = [
    [
      "over the limit there",
      (r) => {
        const doc = path.join(r.dir, "docs/okf/doc.md");
        fs.mkdirSync(path.dirname(doc), { recursive: true });
        fs.writeFileSync(doc, "# Huge\n");
        fs.truncateSync(doc, OVER);
        r.git(["add", "docs/okf/doc.md"]);
        r.gitAt(["commit", "--quiet", "-m", "huge doc"], T1);
        r.git(["tag", "base"]);
        r.commitFile("docs/okf/doc.md", DOC, T1);
      },
      "the doc is over the 16 MiB file size limit at base",
    ],
    [
      "unreadable there (a corrupt object, not a missing path)",
      (r) => {
        r.commitFiles([{ relPath: "docs/okf/doc.md", content: DOC }], T1);
        r.git(["tag", "base"]);
        const oid = r.git(["rev-parse", "base:./docs/okf/doc.md"]);
        const object = path.join(
          r.dir,
          ".git/objects",
          oid.slice(0, 2),
          oid.slice(2),
        );
        fs.chmodSync(object, 0o644);
        fs.writeFileSync(object, "garbage that is not a git object at all\n");
      },
      "the doc could not be read at base",
    ],
  ];
  it.each(docAtBaseRows)(
    "a doc whose own base blob is %s is skipped by that reason, not as missing",
    (_name, atBase, reason) => {
      const r = createTmpGitRepo();
      repo = r;
      r.commitFiles([{ relPath: "src/big.ts", content: SOURCE }], T0);
      atBase(r);
      expect(skippedOf("base", path.join(r.dir, "docs/okf"))).toEqual([
        { reason, count: 1 },
      ]);
    },
  );

  it("a base blob git cannot read for another reason is skipped as unreadable, neither of the other two", () => {
    const r = createTmpGitRepo();
    repo = r;
    r.commitFiles(
      [
        { relPath: "docs/okf/doc.md", content: DOC },
        { relPath: "src/big.ts", content: SOURCE },
      ],
      T0,
    );
    r.git(["tag", "base"]);
    const oid = r.git(["rev-parse", "base:./src/big.ts"]);
    const object = path.join(
      r.dir,
      ".git/objects",
      oid.slice(0, 2),
      oid.slice(2),
    );
    fs.chmodSync(object, 0o644);
    fs.writeFileSync(object, "garbage that is not a git object at all\n");
    expect(skippedOf("base", path.join(r.dir, "docs/okf"))).toEqual([
      {
        reason: "src/big.ts could not be read at base",
        count: 1,
      },
    ]);
  });

  it("runGit and runGitRaw keep resolving an over-the-limit blob to null (every other caller unchanged)", () => {
    // Direct on the helpers (one table's worth): no other entry lets a blob
    // over the cap reach `runGitRaw` observably, so the unchanged contract has
    // no other way to be pinned.
    const r = overAtBase();
    const spec = `${r.git(["rev-parse", "base"])}:./src/big.ts`;
    for (const read of [runGit, runGitRaw]) {
      expect(read(["cat-file", "blob", spec], r.dir)).toBeNull();
    }
  });

  it("git that cannot be consulted is failed for readBlob, and still null for runGit and runGitRaw", () => {
    // Direct too: through any entry the run dies on the base-ref lookup
    // before a blob read, so "git was not there" has no other driver.
    const r = createTmpGitRepo();
    repo = r;
    r.commitFiles([{ relPath: "src/big.ts", content: SOURCE }], T0);
    vi.stubEnv("PATH", path.join(r.dir, "not-on-the-path"));
    try {
      for (const read of [runGit, runGitRaw]) {
        expect(
          read(["cat-file", "blob", "HEAD:./src/big.ts"], r.dir),
        ).toBeNull();
      }
      expect(readBlob(r.dir, "HEAD:./src/big.ts")).toEqual({ kind: "failed" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("git that refuses for a reason other than absent or oversized is failed, not missing", () => {
    // Real git, no stub: a directory that is no repository makes BOTH the
    // `cat-file blob` read and the `rev-parse --verify --quiet` probe exit 128
    // -- neither exit 0 (the object is there) nor exit 1 (the name resolves to
    // nothing). So readBlob must answer "failed", never the "missing" that a
    // genuine path-absence at a real rev gets, and never "over-limit".
    const nonRepo = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-nonrepo-"));
    try {
      expect(readBlob(nonRepo, "HEAD:./doc.md")).toEqual({ kind: "failed" });
    } finally {
      fs.rmSync(nonRepo, { recursive: true, force: true });
    }
  });
});
