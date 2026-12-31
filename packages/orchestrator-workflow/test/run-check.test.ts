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
  truncateSync,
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
const NONE = "<!-- solution-acceptance: run-base = none -->";
const KEYED_PLACEHOLDER =
  "<!-- solution-acceptance: run-base[<repo-basename>] = <sha> -->";
const MODE = "<!-- solution-acceptance: mode = delegated -->";
const OUTWARD = "<!-- outward: classes = none -->";
const SPEC = "<!-- spec: ref = none -->";

const unkeyed = (value: string) =>
  `<!-- solution-acceptance: run-base = ${value} -->`;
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

function cli(args: string[], cwd: string = root, env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, ["--import", TSX, CLI, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, ...env },
  });
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { cwd, encoding: "utf8", timeout: 30_000 },
  );
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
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
  notes?: Array<{ code: string; message: string }>;
}

function check(
  dir: string,
  extra: string[] = [],
  cwd: string = root,
  env: NodeJS.ProcessEnv = {},
) {
  const result = cli(
    ["run", "check", "--format", "json", ...extra, dir],
    cwd,
    env,
  );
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
    /** When given, the warning codes the report must carry. */
    warnings?: string[];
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
      name: "unkeyed run-base none beside the placeholder",
      edit: (g) => replaceOnce(g, UNKEYED, NONE),
      code: null,
      warnings: [],
    },
    {
      name: "unkeyed run-base none and no keyed line",
      edit: (g) =>
        replaceOnce(
          replaceOnce(g, UNKEYED, NONE),
          `${KEYED_PLACEHOLDER}\n`,
          "",
        ),
      code: null,
      warnings: [],
    },
    {
      name: "run-base none beside a keyed line",
      edit: (g) =>
        replaceOnce(
          replaceOnce(g, UNKEYED, NONE),
          KEYED_PLACEHOLDER,
          keyed("agent-dx", SHA_B),
        ),
      code: "run-base-none-value",
      line: 4,
    },
    {
      name: "run-base none beside a keyed TODO line",
      edit: (g) =>
        replaceOnce(
          replaceOnce(g, UNKEYED, NONE),
          KEYED_PLACEHOLDER,
          keyed("agent-dx", "TODO"),
        ),
      code: "run-base-none-value",
    },
    {
      name: "run-base none beside a keyed line in the old colon form",
      edit: (g) =>
        replaceOnce(
          replaceOnce(g, UNKEYED, NONE),
          KEYED_PLACEHOLDER,
          `<!-- solution-acceptance: run-base[agent-dx]: ${SHA_A} -->`,
        ),
      code: "run-base-none-value",
    },
    {
      name: "run-base none beside a keyed line in a code fence",
      edit: (g) =>
        replaceOnce(
          replaceOnce(g, UNKEYED, NONE),
          SPEC,
          `${SPEC}\n${fenced(keyed("agent-dx", SHA_B))}`,
        ),
      code: "run-base-none-value",
    },
    {
      name: "run-base none beside a keyed line in a multi-line HTML comment",
      edit: (g) =>
        replaceOnce(
          replaceOnce(g, UNKEYED, NONE),
          SPEC,
          `${SPEC}\n<!--\n${keyed("agent-dx", SHA_B)}\n-->`,
        ),
      code: "run-base-none-value",
    },
    {
      name: "run-base none repeated, beside a keyed line",
      edit: (g) =>
        replaceOnce(
          replaceOnce(g, UNKEYED, `${NONE}\n${NONE}`),
          KEYED_PLACEHOLDER,
          keyed("agent-dx", SHA_B),
        ),
      code: "run-base-none-value",
    },
    {
      name: "run-base none beside an indented keyed line in a code fence",
      edit: (g) =>
        replaceOnce(
          replaceOnce(g, UNKEYED, NONE),
          SPEC,
          `${SPEC}\n${fenced(`\t${keyed("agent-dx", SHA_B)}`)}`,
        ),
      code: "run-base-none-value",
    },
    // The completeness reader takes the first unkeyed value anywhere in the
    // file, so one beside `none` is a finding wherever it stands.
    {
      name: "run-base none below an unkeyed sha in a code fence, above a keyed line",
      edit: (g) =>
        replaceOnce(
          replaceOnce(g, UNKEYED, `${fenced(unkeyed(SHA_A))}\n${NONE}`),
          KEYED_PLACEHOLDER,
          keyed("agent-dx", SHA_B),
        ),
      code: "run-base-none-value",
      line: 4,
    },
    {
      name: "run-base none below an unkeyed TODO in inline code in prose",
      edit: (g) =>
        replaceOnce(g, UNKEYED, `Write \`${unkeyed("TODO")}\` first.\n${NONE}`),
      code: "run-base-none-value",
      line: 3,
    },
    {
      name: "run-base none beside an unkeyed sha without spaces in a multi-line HTML comment",
      edit: (g) =>
        replaceOnce(
          replaceOnce(g, UNKEYED, NONE),
          SPEC,
          `${SPEC}\n<!--\nsolution-acceptance:run-base=${SHA_A}\n-->`,
        ),
      code: "run-base-none-value",
    },
    {
      name: "run-base none beside an unkeyed value split over three lines",
      edit: (g) =>
        replaceOnce(
          replaceOnce(g, UNKEYED, NONE),
          SPEC,
          `${SPEC}\nsolution-acceptance:\nrun-base =\n${SHA_A}`,
        ),
      code: "run-base-none-value",
    },
    {
      name: "run-base TODO beside a keyed line in a code fence",
      edit: (g) =>
        replaceOnce(g, SPEC, `${SPEC}\n${fenced(keyed("agent-dx", SHA_B))}`),
      code: null,
      warnings: ["run-base-todo"],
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

  it.each(markerRows)("markers: $name", ({ edit, code, line, warnings }) => {
    const { status, report } = check(makeRun(edit));
    if (warnings !== undefined) {
      expect(codes(report.warnings)).toEqual(warnings);
    }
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

  describe("advisory spec marker against --spec-repo", () => {
    const SPEC_DIR = "specs/export";
    interface Fixture {
      repo: string;
      pin: string;
    }
    /** A repository with one commit holding specs/export and other; `pin` is that commit. */
    function specRepo(): Fixture {
      counter += 1;
      const repo = join(root, `spec-repo-${counter}`);
      mkdirSync(join(repo, SPEC_DIR), { recursive: true });
      mkdirSync(join(repo, "other"));
      writeFileSync(join(repo, SPEC_DIR, "spec.md"), "v1\n");
      writeFileSync(join(repo, "other", "o.md"), "v1\n");
      git(root, "init", "-q", "-b", "main", repo);
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "first");
      return { repo, pin: git(repo, "rev-parse", "HEAD") };
    }
    const commitFile = (repo: string, file: string, message: string) => {
      writeFileSync(join(repo, file), `${message}\n`);
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", message);
    };
    const advisoryRun = (dir: string, commit: string) =>
      makeRun((g) =>
        replaceOnce(g, SPEC, `<!-- spec: advisory = ${dir}@${commit} -->`),
      );

    const rows: Array<{
      name: string;
      dir?: string;
      commit?: (f: Fixture) => string;
      after?: (f: Fixture) => void;
      code: string | null;
      mentions?: (f: Fixture) => string | string[];
    }> = [
      { name: "a spec dir unchanged since the pinned commit", code: null },
      {
        name: "one commit touching the spec dir after the pinned commit",
        after: (f) => commitFile(f.repo, `${SPEC_DIR}/spec.md`, "spec change"),
        code: "spec-advisory-stale",
        mentions: (f) => git(f.repo, "log", "-1", "--format=%h"),
      },
      {
        name: "a commit touching only another dir after the pinned commit",
        after: (f) => commitFile(f.repo, "other/o.md", "other change"),
        code: null,
      },
      {
        name: "a spec dir that never existed at the pinned commit",
        dir: "specs/nothere",
        code: "spec-advisory-dir-missing",
        mentions: (f) => [`specs/nothere`, f.pin, realpathSync(f.repo)],
      },
      {
        name: "a spec dir that is a file at the pinned commit",
        dir: "other/o.md",
        code: "spec-advisory-dir-missing",
      },
      {
        name: "a spec dir added after the pinned commit",
        dir: "specs/later",
        after: (f) => {
          mkdirSync(join(f.repo, "specs/later"));
          commitFile(f.repo, "specs/later/s.md", "later");
        },
        code: "spec-advisory-dir-missing",
      },
      {
        name: "a spec dir deleted after the pinned commit",
        after: (f) => {
          git(f.repo, "rm", "-q", "-r", SPEC_DIR);
          git(f.repo, "commit", "-q", "-m", "drop");
        },
        code: "spec-advisory-stale",
      },
      {
        name: "a spec dir written with a trailing slash",
        dir: "specs/export/",
        code: null,
      },
      {
        name: "a pinned commit the repository does not know",
        commit: () => "deadbeef",
        code: "spec-advisory-commit-unknown",
      },
      {
        name: "a pinned commit on a side branch outside HEAD",
        commit: (f) => {
          git(f.repo, "checkout", "-q", "-b", "side");
          commitFile(f.repo, `${SPEC_DIR}/spec.md`, "side change");
          const side = git(f.repo, "rev-parse", "HEAD");
          git(f.repo, "checkout", "-q", "main");
          return side;
        },
        code: "spec-advisory-not-ancestor",
      },
      {
        name: "a spec dir with a .. segment",
        dir: "../x",
        commit: () => "deadbeef",
        code: "spec-advisory-dir-unsafe",
      },
      {
        name: "a spec dir with a backslash .. segment",
        dir: "..\\x",
        commit: () => "deadbeef",
        code: "spec-advisory-dir-unsafe",
      },
      {
        name: "a spec dir with an inner backslash .. segment",
        dir: "a\\..\\b",
        commit: () => "deadbeef",
        code: "spec-advisory-dir-unsafe",
      },
      {
        name: "an absolute spec dir",
        dir: "/abs",
        commit: () => "deadbeef",
        code: "spec-advisory-dir-unsafe",
      },
      {
        name: "a spec dir with pathspec magic naming an existing dir",
        dir: ":(top)other",
        code: "spec-advisory-dir-missing",
      },
      {
        name: "a spec dir that is a symlink to a directory",
        dir: "link",
        commit: (f) => {
          symlinkSync(SPEC_DIR, join(f.repo, "link"));
          commitFile(f.repo, "other/o.md", "link");
          return git(f.repo, "rev-parse", "HEAD");
        },
        code: "spec-advisory-dir-missing",
      },
      // These directories exist under their literal name. Read as a glob, as
      // pathspec magic or as an option, the name also covers other/, which
      // changed later, so the run would be reported stale.
      ...["oth*", ":(top)other", "--all"].map((dir) => ({
        name: `an existing spec dir literally named ${dir}`,
        dir,
        commit: (f: Fixture) => {
          mkdirSync(join(f.repo, dir));
          commitFile(f.repo, `${dir}/s.md`, "odd name");
          const pin = git(f.repo, "rev-parse", "HEAD");
          commitFile(f.repo, "other/o.md", "later");
          return pin;
        },
        code: null,
      })),
    ];

    it.each(rows)(
      "$name: exit 0 and the expected warning",
      ({ dir, commit, after, code, mentions }) => {
        const fixture = specRepo();
        const pinned = commit === undefined ? fixture.pin : commit(fixture);
        after?.(fixture);
        const { status, report } = check(advisoryRun(dir ?? SPEC_DIR, pinned), [
          "--spec-repo",
          fixture.repo,
        ]);
        expect(status).toBe(0);
        const advisory = report.warnings.filter((w) =>
          w.code.startsWith("spec-advisory"),
        );
        expect(codes(advisory)).toEqual(code === null ? [] : [code]);
        if (mentions !== undefined) {
          for (const part of [mentions(fixture)].flat()) {
            expect(advisory[0].message).toContain(part);
          }
        }
        expect(report.notes).toBeUndefined();
      },
    );

    it("does not read git without --spec-repo, even in a repository whose spec dir moved on", () => {
      const fixture = specRepo();
      commitFile(fixture.repo, `${SPEC_DIR}/spec.md`, "spec change");
      const dir = advisoryRun(SPEC_DIR, fixture.pin);
      const { status, report } = check(dir, [], fixture.repo);
      expect(status).toBe(0);
      expect(codes(report.warnings)).toEqual(["run-base-todo"]);
      expect(report.notes).toEqual([
        {
          code: "spec-advisory-unchecked",
          message: expect.stringContaining("not checked"),
        },
      ]);
      const text = cli(["run", "check", dir], fixture.repo);
      expect(text.stdout).toContain("note: the advisory spec marker was not");
      expect(text.stdout).toContain("ok (1 warning)");
    });

    it("notes that --spec-repo was unused for a run without an advisory marker", () => {
      const fixture = specRepo();
      const { status, report } = check(makeRun(), [
        "--spec-repo",
        fixture.repo,
      ]);
      expect(status).toBe(0);
      expect(codes(report.warnings)).toEqual(["run-base-todo"]);
      expect(report.notes).toEqual([
        {
          code: "spec-repo-unused",
          message: expect.stringContaining("no advisory spec marker"),
        },
      ]);
    });

    it("warns that the check did not run when git ls-tree fails on the pinned tree, not that the dir is missing", () => {
      const fixture = specRepo();
      commitFile(fixture.repo, "other/o.md", "other change");
      const tree = git(fixture.repo, "rev-parse", `${fixture.pin}^{tree}`);
      rmSync(
        join(fixture.repo, ".git", "objects", tree.slice(0, 2), tree.slice(2)),
      );
      const { status, report } = check(advisoryRun(SPEC_DIR, fixture.pin), [
        "--spec-repo",
        fixture.repo,
      ]);
      expect(status).toBe(0);
      const advisory = report.warnings.filter((w) =>
        w.code.startsWith("spec-advisory"),
      );
      expect(codes(advisory)).toEqual(["spec-advisory-unchecked"]);
    });

    it("warns that the check did not run when git log fails on a damaged object", () => {
      const fixture = specRepo();
      commitFile(fixture.repo, `${SPEC_DIR}/spec.md`, "spec change");
      const tree = git(fixture.repo, "rev-parse", "HEAD^{tree}");
      rmSync(
        join(fixture.repo, ".git", "objects", tree.slice(0, 2), tree.slice(2)),
      );
      const { status, report } = check(advisoryRun(SPEC_DIR, fixture.pin), [
        "--spec-repo",
        fixture.repo,
      ]);
      expect(status).toBe(0);
      const advisory = report.warnings.filter((w) =>
        w.code.startsWith("spec-advisory"),
      );
      expect(codes(advisory)).toEqual(["spec-advisory-unchecked"]);
      expect(advisory[0].message).toContain("git log failed");
      expect(report.notes).toBeUndefined();
    });

    it("does not claim a missing advisory marker when the spec marker is malformed", () => {
      const fixture = specRepo();
      const { status, report } = check(
        makeRun((g) => replaceOnce(g, SPEC, "<!-- spec: ref = bogus -->")),
        ["--spec-repo", fixture.repo],
      );
      expect(status).toBe(1);
      expect(report.notes).toBeUndefined();
    });

    it("reads the repository --spec-repo names, whatever GIT_DIR and GIT_WORK_TREE say", () => {
      const fixture = specRepo();
      commitFile(fixture.repo, `${SPEC_DIR}/spec.md`, "spec change");
      const other = specRepo();
      const { status, report } = check(
        advisoryRun(SPEC_DIR, fixture.pin),
        ["--spec-repo", fixture.repo],
        root,
        { GIT_DIR: join(other.repo, ".git"), GIT_WORK_TREE: other.repo },
      );
      expect(status).toBe(0);
      expect(codes(report.warnings)).toContain("spec-advisory-stale");
    });
  });

  describe("--close: is the run closed completely", () => {
    const REC =
      "<!-- solution-acceptance: acceptance-recommendation = TODO -->";
    const FINAL = "<!-- solution-acceptance: final-status = TODO -->";
    const PLACEHOLDER = readFileSync(
      join(TEMPLATES, "05-review-findings.md"),
      "utf8",
    )
      .split("\n")
      .find((line) => line.startsWith("| low/medium/high/critical"))!;
    const HEADER =
      "| Severity | Category | Description | Suggested Fix | Decision |";
    const row = (severity: string, description: string, decision: string) =>
      `| ${severity} | correctness | ${description} | fix it | ${decision} |`;

    /** A run whose two closing files are edited; the defaults close it cleanly. */
    function closing(
      edit: {
        goal?: (text: string) => string;
        review?: (text: string) => string;
        handoff?: (text: string) => string;
      } = {},
    ): string {
      const dir = makeRun(edit.goal);
      const reviewPath = join(dir, "05-review-findings.md");
      const handoffPath = join(dir, "06-handoff.md");
      let review = readFileSync(reviewPath, "utf8");
      review = replaceOnce(review, REC, REC.replace("TODO", "accept"));
      review = replaceOnce(review, `${PLACEHOLDER}\n`, "");
      let handoff = readFileSync(handoffPath, "utf8");
      handoff = replaceOnce(handoff, FINAL, FINAL.replace("TODO", "accepted"));
      writeFileSync(reviewPath, edit.review?.(review) ?? review);
      writeFileSync(handoffPath, edit.handoff?.(handoff) ?? handoff);
      return dir;
    }
    const closeCodes = (dir: string) =>
      codes(check(dir, ["--close"]).report.findings);

    it("passes a run whose markers accept and whose findings are all transferred", () => {
      const { status, report } = check(closing(), ["--close"]);
      expect(status).toBe(0);
      expect(report.findings).toEqual([]);
    });

    // The valid text stays at the start of the file: a read that stopped at
    // the limit and went on would find nothing wrong.
    it.each([
      ["05-review-findings.md", "acceptance-recommendation-not-read"],
      ["06-handoff.md", "final-status-not-read"],
    ])(
      "%s over the read limit is a finding, also without --close",
      (name, code) => {
        const dir = closing();
        truncateSync(join(dir, name), 8 * 1024 * 1024);
        const atLimit = check(dir);
        expect(atLimit.status).toBe(0);
        expect(atLimit.report.findings).toEqual([]);
        truncateSync(join(dir, name), 8 * 1024 * 1024 + 1);
        const plain = check(dir);
        expect(plain.status).toBe(1);
        expect(plain.report.findings).toEqual([
          expect.objectContaining({
            file: name,
            code: "file-too-large",
            message: `${name} is over the read limit of 8388608 bytes (8 MiB)`,
          }),
        ]);
        const close = check(dir, ["--close"]);
        expect(close.status).toBe(1);
        expect(codes(close.report.findings)).toEqual(["file-too-large", code]);
      },
    );

    it("reports every open item of the untouched templates, and nothing without --close", () => {
      const dir = makeRun();
      expect(check(dir).status).toBe(0);
      const { status, report } = check(dir, ["--close"]);
      expect(status).toBe(1);
      expect(report.findings).toEqual([
        expect.objectContaining({
          file: "06-handoff.md",
          marker: "final-status",
          code: "final-status-todo",
        }),
        expect.objectContaining({
          file: "05-review-findings.md",
          marker: "acceptance-recommendation",
          code: "acceptance-recommendation-todo",
        }),
        expect.objectContaining({
          file: "05-review-findings.md",
          code: "findings-placeholder-row",
        }),
      ]);
    });

    // Each row edits the handoff or the review of a cleanly closed run.
    const rows: Array<{
      name: string;
      edit: Parameters<typeof closing>[0];
      codes: string[];
    }> = [
      {
        name: "a run that binds no repository",
        edit: { goal: (t: string) => replaceOnce(t, UNKEYED, NONE) },
        codes: [],
      },
      ...[
        ["accepted_with_notes", []],
        ["Accepted", []],
        ["needs_followup", ["final-status-not-accepted"]],
        ["blocked", ["final-status-not-accepted"]],
        ["1accepted", ["final-status-malformed"]],
      ].map(([value, expected]) => ({
        name: `final-status ${value}`,
        edit: {
          handoff: (t: string) => t.replace("= accepted -->", `= ${value} -->`),
        },
        codes: expected as string[],
      })),
      {
        name: "final-status marker removed, prose filled in",
        edit: {
          handoff: (t) =>
            t
              .replace(
                "<!-- solution-acceptance: final-status = accepted -->",
                "",
              )
              .replace(
                "accepted | accepted_with_notes | needs_followup | blocked",
                "accepted",
              ),
        },
        codes: ["final-status-unset"],
      },
      ...[
        ["accept_with_notes", []],
        ["fix_required", ["acceptance-recommendation-not-accepted"]],
        ["reject", ["acceptance-recommendation-not-accepted"]],
        ["TODO", ["acceptance-recommendation-todo"]],
        ["1accept", ["acceptance-recommendation-malformed"]],
      ].map(([value, expected]) => ({
        name: `acceptance-recommendation ${value}`,
        edit: {
          review: (t: string) => t.replace("= accept -->", `= ${value} -->`),
        },
        codes: expected as string[],
      })),
      ...[
        ["high", "fix", ["finding-unresolved"]],
        ["critical", "", ["finding-unresolved"]],
        ["High", "reject", ["finding-unresolved"]],
        ["high", "defer", []],
        ["critical", "accepted", []],
        ["medium", "fix", []],
        ["low", "open", []],
      ].map(([severity, decision, expected]) => ({
        name: `${severity} finding with Decision "${decision}"`,
        edit: {
          review: (t: string) =>
            t.replace(
              "## Missing Tests",
              `${HEADER}\n|---|---|---|---|---|\n${row(severity as string, "a finding", decision as string)}\n\n## Missing Tests`,
            ),
        },
        codes: expected as string[],
      })),
      {
        name: "an open critical finding in a second table below the first",
        edit: {
          review: (t) =>
            `${t}\n## Round 2\n\n${HEADER}\n|---|---|---|---|---|\n${row("critical", "late", "open")}\n`,
        },
        codes: ["finding-unresolved"],
      },
      {
        name: "an open high finding under a drifted heading",
        edit: {
          review: (t) =>
            t.replace(
              "## Missing Tests",
              `## Findings (summary)\n\n${HEADER}\n|---|---|---|---|---|\n${row("high", "x", "fix")}\n\n## Missing Tests`,
            ),
        },
        codes: ["finding-unresolved"],
      },
      {
        name: "findings as a bullet list, no table",
        edit: {
          review: (t) =>
            t.replace(
              /\n\| Severity[\s\S]*?\n## Missing Tests/,
              "\n- a high finding\n\n## Missing Tests",
            ),
        },
        codes: ["findings-not-table"],
      },
      {
        name: "a findings section with only comments and no table",
        edit: {
          review: (t) =>
            t.replace(
              /\n\| Severity[\s\S]*?\n## Missing Tests/,
              "\n\n## Missing Tests",
            ),
        },
        codes: [],
      },
      {
        name: "an open high row in a CRLF review file",
        edit: {
          review: (t) =>
            t
              .replace(
                "## Missing Tests",
                `${HEADER}\n|---|---|---|---|---|\n${row("high", "x", "fix")}\n\n## Missing Tests`,
              )
              .replace(/\n/g, "\r\n"),
        },
        codes: ["finding-unresolved"],
      },
      {
        name: "an open high row inside a fenced block",
        edit: {
          review: (t) =>
            t.replace(
              "## Missing Tests",
              `\`\`\`\n${HEADER}\n|---|---|---|---|---|\n${row("high", "x", "fix")}\n\`\`\`\n\n## Missing Tests`,
            ),
        },
        codes: ["finding-unresolved"],
      },
      {
        name: "an open high row in a table without a Description column",
        edit: {
          review: (t) =>
            t.replace(
              "## Missing Tests",
              "| Severity | Decision |\n|---|---|\n| high | open |\n\n## Missing Tests",
            ),
        },
        codes: ["finding-unresolved"],
      },
      {
        name: "the placeholder row next to a concrete row",
        edit: {
          review: (t) =>
            t.replace(
              "|---|---|---|---|---|\n",
              `|---|---|---|---|---|\n${PLACEHOLDER}\n${row("low", "x", "accepted")}\n`,
            ),
        },
        codes: [],
      },
    ];

    it.each(rows)("$name", ({ edit, codes: expected }) => {
      const dir = closing(edit);
      expect(closeCodes(dir)).toEqual(expected);
      expect(check(dir, ["--close"]).status).toBe(
        expected.length === 0 ? 0 : 1,
      );
    });

    // The note about the review-method records is always printed with
    // --close, whatever the review file holds, and never changes the verdict.
    const NOTE = "review-method-not-read";

    it("prints the note with --close on a closed run, in text and in JSON, with exit 0", () => {
      const dir = closing();
      const { status, report } = check(dir, ["--close"]);
      expect(status).toBe(0);
      expect(report.findings).toEqual([]);
      expect((report.notes ?? []).map((n) => n.code)).toEqual([NOTE]);
      const text = cli(["run", "check", "--close", dir]);
      expect(text.status).toBe(0);
      expect(text.stdout).toContain(
        "note: this check does not read the review-method and method-applied records",
      );
    });

    it("prints the note on a run with findings too, and keeps exit 1", () => {
      const { status, report } = check(makeRun(), ["--close"]);
      expect(status).toBe(1);
      expect(report.findings.length).toBeGreaterThan(0);
      expect((report.notes ?? []).map((n) => n.code)).toEqual([NOTE]);
    });

    it("prints no note without --close", () => {
      const { report } = check(closing());
      expect(report.notes).toBeUndefined();
    });

    it("reports the unset marker of a missing handoff next to the missing file", () => {
      const dir = closing();
      rmSync(join(dir, "06-handoff.md"));
      expect(closeCodes(dir)).toEqual(["file-missing", "final-status-unset"]);
    });

    it("escapes control characters from a finding's text, in text and in JSON", () => {
      const dir = closing({
        review: (t) =>
          t.replace(
            "## Missing Tests",
            `${HEADER}\n|---|---|---|---|---|\n${row("high", "a\u001b[31mb", "fix")}\n\n## Missing Tests`,
          ),
      });
      const text = cli(["run", "check", "--close", dir]);
      expect(text.status).toBe(1);
      expect(text.stdout).toContain("\\u001b[31mb");
      expect(text.stdout).not.toContain("\u001b");
      const json = cli(["run", "check", "--close", "--format", "json", dir]);
      expect(json.stdout).not.toContain("\u001b");
      expect((JSON.parse(json.stdout) as Report).findings[0].message).toContain(
        "\u001b[31mb",
      );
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
        name: "--spec-repo that does not exist",
        args: (d: string) => ["--spec-repo", join(root, "nope"), d],
      },
      {
        name: "--spec-repo that is not inside a git work tree",
        args: (d: string) => ["--spec-repo", root, d],
      },
      {
        name: "00-goal.md over the read limit",
        args: (d: string) => {
          truncateSync(join(d, "00-goal.md"), 8 * 1024 * 1024 + 1);
          return [d];
        },
        stderr: "00-goal.md is over the read limit of 8388608 bytes (8 MiB)",
      },
      {
        name: "run directory that is a file",
        args: (d: string) => [join(d, "00-goal.md")],
      },
    ])("$name", ({ args, stderr = "" }) => {
      const result = cli(["run", "check", ...args(dir())]);
      expect(result.status).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(stderr);
    });

    it("an unknown run subcommand", () => {
      expect(cli(["run", "bogus"]).status).toBe(2);
    });
  });
});
