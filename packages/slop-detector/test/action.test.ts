import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  classifyPath,
  escapeData,
  escapeProperty,
  exceedsThreshold,
  formatAnnotation,
  parseNulList,
  parseSummary,
  repoRelativeScanPath,
  runAction,
  type ActionDeps,
  type SpawnResult,
  parseThreshold,
  selectChangedFiles,
  skipAnnotation,
  type FileClass,
  workspaceRelative,
} from "../src/action/run.js";
import type { Severity, Violation } from "../src/types.js";
import { ensureBuilt } from "./built-cli.js";

function violation(
  severity: Severity,
  over: Partial<Violation> = {},
): Violation {
  return {
    ruleId: "some-rule",
    pack: "agent-tics",
    severity,
    path: "docs/a.md",
    line: 3,
    column: 5,
    endLine: 3,
    endColumn: 9,
    message: "bad thing",
    rationale: "because",
    matched: "x",
    ...over,
  };
}

const summaryOf = (...sev: Severity[]) => ({
  violations: sev.map((s) => violation(s)),
});

describe("formatAnnotation", () => {
  it("maps each severity to its own workflow command", () => {
    expect(formatAnnotation(violation("block"))).toBe(
      "::error file=docs/a.md,line=3,col=5,endLine=3,endColumn=9,title=agent-tics/some-rule::bad thing",
    );
    expect(formatAnnotation(violation("warn"))).toBe(
      "::warning file=docs/a.md,line=3,col=5,endLine=3,endColumn=9,title=agent-tics/some-rule::bad thing",
    );
    expect(formatAnnotation(violation("info"))).toBe(
      "::notice file=docs/a.md,line=3,col=5,endLine=3,endColumn=9,title=agent-tics/some-rule::bad thing",
    );
  });

  it("does not double the pack prefix of a qualified rule id", () => {
    const out = formatAnnotation(
      violation("block", { ruleId: "agent-tics/leak" }),
    );
    expect(out).toContain("title=agent-tics/leak::");
  });

  it("omits absent end positions", () => {
    const out = formatAnnotation(
      violation("block", { endLine: undefined, endColumn: undefined }),
    );
    expect(out).toBe(
      "::error file=docs/a.md,line=3,col=5,title=agent-tics/some-rule::bad thing",
    );
  });

  it("escapes properties and message", () => {
    const out = formatAnnotation(
      violation("warn", { path: "a,b:c.md", message: "50%\nnext" }),
    );
    expect(out).toContain("file=a%2Cb%3Ac.md,");
    expect(out.endsWith("::50%25%0Anext")).toBe(true);
  });

  it("makes absolute paths repo-relative", () => {
    const out = formatAnnotation(
      violation("block", { path: "/work/repo/src/x.md" }),
      "/work/repo",
    );
    expect(out).toContain("file=src/x.md,");
  });
});

describe("escaping", () => {
  it("escapeData handles percent, CR and LF", () => {
    expect(escapeData("a%b\r\nc")).toBe("a%25b%0D%0Ac");
    expect(escapeData("line1\nline2")).toBe("line1%0Aline2");
  });

  it("escapeProperty also handles colon and comma", () => {
    expect(escapeProperty("a:b,c%\n")).toBe("a%3Ab%2Cc%25%0A");
  });

  // Control characters as code points, never as raw bytes in this source.
  // Tab is escaped by no pass (it cannot open a workflow command) and CR and
  // LF only by the `%0D` / `%0A` one, so a CR that read `\x0d` here would
  // never be seen as `%0D` by the runner.
  it.each<[string, string, string, string]>([
    ["ESC", "\x1b[2J", "\\x1b[2J", "\\x1b[2J"],
    [
      "NUL and the other low C0",
      "\x00\x07\x08",
      "\\x00\\x07\\x08",
      "\\x00\\x07\\x08",
    ],
    ["VT and FF", "\x0b\x0c", "\\x0b\\x0c", "\\x0b\\x0c"],
    ["the upper C0 range", "\x0e\x1f", "\\x0e\\x1f", "\\x0e\\x1f"],
    ["DEL", "a\x7fb", "a\\x7fb", "a\\x7fb"],
    [
      "C1 controls",
      "\x80\x85\x9f",
      "\\u0080\\u0085\\u009f",
      "\\u0080\\u0085\\u009f",
    ],
    [
      "the Unicode separators",
      "a\u2028b\u2029c",
      "a\\u2028b\\u2029c",
      "a\\u2028b\\u2029c",
    ],
    ["tab stays a tab", "a\tb", "a\tb", "a\tb"],
    [
      "the escapes come before the percent and line encoding",
      "a\x1b%b\rc\nd:e,f",
      "a\\x1b%25b%0Dc%0Ad:e,f",
      "a\\x1b%25b%0Dc%0Ad%3Ae%2Cf",
    ],
  ])(
    "escapeData and escapeProperty show %s as a visible escape",
    (_l, value, data, prop) => {
      expect(escapeData(value)).toBe(data);
      expect(escapeProperty(value)).toBe(prop);
    },
  );
});

describe("exceedsThreshold", () => {
  it("block-only summary trips every threshold", () => {
    const s = summaryOf("block");
    expect(exceedsThreshold(s, "block")).toBe(true);
    expect(exceedsThreshold(s, "warn")).toBe(true);
    expect(exceedsThreshold(s, "info")).toBe(true);
  });

  it("warn-only summary does not trip block, trips warn and info", () => {
    const s = summaryOf("warn");
    expect(exceedsThreshold(s, "block")).toBe(false);
    expect(exceedsThreshold(s, "warn")).toBe(true);
    expect(exceedsThreshold(s, "info")).toBe(true);
  });

  it("info-only summary trips only the info threshold", () => {
    const s = summaryOf("info");
    expect(exceedsThreshold(s, "block")).toBe(false);
    expect(exceedsThreshold(s, "warn")).toBe(false);
    expect(exceedsThreshold(s, "info")).toBe(true);
  });

  it("an empty summary never trips", () => {
    expect(exceedsThreshold(summaryOf(), "info")).toBe(false);
  });

  it("rejects an unknown threshold with a clear message", () => {
    expect(() => parseThreshold("error")).toThrow(/invalid severity-threshold/);
    expect(() => exceedsThreshold(summaryOf("block"), "nope")).toThrow(
      /expected one of block, warn, info/,
    );
  });
});

describe("parseSummary", () => {
  it("parses a CheckSummary", () => {
    const s = parseSummary(JSON.stringify({ filesScanned: 1, violations: [] }));
    expect(s.violations).toEqual([]);
  });

  it("rejects non-JSON output", () => {
    expect(() => parseSummary("Error: boom")).toThrow(/not valid JSON/);
  });

  it("rejects JSON without violations", () => {
    expect(() => parseSummary("{}")).toThrow(/no violations array/);
  });

  it("rejects a violation missing its fields", () => {
    expect(() => parseSummary('{"violations":[{}]}')).toThrow(
      /malformed violation at index 0/,
    );
  });

  it("rejects an unknown severity, a non-string path, a non-numeric line, a non-string message", () => {
    const bad: Partial<Record<keyof Violation, unknown>>[] = [
      { severity: "fatal" },
      { severity: "toString" },
      { path: 3 },
      { line: "3" },
      { message: null },
    ];
    for (const over of bad) {
      const json = JSON.stringify({
        violations: [{ ...violation("block"), ...over }],
      });
      expect(() => parseSummary(json)).toThrow(/malformed violation/);
    }
  });

  it("rejects warnings that are not an array of strings", () => {
    for (const warnings of ["w", [1], [null]]) {
      const json = JSON.stringify({ violations: [], warnings });
      expect(() => parseSummary(json)).toThrow(/malformed warnings/);
    }
  });

  // `notScanned` is accepted but never required: a summary without it stays
  // valid, a well-formed list passes through, and a malformed list is refused
  // so the tally line the action prints cannot throw on a bad producer.
  it("accepts a well-formed notScanned list and rejects a malformed one", () => {
    const ok = parseSummary(
      JSON.stringify({
        violations: [],
        notScanned: [{ path: "empty", reason: "no-files" }],
      }),
    );
    expect(ok.notScanned).toEqual([{ path: "empty", reason: "no-files" }]);
    for (const bad of [
      ["x"],
      [{ path: 1, reason: "x" }],
      [{ path: "a" }],
      [null],
      {},
      "x",
    ]) {
      expect(() =>
        parseSummary(JSON.stringify({ violations: [], notScanned: bad })),
      ).toThrow(/malformed notScanned/);
    }
  });
});

describe("selectChangedFiles", () => {
  const present = new Set(["a.md", "docs/b.md", "src/c.ts"]);
  const exists = (f: string): FileClass =>
    present.has(f) ? "file" : "missing";

  it("drops files that no longer exist", () => {
    expect(
      selectChangedFiles(["a.md", "gone.md", "docs/b.md"], exists),
    ).toEqual(["a.md", "docs/b.md"]);
  });

  it("restricts to the scan path", () => {
    expect(selectChangedFiles(["a.md", "docs/b.md"], exists, "docs")).toEqual([
      "docs/b.md",
    ]);
    expect(selectChangedFiles(["docs2/x.md"], () => "file", "docs")).toEqual(
      [],
    );
  });

  it("de-duplicates and skips blanks", () => {
    expect(selectChangedFiles(["a.md", "", "a.md", "./a.md"], exists)).toEqual([
      "a.md",
    ]);
  });

  it("passes only `file` entries and reports every other kind but `missing` once", () => {
    const kinds: Record<string, FileClass> = {
      "a.md": "file",
      "gone.md": "missing",
      link: "symlink",
      sub: "not-regular",
      "via/x.md": "outside",
    };
    const skipped: [string, FileClass][] = [];
    const out = selectChangedFiles(
      ["a.md", "gone.md", "link", "sub", "via/x.md", "link"],
      (f) => kinds[f],
      ".",
      (f, k) => skipped.push([f, k]),
    );
    expect(out).toEqual(["a.md"]);
    expect(skipped).toEqual([
      ["gone.md", "missing"],
      ["link", "symlink"],
      ["sub", "not-regular"],
      ["via/x.md", "outside"],
    ]);
  });
});

describe("skipAnnotation", () => {
  it("is a warning for a symlink, escaping the name in property and message", () => {
    expect(skipAnnotation("a%b,c:d.md", "symlink")).toBe(
      "::warning file=a%25b%2Cc%3Ad.md,title=slop-detector::a%25b,c:d.md: symbolic link, not followed",
    );
  });

  it("is a warning for a path that resolves outside", () => {
    expect(skipAnnotation("via/x.md", "outside")).toBe(
      "::warning file=via/x.md,title=slop-detector::via/x.md: resolves outside the workspace, not read",
    );
  });

  it("is a notice for a non-regular entry", () => {
    expect(skipAnnotation("vendor/sub", "not-regular")).toBe(
      "::notice file=vendor/sub,title=slop-detector::vendor/sub: not a regular file (a submodule or other special entry), skipped",
    );
  });

  it("is silent for a deleted file and a scanned file", () => {
    expect(skipAnnotation("gone.md", "missing")).toBeNull();
    expect(skipAnnotation("a.md", "file")).toBeNull();
  });
});

// Real files under os.tmpdir(): on macOS that path is spelled /var/folders/...
// while its real path starts with /private, so containment must compare
// real paths on both sides.
describe("classifyPath", () => {
  let base: string;
  let root: string;

  beforeAll(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "slop-classify-"));
    root = path.join(base, "repo");
    const outside = path.join(base, "outside");
    fs.mkdirSync(path.join(root, "docs"), { recursive: true });
    fs.mkdirSync(path.join(root, "vendor", "sub"), { recursive: true });
    fs.mkdirSync(outside);
    fs.mkdirSync(path.join(base, "repo2"));
    fs.writeFileSync(path.join(root, "a.md"), "a\n");
    fs.writeFileSync(path.join(outside, "secret.txt"), "s\n");
    fs.writeFileSync(path.join(base, "repo2", "x.md"), "x\n");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "out"));
    fs.symlinkSync("a.md", path.join(root, "alias.md"));
    fs.symlinkSync(outside, path.join(root, "outdir"));
    fs.symlinkSync(path.join(base, "nowhere"), path.join(root, "dangling"));
    fs.symlinkSync(path.join(base, "repo2"), path.join(root, "sib"));
    fs.symlinkSync(root, path.join(base, "repo-link"));
  });

  afterAll(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("a regular file inside is `file`", () => {
    expect(classifyPath(root, "a.md")).toBe("file");
    expect(classifyPath(path.join(base, "repo-link"), "a.md")).toBe("file");
  });

  it("a deleted file is `missing`", () => {
    expect(classifyPath(root, "gone.md")).toBe("missing");
  });

  it("every symlink is `symlink`, wherever it points", () => {
    expect(classifyPath(root, "out")).toBe("symlink");
    expect(classifyPath(root, "alias.md")).toBe("symlink");
    expect(classifyPath(root, "outdir")).toBe("symlink");
    expect(classifyPath(root, "dangling")).toBe("symlink");
  });

  it("a directory (a submodule gitlink checkout) is `not-regular`", () => {
    expect(classifyPath(root, "vendor/sub")).toBe("not-regular");
  });

  it("a file reached through a symlinked parent or `..` is `outside`", () => {
    expect(classifyPath(root, "outdir/secret.txt")).toBe("outside");
    expect(classifyPath(root, "sib/x.md")).toBe("outside");
    expect(classifyPath(root, "../outside/secret.txt")).toBe("outside");
  });
});

describe("runAction changed-files-only on a real workspace", () => {
  let base: string;
  let root: string;

  beforeAll(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "slop-action-ws-"));
    root = path.join(base, "repo");
    const outside = path.join(base, "outside");
    fs.mkdirSync(path.join(root, "vendor", "sub"), { recursive: true });
    fs.mkdirSync(path.join(root, "docs"), { recursive: true });
    fs.mkdirSync(path.join(root, "src", "deep"), { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(root, "a.md"), "a\n");
    fs.writeFileSync(path.join(root, "docs", "in.md"), "i\n");
    fs.writeFileSync(path.join(root, "src", "deep", "x.md"), "x\n");
    fs.writeFileSync(path.join(root, "img.png"), "not really a png\n");
    for (let i = 0; i < 6; i++) {
      fs.writeFileSync(path.join(root, `extra${i}.md`), "e\n");
    }
    fs.writeFileSync(path.join(outside, "secret.txt"), "s\n");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "out"));
    fs.symlinkSync("a.md", path.join(root, "alias.md"));
    fs.symlinkSync(outside, path.join(root, "outdir"));
    fs.symlinkSync(path.join(base, "nowhere"), path.join(root, "dangling"));
  });

  afterAll(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("passes only the regular file; one warning per symlink, one notice for the gitlink, silence for a deletion", () => {
    const h = harness({
      event: prEvent(SHA_A, SHA_B),
      git: {
        stdout:
          "a.md\0out\0alias.md\0outdir\0dangling\0vendor/sub\0gone.md\0outdir/secret.txt\0",
      },
      cli: { stdout: cleanJson },
    });
    h.deps.classify = classifyPath;
    expect(runAction({ ...prEnv, GITHUB_WORKSPACE: root }, h.deps)).toBe(0);
    const cli = h.calls[1].args;
    expect(cli.slice(cli.indexOf("--") + 1)).toEqual(["a.md"]);
    const lines = h.out.join("").split("\n");
    for (const name of ["out", "alias.md", "outdir", "dangling"]) {
      expect(
        lines.filter(
          (l) =>
            l ===
            `::warning file=${name},title=slop-detector::${name}: symbolic link, not followed`,
        ),
      ).toHaveLength(1);
    }
    expect(
      lines.filter((l) => l.startsWith("::notice file=vendor/sub,")),
    ).toHaveLength(1);
    expect(
      lines.filter((l) =>
        l.startsWith("::warning file=outdir/secret.txt,title=slop-detector::"),
      ),
    ).toHaveLength(1);
    expect(lines.some((l) => l.includes("gone.md"))).toBe(false);
    // The default `path` (`.`) excludes nothing, so nothing is named.
    expect(lines.filter((l) => l.includes("outside path"))).toHaveLength(0);
  });

  // A `path` input narrower than the pull request silently drops the changed
  // files under it. One notice names their number and their first few names;
  // a file that could not have been scanned inside `path` either (deleted, a
  // symbolic link, or a kind the scanner never reads) is none of its business.
  it("one notice for the scannable changed files outside `path`, and only those", () => {
    const h = harness({
      event: prEvent(SHA_A, SHA_B),
      git: {
        stdout: "docs/in.md\0a.md\0src/deep/x.md\0img.png\0gone.md\0out\0",
      },
      cli: { stdout: cleanJson },
    });
    h.deps.classify = classifyPath;
    expect(
      runAction(
        { ...prEnv, INPUT_PATH: "docs", GITHUB_WORKSPACE: root },
        h.deps,
      ),
    ).toBe(0);
    const cli = h.calls[1].args;
    expect(cli.slice(cli.indexOf("--") + 1)).toEqual(["docs/in.md"]);
    const lines = h.out.join("").split("\n");
    expect(
      lines.filter((l) =>
        l.startsWith("::notice title=slop-detector::changed-files-only:"),
      ),
    ).toHaveLength(1);
    expect(lines).toContain(
      '::notice title=slop-detector::changed-files-only: 2 changed file(s) outside path "docs" and not scanned: a.md, src/deep/x.md',
    );
    for (const skipped of ["img.png", "gone.md", "out"]) {
      // Neither an annotation of its own nor a name in the notice list.
      expect(
        lines.filter(
          (l) => l.includes(`file=${skipped},`) || l.includes(`${skipped}: `),
        ),
      ).toHaveLength(0);
    }
  });

  // What the scanner would not read inside `path` either is not counted:
  // the built-in ignore list, the config's `ignorePaths`, and the kind as
  // `treatAsProse`/`treatAsCode` decide it.
  it.each<[string, string | undefined, string[], string, string?]>([
    [
      "the built-in ignore list, without a config",
      undefined,
      ["package-lock.json", "a.md"],
      '1 changed file(s) outside path "docs" and not scanned: a.md',
    ],
    [
      "the config's ignorePaths",
      'ignorePaths:\n  - "src/**"\n',
      ["src/deep/x.md", "a.md"],
      '1 changed file(s) outside path "docs" and not scanned: a.md',
    ],
    [
      "ignorePaths matched relative to the config's own directory",
      'ignorePaths:\n  - "deep/**"\n',
      ["src/deep/x.md", "src/y.md"],
      '1 changed file(s) outside path "docs" and not scanned: src/y.md',
      "src/slop.config.yml",
    ],
    [
      "a binary extension the config treats as prose or code",
      'treatAsProse:\n  - "img.png"\ntreatAsCode:\n  - "img.gif"\n',
      ["img.png", "img.gif"],
      '2 changed file(s) outside path "docs" and not scanned: img.png, img.gif',
    ],
    [
      "a config that does not load: the defaults decide",
      'novel: 1\nignorePaths:\n  - "a.md"\n',
      ["package-lock.json", "a.md"],
      '1 changed file(s) outside path "docs" and not scanned: a.md',
    ],
  ])(
    "counts as the scanner would: %s",
    (_label, config, changed, expected, at) => {
      const configPath = at ?? "slop.config.yml";
      for (const name of ["package-lock.json", "img.gif", "src/y.md"]) {
        fs.writeFileSync(path.join(root, name), "x\n");
      }
      const file = path.join(root, configPath);
      if (config !== undefined) fs.writeFileSync(file, config);
      const h = harness({
        event: prEvent(SHA_A, SHA_B),
        git: { stdout: changed.map((f) => `${f}\0`).join("") },
      });
      h.deps.classify = classifyPath;
      try {
        expect(
          runAction(
            {
              ...prEnv,
              INPUT_PATH: "docs",
              INPUT_CONFIG: config === undefined ? "" : configPath,
              GITHUB_WORKSPACE: root,
            },
            h.deps,
          ),
        ).toBe(0);
      } finally {
        fs.rmSync(file, { force: true });
      }
      expect(h.out.join("")).toContain(
        `::notice title=slop-detector::changed-files-only: ${expected}\n`,
      );
    },
  );

  it("does not read a config that a symbolic link leads out of the workspace", () => {
    const outside = path.join(base, "outside", "slop.config.yml");
    const link = path.join(root, "linked.yml");
    fs.writeFileSync(outside, 'ignorePaths:\n  - "a.md"\n');
    fs.symlinkSync(outside, link);
    const h = harness({
      event: prEvent(SHA_A, SHA_B),
      git: { stdout: "a.md\0" },
    });
    h.deps.classify = classifyPath;
    try {
      runAction(
        {
          ...prEnv,
          INPUT_PATH: "docs",
          INPUT_CONFIG: "linked.yml",
          GITHUB_WORKSPACE: root,
        },
        h.deps,
      );
    } finally {
      fs.unlinkSync(link);
    }
    expect(h.out.join("")).toContain(
      'outside path "docs" and not scanned: a.md',
    );
  });

  it.each<[string, string, string, string]>([
    [
      "a file name",
      "docs",
      "bad\n::error::boom.md",
      'outside path "docs" and not scanned: bad%0A::error::boom.md',
    ],
    [
      "the `path` input",
      "docs\n::error::boom",
      "a.md",
      'outside path "docs%0A::error::boom" and not scanned: a.md',
    ],
  ])(
    "a line break in %s stays on its log line",
    (_label, scanPath, name, expected) => {
      const h = harness({
        event: prEvent(SHA_A, SHA_B),
        git: { stdout: `${name}\0` },
      });
      expect(runAction({ ...prEnv, INPUT_PATH: scanPath }, h.deps)).toBe(0);
      const lines = h.out.join("").split("\n");
      expect(lines).toContain(
        `::notice title=slop-detector::changed-files-only: 1 changed file(s) ${expected}`,
      );
      expect(lines.filter((l) => l.startsWith("::error"))).toHaveLength(0);
    },
  );

  it("names the first five outside-`path` files and counts the rest", () => {
    const h = harness({
      event: prEvent(SHA_A, SHA_B),
      git: {
        stdout: `docs/in.md\0${Array.from({ length: 6 }, (_, i) => `extra${i}.md`).join("\0")}\0`,
      },
      cli: { stdout: cleanJson },
    });
    h.deps.classify = classifyPath;
    expect(
      runAction(
        { ...prEnv, INPUT_PATH: "docs", GITHUB_WORKSPACE: root },
        h.deps,
      ),
    ).toBe(0);
    expect(h.out.join("")).toContain(
      '6 changed file(s) outside path "docs" and not scanned: extra0.md, extra1.md, extra2.md, extra3.md, extra4.md (+1 more)',
    );
    expect(h.out.join("")).not.toContain("extra5.md");
  });

  it("everything outside `path` means no CLI run and the reason in the log", () => {
    const h = harness({
      event: prEvent(SHA_A, SHA_B),
      git: { stdout: "a.md\0src/deep/x.md\0" },
      cli: { stdout: cleanJson },
    });
    h.deps.classify = classifyPath;
    expect(
      runAction(
        { ...prEnv, INPUT_PATH: "docs", GITHUB_WORKSPACE: root },
        h.deps,
      ),
    ).toBe(0);
    expect(h.calls).toHaveLength(1);
    const out = h.out.join("");
    expect(out).toContain(
      'slop-detector: no changed files to scan: 2 changed file(s) would be scanned but lie outside path "docs"',
    );
    expect(out).toContain(
      '::notice title=slop-detector::changed-files-only: 2 changed file(s) outside path "docs"',
    );
  });

  it("only skipped entries means no CLI run and the no-changed-files line", () => {
    const h = harness({
      event: prEvent(SHA_A, SHA_B),
      git: { stdout: "out\0" },
      cli: { stdout: cleanJson },
    });
    h.deps.classify = classifyPath;
    expect(runAction({ ...prEnv, GITHUB_WORKSPACE: root }, h.deps)).toBe(0);
    expect(h.calls).toHaveLength(1);
    expect(h.out.join("")).toContain("slop-detector: no changed files to scan");
    // Nothing was excluded by `path` here, so the line says nothing about it.
    expect(h.out.join("")).not.toContain("outside path");
  });
});

describe("workspaceRelative", () => {
  it("makes a path inside the workspace relative, keeps any other path as given", () => {
    expect(workspaceRelative("/w/repo/docs", "/w/repo")).toBe("docs");
    expect(workspaceRelative("/w/repo/docs/../src", "/w/repo")).toBe("src");
    expect(workspaceRelative("/w/repo", "/w/repo")).toBe(".");
    expect(workspaceRelative("docs", "/w/repo")).toBe("docs");
    expect(workspaceRelative(".", "/w/repo")).toBe(".");
    expect(workspaceRelative("/w/repo2/docs", "/w/repo")).toBe("/w/repo2/docs");
    expect(workspaceRelative("/elsewhere/x.yml", "/w/repo")).toBe(
      "/elsewhere/x.yml",
    );
  });

  it("also accepts the workspace spelled through its real path", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "slop-wsrel-"));
    try {
      const real = fs.realpathSync.native(base);
      const link = `${base}-link`;
      fs.symlinkSync(base, link);
      try {
        expect(workspaceRelative(path.join(real, "docs"), link)).toBe("docs");
        expect(workspaceRelative(path.join(link, "docs"), link)).toBe("docs");
        // `base` is the same directory as `real` reached through a path
        // prefix that may itself be a symlink (`/var` -> `/private/var`), so
        // it is an alias of the workspace and a path spelled through it maps
        // inside, here to `docs`, whatever spelling `real` happens to have.
        expect(workspaceRelative(path.join(base, "docs"), real)).toBe("docs");
      } finally {
        fs.unlinkSync(link);
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("parseNulList", () => {
  it("splits on NUL, keeps non-ASCII names and leading spaces", () => {
    expect(parseNulList("docs/café.md\0 lead.md\0a b.md\0")).toEqual([
      "docs/café.md",
      " lead.md",
      "a b.md",
    ]);
    expect(parseNulList("")).toEqual([]);
  });

  it("selectChangedFiles keeps a leading-space name intact", () => {
    expect(selectChangedFiles([" lead.md"], () => "file")).toEqual([
      " lead.md",
    ]);
  });
});

describe("repoRelativeScanPath", () => {
  it("makes absolute and dotted paths repo-relative", () => {
    expect(repoRelativeScanPath("/w/repo/docs", "/w/repo")).toBe("docs");
    expect(repoRelativeScanPath("./docs/", "/w/repo")).toBe("docs");
    expect(repoRelativeScanPath("/w/repo", "/w/repo")).toBe(".");
  });

  it("filters changed files against an absolute path input", () => {
    const scan = repoRelativeScanPath("/w/repo/docs", "/w/repo");
    expect(
      selectChangedFiles(["docs/a.md", "src/b.ts"], () => "file", scan),
    ).toEqual(["docs/a.md"]);
  });
});

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

interface Harness {
  deps: ActionDeps;
  out: string[];
  calls: { cmd: string; args: string[]; cwd: string }[];
}

function harness(opts: {
  cli?: Partial<SpawnResult>;
  git?: Partial<SpawnResult>;
  event?: string | Error;
}): Harness {
  const out: string[] = [];
  const calls: { cmd: string; args: string[]; cwd: string }[] = [];
  const deps: ActionDeps = {
    cliPath: "/cli.js",
    write: (t) => out.push(t),
    classify: () => "file",
    readFile: () => {
      if (opts.event instanceof Error) throw opts.event;
      return opts.event ?? "{}";
    },
    spawn: (cmd, args, spawnOpts) => {
      calls.push({ cmd, args, cwd: spawnOpts.cwd });
      const r = cmd === "git" ? opts.git : opts.cli;
      return { status: 0, stdout: "", stderr: "", ...r };
    },
  };
  return { deps, out, calls };
}

const cleanJson = JSON.stringify({
  filesScanned: 1,
  blockCount: 0,
  warnCount: 0,
  infoCount: 0,
  violations: [],
});

const prEvent = (base: string, head: string) =>
  JSON.stringify({
    pull_request: { base: { sha: base }, head: { sha: head } },
  });

const prEnv = {
  GITHUB_WORKSPACE: "/w/repo",
  GITHUB_EVENT_NAME: "pull_request",
  GITHUB_EVENT_PATH: "/event.json",
  INPUT_CHANGED_FILES_ONLY: "true",
};

describe("runAction exit codes", () => {
  it("clean fixture gives 0", () => {
    const h = harness({ cli: { stdout: cleanJson } });
    expect(runAction({ GITHUB_WORKSPACE: "/w/repo" }, h.deps)).toBe(0);
  });

  it("block fixture gives 1 and an ::error annotation", () => {
    const stdout = JSON.stringify({
      filesScanned: 1,
      blockCount: 1,
      warnCount: 0,
      infoCount: 0,
      violations: [violation("block")],
    });
    const h = harness({ cli: { status: 1, stdout } });
    expect(runAction({ GITHUB_WORKSPACE: "/w/repo" }, h.deps)).toBe(1);
    expect(h.out.join("")).toContain("::error file=docs/a.md");
  });

  it("CLI exit 2 gives 2 with an ::error, even with valid JSON on stdout", () => {
    const h = harness({
      cli: { status: 2, stdout: cleanJson, stderr: "no such config" },
    });
    expect(runAction({ GITHUB_WORKSPACE: "/w/repo" }, h.deps)).toBe(2);
    expect(h.out.join("")).toMatch(/^::error title=slop-detector::.*exit 2/);
  });

  describe("CLI exit 2 for a run with a pattern over the match bound", () => {
    const overBound = [
      'placement.markers pattern "a+a+x" did not finish within the 250 ms match bound',
    ];
    const summaryWith = (extra: object) =>
      JSON.stringify({
        filesScanned: 2,
        blockCount: 1,
        warnCount: 0,
        infoCount: 0,
        violations: [violation("block")],
        ...extra,
      });

    it("emits the warnings and violation annotations, then fails with an ::error naming the patterns", () => {
      const h = harness({
        cli: {
          status: 2,
          stdout: summaryWith({ warnings: overBound, overBound }),
          stderr: "slop-detector: error: see stdout",
        },
      });
      expect(runAction({ GITHUB_WORKSPACE: "/w/repo" }, h.deps)).toBe(2);
      const lines = h.out.join("").split("\n");
      const warning = lines.findIndex((l) =>
        l.startsWith("::warning title=slop-detector::placement.markers"),
      );
      const annotation = lines.findIndex((l) =>
        l.startsWith("::error file=docs/a.md"),
      );
      const tally = lines.findIndex((l) => l.includes("file(s) scanned"));
      const failure = lines.findIndex((l) =>
        l.startsWith("::error title=slop-detector::"),
      );
      expect(warning).toBeGreaterThanOrEqual(0);
      expect(annotation).toBeGreaterThan(warning);
      expect(tally).toBeGreaterThan(annotation);
      expect(failure).toBeGreaterThan(tally);
      expect(lines[failure]).toContain('placement.markers pattern "a+a+x"');
    });

    it("fails a run with no violations the same way", () => {
      const h = harness({
        cli: {
          status: 2,
          stdout: summaryWith({
            violations: [],
            blockCount: 0,
            warnings: overBound,
            overBound,
          }),
        },
      });
      expect(runAction({ GITHUB_WORKSPACE: "/w/repo" }, h.deps)).toBe(2);
      const text = h.out.join("");
      expect(text).toContain("::warning title=slop-detector::");
      expect(text).toMatch(
        /^::error title=slop-detector::slop-detector run failed: .*a\+a\+x/m,
      );
    });

    it.each([
      ["no stdout", ""],
      ["stdout that is not JSON", "boom"],
      ["a summary without overBound", summaryWith({})],
      ["a summary with an empty overBound", summaryWith({ overBound: [] })],
      ["a summary with a malformed overBound", summaryWith({ overBound: [1] })],
      ["a malformed violation", '{"violations":[{}],"overBound":["x"]}'],
    ])("keeps the plain failure path for exit 2 with %s", (_name, stdout) => {
      const h = harness({
        cli: { status: 2, stdout, stderr: "no such config" },
      });
      expect(runAction({ GITHUB_WORKSPACE: "/w/repo" }, h.deps)).toBe(2);
      const text = h.out.join("");
      expect(text).toMatch(
        /^::error title=slop-detector::slop-detector CLI failed \(exit 2\): no such config\n$/,
      );
    });
  });

  it("unparseable CLI stdout gives 2", () => {
    const h = harness({ cli: { stdout: "boom" } });
    expect(runAction({ GITHUB_WORKSPACE: "/w/repo" }, h.deps)).toBe(2);
    expect(h.out.join("")).toMatch(
      /^::error title=slop-detector::slop-detector output is not valid JSON$/m,
    );
  });

  it("invalid threshold gives 2 without running the CLI", () => {
    const h = harness({ cli: { stdout: cleanJson } });
    const env = { GITHUB_WORKSPACE: "/w/repo", INPUT_SEVERITY_THRESHOLD: "x" };
    expect(runAction(env, h.deps)).toBe(2);
    expect(h.calls).toEqual([]);
    expect(h.out.join("")).toContain("::error");
  });

  it("a malformed violation in the CLI summary gives 2 with an ::error", () => {
    const h = harness({ cli: { stdout: '{"violations":[{}]}' } });
    expect(runAction({ GITHUB_WORKSPACE: "/w/repo" }, h.deps)).toBe(2);
    expect(h.out.join("")).toMatch(
      /^::error title=slop-detector::slop-detector output has a malformed violation at index 0$/m,
    );
  });

  it("an unexpected error gives 2 with an ::error instead of throwing", () => {
    const h = harness({});
    h.deps.spawn = () => {
      throw new Error("spawn exploded");
    };
    expect(runAction({ GITHUB_WORKSPACE: "/w/repo" }, h.deps)).toBe(2);
    expect(h.out.join("")).toBe(
      "::error title=slop-detector::unexpected error: spawn exploded\n",
    );
  });

  it("de-duplicates repeated warnings", () => {
    const stdout = JSON.stringify({
      ...JSON.parse(cleanJson),
      warnings: ["w1", "w1", "w2"],
    });
    const h = harness({ cli: { stdout } });
    runAction({ GITHUB_WORKSPACE: "/w/repo" }, h.deps);
    expect(h.out.filter((l) => l.startsWith("::warning"))).toHaveLength(2);
  });

  it("prints the notScanned tally as one plain line and does not change the exit code", () => {
    const stdout = JSON.stringify({
      ...JSON.parse(cleanJson),
      notScanned: [
        { path: "dist/x.js", reason: "ignored-by-default" },
        { path: "empty", reason: "no-files" },
      ],
    });
    const h = harness({ cli: { stdout } });
    expect(runAction({ GITHUB_WORKSPACE: "/w/repo" }, h.deps)).toBe(0);
    const text = h.out.join("");
    expect(text).toContain(
      "slop-detector: 2 path(s) not scanned (ignored-by-default 1, no-files 1)",
    );
    // One plain log line, not one annotation per path.
    expect(h.out.filter((l) => l.startsWith("::warning"))).toHaveLength(0);
    expect(h.out.filter((l) => l.startsWith("::notice"))).toHaveLength(0);
  });

  it("keeps a block verdict at 1 even with notScanned entries", () => {
    const stdout = JSON.stringify({
      filesScanned: 1,
      blockCount: 1,
      warnCount: 0,
      infoCount: 0,
      violations: [violation("block")],
      notScanned: [{ path: "big.ts", reason: "too-large" }],
    });
    const h = harness({ cli: { status: 1, stdout } });
    expect(runAction({ GITHUB_WORKSPACE: "/w/repo" }, h.deps)).toBe(1);
    expect(h.out.join("")).toContain(
      "slop-detector: 1 path(s) not scanned (too-large 1)",
    );
  });
});

describe("runAction changed-files-only", () => {
  it("passes -z and quotePath=false to git and scans the listed files", () => {
    const h = harness({
      event: prEvent(SHA_A, SHA_B),
      git: { stdout: "café.md\0 lead.md\0" },
      cli: { stdout: cleanJson },
    });
    expect(runAction(prEnv, h.deps)).toBe(0);
    // The checkout is named with -C; git itself starts in the runtime's
    // directory, never in the scanned repository.
    expect(h.calls[0].cwd).toBe(path.dirname(process.execPath));
    expect(h.calls[0].args).toEqual([
      "-C",
      "/w/repo",
      "-c",
      "core.quotePath=false",
      "diff",
      "--name-only",
      "-z",
      "--end-of-options",
      `${SHA_A}...${SHA_B}`,
    ]);
    const cli = h.calls[1].args;
    expect(cli.slice(cli.indexOf("--") + 1)).toEqual(["café.md", " lead.md"]);
  });

  it.each<[string | undefined, boolean]>([
    [undefined, false],
    ["true", true],
    ["false", false],
    ["", false],
  ])(
    "takes %j as changed-files-only=%s on a pull request",
    (value, changed) => {
      const h = harness({
        event: prEvent(SHA_A, SHA_B),
        git: { stdout: "a.md\0" },
        cli: { stdout: cleanJson },
      });
      const env = { ...prEnv, INPUT_CHANGED_FILES_ONLY: value };
      expect(runAction(env, h.deps)).toBe(0);
      expect(h.calls.map((c) => c.cmd === "git")).toEqual(
        changed ? [true, false] : [false],
      );
      const cli = h.calls[h.calls.length - 1].args;
      expect(cli.slice(cli.indexOf("--") + 1)).toEqual([
        changed ? "a.md" : ".",
      ]);
    },
  );

  it.each([
    "yes",
    "on",
    "1",
    "0",
    "True",
    "TRUE",
    "False",
    " ",
    " true",
    "false\n",
  ])(
    "refuses changed-files-only %j with 2 before anything is scanned",
    (value) => {
      const h = harness({
        event: prEvent(SHA_A, SHA_B),
        git: { stdout: "a.md\0" },
        cli: { stdout: cleanJson },
      });
      const env = { ...prEnv, INPUT_CHANGED_FILES_ONLY: value };
      expect(runAction(env, h.deps)).toBe(2);
      expect(h.calls).toEqual([]);
      expect(h.out.join("")).toBe(
        `::error title=slop-detector::invalid changed-files-only "${value.replace("\n", "%0A")}": expected one of true, false\n`,
      );
    },
  );

  it("rejects a non-sha base with 2 and never calls git", () => {
    const h = harness({ event: prEvent("--output=x", SHA_B) });
    expect(runAction(prEnv, h.deps)).toBe(2);
    expect(h.calls).toEqual([]);
    expect(h.out.join("")).toContain("::error");
  });

  it("rejects a non-sha head with 2", () => {
    const h = harness({ event: prEvent(SHA_A, "--output=x") });
    expect(runAction(prEnv, h.deps)).toBe(2);
    expect(h.calls).toEqual([]);
  });

  it("an unreadable event file gives 2 with an ::error", () => {
    const h = harness({ event: new Error("ENOENT") });
    expect(runAction(prEnv, h.deps)).toBe(2);
    expect(h.out.join("")).toContain("cannot read event file");
  });

  it("an unparseable event file gives 2", () => {
    const h = harness({ event: "not json" });
    expect(runAction(prEnv, h.deps)).toBe(2);
  });

  it("a failing git diff gives 2", () => {
    const h = harness({
      event: prEvent(SHA_A, SHA_B),
      git: { status: 128, stderr: "bad object" },
    });
    expect(runAction(prEnv, h.deps)).toBe(2);
    expect(h.out.join("")).toContain("git diff failed");
  });

  it("resolves an absolute path input against the repo root", () => {
    const h = harness({
      event: prEvent(SHA_A, SHA_B),
      git: { stdout: "docs/a.md\0src/b.ts\0" },
      cli: { stdout: cleanJson },
    });
    runAction({ ...prEnv, INPUT_PATH: "/w/repo/docs" }, h.deps);
    const cli = h.calls[1].args;
    expect(cli.slice(cli.indexOf("--") + 1)).toEqual(["docs/a.md"]);
  });
});

// Repository-controlled text reaches the job log through escapeData and
// escapeProperty (the annotations) or through the one-line sanitizer (the two
// plain lines). Every row drives one kind of output line through `runAction`
// with a text that carries control characters built from their code points;
// after that, the whole output must hold no control character of that set at
// all, and (for a plain line) no `::error` the action did not write.
describe("runAction output with control characters", () => {
  const summaryJson = (extra: object) =>
    JSON.stringify({ ...JSON.parse(cleanJson), ...extra });

  const written = (h: Harness, env: Record<string, string>) => {
    runAction(env, h.deps);
    return h.out.join("");
  };

  // What escapeData and escapeProperty must never let through: tab and the
  // CR and LF that get GitHub's own `%0D` / `%0A` encoding are the only C0
  // controls an output line may still carry.
  const RAW_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029]/;

  it.each<[string, () => string, string, string?]>([
    [
      "a violation annotation's file name and message",
      () =>
        written(
          harness({
            cli: {
              status: 1,
              stdout: summaryJson({
                blockCount: 1,
                violations: [
                  violation("block", {
                    path: "dir/a\x1bb.md",
                    message: "m\x07\x7f\u0085\u2028e",
                  }),
                ],
              }),
            },
          }),
          { GITHUB_WORKSPACE: "/w/repo" },
        ),
      "::error file=dir/a\\x1bb.md,line=3,col=5,endLine=3,endColumn=9,title=agent-tics/some-rule::m\\x07\\x7f\\u0085\\u2028e",
    ],
    [
      "a warning",
      () =>
        written(
          harness({
            cli: { stdout: summaryJson({ warnings: ["w\x1bx\u0085"] }) },
          }),
          { GITHUB_WORKSPACE: "/w/repo" },
        ),
      "::warning title=slop-detector::w\\x1bx\\u0085\n",
    ],
    [
      "the skip annotation of a changed symbolic link",
      () => {
        const h = harness({
          event: prEvent(SHA_A, SHA_B),
          git: { stdout: "l\x07nk\0" },
          cli: { stdout: cleanJson },
        });
        h.deps.classify = () => "symlink";
        return written(h, prEnv);
      },
      "::warning file=l\\x07nk,title=slop-detector::l\\x07nk: symbolic link, not followed",
    ],
    [
      "the notice for changed files outside `path`",
      () => {
        const h = harness({
          event: prEvent(SHA_A, SHA_B),
          git: { stdout: "n\x7f.md\0" },
          cli: { stdout: cleanJson },
        });
        return written(h, { ...prEnv, INPUT_PATH: "docs" });
      },
      '::notice title=slop-detector::changed-files-only: 1 changed file(s) outside path "docs" and not scanned: n\\x7f.md',
    ],
    [
      "an error text",
      () =>
        written(harness({}), {
          GITHUB_WORKSPACE: "/w/repo",
          INPUT_SEVERITY_THRESHOLD: "blo\u0085ck",
        }),
      '::error title=slop-detector::invalid severity-threshold "blo\\u0085ck": expected one of block, warn, info',
    ],
    [
      "a refused changed-files-only value",
      () =>
        written(harness({}), {
          GITHUB_WORKSPACE: "/w/repo",
          INPUT_CHANGED_FILES_ONLY: "tr\x1bu\u0085e",
        }),
      '::error title=slop-detector::invalid changed-files-only "tr\\x1bu\\u0085e": expected one of true, false',
    ],
    [
      "the no-changed-files line",
      () => {
        const h = harness({
          event: prEvent(SHA_A, SHA_B),
          git: { stdout: "a.md\0" },
          cli: { stdout: cleanJson },
        });
        return written(h, {
          ...prEnv,
          INPUT_PATH: "docs\x07##[g]\n::error::boom",
        });
      },
      'slop-detector: no changed files to scan: 1 changed file(s) would be scanned but lie outside path "docs\\x07#\\x23[g]\\n:\\x3a:error::boom"',
      "::error",
    ],
    [
      "the not-scanned tally",
      () =>
        written(
          harness({
            cli: {
              stdout: summaryJson({
                notScanned: [
                  { path: "x.md", reason: "##[o]\x07\n::error::evil" },
                ],
              }),
            },
          }),
          { GITHUB_WORKSPACE: "/w/repo" },
        ),
      "slop-detector: 1 path(s) not scanned (#\\x23[o]\\x07\\n:\\x3a:error::evil 1)",
      "::error",
    ],
  ])(
    "shows the controls in %s as visible escapes",
    (_label, build, shown, forbidden) => {
      const out = build();
      expect(out).toContain(shown);
      expect(out).not.toMatch(RAW_CONTROL);
      if (forbidden !== undefined) {
        // The plain lines only: an annotation encodes a line break as `%0A`,
        // and the `::` that then reads as a command is pinned as it is.
        const plain = out.split("\n").filter((l) => !l.startsWith("::"));
        expect(plain.join("\n")).not.toContain(forbidden);
      }
    },
  );

  // Escaping must not touch anything else: the name an annotation carries is
  // the name on disk, accents, non-Latin letters and emoji included.
  it.each(["café.md", "文件.md", "🎉 party.md"])(
    "carries a file name such as %s exactly",
    (name) => {
      const skipped = (() => {
        const h = harness({
          event: prEvent(SHA_A, SHA_B),
          git: { stdout: `${name}\0` },
          cli: { stdout: cleanJson },
        });
        h.deps.classify = () => "symlink";
        return written(h, prEnv);
      })();
      expect(skipped).toContain(
        `::warning file=${name},title=slop-detector::${name}: symbolic link, not followed`,
      );
      const found = (() => {
        const h = harness({
          cli: {
            status: 1,
            stdout: summaryJson({
              blockCount: 1,
              violations: [violation("block", { path: name })],
            }),
          },
        });
        return written(h, { GITHUB_WORKSPACE: "/w/repo" });
      })();
      expect(found).toContain(`::error file=${name},line=3,`);
    },
  );
});

// The action step runs the built entrypoint (`node dist/action/run.js`, see
// action/action.yml), and only the built tree resolves the CLI it spawns
// (`dist/cli.js`), so these tests run that built file as a subprocess and
// check the process exit code, not just runAction's return value.
describe("action entrypoint subprocess", () => {
  const packageRoot = path.dirname(
    path.dirname(fileURLToPath(import.meta.url)),
  );
  const entry = path.join(packageRoot, "dist", "action", "run.js");
  let workspace: string;

  beforeAll(() => {
    ensureBuilt();
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "slop-action-"));
    fs.writeFileSync(
      path.join(workspace, "AGENTS.md"),
      "# Agents\n\nThe checkout lives at /Users/someone/git/repo for now.\n",
    );
  });

  afterAll(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  function runEntry(extra: Record<string, string>) {
    const env: NodeJS.ProcessEnv = {};
    for (const k of ["PATH", "HOME", "SYSTEMROOT"]) {
      if (process.env[k] !== undefined) env[k] = process.env[k];
    }
    return spawnSync(process.execPath, [entry], {
      cwd: workspace,
      encoding: "utf8",
      env: { ...env, GITHUB_WORKSPACE: workspace, ...extra },
    });
  }

  it("exits 2 with an ::error for an invalid severity-threshold", () => {
    const r = runEntry({ INPUT_SEVERITY_THRESHOLD: "bogus" });
    expect(r.status).toBe(2);
    expect(r.stdout).toMatch(
      /^::error title=slop-detector::invalid severity-threshold/m,
    );
  });

  // The same, through the process the action step really runs: neither of its
  // streams may carry the control character the input holds.
  it("shows a control character in an input as a visible escape", () => {
    const r = runEntry({ INPUT_SEVERITY_THRESHOLD: "blo\x1bck" });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain('invalid severity-threshold "blo\\x1bck"');
    for (const stream of [r.stdout, r.stderr]) {
      expect(stream).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/);
    }
  });

  it("exits 2 with an ::error naming the unknown pack and the known ones", () => {
    const r = runEntry({ INPUT_PACK: "placement-slop,ui-slp" });
    expect(r.status).toBe(2);
    expect(r.stdout).toMatch(/^::error title=slop-detector::/m);
    expect(r.stdout).toContain('unknown pack "ui-slp"');
    expect(r.stdout).toContain("known packs:");
    expect(r.stdout).toContain("ui-slop");
  });

  it("exits 1 with an ::error annotation for a block finding", () => {
    const r = runEntry({ INPUT_PACK: "placement-slop" });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^::error file=AGENTS\.md,line=3,/m);
  });
});

// End to end through the built entrypoint and the built CLI: the content a
// symlink points at must never reach an annotation, and the summary line
// counts only what was scanned.
describe("action entrypoint subprocess with symlinked targets", () => {
  const packageRoot = path.dirname(
    path.dirname(fileURLToPath(import.meta.url)),
  );
  const entry = path.join(packageRoot, "dist", "action", "run.js");
  const marker = "The checkout lives at /Users/someone/git/repo for now.\n";
  let base: string;
  let repo: string;
  let baseSha: string;
  let headSha: string;

  function git(args: string[]): string {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  }

  beforeAll(() => {
    ensureBuilt();
    base = fs.mkdtempSync(path.join(os.tmpdir(), "slop-action-link-"));
    repo = path.join(base, "repo");
    const outside = path.join(base, "outside");
    fs.mkdirSync(repo);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "AGENTS.md"), `# Secret\n\n${marker}`);
    git(["init", "-q"]);
    git(["config", "user.email", "t@example.invalid"]);
    git(["config", "user.name", "t"]);
    git(["config", "commit.gpgsign", "false"]);
    fs.writeFileSync(path.join(repo, "README.md"), "# Repo\n");
    git(["add", "."]);
    git(["commit", "-q", "-m", "base"]);
    baseSha = git(["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(repo, "notes.md"), "# Notes\n\nPlain text.\n");
    fs.symlinkSync(
      path.join(outside, "AGENTS.md"),
      path.join(repo, "AGENTS.md"),
    );
    fs.symlinkSync(outside, path.join(repo, "docs"));
    git(["add", "."]);
    git(["commit", "-q", "-m", "head"]);
    headSha = git(["rev-parse", "HEAD"]);
    fs.writeFileSync(
      path.join(base, "event.json"),
      JSON.stringify({
        pull_request: { base: { sha: baseSha }, head: { sha: headSha } },
      }),
    );
  });

  afterAll(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  function runEntry(extra: Record<string, string>) {
    const env: NodeJS.ProcessEnv = {};
    for (const k of ["PATH", "HOME", "SYSTEMROOT"]) {
      if (process.env[k] !== undefined) env[k] = process.env[k];
    }
    return spawnSync(process.execPath, [entry], {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...env,
        GITHUB_WORKSPACE: repo,
        INPUT_PACK: "placement-slop",
        ...extra,
      },
    });
  }

  it("changed-files-only scans the regular file, warns per symlink and never reads the target", () => {
    const r = runEntry({
      INPUT_CHANGED_FILES_ONLY: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: path.join(base, "event.json"),
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(
      "::warning file=AGENTS.md,title=slop-detector::AGENTS.md: symbolic link, not followed\n",
    );
    expect(r.stdout).toContain(
      "::warning file=docs,title=slop-detector::docs: symbolic link, not followed\n",
    );
    expect(r.stdout).not.toContain("::error");
    expect(r.stdout).not.toContain("/Users/someone");
    expect(r.stdout).toMatch(/^slop-detector: 1 file\(s\) scanned,/m);
  });

  it("a `path` input that resolves outside the workspace is skipped with a warning, never read", () => {
    const r = runEntry({ INPUT_PATH: "docs" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(
      "::warning title=slop-detector::skipped docs: resolves outside the working directory (symbolic link)\n",
    );
    expect(r.stdout).not.toContain("::error");
    expect(r.stdout).toMatch(/^slop-detector: 0 file\(s\) scanned,/m);
  });

  it("the same `path` input pointing at a real directory is scanned as before", () => {
    const r = runEntry({ INPUT_PATH: "." });
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain("skipped");
    expect(r.stdout).toMatch(/^slop-detector: 2 file\(s\) scanned,/m);
  });

  // GITHUB_WORKSPACE is spelled through os.tmpdir() here, which on macOS is
  // an alias (/var/folders/...) of the real /private/var/... path the CLI
  // sees as its working directory.
  it("an absolute `path` input spelled through the workspace as given is skipped, never read", () => {
    const modes: Record<string, string>[] = [
      {},
      { INPUT_CHANGED_FILES_ONLY: "true" },
    ];
    for (const mode of modes) {
      const r = runEntry({ INPUT_PATH: path.join(repo, "docs"), ...mode });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain(
        "::warning title=slop-detector::skipped docs: resolves outside the working directory (symbolic link)\n",
      );
      expect(r.stdout).not.toContain("::error");
      expect(r.stdout).not.toContain("/Users/someone");
    }
  });

  it("an absolute `path` input spelled through the workspace's real path is skipped, never read", () => {
    const r = runEntry({
      INPUT_PATH: path.join(fs.realpathSync.native(repo), "docs"),
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(
      "::warning title=slop-detector::skipped docs: resolves outside the working directory (symbolic link)\n",
    );
    expect(r.stdout).not.toContain("::error file=");
    expect(r.stdout).not.toContain("/Users/someone");
  });

  describe("a `config` input that is a symlink out of the workspace", () => {
    const fragment = "SECRET-FRAGMENT-QX7";

    beforeAll(() => {
      const outside = path.join(base, "outside");
      fs.writeFileSync(
        path.join(outside, "secret.yml"),
        `packs: [${fragment}\n`,
      );
      fs.writeFileSync(path.join(outside, "secret.json"), `{"${fragment}": `);
      fs.symlinkSync(
        path.join(outside, "secret.yml"),
        path.join(repo, "slop.config.yml"),
      );
      fs.symlinkSync(
        path.join(outside, "secret.json"),
        path.join(repo, "slop.config.json"),
      );
    });

    for (const name of ["slop.config.yml", "slop.config.json"]) {
      it(`${name}: refused with exit 2, the error names the path and quotes no content`, () => {
        for (const spelled of [
          name,
          path.join(repo, name),
          path.join(fs.realpathSync.native(repo), name),
        ]) {
          const r = runEntry({ INPUT_CONFIG: spelled });
          expect(r.status).toBe(2);
          expect(r.stdout).toMatch(
            new RegExp(
              `^::error title=slop-detector::.*refusing --config ${name.replace(/\./g, "\\.")}: resolves outside the working directory`,
              "m",
            ),
          );
          expect(r.stdout).not.toContain(fragment);
          expect(r.stderr).not.toContain(fragment);
        }
      });
    }
  });
});
