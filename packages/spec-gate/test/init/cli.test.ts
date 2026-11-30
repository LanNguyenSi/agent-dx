import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GATE_VERSION } from "../gate-version.js";
import { runBounded } from "../canonical/helpers.js";
import {
  assetText,
  expectedPaths,
  HARNESSES,
  PKG_DIR,
  scratch,
  tree,
} from "./helpers.js";

const CLI = path.join(PKG_DIR, "dist/cli.js");

function init(args: string[], cwd?: string) {
  return runBounded(process.execPath, [CLI, "init", ...args], {
    ...(cwd !== undefined ? { cwd } : {}),
    timeoutMs: 30_000,
  });
}

describe("spec-gate init", { timeout: 60_000 }, () => {
  it("writes the claude files by default into --target-dir and prints one report line", async () => {
    const dir = scratch();
    const run = await init(["--target-dir", dir]);
    expect(run.code).toBe(0);
    expect(run.stderr).toBe("");
    expect(run.stdout.endsWith("\n")).toBe(true);
    expect(run.stdout.trimEnd().split("\n").length).toBe(1);
    const report = JSON.parse(run.stdout) as {
      schema: string;
      gate_version: string;
      ok: boolean;
      status: string;
      targets: { path: string; harness: string; status: string }[];
    };
    expect(report.schema).toBe("spec-gate-init/1");
    expect(report.gate_version).toBe(GATE_VERSION);
    expect(report).toMatchObject({ ok: true, status: "written" });
    expect(report.targets.map((t) => t.path)).toEqual(expectedPaths("claude"));
    expect(
      fs.readFileSync(
        path.join(dir, ".claude/skills/spec-gate/SKILL.md"),
        "utf8",
      ),
    ).toBe(assetText("skill/SKILL.md"));
  });

  it("-H and -t are the short forms of --harness and --target-dir", async () => {
    const dir = scratch();
    const run = await init(["-H", "codex,opencode", "-t", dir]);
    expect(run.code).toBe(0);
    expect(
      (JSON.parse(run.stdout) as { targets: { path: string }[] }).targets.map(
        (t) => t.path,
      ),
    ).toEqual([...expectedPaths("codex"), ...expectedPaths("opencode")]);
  });

  it("--harness all writes the three harnesses", async () => {
    const dir = scratch();
    const run = await init(["--harness", "all", "--target-dir", dir]);
    expect(run.code).toBe(0);
    expect(
      (JSON.parse(run.stdout) as { targets: { path: string }[] }).targets.map(
        (t) => t.path,
      ),
    ).toEqual(HARNESSES.flatMap((h) => expectedPaths(h)));
  });

  it("without --target-dir the working directory is the target", async () => {
    const dir = scratch();
    const run = await init([], dir);
    expect(run.code).toBe(0);
    expect(
      fs.existsSync(path.join(dir, ".claude/agents/spec-gate-cold-reader.md")),
    ).toBe(true);
  });

  it("a second run is unchanged: exit 0", async () => {
    const dir = scratch();
    await init(["-t", dir]);
    const run = await init(["-t", dir]);
    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({
      ok: true,
      status: "unchanged",
    });
  });

  it("a differing file is conflicted: exit 1, the file untouched; --force replaces it: exit 0", async () => {
    const dir = scratch();
    await init(["-t", dir]);
    const file = path.join(dir, ".claude/skills/spec-gate/SKILL.md");
    fs.writeFileSync(file, "mine\n");
    const conflicted = await init(["-t", dir]);
    expect(conflicted.code).toBe(1);
    expect(JSON.parse(conflicted.stdout)).toMatchObject({
      ok: false,
      status: "conflicted",
    });
    expect(fs.readFileSync(file, "utf8")).toBe("mine\n");
    const forced = await init(["-t", dir, "--force"]);
    expect(forced.code).toBe(0);
    expect(JSON.parse(forced.stdout)).toMatchObject({
      ok: true,
      status: "written",
    });
    expect(fs.readFileSync(file, "utf8")).toBe(assetText("skill/SKILL.md"));
  });

  it("an unknown harness: exit 2, nothing on stdout, the value not echoed, nothing written", async () => {
    const dir = scratch();
    const run = await init(["-H", "claude,sekrit-harness", "-t", dir]);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toMatch(/^spec-gate: init: unknown_harness: /);
    expect(run.stderr).not.toContain("sekrit-harness");
    expect(tree(dir)).toEqual([]);
  });

  it("a refusal: exit 2 with one line on stderr that names a relative path, not the directory", async () => {
    const dir = scratch();
    const outside = scratch();
    fs.symlinkSync(outside, path.join(dir, ".claude"));
    const run = await init(["-t", dir]);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr.trimEnd().split("\n").length).toBe(1);
    expect(run.stderr).toContain("path_escapes_target");
    expect(run.stderr).not.toContain(dir);
    expect(run.stderr).not.toContain(outside);
    expect(tree(outside)).toEqual([]);
  });

  it("a missing target directory: exit 2, and the name is not echoed", async () => {
    const dir = scratch();
    const run = await init(["-t", path.join(dir, "sekrit-dir")]);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("target_not_found");
    expect(run.stderr).not.toContain("sekrit-dir");
    expect(fs.existsSync(path.join(dir, "sekrit-dir"))).toBe(false);
  });

  it("an empty --target-dir: exit 2", async () => {
    const run = await init(["-t", ""]);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("empty_target_dir");
  });

  it.each([
    [
      "an unknown option with a value",
      ["--sekrit=marker-option-value", "-t", "."],
      "marker-option-value",
    ],
    ["an argument", ["marker-extra-argument"], "marker-extra-argument"],
  ])(
    "%s: exit 2, nothing written, the value not echoed",
    async (_n, args, marker) => {
      const dir = scratch();
      const run = await init(args, dir);
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      // the row's own marker is in the arguments, so this assertion can fail
      expect(args.join(" ")).toContain(marker);
      expect(run.stderr).toContain("error:");
      expect(run.stderr).not.toContain(marker);
      expect(tree(dir)).toEqual([]);
    },
  );

  it("the help names the options", async () => {
    const run = await runBounded(process.execPath, [CLI, "init", "--help"], {
      timeoutMs: 30_000,
    });
    expect(run.code).toBe(0);
    for (const flag of ["--harness", "--target-dir", "--force", "-H,", "-t,"]) {
      expect(run.stdout).toContain(flag);
    }
  });

  it("the top level help lists the verb", async () => {
    const run = await runBounded(process.execPath, [CLI, "--help"], {
      timeoutMs: 30_000,
    });
    expect(run.stdout).toMatch(/^ {2}init /m);
  });
});
