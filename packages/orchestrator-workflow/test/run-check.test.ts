import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { parseGoalMarkers } from "../src/run-state.js";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATES = join(PACKAGE_DIR, "assets/templates");
const CLI = join(PACKAGE_DIR, "src/cli.ts");
const TSX = pathToFileURL(
  createRequire(import.meta.url).resolve("tsx/esm"),
).href;

const SHA_A = "a".repeat(40);
const SHA_B = "0123456789abcdef0123456789abcdef01234567";

const UNKEYED = "<!-- solution-acceptance: run-base = TODO -->";
const KEYED_PLACEHOLDER =
  "<!-- solution-acceptance: run-base[<repo-basename>] = <sha> -->";
const MODE = "<!-- solution-acceptance: mode = delegated -->";
const OUTWARD = "<!-- outward: classes = none -->";
const SPEC = "<!-- spec: ref = none -->";

const keyed = (key: string, value: string) =>
  `<!-- solution-acceptance: run-base[${key}] = ${value} -->`;
const outward = (value: string) => `<!-- outward: classes = ${value} -->`;
const fenced = (line: string) => ["```", line, "```"].join("\n");

// The real path: the strict pointer reader takes only a run directory's real
// path, and the temporary directory can be reached through a symbolic link.
const root = realpathSync(mkdtempSync(join(tmpdir(), "ow-run-check-")));
let counter = 0;

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function replaceOnce(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`template lost: ${from}`);
  return text.replace(from, () => to);
}

/** A run directory copied from the packaged templates, its 00-goal.md edited. */
function makeRun(edit: (goal: string) => string = (goal) => goal): string {
  counter += 1;
  const dir = join(root, `run-${counter}`);
  mkdirSync(dir);
  for (const name of readdirSync(TEMPLATES)) {
    copyFileSync(join(TEMPLATES, name), join(dir, name));
  }
  const goal = join(dir, "00-goal.md");
  writeFileSync(goal, edit(readFileSync(goal, "utf8")));
  return dir;
}

function cli(args: string[], cwd: string = root) {
  return spawnSync(process.execPath, ["--import", TSX, CLI, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
  });
}

interface Issue {
  file: string;
  line: number | null;
  marker: string | null;
  code: string;
  message: string;
}
interface Report {
  valid: boolean;
  runDir: string;
  mode: string | null;
  findings: Issue[];
  warnings: Issue[];
}

function check(dir: string) {
  const result = cli(["run", "check", "--format", "json", dir]);
  return {
    status: result.status,
    stderr: result.stderr,
    report: JSON.parse(result.stdout) as Report,
  };
}

const codes = (issues: Issue[]) => issues.map((issue) => issue.code);

describe("CLI: orchestrator-workflow run check", { timeout: 60_000 }, () => {
  it("passes a run copied from the packaged templates and warns about the TODO run-base", () => {
    const dir = makeRun();
    const { status, report } = check(dir);
    expect(status).toBe(0);
    expect(report).toEqual({
      valid: true,
      runDir: dir,
      mode: "delegated",
      findings: [],
      warnings: [
        {
          file: "00-goal.md",
          line: 3,
          marker: "run-base",
          code: "run-base-todo",
          message: expect.stringContaining("TODO"),
        },
      ],
    });
  });

  it("prints the verdict as text and leaves the run directory untouched", () => {
    const dir = makeRun();
    const snapshot = () =>
      readdirSync(dir)
        .sort()
        .map((name) => [name, readFileSync(join(dir, name), "utf8")]);
    const before = snapshot();
    const result = cli(["run", "check", dir]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("mode: delegated");
    expect(result.stdout).toContain("warning: 00-goal.md:3:");
    expect(result.stdout).toContain("ok (1 warning)");
    expect(snapshot()).toEqual(before);
  });

  // Each row edits one marker of a template copy. `status` is the exit code,
  // `code` the finding the JSON report must carry (null: no finding at all).
  const markerRows: Array<{
    name: string;
    edit: (goal: string) => string;
    code: string | null;
    line?: number;
  }> = [
    {
      name: "40-hex unkeyed run-base",
      edit: (g) => replaceOnce(g, UNKEYED, UNKEYED.replace("TODO", SHA_B)),
      code: null,
    },
    {
      name: "unkeyed run-base with 7 hex",
      edit: (g) => replaceOnce(g, UNKEYED, UNKEYED.replace("TODO", "abc1234")),
      code: "run-base-malformed",
      line: 3,
    },
    {
      name: "unkeyed run-base with upper-case hex",
      edit: (g) =>
        replaceOnce(g, UNKEYED, UNKEYED.replace("TODO", SHA_B.toUpperCase())),
      code: "run-base-malformed",
    },
    {
      name: "two unkeyed run-base markers",
      edit: (g) => replaceOnce(g, UNKEYED, `${UNKEYED}\n${UNKEYED}`),
      code: "run-base-duplicate",
    },
    {
      name: "no unkeyed run-base marker",
      edit: (g) => replaceOnce(g, `${UNKEYED}\n`, ""),
      code: "run-base-missing",
    },
    {
      name: "valid keyed run-base replacing the placeholder",
      edit: (g) => replaceOnce(g, KEYED_PLACEHOLDER, keyed("agent-dx", SHA_B)),
      code: null,
    },
    {
      name: "valid keyed run-base beside the placeholder",
      edit: (g) =>
        replaceOnce(
          g,
          KEYED_PLACEHOLDER,
          `${KEYED_PLACEHOLDER}\n${keyed("agent-dx", SHA_B)}`,
        ),
      code: null,
    },
    {
      name: "keyed run-base with 7 hex",
      edit: (g) =>
        replaceOnce(g, KEYED_PLACEHOLDER, keyed("agent-dx", "abc1234")),
      code: "run-base-keyed-sha",
      line: 4,
    },
    {
      name: "keyed run-base TODO",
      edit: (g) => replaceOnce(g, KEYED_PLACEHOLDER, keyed("agent-dx", "TODO")),
      code: "run-base-keyed-sha",
    },
    {
      name: "two keyed markers for one repository",
      edit: (g) =>
        replaceOnce(
          g,
          KEYED_PLACEHOLDER,
          `${keyed("agent-dx", SHA_A)}\n${keyed("agent-dx", SHA_B)}`,
        ),
      code: "run-base-keyed-duplicate",
    },
    {
      name: "keyed markers for two repositories",
      edit: (g) =>
        replaceOnce(
          g,
          KEYED_PLACEHOLDER,
          `${keyed("agent-dx", SHA_A)}\n${keyed("agent-tasks", SHA_B)}`,
        ),
      code: null,
    },
    {
      name: "keyed run-base in the old colon form",
      edit: (g) =>
        replaceOnce(
          g,
          KEYED_PLACEHOLDER,
          `<!-- solution-acceptance: run-base[agent-dx]: ${SHA_A} -->`,
        ),
      code: "run-base-keyed-malformed",
    },
    {
      name: "two mode markers",
      edit: (g) =>
        replaceOnce(
          g,
          MODE,
          `${MODE}\n<!-- solution-acceptance: mode = batch -->`,
        ),
      code: "mode-duplicate",
    },
    {
      name: "unknown mode value",
      edit: (g) => replaceOnce(g, MODE, MODE.replace("delegated", "parallel")),
      code: "mode-unknown",
    },
    {
      name: "no mode marker",
      edit: (g) => replaceOnce(g, `${MODE}\n`, ""),
      code: "mode-missing",
    },
    {
      name: "outward both grantable classes",
      edit: (g) => replaceOnce(g, OUTWARD, outward("push-branch, open-pr")),
      code: null,
    },
    {
      name: "outward none next to a class",
      edit: (g) => replaceOnce(g, OUTWARD, outward("none, push-branch")),
      code: "outward-none-mixed",
    },
    {
      name: "outward unknown class",
      edit: (g) => replaceOnce(g, OUTWARD, outward("push-branch, merge")),
      code: "outward-unknown-token",
    },
    {
      name: "outward trailing comma",
      edit: (g) => replaceOnce(g, OUTWARD, outward("push-branch,")),
      code: "outward-empty-token",
    },
    {
      name: "outward empty value",
      edit: (g) => replaceOnce(g, OUTWARD, "<!-- outward: classes =  -->"),
      code: "outward-empty-token",
    },
    {
      name: "outward wrong key",
      edit: (g) => replaceOnce(g, OUTWARD, "<!-- outward: class = none -->"),
      code: "outward-malformed",
    },
    {
      name: "two outward markers",
      edit: (g) => replaceOnce(g, OUTWARD, `${OUTWARD}\n${OUTWARD}`),
      code: "outward-duplicate",
    },
    {
      name: "no outward marker",
      edit: (g) => replaceOnce(g, `${OUTWARD}\n`, ""),
      code: "outward-missing",
    },
    {
      name: "a second outward marker inside a code fence",
      edit: (g) =>
        replaceOnce(g, OUTWARD, `${OUTWARD}\n${fenced(outward("merge"))}`),
      code: null,
    },
    {
      name: "the only outward marker inside a code fence",
      edit: (g) => replaceOnce(g, OUTWARD, fenced(OUTWARD)),
      code: "outward-missing",
    },
    {
      name: "an outward-note line next to the outward marker",
      edit: (g) =>
        replaceOnce(g, OUTWARD, `${OUTWARD}\n<!-- outward-note: x -->`),
      code: "outward-duplicate",
    },
    {
      name: "a marker after an inner shorter fence line stays inside the outer fence",
      edit: (g) =>
        replaceOnce(
          g,
          OUTWARD,
          `${OUTWARD}\n\`\`\`\`\n\`\`\`\n${outward("merge")}\n\`\`\`\``,
        ),
      code: null,
    },
    {
      name: "a second outward marker inside a multi-line HTML comment",
      edit: (g) =>
        replaceOnce(g, OUTWARD, `${OUTWARD}\n<!--\n${outward("merge")}\n-->`),
      code: null,
    },
    {
      name: "bound spec",
      edit: (g) =>
        replaceOnce(
          g,
          SPEC,
          `<!-- spec: ref = specs/export@${SHA_B}, digest = sha256:${"f".repeat(64)} -->`,
        ),
      code: null,
    },
    {
      name: "spec ref without commit and digest",
      edit: (g) => replaceOnce(g, SPEC, "<!-- spec: ref = specs/export -->"),
      code: "spec-malformed",
    },
    {
      name: "spec commit of exactly 7 hex",
      edit: (g) =>
        replaceOnce(
          g,
          SPEC,
          `<!-- spec: ref = specs/export@0123456, digest = sha256:${"f".repeat(64)} -->`,
        ),
      code: null,
    },
    {
      name: "spec commit of 6 hex",
      edit: (g) =>
        replaceOnce(
          g,
          SPEC,
          `<!-- spec: ref = specs/export@012345, digest = sha256:${"f".repeat(64)} -->`,
        ),
      code: "spec-malformed",
    },
    {
      name: "spec digest too short",
      edit: (g) =>
        replaceOnce(
          g,
          SPEC,
          `<!-- spec: ref = specs/export@${SHA_B}, digest = sha256:abc -->`,
        ),
      code: "spec-malformed",
    },
    {
      name: "advisory spec with a 7 hex commit",
      edit: (g) =>
        replaceOnce(g, SPEC, "<!-- spec: advisory = specs/export@0123456 -->"),
      code: null,
    },
    {
      name: "advisory spec with a 40 hex commit",
      edit: (g) =>
        replaceOnce(g, SPEC, `<!-- spec: advisory = specs/export@${SHA_B} -->`),
      code: null,
    },
    {
      name: "advisory spec with a 6 hex commit",
      edit: (g) =>
        replaceOnce(g, SPEC, "<!-- spec: advisory = specs/export@012345 -->"),
      code: "spec-malformed",
    },
    {
      name: "advisory spec with a 41 hex commit",
      edit: (g) =>
        replaceOnce(
          g,
          SPEC,
          `<!-- spec: advisory = specs/export@${SHA_B}a -->`,
        ),
      code: "spec-malformed",
    },
    {
      name: "advisory spec dir containing a space",
      edit: (g) =>
        replaceOnce(
          g,
          SPEC,
          `<!-- spec: advisory = specs/my export@${SHA_B} -->`,
        ),
      code: "spec-malformed",
    },
    {
      name: "advisory spec dir containing a comma",
      edit: (g) =>
        replaceOnce(g, SPEC, `<!-- spec: advisory = specs/a,b@${SHA_B} -->`),
      code: "spec-malformed",
    },
    {
      name: "advisory spec with upper-case hex",
      edit: (g) =>
        replaceOnce(g, SPEC, "<!-- spec: advisory = specs/export@ABCDEF0 -->"),
      code: "spec-malformed",
    },
    {
      name: "advisory spec with a digest suffix",
      edit: (g) =>
        replaceOnce(
          g,
          SPEC,
          `<!-- spec: advisory = specs/export@${SHA_B}, digest = sha256:${"f".repeat(64)} -->`,
        ),
      code: "spec-malformed",
    },
    {
      name: "advisory spec set to none",
      edit: (g) => replaceOnce(g, SPEC, "<!-- spec: advisory = none -->"),
      code: "spec-malformed",
    },
    {
      name: "advisory spec next to a bound spec",
      edit: (g) =>
        replaceOnce(
          g,
          SPEC,
          `<!-- spec: advisory = specs/export@${SHA_B} -->\n<!-- spec: ref = specs/export@${SHA_B}, digest = sha256:${"f".repeat(64)} -->`,
        ),
      code: "spec-duplicate",
    },
    {
      name: "two spec markers",
      edit: (g) => replaceOnce(g, SPEC, `${SPEC}\n${SPEC}`),
      code: "spec-duplicate",
    },
    {
      name: "no spec marker",
      edit: (g) => replaceOnce(g, `${SPEC}\n`, ""),
      code: null,
    },
  ];

  it("parseGoalMarkers returns the advisory dir and commit, and stays unbound", () => {
    const goal = (spec: string) =>
      readFileSync(join(TEMPLATES, "00-goal.md"), "utf8").replace(SPEC, spec);
    expect(
      parseGoalMarkers(goal("<!-- spec: advisory = specs/export@0123456 -->"))
        .spec,
    ).toEqual({
      bound: false,
      advisory: { dir: "specs/export", commit: "0123456" },
    });
    expect(parseGoalMarkers(goal(SPEC)).spec).toEqual({ bound: false });
  });

  it.each(markerRows)("markers: $name", ({ edit, code, line }) => {
    const { status, report } = check(makeRun(edit));
    if (code === null) {
      expect(status).toBe(0);
      expect(report.findings).toEqual([]);
      return;
    }
    expect(status).toBe(1);
    expect(report.valid).toBe(false);
    expect(codes(report.findings)).toContain(code);
    if (line !== undefined) {
      expect(
        report.findings.find((finding) => finding.code === code)?.line,
      ).toBe(line);
    }
  });

  // A single mode needs only 00, 03, 04, 05 and 06; every other mode, and a
  // run whose mode marker is unusable, needs all seven.
  const fileRows: Array<{
    name: string;
    mode: string;
    missing: string[];
    expected: string[];
  }> = [
    {
      name: "delegated, none missing",
      mode: "delegated",
      missing: [],
      expected: [],
    },
    {
      name: "delegated without the plan",
      mode: "delegated",
      missing: ["01-plan.md"],
      expected: ["01-plan.md"],
    },
    {
      name: "batch without the task list",
      mode: "batch",
      missing: ["02-tasks.md"],
      expected: ["02-tasks.md"],
    },
    {
      name: "single without plan and task list",
      mode: "single",
      missing: ["01-plan.md", "02-tasks.md"],
      expected: [],
    },
    {
      name: "single without the decisions",
      mode: "single",
      missing: ["03-decisions.md"],
      expected: ["03-decisions.md"],
    },
    {
      name: "single without the handoff and the review findings",
      mode: "single",
      missing: ["06-handoff.md", "05-review-findings.md"],
      expected: ["05-review-findings.md", "06-handoff.md"],
    },
    {
      name: "unusable mode needs all seven",
      mode: "parallel",
      missing: ["01-plan.md"],
      expected: ["01-plan.md"],
    },
  ];

  it.each(fileRows)("files: $name", ({ mode, missing, expected }) => {
    const dir = makeRun((g) =>
      replaceOnce(g, MODE, MODE.replace("delegated", mode)),
    );
    for (const name of missing) rmSync(join(dir, name));
    const { status, report } = check(dir);
    const missingFiles = report.findings
      .filter((finding) => finding.code === "file-missing")
      .map((finding) => finding.file)
      .sort();
    expect(missingFiles).toEqual(expected);
    expect(status).toBe(expected.length === 0 && mode !== "parallel" ? 0 : 1);
  });

  it("reports a missing 00-goal.md as a finding, not an input problem", () => {
    const dir = makeRun();
    rmSync(join(dir, "00-goal.md"));
    const { status, report } = check(dir);
    expect(status).toBe(1);
    expect(report.mode).toBeNull();
    expect(report.findings).toEqual([
      expect.objectContaining({ file: "00-goal.md", code: "file-missing" }),
    ]);
  });

  it("escapes control characters from the run in the text output", () => {
    const dir = makeRun((g) =>
      replaceOnce(g, OUTWARD, outward("a\u001b[31mb")),
    );
    const result = cli(["run", "check", dir]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("\\u001b[31mb");
    expect(result.stdout).not.toContain("\u001b");
  });

  describe("the .ai/run pointer", () => {
    function pointerHome(content: string | null): string {
      counter += 1;
      const home = join(root, `home-${counter}`);
      mkdirSync(join(home, ".ai"), { recursive: true });
      if (content !== null) writeFileSync(join(home, ".ai", "run"), content);
      return home;
    }

    it("is followed when no run directory is given", () => {
      const dir = makeRun((g) =>
        replaceOnce(g, MODE, MODE.replace("delegated", "parallel")),
      );
      const home = pointerHome(`\n  ${dir}\nignored second line\n`);
      const result = cli(["run", "check", "--format", "json"], home);
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout).runDir).toBe(dir);
    });

    it("loses to an explicit run directory", () => {
      const bad = makeRun((g) =>
        replaceOnce(g, MODE, MODE.replace("delegated", "parallel")),
      );
      const good = makeRun();
      const home = pointerHome(`${bad}\n`);
      const result = cli(["run", "check", "--format", "json", good], home);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).runDir).toBe(good);
    });

    it.each([
      { name: "missing", content: null, message: "no .ai/run pointer" },
      { name: "empty", content: "\n\n", message: "is empty" },
      {
        name: "relative",
        content: "runs/x\n",
        message: "does not hold an absolute path",
      },
      {
        name: "dangling",
        content: () => `${join(root, "no-such-run")}\n`,
        message: "does not name an existing directory",
      },
      {
        name: "not normalized",
        content: () => `${makeRun()}/../${basename(makeRun())}\n`,
        message: "does not hold a normalized path",
      },
      {
        name: "through a symbolic link",
        content: () => {
          const link = join(root, `link-${(counter += 1)}`);
          symlinkSync(makeRun(), link);
          return `${link}\n`;
        },
        message: "does not hold the real path",
      },
      {
        name: "with a byte order mark before the path",
        content: () => `\ufeff${makeRun()}\n`,
        message: "does not hold an absolute path",
      },
      {
        name: "naming a directory without 00-goal.md",
        content: () => {
          const dir = makeRun();
          rmSync(join(dir, "00-goal.md"));
          return `${dir}\n`;
        },
        message: "without a regular 00-goal.md",
      },
    ])("is an input problem (exit 2) when $name", ({ content, message }) => {
      const result = cli(
        ["run", "check"],
        pointerHome(typeof content === "function" ? content() : content),
      );
      expect(result.status).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(message);
    });

    it("reports an input problem as one JSON object on stdout", () => {
      const result = cli(
        ["run", "check", "--format", "json"],
        pointerHome(null),
      );
      expect(result.status).toBe(2);
      expect(JSON.parse(result.stdout)).toEqual({
        valid: false,
        error: expect.stringContaining("no .ai/run pointer"),
      });
    });
  });

  describe("usage errors exit 2", () => {
    const dir = () => makeRun();
    it.each([
      { name: "unknown option", args: (d: string) => ["--bogus", d] },
      { name: "unknown format", args: (d: string) => ["--format", "xml", d] },
      { name: "excess argument", args: (d: string) => [d, d] },
      {
        name: "run directory that does not exist",
        args: () => [join(root, "nope")],
      },
      {
        name: "run directory that is a file",
        args: (d: string) => [join(d, "00-goal.md")],
      },
    ])("$name", ({ args }) => {
      const result = cli(["run", "check", ...args(dir())]);
      expect(result.status).toBe(2);
      expect(result.stdout).toBe("");
    });

    it("an unknown run subcommand", () => {
      expect(cli(["run", "bogus"]).status).toBe(2);
    });
  });
});
