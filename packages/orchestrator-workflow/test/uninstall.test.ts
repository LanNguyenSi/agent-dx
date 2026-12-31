import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { isContainedRelativePath, runInit } from "../src/init.js";
import { runUninstall } from "../src/uninstall.js";
import { DEFAULT_MODELS } from "../src/models.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));

let target: string;

beforeEach(() => {
  target = mkdtempSync(join(tmpdir(), "orchestrator-uninstall-"));
});

afterEach(() => {
  rmSync(target, { recursive: true, force: true });
});

const initAll = () =>
  runInit({
    targetDir: target,
    harnesses: ["claude", "codex", "opencode"],
    models: { ...DEFAULT_MODELS },
  });

describe("init-uninstall roundtrip", () => {
  it("leaves an empty directory behind on a fresh target", () => {
    initAll();
    const report = runUninstall({ targetDir: target });

    expect(readdirSync(target)).toEqual([]);
    expect(report.kept).toEqual([]);
    expect(report.missing).toEqual([]);
    expect(report.removed.length).toBeGreaterThan(10);
  });

  it("preserves user AGENTS.md and CLAUDE.md content, removing only section and import", () => {
    writeFileSync(join(target, "AGENTS.md"), "# Repo\n\nHouse rules stay.\n");
    writeFileSync(join(target, "CLAUDE.md"), "# Notes\n\nKeep me.\n");
    initAll();
    runUninstall({ targetDir: target });

    const agentsMd = readFileSync(join(target, "AGENTS.md"), "utf8");
    expect(agentsMd).toContain("House rules stay.");
    expect(agentsMd).not.toContain("orchestrator-workflow:begin");
    const claudeMd = readFileSync(join(target, "CLAUDE.md"), "utf8");
    expect(claudeMd).toContain("Keep me.");
    expect(claudeMd).not.toContain("@AGENTS.md");
    // Kit dirs are gone, the two user files remain.
    expect(readdirSync(target).sort()).toEqual(["AGENTS.md", "CLAUDE.md"]);
  });

  it("keeps run history and the directories above it", () => {
    initAll();
    const runDir = join(target, ".ai", "runs", "2026-06-12-demo");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "00-goal.md"), "# Goal\n");

    const report = runUninstall({ targetDir: target });
    expect(readFileSync(join(runDir, "00-goal.md"), "utf8")).toBe("# Goal\n");
    expect(report.notes.join("\n")).toContain("run history kept");
    // .ai survives because runs/ is non-empty; workflow/ is gone.
    expect(existsSync(join(target, ".ai", "workflow"))).toBe(false);
  });
});

describe("minimal profile", () => {
  it("uninstalls a minimal install cleanly: no kept/missing noise for the omitted roles", () => {
    runInit({
      targetDir: target,
      harnesses: ["claude", "codex", "opencode"],
      models: { ...DEFAULT_MODELS },
      profile: "minimal",
    });
    // The minimal surface: no task-slicer/explorer agent files were ever
    // written, for either harness that carries per-role files.
    expect(
      existsSync(join(target, ".claude", "agents", "task-slicer.md")),
    ).toBe(false);
    expect(existsSync(join(target, ".opencode", "agents", "explorer.md"))).toBe(
      false,
    );

    const report = runUninstall({ targetDir: target });

    expect(readdirSync(target)).toEqual([]);
    expect(report.kept).toEqual([]);
    expect(report.missing).toEqual([]);
    expect(report.removed.length).toBeGreaterThan(0);
    // No manifest entry ever existed for the omitted roles, so uninstall
    // never has to reason about a missing file for them either.
    expect(report.removed.some((path) => path.includes("task-slicer.md"))).toBe(
      false,
    );
    expect(report.removed.some((path) => path.includes("explorer.md"))).toBe(
      false,
    );
  });
});

describe("edited kit files", () => {
  it("keeps a locally edited file without --force and reports it", () => {
    initAll();
    const template = join(target, ".ai", "workflow", "templates", "00-goal.md");
    writeFileSync(template, "user edit\n");

    const report = runUninstall({ targetDir: target });
    expect(readFileSync(template, "utf8")).toBe("user edit\n");
    expect(report.kept).toContain(template);
    // The directory chain above the kept file survives the prune.
    expect(existsSync(join(target, ".ai", "workflow", "templates"))).toBe(true);
  });

  it("removes the edited file with --force", () => {
    initAll();
    const template = join(target, ".ai", "workflow", "templates", "00-goal.md");
    writeFileSync(template, "user edit\n");

    runUninstall({ targetDir: target, force: true });
    expect(existsSync(template)).toBe(false);
  });
});

describe("path traversal safety", () => {
  function writeManifestFiles(files: Record<string, string>): void {
    const manifestPath = join(target, ".ai", "workflow", "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.files = { ...manifest.files, ...files };
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  it("never deletes a file outside the target, even with a matching hash", () => {
    initAll();
    const victim = join(target, "..", "VICTIM-roundtrip.txt");
    writeFileSync(victim, "precious\n");
    const victimHash = createHash("sha256")
      .update("precious\n", "utf8")
      .digest("hex");
    writeManifestFiles({ "../VICTIM-roundtrip.txt": victimHash });

    const report = runUninstall({ targetDir: target });
    expect(existsSync(victim)).toBe(true);
    expect(report.removed).not.toContain(victim);
    rmSync(victim, { force: true });
  });

  it("never deletes an escaping path even with --force", () => {
    initAll();
    const victim = join(target, "..", "VICTIM-force.txt");
    writeFileSync(victim, "unpredictable\n");
    writeManifestFiles({ "../VICTIM-force.txt": "deadbeef" });

    runUninstall({ targetDir: target, force: true });
    expect(existsSync(victim)).toBe(true);
    rmSync(victim, { force: true });
  });

  it("ignores an absolute manifest path", () => {
    initAll();
    const victim = join(tmpdir(), "VICTIM-absolute.txt");
    writeFileSync(victim, "x\n");
    writeManifestFiles({ [victim]: "deadbeef" });

    const report = runUninstall({ targetDir: target, force: true });
    // The absolute key is dropped by readInstalledManifest before the loop
    // ever runs, so it cannot be removed. The guard itself is pinned
    // directly in the isContainedRelativePath unit test below.
    expect(existsSync(victim)).toBe(true);
    expect(report.removed).not.toContain(victim);
    rmSync(victim, { force: true });
  });
});

describe("isContainedRelativePath", () => {
  it("accepts paths that stay inside the target", () => {
    for (const path of [
      ".ai/workflow/templates/00-goal.md",
      ".claude/agents/reviewer.md",
      "a/../00-goal.md",
      "./CLAUDE.md",
      "with space.md",
      "caf\u00e9/\u00a0nbsp.md",
    ]) {
      expect(isContainedRelativePath(path), path).toBe(true);
    }
  });

  it.each([
    ["a C0 character", "agents/a\u0001b.md"],
    ["the last C0 character", "agents/a\u001fb.md"],
    ["DEL", "agents/a\u007fb.md"],
    ["the first C1 character", "agents/a\u0080b.md"],
    ["a C1 character (CSI)", "agents/a\u009bb.md"],
    ["the last C1 character", "agents/a\u009fb.md"],
    ["a line feed", "agents/a\nb.md"],
  ])("rejects a path with %s", (_class, path) => {
    expect(isContainedRelativePath(path), path).toBe(false);
  });

  it("rejects absolute and escaping paths", () => {
    for (const path of [
      "",
      "/etc/passwd",
      "..",
      "../victim",
      "../../victim",
      "a/../../victim",
      "foo/bar/../../../victim",
    ]) {
      expect(isContainedRelativePath(path), path).toBe(false);
    }
  });
});

describe("CLAUDE.md import removal", () => {
  it("keeps an inline @AGENTS.md mention", () => {
    writeFileSync(
      join(target, "CLAUDE.md"),
      "Rules: see @AGENTS.md for the workflow.\n",
    );
    initAll();
    runUninstall({ targetDir: target });
    expect(readFileSync(join(target, "CLAUDE.md"), "utf8")).toBe(
      "Rules: see @AGENTS.md for the workflow.\n",
    );
  });
});

describe("damaged fences and missing installs", () => {
  it("leaves a duplicated fence alone and reports it", () => {
    initAll();
    const agentsPath = join(target, "AGENTS.md");
    const content = readFileSync(agentsPath, "utf8");
    writeFileSync(
      agentsPath,
      `${content}\n<!-- orchestrator-workflow:begin -->\nstale\n<!-- orchestrator-workflow:end -->\n`,
    );

    const report = runUninstall({ targetDir: target });
    expect(report.kept).toContain(agentsPath);
    expect(readFileSync(agentsPath, "utf8")).toContain("stale");
  });

  it.each([
    ["an empty target", () => {}],
    ["a file named .ai", () => writeFileSync(join(target, ".ai"), "x")],
  ])(
    "throws a clear error when nothing is installed: %s",
    (_label, prepare) => {
      prepare();
      expect(() => runUninstall({ targetDir: target })).toThrow(
        /No orchestrator-workflow install found/,
      );
    },
  );
});

describe("files over the read limit", () => {
  const OVER = 8 * 1024 * 1024 + 1;

  it.each(["AGENTS.md", "CLAUDE.md"])(
    "%s stops the run before anything is removed",
    (name) => {
      initAll();
      truncateSync(join(target, name), OVER);
      const before = readdirSync(target, { recursive: true }).sort();
      expect(() => runUninstall({ targetDir: target })).toThrow(
        `${join(target, name)} is over the read limit of 8388608 bytes`,
      );
      expect(readdirSync(target, { recursive: true }).sort()).toEqual(before);
    },
  );

  it("a kit file is kept as locally edited, and removed with force", () => {
    initAll();
    const kitFile = join(target, ".claude", "agents", "reviewer.md");
    const manifest = join(target, ".ai", "workflow", "manifest.json");
    const recorded = readFileSync(manifest);
    truncateSync(kitFile, OVER);
    expect(runUninstall({ targetDir: target }).kept).toEqual([kitFile]);
    expect(existsSync(kitFile)).toBe(true);

    mkdirSync(join(target, ".ai", "workflow"), { recursive: true });
    writeFileSync(manifest, recorded);
    runUninstall({ targetDir: target, force: true });
    expect(existsSync(kitFile)).toBe(false);
  });
});

describe("cli", () => {
  const runCli = (...args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
      cwd: PACKAGE_DIR,
      encoding: "utf8",
      timeout: 60_000,
    });

  it("init announces the target directory and the missing git root", () => {
    const result = runCli("init", target, "--yes", "--harness", "claude");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Installing into ${target}`);
    expect(result.stdout).toContain("not a git repository root");
  });

  it("uninstall refuses without --yes when non-interactive", () => {
    runCli("init", target, "--yes", "--harness", "claude");
    const result = runCli("uninstall", target);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("pass --yes");
    expect(existsSync(join(target, ".ai", "workflow", "manifest.json"))).toBe(
      true,
    );
  });

  const tree = () =>
    readdirSync(target, { recursive: true, encoding: "utf8" })
      .sort()
      .map((name) => {
        const path = join(target, name);
        return [
          name,
          statSync(path).isFile() ? readFileSync(path, "utf8") : "",
        ];
      });
  const manifestPath = () => join(target, ".ai", "workflow", "manifest.json");
  const setFiles = (files: Record<string, string>) => {
    const manifest = JSON.parse(readFileSync(manifestPath(), "utf8"));
    writeFileSync(manifestPath(), JSON.stringify({ ...manifest, files }));
  };

  it.each([
    ["empty", {}, []],
    ["empty, with --force", {}, ["--force"]],
    ["empty after reading", { "../outside": "0" }, []],
  ])(
    "uninstall removes nothing when the file list is %s",
    (_label, files, flags) => {
      runCli("init", target, "--yes", "--harness", "claude");
      setFiles(files);
      const before = tree();

      const result = runCli("uninstall", target, "--yes", ...flags);
      expect(result.status, result.stdout).toBe(1);
      expect(result.stderr).toContain(
        `${manifestPath()} records no installed files`,
      );
      expect(result.stderr).toContain("Remove the files by hand");
      // The manifest, the AGENTS.md section and the CLAUDE.md import stay.
      expect(tree()).toEqual(before);
    },
    30_000,
  );

  it("uninstall says that a truncated manifest is unreadable and removes nothing", () => {
    runCli("init", target, "--yes", "--harness", "claude");
    writeFileSync(manifestPath(), '{ "kit": ');
    const before = tree();

    const result = runCli("uninstall", target, "--yes");
    expect(result.status, result.stdout).toBe(1);
    expect(result.stderr).toContain(
      `Unreadable install manifest ${manifestPath()}: it is not valid JSON`,
    );
    expect(result.stderr).not.toContain("No orchestrator-workflow install");
    expect(tree()).toEqual(before);
  }, 30_000);

  it("uninstall --yes removes the install", () => {
    runCli("init", target, "--yes", "--harness", "claude");
    const result = runCli("uninstall", target, "--yes");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Uninstalling from ${target}`);
    expect(readdirSync(target)).toEqual([]);
  });
});
