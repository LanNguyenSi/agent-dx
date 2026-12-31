import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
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
import { join, posix, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  checkKnowledgeEntry,
  knowledgeEntryProblems,
  readInstalledManifest,
  runInit,
} from "../src/init.js";
import { ManifestUnreadableError } from "../src/index.js";
import {
  DEFAULT_MODELS,
  DEFAULT_TIER,
  ROLES,
  ROLE_TIERS,
  parseModelsSpec,
  parseProfile,
  rolesForProfile,
} from "../src/models.js";
import { detectHarnesses } from "../src/detect.js";
import { runUninstall } from "../src/uninstall.js";
import { withoutShellLookupLimit } from "./shell-env.js";

withoutShellLookupLimit();

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));

let target: string;

beforeEach(() => {
  target = mkdtempSync(join(tmpdir(), "orchestrator-workflow-"));
});

afterEach(() => {
  rmSync(target, { recursive: true, force: true });
});

function snapshot(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.set(full, readFileSync(full, "utf8"));
    }
  };
  walk(dir);
  return files;
}

const defaultOptions = () => ({
  targetDir: target,
  harnesses: ["claude" as const],
  models: { ...DEFAULT_MODELS },
});

describe("fresh install", () => {
  it("creates run state, AGENTS.md section, and claude adapter files", () => {
    const report = runInit(defaultOptions());

    const templates = readdirSync(
      join(target, ".ai", "workflow", "templates"),
    ).sort();
    expect(templates).toEqual([
      "00-goal.md",
      "01-plan.md",
      "02-tasks.md",
      "03-decisions.md",
      "04-implementation-summary.md",
      "05-review-findings.md",
      "06-handoff.md",
    ]);
    expect(existsSync(join(target, ".ai", "runs", ".gitkeep"))).toBe(true);

    const manifest = JSON.parse(
      readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
    );
    expect(manifest.kit).toBe("orchestrator-workflow");
    expect(manifest.harnesses).toEqual(["claude"]);
    expect(manifest.models).toEqual(DEFAULT_MODELS);
    expect(manifest.installedAt).toBeTruthy();

    const agentsMd = readFileSync(join(target, "AGENTS.md"), "utf8");
    expect(agentsMd).toContain("<!-- orchestrator-workflow:begin -->");
    expect(agentsMd).toContain("<!-- orchestrator-workflow:end -->");
    expect(agentsMd).toContain("## Agentic Coding Workflow");

    const claudeMd = readFileSync(join(target, "CLAUDE.md"), "utf8");
    expect(claudeMd).toContain("@AGENTS.md");

    expect(
      existsSync(
        join(target, ".claude", "skills", "orchestrator-workflow", "SKILL.md"),
      ),
    ).toBe(true);

    const slicer = readFileSync(
      join(target, ".claude", "agents", "task-slicer.md"),
      "utf8",
    );
    expect(slicer).toContain("name: task-slicer");
    expect(slicer).toMatch(/^model: opus$/m);
    const reviewer = readFileSync(
      join(target, ".claude", "agents", "reviewer.md"),
      "utf8",
    );
    expect(reviewer).toContain("model: opus");
    expect(reviewer).not.toContain("{{MODEL}}");

    expect(report.conflicted).toEqual([]);
    expect(report.updated).toEqual([]);
    expect(report.written.length).toBeGreaterThan(0);
  });

  it("does not install codex or opencode adapters unless selected", () => {
    runInit(defaultOptions());
    expect(existsSync(join(target, ".agents"))).toBe(false);
    expect(existsSync(join(target, ".opencode"))).toBe(false);
  });
});

describe("idempotence", () => {
  it("a second run changes no file", () => {
    runInit(defaultOptions());
    const before = snapshot(target);

    const report = runInit(defaultOptions());
    const after = snapshot(target);

    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    for (const [path, content] of after) {
      expect(content, path).toBe(before.get(path));
    }
    expect(report.written).toEqual([]);
    expect(report.updated).toEqual([]);
    expect(report.conflicted).toEqual([]);
  });
});

describe("AGENTS.md merging", () => {
  it("preserves existing content outside the markers", () => {
    writeFileSync(
      join(target, "AGENTS.md"),
      "# My repo\n\nLocal conventions stay.\n",
    );
    runInit(defaultOptions());

    const agentsMd = readFileSync(join(target, "AGENTS.md"), "utf8");
    expect(agentsMd).toContain("Local conventions stay.");
    expect(agentsMd).toContain("<!-- orchestrator-workflow:begin -->");
  });

  it("restores a locally edited section on re-run, touching nothing else", () => {
    writeFileSync(join(target, "AGENTS.md"), "# My repo\n\nKeep me.\n");
    runInit(defaultOptions());

    const installed = readFileSync(join(target, "AGENTS.md"), "utf8");
    const mangled = installed.replace(
      "## Agentic Coding Workflow",
      "## Mangled Heading",
    );
    writeFileSync(join(target, "AGENTS.md"), mangled);

    runInit(defaultOptions());
    const restored = readFileSync(join(target, "AGENTS.md"), "utf8");
    expect(restored).toContain("## Agentic Coding Workflow");
    expect(restored).not.toContain("## Mangled Heading");
    expect(restored).toContain("Keep me.");
  });

  it("reports a conflict on a half-broken fence instead of guessing", () => {
    writeFileSync(
      join(target, "AGENTS.md"),
      "# Repo\n\n<!-- orchestrator-workflow:begin -->\nno end marker\n",
    );
    const report = runInit(defaultOptions());
    expect(report.conflicted).toContain(join(target, "AGENTS.md"));
    expect(readFileSync(join(target, "AGENTS.md"), "utf8")).toContain(
      "no end marker",
    );
  });

  it("ignores marker text mentioned inline in user prose", () => {
    runInit(defaultOptions());
    const installed = readFileSync(join(target, "AGENTS.md"), "utf8");
    const withMention = installed.replace(
      "# Agent instructions\n",
      "# Agent instructions\n\nThe fence starts at <!-- orchestrator-workflow:begin --> below.\nNever deploy on Fridays.\n",
    );
    writeFileSync(join(target, "AGENTS.md"), withMention);

    const report = runInit(defaultOptions());
    const after = readFileSync(join(target, "AGENTS.md"), "utf8");
    expect(after).toContain("Never deploy on Fridays.");
    expect(after).toContain(
      "The fence starts at <!-- orchestrator-workflow:begin --> below.",
    );
    expect(report.conflicted).toEqual([]);
  });

  it("reports a conflict on a duplicated fence instead of picking one", () => {
    runInit(defaultOptions());
    const installed = readFileSync(join(target, "AGENTS.md"), "utf8");
    writeFileSync(
      join(target, "AGENTS.md"),
      `${installed}\n<!-- orchestrator-workflow:begin -->\nstale copy\n<!-- orchestrator-workflow:end -->\n`,
    );

    const report = runInit(defaultOptions());
    expect(report.conflicted).toContain(join(target, "AGENTS.md"));
    expect(readFileSync(join(target, "AGENTS.md"), "utf8")).toContain(
      "stale copy",
    );
  });

  it("appends to an empty AGENTS.md without leading blank lines", () => {
    writeFileSync(join(target, "AGENTS.md"), "");
    runInit(defaultOptions());
    const agentsMd = readFileSync(join(target, "AGENTS.md"), "utf8");
    expect(agentsMd.startsWith("<!-- orchestrator-workflow:begin -->")).toBe(
      true,
    );
  });
});

describe("CLAUDE.md import", () => {
  it("appends the import to an existing CLAUDE.md exactly once", () => {
    writeFileSync(join(target, "CLAUDE.md"), "# Claude notes\n");
    runInit(defaultOptions());
    runInit(defaultOptions());

    const claudeMd = readFileSync(join(target, "CLAUDE.md"), "utf8");
    expect(claudeMd).toContain("# Claude notes");
    const importCount = claudeMd
      .split("\n")
      .filter((line) => line.trim() === "@AGENTS.md").length;
    expect(importCount).toBe(1);
  });

  it("recognizes an existing inline import", () => {
    writeFileSync(join(target, "CLAUDE.md"), "Rules: see @AGENTS.md first.\n");
    runInit(defaultOptions());
    const claudeMd = readFileSync(join(target, "CLAUDE.md"), "utf8");
    expect(claudeMd).toBe("Rules: see @AGENTS.md first.\n");
  });
});

describe("upgrades via the manifest hash ledger", () => {
  it("updates an unedited kit file whose shipped content changed", () => {
    runInit(defaultOptions());
    const manifestPath = join(target, ".ai", "workflow", "manifest.json");
    const templateRel = join(".ai", "workflow", "templates", "00-goal.md");
    const templatePath = join(target, templateRel);

    // Simulate a previous kit version: the installed file and its recorded
    // hash agree, but both differ from the currently shipped asset.
    const oldContent = "# Goal (older kit version)\n";
    writeFileSync(templatePath, oldContent);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.files[templateRel] = createHash("sha256")
      .update(oldContent, "utf8")
      .digest("hex");
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const report = runInit(defaultOptions());
    expect(report.updated).toContain(templatePath);
    expect(report.conflicted).toEqual([]);
    expect(readFileSync(templatePath, "utf8")).toContain("# Goal");
  });

  it("survives a malformed hand-written manifest without crashing", () => {
    runInit(defaultOptions());
    const manifestPath = join(target, ".ai", "workflow", "manifest.json");
    writeFileSync(
      manifestPath,
      `${JSON.stringify(
        {
          kit: "orchestrator-workflow",
          version: "0.1.0",
          harnesses: "claude",
          models: { reviewer: 'opus: "x"', implementer: "haiku" },
          files: null,
        },
        null,
        2,
      )}\n`,
    );

    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", "init", target, "--yes"],
      { cwd: PACKAGE_DIR, encoding: "utf8", timeout: 60_000 },
    );
    expect(result.status, result.stderr).toBe(0);

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    // harnesses: "claude" (a string, not an array) is not a valid harnesses
    // value; readInstalledManifest sanitizes it to [] but also records
    // harnessesRecordedEmpty: false (Array.isArray(candidate.harnesses) is
    // false), so this stays a damaged/legacy manifest rather than a
    // deliberate recorded `--harness none` install. The harnesses-
    // stickiness rule (task agent-tasks 613316c9) only fires when
    // harnessesRecordedEmpty is true, so a plain re-run (no --harness flag)
    // here falls through to filesystem detection like before that
    // feature existed: the earlier install's `.claude/` files are still
    // on disk, detectHarnesses finds them, and harnesses recovers to
    // ["claude"] rather than silently degrading to templates only.
    expect(manifest.harnesses).toEqual(["claude"]);
    // The invalid reviewer id is dropped (back to default), the valid
    // implementer override survives.
    expect(manifest.models.reviewer).toBe("opus");
    expect(manifest.models.implementer).toBe("haiku");
  });

  it("keeps a user-edited kit file as a conflict and preserves the record", () => {
    runInit(defaultOptions());
    const templateRel = join(".ai", "workflow", "templates", "00-goal.md");
    const templatePath = join(target, templateRel);
    writeFileSync(templatePath, "user edit\n");

    runInit(defaultOptions());
    const manifest = JSON.parse(
      readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
    );
    expect(readFileSync(templatePath, "utf8")).toBe("user edit\n");
    // The record still points at the original install, so a later upgrade
    // still sees this file as edited.
    expect(manifest.files[templateRel]).toBeTruthy();
    expect(manifest.files[templateRel]).not.toBe(
      createHash("sha256").update("user edit\n", "utf8").digest("hex"),
    );
  });
});

describe("read-only roles (explorer, reviewer)", () => {
  it("installs the explorer with a read-only posture on both harnesses", () => {
    runInit({
      targetDir: target,
      harnesses: ["claude", "opencode"],
      models: { ...DEFAULT_MODELS },
    });

    const claudeExplorer = readFileSync(
      join(target, ".claude", "agents", "explorer.md"),
      "utf8",
    );
    expect(claudeExplorer).toContain("name: explorer");
    expect(claudeExplorer).toContain("model: sonnet");
    expect(claudeExplorer).toContain(
      "disallowedTools: Edit, Write, NotebookEdit",
    );

    const opencodeExplorer = readFileSync(
      join(target, ".opencode", "agents", "explorer.md"),
      "utf8",
    );
    expect(opencodeExplorer).toContain("mode: subagent");
    expect(opencodeExplorer).toContain("permission:");
    expect(opencodeExplorer).toContain("edit: deny");
    // Default alias with no opencodeModels → no model: line
    expect(opencodeExplorer).not.toContain("model:");

    // The mutating roles must NOT carry the read-only marker.
    const claudeImplementer = readFileSync(
      join(target, ".claude", "agents", "implementer.md"),
      "utf8",
    );
    expect(claudeImplementer).not.toContain("disallowedTools");
  });

  it("pins the Bash no-mutation guard in the installed reviewer", () => {
    runInit({
      targetDir: target,
      harnesses: ["claude", "opencode"],
      models: { ...DEFAULT_MODELS },
    });

    // Bash cannot be tool-disallowed (the roles must run tests), so the
    // guard is instruction-level and lives in the agent prompt body. The
    // reviewer's read-only rule is a safety-core rule, pinned as sentences at
    // the reviewer prompt only; this test is the install-level tripwire that
    // removing the guard fails for every install target. The other read-only
    // roles keep their tool-level restrictions, tested separately.
    const GUARD =
      "Bash is for running tests, linters, and read-only inspection ONLY";
    for (const harnessDir of [".claude", ".opencode"]) {
      for (const role of ["reviewer"]) {
        const installed = readFileSync(
          join(target, harnessDir, "agents", `${role}.md`),
          "utf8",
        );
        expect(installed, `${harnessDir}/agents/${role}.md`).toContain(GUARD);
        // The forbidden-command list must stay explicit, not a vague
        // "read-only" claim. Pin both git-discard siblings and the
        // file-mutation escape hatch.
        for (const token of ["`git checkout`", "`git reset`", "`sed -i`"]) {
          expect(installed, `${harnessDir}/agents/${role}.md`).toContain(token);
        }
        // The escalation rule must survive too: report, never repair.
        expect(installed, `${harnessDir}/agents/${role}.md`).toContain(
          "leave the tree",
        );
      }
      // The implementer is the mutating role and must NOT carry the guard.
      const implementer = readFileSync(
        join(target, harnessDir, "agents", "implementer.md"),
        "utf8",
      );
      expect(implementer).not.toContain(GUARD);
    }
  });

  it("installs the reviewer with a read-only posture on both harnesses", () => {
    runInit({
      targetDir: target,
      harnesses: ["claude", "opencode"],
      models: { ...DEFAULT_MODELS },
    });

    // The reviewer judges work without changing it, so it must carry the
    // same read-only posture as the explorer (no file-mutation tools).
    const claudeReviewer = readFileSync(
      join(target, ".claude", "agents", "reviewer.md"),
      "utf8",
    );
    expect(claudeReviewer).toContain("name: reviewer");
    expect(claudeReviewer).toContain(
      "disallowedTools: Edit, Write, NotebookEdit",
    );

    const opencodeReviewer = readFileSync(
      join(target, ".opencode", "agents", "reviewer.md"),
      "utf8",
    );
    expect(opencodeReviewer).toContain("permission:");
    expect(opencodeReviewer).toContain("edit: deny");

    // The implementer (a mutating role) must still NOT carry the marker.
    const claudeImplementer = readFileSync(
      join(target, ".claude", "agents", "implementer.md"),
      "utf8",
    );
    expect(claudeImplementer).not.toContain("disallowedTools");

    const opencodeImplementer = readFileSync(
      join(target, ".opencode", "agents", "implementer.md"),
      "utf8",
    );
    expect(opencodeImplementer).not.toContain("edit: deny");
  });

  it("opencode-only install writes .opencode/skills/orchestrator-workflow/SKILL.md", () => {
    runInit({
      targetDir: target,
      harnesses: ["opencode"],
      models: { ...DEFAULT_MODELS },
    });
    expect(
      existsSync(
        join(
          target,
          ".opencode",
          "skills",
          "orchestrator-workflow",
          "SKILL.md",
        ),
      ),
    ).toBe(true);
    expect(existsSync(join(target, ".claude"))).toBe(false);
  });
});

describe("harness selection and model mapping", () => {
  it("installs all four adapters; opencode agents omit model: when aliases given without catalog", () => {
    runInit({
      targetDir: target,
      harnesses: ["claude", "codex", "opencode"],
      models: {
        explorer: "sonnet",
        "task-slicer": "haiku",
        implementer: "sonnet",
        reviewer: "opus",
        advisor: "opus",
      },
    });

    expect(
      existsSync(
        join(target, ".agents", "skills", "orchestrator-workflow", "SKILL.md"),
      ),
    ).toBe(true);

    // opencode skill is now installed for the opencode harness too
    expect(
      existsSync(
        join(
          target,
          ".opencode",
          "skills",
          "orchestrator-workflow",
          "SKILL.md",
        ),
      ),
    ).toBe(true);

    const slicer = readFileSync(
      join(target, ".opencode", "agents", "task-slicer.md"),
      "utf8",
    );
    expect(slicer).toContain("mode: subagent");
    // Bare alias without opencodeModels → no model: line (inherits session model)
    expect(slicer).not.toContain("model:");

    const claudeSlicer = readFileSync(
      join(target, ".claude", "agents", "task-slicer.md"),
      "utf8",
    );
    expect(claudeSlicer).toContain("model: haiku");
  });

  it("passes FQ model ids through for opencode; bare ids without provider are omitted", () => {
    runInit({
      targetDir: target,
      harnesses: ["claude", "opencode"],
      models: {
        explorer: "sonnet",
        "task-slicer": "sonnet",
        implementer: "claude-sonnet-4-6",
        reviewer: "openrouter/some-model",
        advisor: "opus",
      },
    });
    const implementer = readFileSync(
      join(target, ".opencode", "agents", "implementer.md"),
      "utf8",
    );
    // Bare id without `/` → undefined → no model: line
    expect(implementer).not.toContain("model:");
    const reviewer = readFileSync(
      join(target, ".opencode", "agents", "reviewer.md"),
      "utf8",
    );
    // FQ id passes through unchanged
    expect(reviewer).toContain("model: openrouter/some-model");
  });

  it("emits model: line when opencodeModels provides a FQ id", () => {
    runInit({
      targetDir: target,
      harnesses: ["opencode"],
      models: { ...DEFAULT_MODELS },
      opencodeModels: {
        explorer: "github-copilot/claude-sonnet-4.6",
        "task-slicer": "github-copilot/claude-sonnet-4.6",
        implementer: "github-copilot/claude-sonnet-4.6",
        reviewer: "github-copilot/claude-opus-4.8",
        advisor: "github-copilot/claude-opus-4.8",
      },
    });
    const explorer = readFileSync(
      join(target, ".opencode", "agents", "explorer.md"),
      "utf8",
    );
    expect(explorer).toContain("model: github-copilot/claude-sonnet-4.6");
    expect(explorer).toContain("mode: subagent");
    const reviewer = readFileSync(
      join(target, ".opencode", "agents", "reviewer.md"),
      "utf8",
    );
    expect(reviewer).toContain("model: github-copilot/claude-opus-4.8");
  });
});

describe("profile selection", () => {
  it("minimal installs only implementer and reviewer agent files, for both claude and opencode", () => {
    runInit({
      targetDir: target,
      harnesses: ["claude", "opencode"],
      models: { ...DEFAULT_MODELS },
      profile: "minimal",
    });

    for (const harnessDir of [".claude", ".opencode"]) {
      expect(
        existsSync(join(target, harnessDir, "agents", "implementer.md")),
        `${harnessDir}/agents/implementer.md`,
      ).toBe(true);
      expect(
        existsSync(join(target, harnessDir, "agents", "reviewer.md")),
        `${harnessDir}/agents/reviewer.md`,
      ).toBe(true);
      expect(
        existsSync(join(target, harnessDir, "agents", "task-slicer.md")),
        `${harnessDir}/agents/task-slicer.md`,
      ).toBe(false);
      expect(
        existsSync(join(target, harnessDir, "agents", "explorer.md")),
        `${harnessDir}/agents/explorer.md`,
      ).toBe(false);
    }
    // The skill itself is not role-scoped and still installs under minimal.
    expect(
      existsSync(
        join(target, ".claude", "skills", "orchestrator-workflow", "SKILL.md"),
      ),
    ).toBe(true);
  });

  it("full installs the exact same agent file set whether the profile is explicit or omitted (today's unconditional behavior)", () => {
    const explicitTarget = mkdtempSync(
      join(tmpdir(), "orchestrator-workflow-profile-"),
    );
    try {
      runInit({
        targetDir: target,
        harnesses: ["claude"],
        models: { ...DEFAULT_MODELS },
      }); // profile omitted
      runInit({
        targetDir: explicitTarget,
        harnesses: ["claude"],
        models: { ...DEFAULT_MODELS },
        profile: "full",
      });

      const listAgents = (dir: string) =>
        readdirSync(join(dir, ".claude", "agents")).sort();
      expect(listAgents(target)).toEqual(listAgents(explicitTarget));
      // 5 roles since 0.21.0 (advisor added): explorer, implementer,
      // reviewer, task-slicer, plus advisor (full profile only).
      expect(listAgents(target)).toEqual([
        "advisor.md",
        "explorer.md",
        "implementer.md",
        "reviewer.md",
        "task-slicer.md",
      ]);
    } finally {
      rmSync(explicitTarget, { recursive: true, force: true });
    }
  });

  it("records the chosen profile in the manifest", () => {
    runInit({
      targetDir: target,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
      profile: "minimal",
    });
    const manifest = JSON.parse(
      readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
    );
    expect(manifest.profile).toBe("minimal");
  });

  it("defaults the manifest profile to full when the option is omitted", () => {
    runInit({
      targetDir: target,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
    });
    const manifest = JSON.parse(
      readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
    );
    expect(manifest.profile).toBe("full");
  });

  it("rolesForProfile: minimal is implementer+reviewer, full is every role, in ROLES order", () => {
    expect(rolesForProfile("minimal")).toEqual(["implementer", "reviewer"]);
    expect(rolesForProfile("full")).toEqual(ROLES);
  });

  it("parseProfile rejects an unknown value", () => {
    expect(() => parseProfile("bogus")).toThrow(/Unknown --profile "bogus"/);
    expect(parseProfile("minimal")).toBe("minimal");
    expect(parseProfile("full")).toBe("full");
  });

  describe("CLI re-run semantics", () => {
    const run = (...extra: string[]) =>
      spawnSync(
        process.execPath,
        ["--import", "tsx", "src/cli.ts", "init", target, "--yes", ...extra],
        { cwd: PACKAGE_DIR, encoding: "utf8", timeout: 60_000 },
      );

    it("a plain re-run without --profile keeps the previously installed profile", () => {
      expect(run("--profile", "minimal").status).toBe(0);
      const second = run();
      expect(second.status, second.stderr).toBe(0);
      expect(second.stdout).toContain("profile: minimal");
      expect(
        existsSync(join(target, ".claude", "agents", "task-slicer.md")),
      ).toBe(false);
      const manifest = JSON.parse(
        readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
      );
      expect(manifest.profile).toBe("minimal");
    });

    it("an explicit --profile overrides the previously installed profile", () => {
      expect(run("--profile", "minimal").status).toBe(0);
      const second = run("--profile", "full");
      expect(second.status, second.stderr).toBe(0);
      expect(
        existsSync(join(target, ".claude", "agents", "task-slicer.md")),
      ).toBe(true);
      const manifest = JSON.parse(
        readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
      );
      expect(manifest.profile).toBe("full");
    });

    it("rejects an unknown --profile value non-zero, with a clear message on stderr", () => {
      const result = run("--profile", "bogus");
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('Unknown --profile "bogus"');
    });
  });
});

/**
 * A manifest written before profiles existed (or hand-corrupted to drop the
 * field) must fall back to `full`, not `minimal` — a pre-profile install
 * always put down every role, so silently narrowing it on the next re-run
 * would delete-by-omission roles the operator never asked to drop. This is
 * the CLI-path counterpart to the "survives a malformed hand-written
 * manifest" test above: that test never checks which profile got installed
 * (its pre-fix baseline already has all four agent files on disk from an
 * earlier good run, so a wrong `minimal` fallback would go undetected — the
 * loop over `rolesForProfile` only adds files, it never deletes one for a
 * role that fell out of profile). This test starts from a target that has
 * never been through a real `full` install, so the fallback's chosen
 * profile is the only thing that can explain which agent files appear.
 */
describe("manifest missing the profile field (pre-profile-era manifest)", () => {
  it("falls back to full, not minimal, installing all four agent files on re-run without --profile", () => {
    const manifestPath = join(target, ".ai", "workflow", "manifest.json");
    mkdirSync(join(target, ".ai", "workflow"), { recursive: true });
    writeFileSync(
      manifestPath,
      `${JSON.stringify(
        {
          kit: "orchestrator-workflow",
          version: "0.14.0",
          harnesses: ["claude"],
          models: DEFAULT_MODELS,
          files: {},
        },
        null,
        2,
      )}\n`,
    );

    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", "init", target, "--yes"],
      { cwd: PACKAGE_DIR, encoding: "utf8", timeout: 60_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("profile: full");

    for (const role of ROLES) {
      expect(
        existsSync(join(target, ".claude", "agents", `${role}.md`)),
        `${role}.md should exist under the full-profile fallback`,
      ).toBe(true);
    }

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest.profile).toBe("full");
  });
});

describe("an existing manifest that cannot be used stops the install", () => {
  const manifestPath = () => join(target, ".ai", "workflow", "manifest.json");
  // A changed model, so an install that went ahead would rewrite files.
  const changed = (force: boolean) => ({
    ...defaultOptions(),
    models: { ...DEFAULT_MODELS, implementer: "haiku" },
    force,
  });
  const refusal = (force: boolean): ManifestUnreadableError => {
    try {
      runInit(changed(force));
    } catch (error) {
      expect(error).toBeInstanceOf(ManifestUnreadableError);
      return error as ManifestUnreadableError;
    }
    throw new Error("the install went ahead");
  };
  const expectRefusal = (reason: string, words: string) => {
    const before = snapshot(target);
    for (const force of [false, true]) {
      const error = refusal(force);
      expect(error.reason).toBe(reason);
      expect(error.message).toContain(
        `Unreadable install manifest ${manifestPath()}: ${words}`,
      );
      expect(error.message).toContain(
        "Restore it from git, or move it aside and run init or apply again; moving it aside loses the recorded pin, routing and file list.",
      );
    }
    expect(snapshot(target)).toEqual(before);
  };

  it.each([
    ["truncated", '{\n  "kit": "orchestr', "not-json", "it is not valid JSON"],
    [
      "in a merge conflict",
      '<<<<<<< ours\n{"kit":"orchestrator-workflow"}\n=======\n{}\n>>>>>>> theirs\n',
      "not-json",
      "it is not valid JSON",
    ],
    ["empty", "", "not-json", "it is not valid JSON"],
    ["an array", "[]", "not-an-object", "it does not hold a JSON object"],
    ["null", "null", "not-an-object", "it does not hold a JSON object"],
    ["a number", "7", "not-an-object", "it does not hold a JSON object"],
    [
      "another kit's",
      '{"kit":"some-other-tool"}',
      "foreign-kit",
      "its `kit` names something other than orchestrator-workflow",
    ],
    ["without a kit name", '{"files":{}}', "no-kit", "it has no `kit` name"],
  ])("a manifest that is %s", (_label, content, reason, words) => {
    runInit(defaultOptions());
    writeFileSync(manifestPath(), content);
    expectRefusal(reason, words);
  });

  it("a directory at the manifest's path", () => {
    runInit(defaultOptions());
    rmSync(manifestPath());
    mkdirSync(manifestPath());
    expectRefusal("not-a-file", "it is not a regular file");
  });

  it("a manifest over the read limit", () => {
    runInit(defaultOptions());
    truncateSync(manifestPath(), 8 * 1024 * 1024 + 1);
    expectRefusal(
      "too-large",
      "it is over the read limit of 8388608 bytes (8 MiB)",
    );
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([
    ["the manifest file", manifestPath],
    ["the manifest's directory", () => join(target, ".ai", "workflow")],
  ])("%s without access rights", (_label, locked) => {
    runInit(defaultOptions());
    const before = snapshot(target);
    const mode = statSync(locked()).mode;
    chmodSync(locked(), 0o000);
    try {
      for (const force of [false, true]) {
        const error = refusal(force);
        expect(error.reason).toBe("cannot-read");
        expect(error.message).toContain(
          `${manifestPath()}: it cannot be read (EACCES)`,
        );
      }
    } finally {
      chmodSync(locked(), mode);
    }
    expect(snapshot(target)).toEqual(before);
  });

  // Through the CLI and with a timeout: opening a named pipe would block.
  it.skipIf(process.platform === "win32").each([
    ["the manifest's path", manifestPath, [".ai"]],
    ["AGENTS.md", () => join(target, "AGENTS.md"), [".ai", "AGENTS.md"]],
  ])(
    "a named pipe at %s ends init with exit 1",
    (_label, pipe, left) => {
      mkdirSync(join(target, ".ai", "workflow"), { recursive: true });
      execFileSync("mkfifo", [pipe()]);
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", "src/cli.ts", "init", target, "--yes"],
        { cwd: PACKAGE_DIR, encoding: "utf8", timeout: 30_000 },
      );
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("is not a regular file");
      expect(readdirSync(target).sort()).toEqual(left);
      expect(readdirSync(join(target, ".ai"))).toEqual(["workflow"]);
    },
    40_000,
  );
});

describe("the manifest is replaced atomically", () => {
  const workflowDir = () => join(target, ".ai", "workflow");
  const manifestPath = () => join(workflowDir(), "manifest.json");
  const changed = () => ({
    ...defaultOptions(),
    models: { ...DEFAULT_MODELS, implementer: "haiku" },
  });

  it("puts a new file in place, keeps the mode and leaves no temporary file", () => {
    runInit(defaultOptions());
    chmodSync(manifestPath(), 0o640);
    const inode = statSync(manifestPath()).ino;

    runInit(changed());

    const manifest = JSON.parse(readFileSync(manifestPath(), "utf8"));
    expect(manifest.models).toMatchObject({ implementer: "haiku" });
    expect(statSync(manifestPath()).ino).not.toBe(inode);
    if (process.platform !== "win32") {
      expect(statSync(manifestPath()).mode & 0o777).toBe(0o640);
    }
    expect(readdirSync(workflowDir()).sort()).toEqual([
      "manifest.json",
      "templates",
    ]);
  });

  it.each([
    ["the old file", true],
    ["no manifest on a fresh target", false],
  ])(
    "leaves %s and no temporary file when the write fails",
    async (_label, installed) => {
      if (installed) runInit(defaultOptions());
      const before = installed
        ? readFileSync(manifestPath(), "utf8")
        : undefined;
      vi.resetModules();
      vi.doMock("node:fs", async (importOriginal) => ({
        ...(await importOriginal<typeof import("node:fs")>()),
        renameSync: () => {
          throw new Error("ENOSPC: no space left on device");
        },
      }));
      try {
        const failing = await import("../src/init.js");
        expect(() => failing.runInit(changed())).toThrow(/ENOSPC/);
      } finally {
        vi.doUnmock("node:fs");
        vi.resetModules();
      }
      expect(
        existsSync(manifestPath())
          ? readFileSync(manifestPath(), "utf8")
          : undefined,
      ).toBe(before);
      expect(readdirSync(workflowDir()).sort()).toEqual([
        ...(installed ? ["manifest.json"] : []),
        "templates",
      ]);
    },
  );
});

describe("profile downgrade (full -> minimal) leaves a note about untracked role files", () => {
  it("reports a note naming the now-untracked task-slicer/explorer files and how to remove them", () => {
    runInit({
      targetDir: target,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
      profile: "full",
    });

    const report = runInit({
      targetDir: target,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
      profile: "minimal",
    });

    const claudeTaskSlicer = join(".claude", "agents", "task-slicer.md");
    const claudeExplorer = join(".claude", "agents", "explorer.md");
    expect(report.notes.some((note) => note.includes(claudeTaskSlicer))).toBe(
      true,
    );
    expect(report.notes.some((note) => note.includes(claudeExplorer))).toBe(
      true,
    );
    expect(
      report.notes.some((note) =>
        note.includes("orchestrator-workflow uninstall"),
      ),
    ).toBe(true);

    // The files themselves are untouched (not deleted), only untracked.
    expect(existsSync(join(target, claudeTaskSlicer))).toBe(true);
    expect(existsSync(join(target, claudeExplorer))).toBe(true);
  });

  it("does not repeat the note on a later no-op re-run at the same (minimal) profile", () => {
    runInit({
      targetDir: target,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
      profile: "full",
    });
    runInit({
      targetDir: target,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
      profile: "minimal",
    });
    const again = runInit({
      targetDir: target,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
      profile: "minimal",
    });
    expect(again.notes).toEqual([]);
  });

  it("uninstall after a downgrade completes without error; the untracked leftovers survive it", () => {
    runInit({
      targetDir: target,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
      profile: "full",
    });
    runInit({
      targetDir: target,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
      profile: "minimal",
    });

    expect(() => runUninstall({ targetDir: target })).not.toThrow();
    // task-slicer.md/explorer.md are no longer in the manifest's file
    // ledger, so uninstall (which only removes what it can still find
    // there) leaves them in place.
    expect(
      existsSync(join(target, ".claude", "agents", "task-slicer.md")),
    ).toBe(true);
    expect(existsSync(join(target, ".claude", "agents", "explorer.md"))).toBe(
      true,
    );
  });

  it("with tiers on, the downgrade note also covers the dropped roles' variant files", () => {
    runInit({
      targetDir: target,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
      profile: "full",
      tiers: true,
    });

    const report = runInit({
      targetDir: target,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
      profile: "minimal",
      tiers: true,
    });

    // explorer and task-slicer each get one note for their base file plus
    // one note per non-default tier (low, high — medium is their own
    // DEFAULT_TIER and never gets a variant file): 1 + 2 notes per role.
    // advisor (added 0.21.0, full-profile-only) is a third dropped role: its
    // only non-default tier is xhigh (its DEFAULT_TIER is high), so it
    // contributes 1 + 1 notes. (3+3+2) notes, 1 harness = 8 notes total.
    expect(report.notes.length).toBe(8);
    for (const role of ["explorer", "task-slicer", "advisor"] as const) {
      const basePath = join(".claude", "agents", `${role}.md`);
      expect(report.notes.some((note) => note.includes(basePath))).toBe(true);
      for (const tier of ROLE_TIERS[role]) {
        if (tier === DEFAULT_TIER[role]) continue;
        const variantPath = join(".claude", "agents", `${role}-${tier}.md`);
        expect(
          report.notes.some((note) => note.includes(variantPath)),
          variantPath,
        ).toBe(true);
      }
    }

    // The variant files themselves are untouched, only untracked, same as
    // the base files above.
    expect(
      existsSync(join(target, ".claude", "agents", "explorer-low.md")),
    ).toBe(true);
  });
});

/**
 * Review round 2 (R2-M2): both leftover-note loops above previously derived
 * their note set from `ROLE_TIERS`/`options.harnesses` rather than from what
 * the previous install actually wrote (`previous.files`/`previous.harnesses`).
 * That produced two distinct wrong outcomes the profile-downgrade tests above
 * never exercised (they never combine tiers with an unresolved opencode
 * catalog, and never change the harness selection between runs): a phantom
 * note for a variant file that was never written (opencode + an unresolved
 * tier-class catalog, where the M1 guard already skips the write), and a
 * missing note for a real leftover whose harness was dropped from
 * `options.harnesses` this run even though its files are still on disk. Both
 * cases are exercised directly here.
 */
describe("leftover notes are ledger-driven, not enumeration-driven (review round 2, R2-M2)", () => {
  it("opencode + unresolved tier-class models (0 variant files ever written): turning tiers off emits exactly 0 leftover notes", () => {
    runInit({
      targetDir: target,
      harnesses: ["opencode"],
      models: { ...DEFAULT_MODELS },
      profile: "full",
      tiers: true,
      // opencodeClassModels omitted entirely: every class is unresolved,
      // so the M1 unresolved-class guard writes zero tier-variant files and
      // records zero of them in the manifest's file ledger.
    });

    const report = runInit({
      targetDir: target,
      harnesses: ["opencode"],
      models: { ...DEFAULT_MODELS },
      profile: "full",
      tiers: false,
    });

    expect(report.notes).toEqual([]);
  });

  it("a claude install with tiers on, then a re-run switching to --harness opencode --no-tiers: the real .claude variant leftovers are named (not the never-installed .opencode harness)", () => {
    runInit({
      targetDir: target,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
      profile: "full",
      tiers: true,
    });

    const report = runInit({
      targetDir: target,
      harnesses: ["opencode"],
      models: { ...DEFAULT_MODELS },
      profile: "full",
      tiers: false,
    });

    for (const role of ["explorer", "task-slicer"] as const) {
      for (const tier of ["low", "high"] as const) {
        const variantPath = join(".claude", "agents", `${role}-${tier}.md`);
        expect(
          report.notes.some((note) => note.includes(variantPath)),
          variantPath,
        ).toBe(true);
      }
    }
    for (const tier of ["low", "high", "xhigh"] as const) {
      const variantPath = join(".claude", "agents", `implementer-${tier}.md`);
      expect(
        report.notes.some((note) => note.includes(variantPath)),
        variantPath,
      ).toBe(true);
    }
    for (const tier of ["medium", "xhigh"] as const) {
      const variantPath = join(".claude", "agents", `reviewer-${tier}.md`);
      expect(
        report.notes.some((note) => note.includes(variantPath)),
        variantPath,
      ).toBe(true);
    }
    // The .opencode harness was only just added this run and was never
    // previously installed, so it must not contribute any leftover note.
    expect(report.notes.every((note) => !note.includes(".opencode"))).toBe(
      true,
    );
  });
});

/**
 * Review round 3 (R3-L1): the R2-M2 describe block above proved the
 * `previous.files`-gate on the *tiers-off* leftover-note loop
 * (`previous.tiers && !tiers`, init.ts:409-425) is what stops phantom notes
 * for never-written variant files, but its own mutation probe only ever
 * exercised that one loop. The sibling `previous.files[variantPath] !==
 * undefined` gate inside the *full -> minimal profile-downgrade* loop's
 * tier-variant sub-loop (init.ts ~393) was left completely untested: on
 * HEAD it behaves correctly, but a mutant that always pushes the note
 * (`if (true)`) survived the full suite. This test closes that gap
 * directly, combining an opencode install whose tier-class models never
 * resolved (so the M1 guard wrote zero variant files) with a full ->
 * minimal downgrade that still has tiers on, the one combination that can
 * tell "gated on the ledger" apart from "gated on nothing" for this
 * specific sub-loop.
 */
describe("profile-downgrade variant-file notes are ledger-driven too (review round 3, R3-L1)", () => {
  it("opencode + tiers on + unresolved tier-class models (0 variant files ever written), then full -> minimal with tiers still on: exactly the three dropped roles' base-file notes, no phantom variant notes", () => {
    runInit({
      targetDir: target,
      harnesses: ["opencode"],
      models: { ...DEFAULT_MODELS },
      profile: "full",
      tiers: true,
      // opencodeClassModels omitted entirely: every tier class is
      // unresolved, so the M1 guard skips every opencode variant write;
      // only the 5 base .opencode/agents/<role>.md files land on disk and
      // in the manifest's file ledger.
    });

    const report = runInit({
      targetDir: target,
      harnesses: ["opencode"],
      models: { ...DEFAULT_MODELS },
      profile: "minimal",
      tiers: true,
    });

    // 3 dropped roles (explorer, task-slicer, advisor since 0.21.0), each
    // contributing exactly one base-file note.
    expect(report.notes.length).toBe(3);
    for (const role of ["explorer", "task-slicer", "advisor"] as const) {
      const basePath = join(".opencode", "agents", `${role}.md`);
      expect(report.notes.some((note) => note.includes(basePath))).toBe(true);
    }
    // No variant-file note for either dropped role's low/high tier: those
    // files were never written in the first place, so a ledger-driven gate
    // must not mention them.
    expect(
      report.notes.every(
        (note) => !note.includes("-low.md") && !note.includes("-high.md"),
      ),
    ).toBe(true);
  });
});

describe("kit-owned file conflicts", () => {
  it("keeps local edits without --force and reports them", () => {
    runInit(defaultOptions());
    const template = join(target, ".ai", "workflow", "templates", "00-goal.md");
    writeFileSync(template, "locally changed\n");

    const report = runInit(defaultOptions());
    expect(report.conflicted).toContain(template);
    expect(readFileSync(template, "utf8")).toBe("locally changed\n");
  });

  it("overwrites local edits with --force", () => {
    runInit(defaultOptions());
    const template = join(target, ".ai", "workflow", "templates", "00-goal.md");
    writeFileSync(template, "locally changed\n");

    const report = runInit({ ...defaultOptions(), force: true });
    expect(report.updated).toContain(template);
    expect(readFileSync(template, "utf8")).toContain("# Goal");
  });
});

describe("input validation", () => {
  it("rejects unknown roles and unsafe model ids in --models", () => {
    expect(() => parseModelsSpec("builder=sonnet", DEFAULT_MODELS)).toThrow(
      /Unknown role/,
    );
    expect(() => parseModelsSpec('reviewer="opus: x"', DEFAULT_MODELS)).toThrow(
      /Invalid model id/,
    );
  });

  it("rejects a target that is a file, with a precise message", () => {
    const file = join(target, "somefile");
    writeFileSync(file, "x\n");
    expect(() => runInit({ ...defaultOptions(), targetDir: file })).toThrow(
      /Target is not a directory/,
    );
  });
});

describe("harness detection", () => {
  it("detects harnesses from their marker files and dirs", () => {
    expect(detectHarnesses(target)).toEqual([]);
    writeFileSync(join(target, "CLAUDE.md"), "x\n");
    writeFileSync(join(target, "opencode.json"), "{}\n");
    expect(detectHarnesses(target)).toEqual(["claude", "opencode"]);
  });
});

describe("cli smoke", () => {
  it("init --yes runs non-interactively and installs", () => {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/cli.ts",
        "init",
        target,
        "--yes",
        "--harness",
        "claude",
      ],
      { cwd: PACKAGE_DIR, encoding: "utf8", timeout: 60_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("No existing harness configs detected");
    expect(result.stdout).toContain("installed for: claude");
    expect(existsSync(join(target, ".ai", "workflow", "manifest.json"))).toBe(
      true,
    );
    expect(statSync(join(target, ".claude", "agents")).isDirectory()).toBe(
      true,
    );
  });

  it("a plain re-run keeps the previously chosen models", () => {
    const run = (...extra: string[]) =>
      spawnSync(
        process.execPath,
        ["--import", "tsx", "src/cli.ts", "init", target, "--yes", ...extra],
        { cwd: PACKAGE_DIR, encoding: "utf8", timeout: 60_000 },
      );
    expect(run("--models", "implementer=haiku").status).toBe(0);
    const second = run();
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("Found existing install");
    expect(second.stdout).not.toContain("Conflicts");

    const manifest = JSON.parse(
      readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
    );
    expect(manifest.models.implementer).toBe("haiku");
    expect(
      readFileSync(join(target, ".claude", "agents", "implementer.md"), "utf8"),
    ).toContain("model: haiku");
  });
});

describe("templates-only mode (harnesses: [])", () => {
  it("writes only .ai/workflow/** and .ai/runs/.gitkeep; manifest harnesses [] and files limited to those paths", () => {
    runInit({
      targetDir: target,
      harnesses: [],
      models: { ...DEFAULT_MODELS },
    });

    const written = [...snapshot(target).keys()]
      .map((p) => p.slice(target.length + 1))
      .sort();
    expect(written).toEqual([
      join(".ai", "runs", ".gitkeep"),
      join(".ai", "workflow", "manifest.json"),
      join(".ai", "workflow", "templates", "00-goal.md"),
      join(".ai", "workflow", "templates", "01-plan.md"),
      join(".ai", "workflow", "templates", "02-tasks.md"),
      join(".ai", "workflow", "templates", "03-decisions.md"),
      join(".ai", "workflow", "templates", "04-implementation-summary.md"),
      join(".ai", "workflow", "templates", "05-review-findings.md"),
      join(".ai", "workflow", "templates", "06-handoff.md"),
    ]);
    expect(existsSync(join(target, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(target, "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(target, ".claude"))).toBe(false);
    expect(existsSync(join(target, ".codex"))).toBe(false);
    expect(existsSync(join(target, ".agents"))).toBe(false);
    expect(existsSync(join(target, ".opencode"))).toBe(false);

    const manifest = JSON.parse(
      readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
    );
    expect(manifest.harnesses).toEqual([]);
    expect(Object.keys(manifest.files).sort()).toEqual([
      join(".ai", "runs", ".gitkeep"),
      join(".ai", "workflow", "templates", "00-goal.md"),
      join(".ai", "workflow", "templates", "01-plan.md"),
      join(".ai", "workflow", "templates", "02-tasks.md"),
      join(".ai", "workflow", "templates", "03-decisions.md"),
      join(".ai", "workflow", "templates", "04-implementation-summary.md"),
      join(".ai", "workflow", "templates", "05-review-findings.md"),
      join(".ai", "workflow", "templates", "06-handoff.md"),
    ]);
    // profile/tiers still recorded (as given, or defaults) even with no
    // harness selected.
    expect(manifest.profile).toBe("full");
    expect(manifest.tiers).toBe(false);
  });

  it("re-running with harnesses: [] is idempotent (byte-identical templates, manifest untouched)", () => {
    runInit({
      targetDir: target,
      harnesses: [],
      models: { ...DEFAULT_MODELS },
    });
    const before = snapshot(target);

    const report = runInit({
      targetDir: target,
      harnesses: [],
      models: { ...DEFAULT_MODELS },
    });

    expect(report.written).toEqual([]);
    expect(report.updated.length).toBe(0);
    expect(report.conflicted).toEqual([]);
    const after = snapshot(target);
    expect(after).toEqual(before);
  });

  it("a subsequent run with --harness claude adds the harness files and manifest entries without touching the already-installed templates", () => {
    runInit({
      targetDir: target,
      harnesses: [],
      models: { ...DEFAULT_MODELS },
    });
    const templatesBefore = new Map(
      [...snapshot(target)].filter(([path]) =>
        path.includes(join(".ai", "workflow", "templates")),
      ),
    );
    const gitkeepBefore = readFileSync(
      join(target, ".ai", "runs", ".gitkeep"),
      "utf8",
    );
    const manifestBefore = JSON.parse(
      readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
    );

    const report = runInit({
      targetDir: target,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
    });

    // Templates and .gitkeep are unchanged (not in written/updated, and
    // byte-identical on disk).
    for (const path of templatesBefore.keys()) {
      expect(report.written).not.toContain(path);
      expect(report.updated).not.toContain(path);
    }
    const templatesAfter = new Map(
      [...snapshot(target)].filter(([path]) =>
        path.includes(join(".ai", "workflow", "templates")),
      ),
    );
    expect(templatesAfter).toEqual(templatesBefore);
    expect(readFileSync(join(target, ".ai", "runs", ".gitkeep"), "utf8")).toBe(
      gitkeepBefore,
    );

    // Harness files and AGENTS.md are now present.
    expect(existsSync(join(target, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(target, "CLAUDE.md"))).toBe(true);
    expect(statSync(join(target, ".claude", "agents")).isDirectory()).toBe(
      true,
    );

    const manifest = JSON.parse(
      readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
    );
    expect(manifest.harnesses).toEqual(["claude"]);
    // The template/gitkeep entries in the file ledger are unchanged too
    // (same hash before and after the harness was added).
    for (const [path, hash] of Object.entries(manifestBefore.files) as [
      string,
      string,
    ][]) {
      expect(manifest.files[path]).toBe(hash);
    }
  });

  it("a subsequent run with harnesses: [] over a claude install leaves the harness files on disk but untracks them, with a note per file (F3)", () => {
    runInit({
      targetDir: target,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
    });
    const claudeFilesBefore = [...snapshot(target).keys()]
      .map((p) => p.slice(target.length + 1))
      .filter((p) => p.startsWith(".claude" + sep));
    // SKILL.md, 10 shipped references, and the 5 default-profile role files.
    expect(claudeFilesBefore.length).toBe(16);

    const report = runInit({
      targetDir: target,
      harnesses: [],
      models: { ...DEFAULT_MODELS },
    });

    // The harness files are left in place, not deleted.
    for (const relativePath of claudeFilesBefore) {
      expect(existsSync(join(target, relativePath))).toBe(true);
    }
    // AGENTS.md/CLAUDE.md are also left in place.
    expect(existsSync(join(target, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(target, "CLAUDE.md"))).toBe(true);

    // manifest.files has exactly the 8 template paths: the harness files
    // (and AGENTS.md/CLAUDE.md, which were never ledger-tracked to begin
    // with) dropped out of the ledger.
    const manifest = JSON.parse(
      readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
    );
    expect(manifest.harnesses).toEqual([]);
    expect(Object.keys(manifest.files).sort()).toEqual([
      join(".ai", "runs", ".gitkeep"),
      join(".ai", "workflow", "templates", "00-goal.md"),
      join(".ai", "workflow", "templates", "01-plan.md"),
      join(".ai", "workflow", "templates", "02-tasks.md"),
      join(".ai", "workflow", "templates", "03-decisions.md"),
      join(".ai", "workflow", "templates", "04-implementation-summary.md"),
      join(".ai", "workflow", "templates", "05-review-findings.md"),
      join(".ai", "workflow", "templates", "06-handoff.md"),
    ]);

    // A note names every dropped harness file, plus AGENTS.md/CLAUDE.md.
    for (const relativePath of claudeFilesBefore) {
      expect(
        report.notes.some(
          (note) =>
            note.startsWith(`${relativePath}: `) &&
            note.includes("now untracked after --harness dropped claude"),
        ),
      ).toBe(true);
    }
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      expect(
        report.notes.some(
          (note) =>
            note.startsWith(`${name}: `) &&
            note.includes("now untracked after --harness dropped to none"),
        ),
      ).toBe(true);
    }
  });

  it('--harness none end to end: prints "templates only", writes no AGENTS.md/CLAUDE.md/harness dirs', () => {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/cli.ts",
        "init",
        target,
        "--yes",
        "--harness",
        "none",
      ],
      { cwd: PACKAGE_DIR, encoding: "utf8", timeout: 60_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("templates only");
    expect(result.stdout).not.toContain("installed for: ");
    expect(existsSync(join(target, ".ai", "workflow", "manifest.json"))).toBe(
      true,
    );
    expect(existsSync(join(target, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(target, ".claude"))).toBe(false);

    const manifest = JSON.parse(
      readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
    );
    expect(manifest.harnesses).toEqual([]);
  });

  it("--harness none,claude is a usage error (exit non-zero, clear message)", () => {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/cli.ts",
        "init",
        target,
        "--yes",
        "--harness",
        "none,claude",
      ],
      { cwd: PACKAGE_DIR, encoding: "utf8", timeout: 60_000 },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr + result.stdout).toContain(
      "templates-only mode and cannot be combined",
    );
    expect(existsSync(join(target, ".ai", "workflow", "manifest.json"))).toBe(
      false,
    );
  });

  it("a plain re-run (no --harness) after --harness none stays templates-only, even with a harness config now present on disk", () => {
    const run = (...extra: string[]) =>
      spawnSync(
        process.execPath,
        ["--import", "tsx", "src/cli.ts", "init", target, "--yes", ...extra],
        { cwd: PACKAGE_DIR, encoding: "utf8", timeout: 60_000 },
      );
    expect(run("--harness", "none").status).toBe(0);

    // Simulate a harness config showing up on disk after the templates-only
    // install (e.g. hand-authored, or from an unrelated tool), which would
    // otherwise be picked up by detection.
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "CLAUDE.md"), "unrelated file\n");

    const second = run();
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("templates only");
    expect(existsSync(join(target, ".claude"))).toBe(false);

    const manifest = JSON.parse(
      readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
    );
    expect(manifest.harnesses).toEqual([]);
  });
});

describe("tier variants (`--tiers`)", () => {
  it("a legacy manifest with no tiers field defaults to false and renders like the no-tiers baseline", () => {
    const manifestPath = join(target, ".ai", "workflow", "manifest.json");
    mkdirSync(join(target, ".ai", "workflow"), { recursive: true });
    writeFileSync(
      manifestPath,
      `${JSON.stringify(
        {
          kit: "orchestrator-workflow",
          version: "0.18.0",
          harnesses: ["claude"],
          models: DEFAULT_MODELS,
          profile: "full",
          files: {},
        },
        null,
        2,
      )}\n`,
    );

    runInit(defaultOptions());

    // 5 roles since 0.21.0 (advisor added, full-profile-only).
    const agents = readdirSync(join(target, ".claude", "agents")).sort();
    expect(agents).toEqual([
      "advisor.md",
      "explorer.md",
      "implementer.md",
      "reviewer.md",
      "task-slicer.md",
    ]);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest.tiers).toBe(false);

    // Content assertion, not just the file-set check above: pins the exact
    // current default-file frontmatter shape (five lines, `effort: medium`
    // pinned unconditionally since the 0.22.0 default-effort-pin change) so
    // a change to composeClaudeAgent cannot silently alter the legacy
    // (tiers-off) render path without failing here.
    const explorer = readFileSync(
      join(target, ".claude", "agents", "explorer.md"),
      "utf8",
    );
    const frontmatterMatch = explorer.match(/^---\n([\s\S]*?)\n---\n/);
    expect(
      frontmatterMatch,
      "explorer.md has no frontmatter block",
    ).toBeTruthy();
    const frontmatterLines = (frontmatterMatch as RegExpMatchArray)[1].split(
      "\n",
    );
    expect(frontmatterLines).toEqual([
      "name: explorer",
      expect.stringMatching(/^description: "/),
      "model: sonnet",
      "effort: medium",
      "disallowedTools: Edit, Write, NotebookEdit",
    ]);
  });

  it("default agent files are byte-identical whether tiers is on or off (0.22.0 pinned-default-effort invariant)", () => {
    // The pinned default effort (`tierDef(role, DEFAULT_TIER[role]).effort`) is
    // decided inside composeClaudeAgent/composeOpencodeAgent themselves and
    // does not read the `tiers` flag at all, so every role's default
    // (unsuffixed) file must render byte-identically regardless of whether
    // `--tiers` also renders sibling variant files alongside it. This is
    // the acceptance test for that invariant, not just an inference from
    // reading the source: two separate targets, one with tiers off and one
    // with tiers on, are diffed file by file for both harnesses.
    //
    // `opencodeModels` supplies anthropic-resolved ids (the same pattern the
    // "opencode default files: reviewer/advisor get variant: high..." test
    // below uses) rather than leaving it unset: a bare alias resolves to
    // `undefined` via `opencodeModelValue`, which would make the opencode
    // half of this comparison vacuous (neither side ever gets a `model:` or
    // effort line, so the byte-diff cannot actually exercise the pin). With
    // a resolved model, reviewer/advisor's `variant: high` line participates
    // in the diff for real.
    const targetTiersOff = mkdtempSync(join(tmpdir(), "ow-tiers-off-"));
    const targetTiersOn = mkdtempSync(join(tmpdir(), "ow-tiers-on-"));
    const opencodeModels = {
      explorer: "anthropic/claude-sonnet-4-6",
      "task-slicer": "anthropic/claude-sonnet-4-6",
      implementer: "anthropic/claude-sonnet-4-6",
      reviewer: "anthropic/claude-opus-4-8",
      advisor: "anthropic/claude-opus-4-8",
    };
    try {
      runInit({
        ...defaultOptions(),
        targetDir: targetTiersOff,
        harnesses: ["claude", "opencode"],
        profile: "full",
        opencodeModels,
        tiers: false,
      });
      runInit({
        ...defaultOptions(),
        targetDir: targetTiersOn,
        harnesses: ["claude", "opencode"],
        profile: "full",
        opencodeModels,
        tiers: true,
      });
      for (const role of ROLES) {
        for (const [harnessDir] of [[".claude"], [".opencode"]] as const) {
          const relativePath = join(harnessDir, "agents", `${role}.md`);
          const off = readFileSync(join(targetTiersOff, relativePath), "utf8");
          const on = readFileSync(join(targetTiersOn, relativePath), "utf8");
          expect(on, `${relativePath} differs between tiers on/off`).toBe(off);
        }
      }
      // Sanity check that the comparison above is not accidentally vacuous:
      // reviewer/advisor's opencode default file must actually carry the
      // resolved model and its `variant: high` effort line on both targets.
      for (const targetDir of [targetTiersOff, targetTiersOn]) {
        for (const role of ["reviewer", "advisor"] as const) {
          const rendered = readFileSync(
            join(targetDir, ".opencode", "agents", `${role}.md`),
            "utf8",
          );
          expect(rendered).toContain("model: anthropic/claude-opus-4-8");
          expect(rendered).toContain("variant: high");
        }
      }
    } finally {
      rmSync(targetTiersOff, { recursive: true, force: true });
      rmSync(targetTiersOn, { recursive: true, force: true });
    }
  });

  it("tiers=true, claude, full profile: exactly 15 agent files with the right model/effort per variant", () => {
    runInit({ ...defaultOptions(), profile: "full", tiers: true });

    // 13 -> 15 since 0.21.0: advisor adds its own default file plus one
    // xhigh variant (its only non-default tier; DEFAULT_TIER["advisor"] is
    // "high").
    const agents = readdirSync(join(target, ".claude", "agents")).sort();
    expect(agents.length).toBe(15);

    // Dedicated anti-downgrade check: the reviewer default file must still
    // be opus with its own pinned default effort (`high`, from
    // DEFAULT_TIER.reviewer), unaffected by tiers being on.
    const reviewer = readFileSync(
      join(target, ".claude", "agents", "reviewer.md"),
      "utf8",
    );
    expect(reviewer).toContain("model: opus");
    expect(reviewer).toContain("effort: high");

    const explorerLow = readFileSync(
      join(target, ".claude", "agents", "explorer-low.md"),
      "utf8",
    );
    expect(explorerLow).toContain("model: haiku");
    expect(explorerLow).toContain("effort: low");
    expect(explorerLow).toContain("disallowedTools: Edit, Write, NotebookEdit");

    const implementerXhigh = readFileSync(
      join(target, ".claude", "agents", "implementer-xhigh.md"),
      "utf8",
    );
    expect(implementerXhigh).toContain("model: fable");
    expect(implementerXhigh).toContain("effort: high");

    // advisor's default file is fable with its own pinned default effort
    // (`high`, from DEFAULT_TIER.advisor), same anti-downgrade shape as
    // reviewer above.
    const advisor = readFileSync(
      join(target, ".claude", "agents", "advisor.md"),
      "utf8",
    );
    expect(advisor).toContain("model: fable");
    expect(advisor).toContain("effort: high");
    expect(advisor).toContain("disallowedTools: Edit, Write, NotebookEdit");

    // advisor's only variant is xhigh (DEFAULT_TIER["advisor"] is "high",
    // so no advisor-high.md is ever rendered — see the next test).
    const advisorXhigh = readFileSync(
      join(target, ".claude", "agents", "advisor-xhigh.md"),
      "utf8",
    );
    expect(advisorXhigh).toContain("model: fable");
    expect(advisorXhigh).toContain("effort: xhigh");
    expect(advisorXhigh).toContain(
      "disallowedTools: Edit, Write, NotebookEdit",
    );
  });

  it("never renders a <role>-<defaultTier>.md variant; the file set is collision-free", () => {
    runInit({ ...defaultOptions(), profile: "full", tiers: true });
    const agents = new Set(readdirSync(join(target, ".claude", "agents")));

    expect(agents.has("explorer-medium.md")).toBe(false);
    expect(agents.has("task-slicer-medium.md")).toBe(false);
    expect(agents.has("implementer-medium.md")).toBe(false);
    expect(agents.has("reviewer-high.md")).toBe(false);
    // advisor's DEFAULT_TIER is "high" (its default file already IS the
    // high-effort variant), so advisor-high.md must never be rendered.
    expect(agents.has("advisor-high.md")).toBe(false);
    // 5 default files + 10 variants (explorer/task-slicer: 2 each,
    // implementer: 3, reviewer: 2, advisor: 1), no duplicates. 13 -> 15
    // since 0.21.0 (advisor added).
    expect(agents.size).toBe(15);
  });

  it("opencode default files: reviewer/advisor get variant: high on an anthropic-resolved model, the three medium-default roles get no effort field", () => {
    // The unsuffixed default file's effort line is keyed by the role's own
    // DEFAULT_TIER via opencodeEffortLine, the same dispatch the tier
    // variants use: a Claude-family model only carries a `variant:` field
    // for `high`/`xhigh`, so explorer/task-slicer/implementer (DEFAULT_TIER
    // "medium") get no effort field at all, matching the tiers-off,
    // no-effort-pin era output byte for byte on this axis.
    runInit({
      targetDir: target,
      harnesses: ["opencode"],
      models: { ...DEFAULT_MODELS },
      profile: "full",
      opencodeModels: {
        explorer: "anthropic/claude-sonnet-4-6",
        "task-slicer": "anthropic/claude-sonnet-4-6",
        implementer: "anthropic/claude-sonnet-4-6",
        reviewer: "anthropic/claude-opus-4-8",
        advisor: "anthropic/claude-opus-4-8",
      },
    });

    const reviewer = readFileSync(
      join(target, ".opencode", "agents", "reviewer.md"),
      "utf8",
    );
    expect(reviewer).toContain("model: anthropic/claude-opus-4-8");
    expect(reviewer).toContain("variant: high");

    const advisor = readFileSync(
      join(target, ".opencode", "agents", "advisor.md"),
      "utf8",
    );
    expect(advisor).toContain("model: anthropic/claude-opus-4-8");
    expect(advisor).toContain("variant: high");

    for (const role of ["explorer", "task-slicer", "implementer"] as const) {
      const rendered = readFileSync(
        join(target, ".opencode", "agents", `${role}.md`),
        "utf8",
      );
      expect(rendered).toContain("model: anthropic/claude-sonnet-4-6");
      expect(rendered).not.toMatch(/^variant:/m);
      expect(rendered).not.toContain("reasoningEffort");
    }
  });

  it("opencode default files: a non-Claude-family provider-qualified model gets a plain reasoningEffort: line keyed by the role's own DEFAULT_TIER", () => {
    // Mirrors the anthropic-resolved test above, but for the
    // non-Claude-family, non-Ollama branch of opencodeEffortLine: unlike the
    // Claude-family `variant:` field (which cannot express an effort below
    // `high`), a plain `reasoningEffort:` model can and does render the
    // medium-default roles' own pinned effort, not just reviewer/advisor's.
    runInit({
      targetDir: target,
      harnesses: ["opencode"],
      models: { ...DEFAULT_MODELS },
      profile: "full",
      opencodeModels: {
        explorer: "openai/gpt-5",
        "task-slicer": "openai/gpt-5",
        implementer: "openai/gpt-5",
        reviewer: "openai/gpt-5",
        advisor: "openai/gpt-5",
      },
    });

    for (const role of ["explorer", "task-slicer", "implementer"] as const) {
      const rendered = readFileSync(
        join(target, ".opencode", "agents", `${role}.md`),
        "utf8",
      );
      expect(rendered).toContain("model: openai/gpt-5");
      expect(rendered).toContain("reasoningEffort: medium");
      expect(rendered).not.toMatch(/^variant:/m);
    }

    for (const role of ["reviewer", "advisor"] as const) {
      const rendered = readFileSync(
        join(target, ".opencode", "agents", `${role}.md`),
        "utf8",
      );
      expect(rendered).toContain("model: openai/gpt-5");
      expect(rendered).toContain("reasoningEffort: high");
      expect(rendered).not.toMatch(/^variant:/m);
    }
  });

  it("opencode default files: an Ollama or provider-less resolved model gets no effort field at all", () => {
    // A *resolved* model (unlike the omitted-`model:` case elsewhere in this
    // file) that is neither Claude-family nor a provider-qualified non-Ollama
    // id still gets no effort field: opencodeEffortLine's `provider ===
    // "ollama"` and `provider === undefined` branches both return
    // `undefined`. Checked here against the default (unsuffixed) file, the
    // same dispatch tier variants already cover.
    runInit({
      targetDir: target,
      harnesses: ["opencode"],
      models: { ...DEFAULT_MODELS },
      profile: "full",
      opencodeModels: {
        explorer: "ollama/llama3",
        "task-slicer": "ollama/llama3",
        implementer: "ollama/llama3",
        reviewer: "no-provider-model",
        advisor: "no-provider-model",
      },
    });

    for (const role of ["explorer", "task-slicer", "implementer"] as const) {
      const rendered = readFileSync(
        join(target, ".opencode", "agents", `${role}.md`),
        "utf8",
      );
      expect(rendered).toContain("model: ollama/llama3");
      expect(rendered).not.toMatch(/^variant:/m);
      expect(rendered).not.toContain("reasoningEffort");
    }

    for (const role of ["reviewer", "advisor"] as const) {
      const rendered = readFileSync(
        join(target, ".opencode", "agents", `${role}.md`),
        "utf8",
      );
      expect(rendered).toContain("model: no-provider-model");
      expect(rendered).not.toMatch(/^variant:/m);
      expect(rendered).not.toContain("reasoningEffort");
    }
  });

  it("opencode: an anthropic-resolved class id gets variant: high/max on the high/xhigh tiers, none on low", () => {
    runInit({
      targetDir: target,
      harnesses: ["opencode"],
      models: { ...DEFAULT_MODELS },
      profile: "full",
      tiers: true,
      opencodeClassModels: {
        small: "anthropic/claude-haiku-4-5",
        medium: "anthropic/claude-sonnet-4-6",
        large: "anthropic/claude-opus-4-8",
        xlarge: "anthropic/claude-fable-5",
      },
    });

    const advisorMax = readFileSync(
      join(target, ".opencode", "agents", "advisor-xhigh.md"),
      "utf8",
    );
    expect(advisorMax).toContain("model: anthropic/claude-fable-5");
    expect(advisorMax).toContain("variant: max");

    // The reviewer xhigh variant runs the xlarge class at `high` effort.
    const reviewerXhigh = readFileSync(
      join(target, ".opencode", "agents", "reviewer-xhigh.md"),
      "utf8",
    );
    expect(reviewerXhigh).toContain("model: anthropic/claude-fable-5");
    expect(reviewerXhigh).toContain("variant: high");
    expect(reviewerXhigh).not.toContain("variant: max");

    const implementerHigh = readFileSync(
      join(target, ".opencode", "agents", "implementer-high.md"),
      "utf8",
    );
    expect(implementerHigh).toContain("model: anthropic/claude-sonnet-4-6");
    expect(implementerHigh).toContain("variant: high");

    // The implementer low tier runs the medium class at low effort.
    const implementerLow = readFileSync(
      join(target, ".opencode", "agents", "implementer-low.md"),
      "utf8",
    );
    expect(implementerLow).toContain("model: anthropic/claude-sonnet-4-6");
    expect(implementerLow).not.toMatch(/^variant:/m);
    expect(implementerLow).not.toContain("reasoningEffort");

    const explorerLow = readFileSync(
      join(target, ".opencode", "agents", "explorer-low.md"),
      "utf8",
    );
    expect(explorerLow).toContain("model: anthropic/claude-haiku-4-5");
    expect(explorerLow).not.toMatch(/^variant:/m);
  });

  it("opencode: an ollama-resolved class id gets no effort field", () => {
    runInit({
      targetDir: target,
      harnesses: ["opencode"],
      models: { ...DEFAULT_MODELS },
      profile: "full",
      tiers: true,
      opencodeClassModels: {
        small: "ollama/llama3",
        medium: "ollama/llama3",
        large: "ollama/llama3",
      },
    });

    const implementerHigh = readFileSync(
      join(target, ".opencode", "agents", "implementer-high.md"),
      "utf8",
    );
    expect(implementerHigh).toContain("model: ollama/llama3");
    expect(implementerHigh).not.toMatch(/^variant:/m);
    expect(implementerHigh).not.toContain("reasoningEffort");
  });

  it("opencode: a resolved class id with no provider prefix (no '/') gets a model: line but no effort field (review round 3, R3-L4)", () => {
    // opencodeEffortLine only looks up a provider by splitting on the
    // first "/"; an id with none resolves to `provider === undefined`, the
    // same no-effort-field outcome as Ollama, but via a distinct code path
    // (not the Ollama string check) that model-routing-reference.md's "Every
    // other non-Claude-family model" bullet previously implied did not exist.
    runInit({
      targetDir: target,
      harnesses: ["opencode"],
      models: { ...DEFAULT_MODELS },
      profile: "full",
      tiers: true,
      opencodeClassModels: {
        small: "local-model",
        medium: "local-model",
        large: "local-model",
      },
    });

    const implementerHigh = readFileSync(
      join(target, ".opencode", "agents", "implementer-high.md"),
      "utf8",
    );
    expect(implementerHigh).toContain("model: local-model");
    expect(implementerHigh).not.toMatch(/^variant:/m);
    expect(implementerHigh).not.toContain("reasoningEffort");
  });

  it("opencode: a non-anthropic, non-ollama resolved class id gets reasoningEffort", () => {
    runInit({
      targetDir: target,
      harnesses: ["opencode"],
      models: { ...DEFAULT_MODELS },
      profile: "full",
      tiers: true,
      opencodeClassModels: {
        small: "openrouter/some-small-model",
        medium: "openrouter/some-model",
        large: "openrouter/some-large-model",
      },
    });

    const implementerHigh = readFileSync(
      join(target, ".opencode", "agents", "implementer-high.md"),
      "utf8",
    );
    expect(implementerHigh).toContain("reasoningEffort: high");
    expect(implementerHigh).not.toMatch(/^variant:/m);
  });

  it("opencode: a claude-family model behind a non-anthropic provider (github-copilot) still gets the variant: rule, not reasoningEffort", () => {
    runInit({
      targetDir: target,
      harnesses: ["opencode"],
      models: { ...DEFAULT_MODELS },
      profile: "full",
      tiers: true,
      opencodeClassModels: {
        small: "github-copilot/claude-haiku-4.5",
        medium: "github-copilot/claude-sonnet-4.6",
        large: "github-copilot/claude-opus-4.8",
      },
    });

    const implementerHigh = readFileSync(
      join(target, ".opencode", "agents", "implementer-high.md"),
      "utf8",
    );
    expect(implementerHigh).toContain(
      "model: github-copilot/claude-sonnet-4.6",
    );
    expect(implementerHigh).toContain("variant: high");
    expect(implementerHigh).not.toContain("reasoningEffort");
  });

  it("opencode: a claude-family model behind a nested-path provider (openrouter/anthropic/claude-*) still gets the variant: rule", () => {
    runInit({
      targetDir: target,
      harnesses: ["opencode"],
      models: { ...DEFAULT_MODELS },
      profile: "full",
      tiers: true,
      opencodeClassModels: {
        small: "openrouter/anthropic/claude-haiku-4.5",
        medium: "openrouter/anthropic/claude-sonnet-4.6",
        large: "openrouter/anthropic/claude-opus-4.8",
        xlarge: "openrouter/anthropic/claude-fable-5",
      },
    });

    const advisorMax = readFileSync(
      join(target, ".opencode", "agents", "advisor-xhigh.md"),
      "utf8",
    );
    expect(advisorMax).toContain("model: openrouter/anthropic/claude-fable-5");
    expect(advisorMax).toContain("variant: max");
    const reviewerXhigh = readFileSync(
      join(target, ".opencode", "agents", "reviewer-xhigh.md"),
      "utf8",
    );
    expect(reviewerXhigh).toContain("variant: high");
    expect(reviewerXhigh).not.toContain("reasoningEffort");
  });

  it("opencode: an unresolved class model (undefined) renders no variant file at all, not a no-op file with neither model: nor an effort line", () => {
    const report = runInit({
      targetDir: target,
      harnesses: ["opencode"],
      models: { ...DEFAULT_MODELS },
      profile: "full",
      tiers: true,
      // opencodeClassModels omitted entirely: every class resolves to
      // undefined, the same shape as an empty live catalog or a set of
      // fully-qualified --models that never triggered class resolution.
    });

    const agents = readdirSync(join(target, ".opencode", "agents"));
    // Only the 5 default per-role files (advisor added 0.21.0); none of the
    // 10 tier variants were written, since every one of them would have
    // carried neither model: nor an effort line.
    expect(agents.sort()).toEqual([
      "advisor.md",
      "explorer.md",
      "implementer.md",
      "reviewer.md",
      "task-slicer.md",
    ]);
    expect(report.written.some((path) => path.includes("-low.md"))).toBe(false);
    expect(report.written.some((path) => path.includes("-high.md"))).toBe(
      false,
    );
    expect(report.written.some((path) => path.includes("-xhigh.md"))).toBe(
      false,
    );

    // No ledger entry for the skipped files either.
    const manifest = JSON.parse(
      readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
    );
    expect(
      Object.keys(manifest.files).some((path) => path.includes("-low.md")),
    ).toBe(false);
  });

  it("tier data invariant: DEFAULT_TIER[role] is always a member of ROLE_TIERS[role]", () => {
    for (const role of ROLES) {
      expect(ROLE_TIERS[role], role).toContain(DEFAULT_TIER[role]);
    }
  });

  it("a second run with tiers=true changes no file (idempotent)", () => {
    runInit({ ...defaultOptions(), profile: "full", tiers: true });
    const before = snapshot(target);

    const report = runInit({
      ...defaultOptions(),
      profile: "full",
      tiers: true,
    });
    const after = snapshot(target);

    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    for (const [path, content] of after) {
      expect(content, path).toBe(before.get(path));
    }
    expect(report.written).toEqual([]);
    expect(report.updated).toEqual([]);
    expect(report.conflicted).toEqual([]);
  });

  it("uninstall removes the tier-variant files it installed (ledger tracking via installKitFile)", () => {
    runInit({ ...defaultOptions(), profile: "full", tiers: true });
    const explorerLowPath = join(
      target,
      ".claude",
      "agents",
      "explorer-low.md",
    );
    expect(existsSync(explorerLowPath)).toBe(true);

    runUninstall({ targetDir: target });
    expect(existsSync(explorerLowPath)).toBe(false);
  });

  it("records tiers:true in the manifest", () => {
    runInit({ ...defaultOptions(), profile: "full", tiers: true });
    const manifest = JSON.parse(
      readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
    );
    expect(manifest.tiers).toBe(true);
  });

  describe("CLI --tiers override-vs-persist", () => {
    const run = (...extra: string[]) =>
      spawnSync(
        process.execPath,
        ["--import", "tsx", "src/cli.ts", "init", target, "--yes", ...extra],
        { cwd: PACKAGE_DIR, encoding: "utf8", timeout: 60_000 },
      );

    it("a plain re-run without --tiers keeps the previously installed tiers value", () => {
      expect(run("--tiers").status).toBe(0);
      expect(
        existsSync(join(target, ".claude", "agents", "explorer-low.md")),
      ).toBe(true);

      const second = run();
      expect(second.status, second.stderr).toBe(0);
      expect(
        existsSync(join(target, ".claude", "agents", "explorer-low.md")),
      ).toBe(true);
      const manifest = JSON.parse(
        readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
      );
      expect(manifest.tiers).toBe(true);
    });

    it("a flagless init on a fresh target renders exactly the 5 default agent files and writes tiers: false", () => {
      const result = run();
      expect(result.status, result.stderr).toBe(0);

      // 4 -> 5 since 0.21.0 (advisor added, full-profile-only).
      const agents = readdirSync(join(target, ".claude", "agents")).sort();
      expect(agents).toEqual([
        "advisor.md",
        "explorer.md",
        "implementer.md",
        "reviewer.md",
        "task-slicer.md",
      ]);
      const manifest = JSON.parse(
        readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
      );
      expect(manifest.tiers).toBe(false);
    });

    it("--no-tiers turns the feature off on a fresh install (no previous manifest to persist)", () => {
      const result = run("--no-tiers");
      expect(result.status, result.stderr).toBe(0);
      expect(
        existsSync(join(target, ".claude", "agents", "explorer-low.md")),
      ).toBe(false);
      const manifest = JSON.parse(
        readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
      );
      expect(manifest.tiers).toBe(false);
    });

    it("--no-tiers overrides a previously installed --tiers value (true -> false transition), leaving a leftover note for the variant files", () => {
      expect(run("--tiers").status).toBe(0);
      expect(
        existsSync(join(target, ".claude", "agents", "explorer-low.md")),
      ).toBe(true);

      const second = run("--no-tiers");
      expect(second.status, second.stderr).toBe(0);
      // The transition itself does not delete the file (same leftover
      // pattern as the profile downgrade), only stops tracking it.
      expect(
        existsSync(join(target, ".claude", "agents", "explorer-low.md")),
      ).toBe(true);
      expect(second.stdout).toContain(
        join(".claude", "agents", "explorer-low.md"),
      );
      expect(second.stdout).toContain(
        "now untracked after tiers were turned off",
      );

      const manifest = JSON.parse(
        readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
      );
      expect(manifest.tiers).toBe(false);
    });

    it("prints the tiers status in both the 'Found existing install' line and the closing summary", () => {
      expect(run("--tiers").status).toBe(0);
      const second = run();
      expect(second.status, second.stderr).toBe(0);
      expect(second.stdout).toContain("Found existing install");
      expect(second.stdout).toMatch(/Found existing install.*tiers: true/);
      expect(second.stdout).toMatch(/installed for: claude.*tiers: true/);
    });
  });
});

describe("cli smoke — opencode harness", () => {
  // Each test gets a fresh empty bin dir that the spawned process uses as its
  // PATH. This ensures `opencode` cannot be found regardless of the host
  // environment, making the catalog-empty path hermetic. The spawn itself
  // uses process.execPath (full path to node) and resolves tsx from the
  // package's node_modules, so restricting PATH does not break compilation.
  let emptyBinDir: string;

  beforeEach(() => {
    emptyBinDir = mkdtempSync(join(tmpdir(), "no-opencode-"));
  });

  afterEach(() => {
    rmSync(emptyBinDir, { recursive: true, force: true });
  });

  const runOpencodeCli = (
    args: string[],
    envOverrides: Record<string, string> = {},
  ) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/cli.ts",
        "init",
        target,
        "--yes",
        "--harness",
        "opencode",
        ...args,
      ],
      {
        cwd: PACKAGE_DIR,
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, ...envOverrides },
      },
    );

  it("exits 0 and creates .opencode/agents/explorer.md", () => {
    // PATH unrestricted — `opencode` may or may not be present, but the
    // install must succeed either way.
    const result = runOpencodeCli([]);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(target, ".opencode", "agents", "explorer.md"))).toBe(
      true,
    );
  });

  it("omits model: from all agent files when opencode binary is unavailable", () => {
    const result = runOpencodeCli([], { PATH: emptyBinDir });
    expect(result.status, result.stderr).toBe(0);
    for (const role of ROLES) {
      const content = readFileSync(
        join(target, ".opencode", "agents", `${role}.md`),
        "utf8",
      );
      expect(content, `${role}.md must not contain model:`).not.toContain(
        "model:",
      );
    }
  });

  // A lookup that succeeds and offers no Claude model.
  const noClaudeModels = () => {
    writeFileSync(
      join(emptyBinDir, "opencode"),
      "#!/bin/sh\necho openai/gpt-5\n",
      { mode: 0o755 },
    );
    return { PATH: emptyBinDir };
  };

  it("writes the --opencode-provider hint to STDERR (not stdout) when the catalog has no Claude model", () => {
    const result = runOpencodeCli([], noClaudeModels());
    expect(result.status, result.stderr).toBe(0);
    // The combined warning from resolveOpencodeModels is forwarded to stderr
    // by the CLI; it must not bleed onto stdout.
    expect(result.stderr).toContain("--opencode-provider");
    expect(result.stdout).not.toContain("--opencode-provider");
  });

  it("accepts --opencode-provider as a valid flag and exits 0", () => {
    // With an empty catalog the provider is found but has no matching models,
    // so models fall back to undefined (no model: line). The important
    // assertion is that the flag is recognised — not "unknown option".
    const result = runOpencodeCli(["--opencode-provider", "github-copilot"], {
      PATH: emptyBinDir,
    });
    expect(result.status, result.stderr).toBe(0);
  });

  it("--tiers with a catalog without Claude models warns once per unresolved model class on stderr, states the real effect (no file, not a missing model: line) and the real scope (opencode only), and renders no variant files", () => {
    const result = runOpencodeCli(["--tiers"], noClaudeModels());
    expect(result.status, result.stderr).toBe(0);
    // Full-wording assertion (review round 2, R2-M3): the message must
    // state the real rendering effect (no opencode variant file at all,
    // not "model: will be omitted") and the real scope (opencode only;
    // Claude Code variants are unaffected), not just name the model class.
    const classToAlias: Record<string, string> = {
      small: "haiku",
      medium: "sonnet",
      large: "opus",
    };
    for (const [modelClass, alias] of Object.entries(classToAlias)) {
      expect(result.stderr, modelClass).toContain(
        `Warning: Tier model class "${modelClass}" (alias "${alias}") could not be resolved to an opencode model id (no provider offering Claude models found in the live catalog); no opencode effort-tier variant files will be rendered for this class (Claude Code variants are unaffected).`,
      );
    }
    expect(result.stdout).not.toContain(`Tier model class`);

    // 5 default files since 0.21.0 (advisor added, full-profile-only).
    const agents = readdirSync(join(target, ".opencode", "agents"));
    expect(agents.sort()).toEqual([
      "advisor.md",
      "explorer.md",
      "implementer.md",
      "reviewer.md",
      "task-slicer.md",
    ]);
  });

  it("--tiers with fully-qualified --models but no Claude model in the catalog: same warning + no variant files (FQ role models do not bypass class resolution)", () => {
    const result = runOpencodeCli(
      [
        "--tiers",
        "--models",
        "explorer=openrouter/some-model,task-slicer=openrouter/some-model,implementer=openrouter/some-model,reviewer=openrouter/some-model",
      ],
      noClaudeModels(),
    );
    expect(result.status, result.stderr).toBe(0);
    const classToAlias: Record<string, string> = {
      small: "haiku",
      medium: "sonnet",
      large: "opus",
    };
    for (const [modelClass, alias] of Object.entries(classToAlias)) {
      expect(result.stderr, modelClass).toContain(
        `Warning: Tier model class "${modelClass}" (alias "${alias}") could not be resolved to an opencode model id (no provider offering Claude models found in the live catalog); no opencode effort-tier variant files will be rendered for this class (Claude Code variants are unaffected).`,
      );
    }
    // 5 default files since 0.21.0 (advisor added, full-profile-only); the
    // --models spec above omits advisor, so it renders on its DEFAULT_MODELS
    // default (opus) like any unmentioned role.
    const agents = readdirSync(join(target, ".opencode", "agents"));
    expect(agents.sort()).toEqual([
      "advisor.md",
      "explorer.md",
      "implementer.md",
      "reviewer.md",
      "task-slicer.md",
    ]);
  });
});

describe("repo kit-version pin (operator apply support)", () => {
  // A pre-existing docs-consistency check caps how many times the sha256
  // call below may occur verbatim in this file (an anchor-collision
  // guard), so the pin scenarios that need a hash-ledger-forcing rewrite
  // share this helper instead of repeating the call.
  const sha256Of = (content: string): string =>
    createHash("sha256").update(content, "utf8").digest("hex");

  it("a caller that never sets options.pin (fresh install) records no pin key", () => {
    const report = runInit(defaultOptions());
    const manifest = JSON.parse(
      readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
    );
    expect(manifest.pin).toBeUndefined();
    expect(report.conflicted).toEqual([]);
  });

  it("a caller that never sets options.pin (hash-ledger upgrade re-run) still records no pin key", () => {
    runInit(defaultOptions());
    const manifestPath = join(target, ".ai", "workflow", "manifest.json");
    const templateRel = join(".ai", "workflow", "templates", "00-goal.md");
    const templatePath = join(target, templateRel);

    // Simulate a previous kit version, mirroring the "upgrades via the
    // manifest hash ledger" scenario above, so this run's manifest write
    // actually differs from `previous` and gets rewritten (not skipped).
    const oldContent = "# Goal (older kit version)\n";
    writeFileSync(templatePath, oldContent);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.files[templateRel] = sha256Of(oldContent);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const report = runInit(defaultOptions());
    expect(report.updated).toContain(templatePath);
    const updatedManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(updatedManifest.pin).toBeUndefined();
  });

  it("sets a pin, is a byte-for-byte no-op on repeat, carries it forward when omitted, overwrites it, and clears it with null", () => {
    const manifestPath = join(target, ".ai", "workflow", "manifest.json");

    runInit({ ...defaultOptions(), pin: "0.24.0" });
    let manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest.pin).toBe("0.24.0");

    // A second identical call (same pin) is a byte-for-byte no-op.
    const before = snapshot(target);
    const secondReport = runInit({ ...defaultOptions(), pin: "0.24.0" });
    const after = snapshot(target);
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    for (const [path, content] of after) {
      expect(content, path).toBe(before.get(path));
    }
    expect(secondReport.updated).toEqual([]);
    expect(secondReport.skipped).toContain(manifestPath);

    // A third call omitting `pin` carries the previous pin forward unchanged.
    const thirdReport = runInit(defaultOptions());
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest.pin).toBe("0.24.0");
    expect(thirdReport.skipped).toContain(manifestPath);

    // A fourth call with a different pin overwrites it and reports the
    // manifest as updated.
    const fourthReport = runInit({ ...defaultOptions(), pin: "0.25.0" });
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest.pin).toBe("0.25.0");
    expect(fourthReport.updated).toContain(manifestPath);

    // A fifth call with pin: null clears it (no `pin` key) and reports the
    // manifest as updated.
    const fifthReport = runInit({ ...defaultOptions(), pin: null });
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect("pin" in manifest).toBe(false);
    expect(fifthReport.updated).toContain(manifestPath);

    // A sixth call with pin: null again is a byte-for-byte no-op: there is
    // no pin to clear, so nothing about the manifest (or any other file)
    // should change, and it stays in `report.skipped`.
    const sixthBefore = snapshot(target);
    const sixthReport = runInit({ ...defaultOptions(), pin: null });
    const sixthAfter = snapshot(target);
    expect([...sixthAfter.keys()].sort()).toEqual(
      [...sixthBefore.keys()].sort(),
    );
    for (const [path, content] of sixthAfter) {
      expect(content, path).toBe(sixthBefore.get(path));
    }
    expect(sixthReport.updated).toEqual([]);
    expect(sixthReport.skipped).toContain(manifestPath);

    // A seventh call omitting `pin` entirely must not resurrect a `pin` key:
    // there is no previous pin to carry forward (it was cleared above), so
    // the manifest stays exactly as it is, another byte-for-byte no-op.
    const seventhReport = runInit(defaultOptions());
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect("pin" in manifest).toBe(false);
    expect(seventhReport.updated).toEqual([]);
    expect(seventhReport.skipped).toContain(manifestPath);
  });

  it("normalizes an empty or whitespace-only pin to a clear, the same as null", () => {
    const manifestPath = join(target, ".ai", "workflow", "manifest.json");

    runInit({ ...defaultOptions(), pin: "0.24.0" });
    let manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest.pin).toBe("0.24.0");

    // An empty string clears the pin, the same as `pin: null`.
    const emptyReport = runInit({ ...defaultOptions(), pin: "" });
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect("pin" in manifest).toBe(false);
    expect(emptyReport.updated).toContain(manifestPath);

    // Re-set it, then clear it again with a whitespace-only string.
    runInit({ ...defaultOptions(), pin: "0.24.0" });
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest.pin).toBe("0.24.0");

    const whitespaceReport = runInit({ ...defaultOptions(), pin: "   " });
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect("pin" in manifest).toBe(false);
    expect(whitespaceReport.updated).toContain(manifestPath);
  });

  it("trims surrounding whitespace off a pin on write and on read", () => {
    const manifestPath = join(target, ".ai", "workflow", "manifest.json");
    runInit({ ...defaultOptions(), pin: " 0.24.0 " });
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest.pin).toBe("0.24.0");

    // A padded value written by hand is read back trimmed, so a consumer
    // that goes through readInstalledManifest sees the clean value (the raw
    // file keeps the padded bytes until the next rewrite).
    writeFileSync(
      manifestPath,
      `${JSON.stringify({ ...manifest, pin: "  0.25.0\t" }, null, 2)}\n`,
    );
    expect(readInstalledManifest(target)?.pin).toBe("0.25.0");
  });

  it("keeps a padded on-disk pin stable across an omitted-pin re-run and treats an identical re-set as a no-op", () => {
    const manifestPath = join(target, ".ai", "workflow", "manifest.json");
    runInit({ ...defaultOptions(), pin: "0.24.0" });
    // Re-setting the same pin is a byte-for-byte no-op.
    const same = runInit({ ...defaultOptions(), pin: "0.24.0" });
    expect(same.skipped).toContain(manifestPath);
    expect(same.updated).toEqual([]);

    // A padded value written by hand reads back trimmed and an
    // omitted-pin run neither rewrites nor resurrects anything.
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    writeFileSync(
      manifestPath,
      `${JSON.stringify({ ...manifest, pin: " 0.24.0 " }, null, 2)}\n`,
    );
    const omitted = runInit(defaultOptions());
    expect(omitted.skipped).toContain(manifestPath);
    expect(readInstalledManifest(target)?.pin).toBe("0.24.0");
  });

  it("degrades a hand-written manifest with a non-string pin to no recorded pin, without crashing", () => {
    runInit(defaultOptions());
    const manifestPath = join(target, ".ai", "workflow", "manifest.json");
    const templateRel = join(".ai", "workflow", "templates", "00-goal.md");
    const templatePath = join(target, templateRel);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.pin = 42;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    // Force the manifest to actually be rewritten (mirroring the
    // hash-ledger upgrade scenario above) so the written `pin` value is
    // observable on disk, rather than a possible no-op masking whether the
    // raw `42` or the degraded `undefined` was what got carried forward: a
    // run that omits `pin` entirely must read the malformed manifest
    // without crashing and write no `pin` key at all (degraded to "no
    // recorded pin"), never the raw `42` value.
    const oldContent = "# Goal (older kit version)\n";
    writeFileSync(templatePath, oldContent);
    manifest.files[templateRel] = sha256Of(oldContent);
    manifest.pin = 42;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const report = runInit(defaultOptions());
    expect(report.conflicted).toEqual([]);
    expect(report.updated).toContain(templatePath);
    const after = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect("pin" in after).toBe(false);

    // Same for an object value.
    writeFileSync(templatePath, oldContent);
    after.files[templateRel] = sha256Of(oldContent);
    after.pin = { not: "a string" };
    writeFileSync(manifestPath, `${JSON.stringify(after, null, 2)}\n`);
    const secondReport = runInit(defaultOptions());
    expect(secondReport.conflicted).toEqual([]);
    const finalManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect("pin" in finalManifest).toBe(false);
  });

  it("degrades a hand-written manifest with an empty or whitespace-only stored pin to no recorded pin", () => {
    runInit(defaultOptions());
    const manifestPath = join(target, ".ai", "workflow", "manifest.json");
    const templateRel = join(".ai", "workflow", "templates", "00-goal.md");
    const templatePath = join(target, templateRel);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

    // Force the manifest to actually be rewritten on the run below (same
    // hash-ledger-forcing technique as the malformed-pin test above) so the
    // written `pin` value is observable on disk rather than possibly masked
    // by a no-op.
    const oldContent = "# Goal (older kit version)\n";
    writeFileSync(templatePath, oldContent);
    manifest.files[templateRel] = sha256Of(oldContent);
    manifest.pin = "";
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const report = runInit(defaultOptions());
    expect(report.conflicted).toEqual([]);
    expect(report.updated).toContain(templatePath);
    const after = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect("pin" in after).toBe(false);

    // Same for a whitespace-only stored pin.
    writeFileSync(templatePath, oldContent);
    after.files[templateRel] = sha256Of(oldContent);
    after.pin = "   ";
    writeFileSync(manifestPath, `${JSON.stringify(after, null, 2)}\n`);
    const secondReport = runInit(defaultOptions());
    expect(secondReport.conflicted).toEqual([]);
    const finalManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect("pin" in finalManifest).toBe(false);
  });
});

// Round-3 fix-round tests (agent-tasks 613316c9 review findings F1/F2) are
// appended here, rather than inlined next to the describe blocks they most
// naturally belong with, deliberately: every citation in this bundle's docs
// that names an init.test.ts line range would otherwise shift out from
// under an insertion made earlier in the file. Appending keeps every
// existing citation's line numbers stable; only the two citations this
// round's docs update (see docs/okf/install-fence-mechanics.md) need to
// point in here.
describe("harnesses-stickiness gate is immune to an all-unknown-names manifest (review round 3, F1)", () => {
  it.each([["cursor"], ["Claude"]])(
    "survives a hand-written manifest whose harnesses field is %j (a real array, every entry unknown) without sticking to templates-only",
    (unknownHarness) => {
      runInit(defaultOptions());
      const manifestPath = join(target, ".ai", "workflow", "manifest.json");
      writeFileSync(
        manifestPath,
        `${JSON.stringify(
          {
            kit: "orchestrator-workflow",
            version: "0.1.0",
            harnesses: [unknownHarness],
            models: {},
            files: {},
          },
          null,
          2,
        )}\n`,
      );

      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", "src/cli.ts", "init", target, "--yes"],
        { cwd: PACKAGE_DIR, encoding: "utf8", timeout: 60_000 },
      );
      expect(result.status, result.stderr).toBe(0);
      // Before the fix (review finding F1), the harnesses-stickiness gate's
      // signal (`harnessesRecorded`) was set from
      // `Array.isArray(candidate.harnesses)` BEFORE the known-harness filter
      // ran, so this raw shape (a real array, every entry unknown) recorded
      // `true`, filtered down to `harnesses: []`, and stuck a live claude
      // install to templates-only on this plain `init --yes`.
      expect(result.stdout).toContain("installed for: claude");
      expect(result.stdout.includes("templates only")).toBe(false);

      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      expect(manifest.harnesses).toEqual(["claude"]);
      // The .claude/ files from the first runInit call are still on disk
      // and back in the ledger, not silently untracked.
      expect(
        Object.keys(manifest.files).some((p) => p.startsWith(".claude" + sep)),
      ).toBe(true);
    },
  );
});

describe("dropped-harness note loop is file-ledger-driven, not previous.harnesses-driven (review round 3, F1)", () => {
  it("a damaged manifest whose harnesses field lost a real harness's name still notes that harness's files as dropped", () => {
    runInit({
      targetDir: target,
      harnesses: ["claude", "codex"],
      models: { ...DEFAULT_MODELS },
    });
    const codexFilesBefore = [...snapshot(target).keys()]
      .map((p) => p.slice(target.length + 1))
      .filter((p) => p.startsWith(".agents" + sep));
    expect(codexFilesBefore.length).toBeGreaterThan(0);

    // Hand-corrupt the manifest so "codex" is replaced by an unknown name;
    // `files` (the raw ledger) is left untouched, still carrying the
    // .agents/ entries -- the same shape readInstalledManifest sanitizes to
    // harnesses: ["claude"] (cursor filtered out), same as if codex had
    // never been recorded at all.
    const manifestPath = join(target, ".ai", "workflow", "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.harnesses = ["claude", "cursor"];
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    // This run explicitly asks for claude only: codex is really dropped.
    const report = runInit({
      targetDir: target,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
    });

    // Before the fix, the dropped-harness note loop derived its harness set
    // from `previous.harnesses` (post-filter: ["claude"] only, "cursor"
    // dropped), so it never saw "codex" as dropped and emitted zero notes
    // for these files even though they are now genuinely untracked.
    for (const relativePath of codexFilesBefore) {
      expect(
        report.notes.some(
          (note) =>
            note.startsWith(`${relativePath}: `) &&
            note.includes("now untracked after --harness dropped codex"),
        ),
      ).toBe(true);
    }
  });

  it("a partial harness drop (claude,codex -> claude) notes only the dropped harness's files, and no AGENTS.md/CLAUDE.md note (the harness set did not collapse to none)", () => {
    runInit({
      targetDir: target,
      harnesses: ["claude", "codex"],
      models: { ...DEFAULT_MODELS },
    });
    const codexFilesBefore = [...snapshot(target).keys()]
      .map((p) => p.slice(target.length + 1))
      .filter((p) => p.startsWith(".agents" + sep));
    const claudeFilesBefore = [...snapshot(target).keys()]
      .map((p) => p.slice(target.length + 1))
      .filter((p) => p.startsWith(".claude" + sep));
    expect(codexFilesBefore.length).toBeGreaterThan(0);
    expect(claudeFilesBefore.length).toBeGreaterThan(0);

    const report = runInit({
      targetDir: target,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
    });

    for (const relativePath of codexFilesBefore) {
      expect(
        report.notes.some(
          (note) =>
            note.startsWith(`${relativePath}: `) &&
            note.includes("now untracked after --harness dropped codex"),
        ),
      ).toBe(true);
    }
    // claude was not dropped: none of its own files get a note.
    for (const relativePath of claudeFilesBefore) {
      expect(
        report.notes.some((note) => note.startsWith(`${relativePath}: `)),
      ).toBe(false);
    }
    // AGENTS.md/CLAUDE.md stay tracked: options.harnesses did not collapse
    // to none (claude is still selected).
    expect(
      report.notes.some(
        (note) =>
          note.startsWith("AGENTS.md: ") || note.startsWith("CLAUDE.md: "),
      ),
    ).toBe(false);
  });

  it("a damaged manifest (harnesses: ['cursor']) over a live claude install still notes AGENTS.md/CLAUDE.md as untracked when this run collapses to --harness none", () => {
    runInit({
      targetDir: target,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
    });
    expect(existsSync(join(target, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(target, "CLAUDE.md"))).toBe(true);

    // Hand-corrupt the manifest so "claude" is replaced by an unknown name;
    // `files` (the raw ledger) still carries the .claude/ entries, so
    // `previous.harnesses` sanitizes to [] even though a live claude
    // install's files are still on disk and in the ledger.
    const manifestPath = join(target, ".ai", "workflow", "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.harnesses = ["cursor"];
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const report = runInit({
      targetDir: target,
      harnesses: [],
      models: { ...DEFAULT_MODELS },
    });

    // Before the fix, this note was gated on `previous.harnesses.length > 0`
    // (post-filter: 0, "cursor" dropped), so it silently skipped these two
    // notes even though the six .claude/ file notes still fired.
    expect(
      report.notes.some(
        (note) =>
          note.startsWith("AGENTS.md: ") &&
          note.includes("now untracked after --harness dropped to none"),
      ),
    ).toBe(true);
    expect(
      report.notes.some(
        (note) =>
          note.startsWith("CLAUDE.md: ") &&
          note.includes("now untracked after --harness dropped to none"),
      ),
    ).toBe(true);
  });
});

describe("knowledge-bundle locations in the manifest", () => {
  const manifestPath = () => join(target, ".ai", "workflow", "manifest.json");

  it("writes knowledge when given, is a byte-for-byte no-op on repeat, and a re-install omitting it preserves the value", () => {
    runInit({
      ...defaultOptions(),
      knowledge: [{ path: "docs/okf", repoRoot: "." }],
    });
    let manifest = JSON.parse(readFileSync(manifestPath(), "utf8"));
    expect(manifest.knowledge).toEqual([{ path: "docs/okf", repoRoot: "." }]);

    // A second identical call is a byte-for-byte no-op.
    const before = snapshot(target);
    const secondReport = runInit({
      ...defaultOptions(),
      knowledge: [{ path: "docs/okf", repoRoot: "." }],
    });
    const after = snapshot(target);
    // Same file set (order-independent), no byte-for-byte content drift.
    expect(new Set(after.keys())).toEqual(new Set(before.keys()));
    for (const [path, content] of after) {
      expect(content, path).toBe(before.get(path));
    }
    expect(secondReport.updated).toEqual([]);
    expect(secondReport.skipped).toContain(manifestPath());

    // A re-install that omits `knowledge` entirely carries the previous
    // value forward unchanged (the round-trip this task's AC1 names).
    const thirdReport = runInit(defaultOptions());
    manifest = JSON.parse(readFileSync(manifestPath(), "utf8"));
    expect(manifest.knowledge).toEqual([{ path: "docs/okf", repoRoot: "." }]);
    expect(thirdReport.skipped).toContain(manifestPath());
  });

  it("defaults repoRoot to '.' and writes multiple entries, including a sub-repo bundle", () => {
    runInit({
      ...defaultOptions(),
      knowledge: [
        { path: "docs/okf" },
        { path: "docs/kb", repoRoot: "packages/sub-repo" },
      ] as unknown as { path: string; repoRoot: string }[],
    });
    const manifest = JSON.parse(readFileSync(manifestPath(), "utf8"));
    expect(manifest.knowledge).toEqual([
      { path: "docs/okf", repoRoot: "." },
      { path: "docs/kb", repoRoot: "packages/sub-repo" },
    ]);
  });

  it("never writes a `knowledge` key when it was never configured", () => {
    runInit(defaultOptions());
    const manifest = JSON.parse(readFileSync(manifestPath(), "utf8"));
    expect("knowledge" in manifest).toBe(false);
  });

  it("refuses (throws) an explicit invalid entry rather than writing it", () => {
    expect(() =>
      runInit({
        ...defaultOptions(),
        knowledge: [{ path: "../escape", repoRoot: "." }],
      }),
    ).toThrow(/relative path/);
    expect(() =>
      runInit({
        ...defaultOptions(),
        knowledge: [{ path: "docs/okf", repoRoot: "../escape" }],
      }),
    ).toThrow(/relative path/);
    expect(existsSync(manifestPath())).toBe(false);
  });

  it("normalises path spellings on write and on read", () => {
    runInit({
      ...defaultOptions(),
      knowledge: [
        { path: "docs/okf/", repoRoot: "./" },
        { path: "./docs/kb", repoRoot: "./sub/" },
      ],
    });
    const manifest = JSON.parse(readFileSync(manifestPath(), "utf8"));
    expect(manifest.knowledge).toEqual([
      { path: "docs/okf", repoRoot: "." },
      { path: "docs/kb", repoRoot: "sub" },
    ]);

    manifest.knowledge = [{ path: "./docs/okf/", repoRoot: "sub/../sub" }];
    writeFileSync(manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);
    expect(readInstalledManifest(target)?.knowledge).toEqual([
      { path: "docs/okf", repoRoot: "sub" },
    ]);
  });

  it("refuses an empty, top-level, or absolute path", () => {
    for (const path of ["", ".", "./", "/abs/okf"]) {
      expect(
        () =>
          runInit({
            ...defaultOptions(),
            knowledge: [{ path, repoRoot: "." }],
          }),
        JSON.stringify(path),
      ).toThrow(/options\.knowledge\[0\] path/);
    }
    expect(() =>
      runInit({
        ...defaultOptions(),
        knowledge: [{ path: "docs/okf", repoRoot: "" }],
      }),
    ).toThrow(/options\.knowledge\[0\] repoRoot is empty/);
    expect(existsSync(manifestPath())).toBe(false);
  });

  it("writes an explicit empty list and preserves it on a re-install that omits the field", () => {
    runInit({ ...defaultOptions(), knowledge: [] });
    expect(JSON.parse(readFileSync(manifestPath(), "utf8")).knowledge).toEqual(
      [],
    );
    runInit(defaultOptions());
    expect(JSON.parse(readFileSync(manifestPath(), "utf8")).knowledge).toEqual(
      [],
    );
  });

  it("drops a malformed hand-edited knowledge entry on read instead of crashing a re-install", () => {
    runInit({
      ...defaultOptions(),
      knowledge: [{ path: "docs/okf", repoRoot: "." }],
    });
    const manifest = JSON.parse(readFileSync(manifestPath(), "utf8"));
    manifest.knowledge.push({ path: "../escape", repoRoot: "." });
    writeFileSync(manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);

    const read = readInstalledManifest(target);
    expect(read?.knowledge).toEqual([{ path: "docs/okf", repoRoot: "." }]);

    // A re-install that omits `knowledge` computes its desired state from
    // the already-sanitized `previous.knowledge` (the malformed entry
    // dropped above), so it matches the sanitized value and the manifest
    // write is skipped as a no-op -- the same "computed desired state
    // equals sanitized previous" no-op path every other manifest field
    // already takes; re-reading the manifest keeps dropping the malformed
    // entry regardless of whether a write occurred.
    const report = runInit(defaultOptions());
    expect(report.skipped).toContain(manifestPath());
    expect(readInstalledManifest(target)?.knowledge).toEqual([
      { path: "docs/okf", repoRoot: "." },
    ]);
    // The manifest was not rewritten, so the entry is still on disk for
    // `doctor` to report and no dropped-entry note is due.
    expect(report.notes.filter((note) => note.includes("knowledge"))).toEqual(
      [],
    );
  });

  it("notes each hand-edited invalid entry (index and reason) that a rewriting re-install drops from disk", () => {
    runInit({
      ...defaultOptions(),
      knowledge: [{ path: "docs/okf", repoRoot: "." }],
    });
    const manifest = JSON.parse(readFileSync(manifestPath(), "utf8"));
    manifest.knowledge.push({ path: "../escape", repoRoot: "." });
    manifest.knowledge.push({ path: "docs/kb", repoRoot: "..\\outside" });
    writeFileSync(manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);

    // Switching the profile changes the desired manifest, so it is
    // rewritten from the sanitized previous value.
    const report = runInit({ ...defaultOptions(), profile: "minimal" });
    expect(report.updated).toContain(manifestPath());
    const written = JSON.parse(readFileSync(manifestPath(), "utf8"));
    expect(written.knowledge).toEqual([{ path: "docs/okf", repoRoot: "." }]);
    // The problem list is derived on read and never serialized.
    expect("knowledgeProblems" in written).toBe(false);
    const notes = report.notes.filter((note) => note.includes("knowledge"));
    expect(notes).toEqual([
      "manifest: knowledge[1] path escapes the worktree top level and is ignored; dropped from the rewritten manifest",
      "manifest: knowledge[2] repoRoot contains a backslash and is ignored; dropped from the rewritten manifest",
    ]);
  });

  it("notes a non-array hand-edited knowledge value that a rewriting re-install drops", () => {
    runInit(defaultOptions());
    const manifest = JSON.parse(readFileSync(manifestPath(), "utf8"));
    manifest.knowledge = "docs/okf";
    writeFileSync(manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);

    const report = runInit({ ...defaultOptions(), profile: "minimal" });
    expect(report.updated).toContain(manifestPath());
    expect(
      "knowledge" in JSON.parse(readFileSync(manifestPath(), "utf8")),
    ).toBe(false);
    expect(report.notes).toContain(
      "manifest: knowledge is not an array and is ignored; dropped from the rewritten manifest",
    );
  });

  it("does not note dropped entries when the caller replaces knowledge explicitly", () => {
    runInit(defaultOptions());
    const manifest = JSON.parse(readFileSync(manifestPath(), "utf8"));
    manifest.knowledge = [{ path: "../escape", repoRoot: "." }];
    writeFileSync(manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);

    const report = runInit({
      ...defaultOptions(),
      knowledge: [{ path: "docs/okf", repoRoot: "." }],
    });
    expect(report.notes.filter((note) => note.includes("knowledge"))).toEqual(
      [],
    );
  });

  it("refuses every backslash in path and repoRoot, including Windows absolute and mixed escapes", () => {
    const backslashed = [
      "..\\outside",
      "docs\\okf",
      "C:\\x",
      "\\\\server\\share",
      "../docs\\..\\x",
      "docs/..\\..\\outside",
    ];
    for (const value of backslashed) {
      expect(
        () =>
          runInit({
            ...defaultOptions(),
            knowledge: [{ path: value, repoRoot: "." }],
          }),
        `path ${JSON.stringify(value)}`,
      ).toThrow(/options\.knowledge\[0\] path contains a backslash/);
      expect(
        () =>
          runInit({
            ...defaultOptions(),
            knowledge: [{ path: "docs/okf", repoRoot: value }],
          }),
        `repoRoot ${JSON.stringify(value)}`,
      ).toThrow(/options\.knowledge\[0\] repoRoot contains a backslash/);
    }
    expect(existsSync(manifestPath())).toBe(false);
  });

  it("refuses a forward-slash Windows drive path as absolute", () => {
    for (const value of ["C:/x", "c:/"]) {
      expect(
        () =>
          runInit({
            ...defaultOptions(),
            knowledge: [{ path: value, repoRoot: "." }],
          }),
        JSON.stringify(value),
      ).toThrow(/options\.knowledge\[0\] path is an absolute path/);
      expect(
        () =>
          runInit({
            ...defaultOptions(),
            knowledge: [{ path: "docs/okf", repoRoot: value }],
          }),
        JSON.stringify(value),
      ).toThrow(/options\.knowledge\[0\] repoRoot is an absolute path/);
    }
  });

  it("drops and reports a hand-edited backslash entry on read", () => {
    runInit({
      ...defaultOptions(),
      knowledge: [{ path: "docs/okf", repoRoot: "." }],
    });
    const manifest = JSON.parse(readFileSync(manifestPath(), "utf8"));
    manifest.knowledge.push({ path: "..\\outside", repoRoot: "." });
    writeFileSync(manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);
    expect(readInstalledManifest(target)?.knowledge).toEqual([
      { path: "docs/okf", repoRoot: "." },
    ]);
    expect(knowledgeEntryProblems(manifest.knowledge)).toEqual([
      "knowledge[1] path contains a backslash and is ignored",
    ]);
  });

  it("refuses a drive-relative Windows path for path and repoRoot", () => {
    for (const value of ["C:x", "C:..", "c:", "a:b"]) {
      expect(
        () =>
          runInit({
            ...defaultOptions(),
            knowledge: [{ path: value, repoRoot: "." }],
          }),
        JSON.stringify(value),
      ).toThrow(/options\.knowledge\[0\] path is a Windows drive path/);
      expect(
        () =>
          runInit({
            ...defaultOptions(),
            knowledge: [{ path: "docs/okf", repoRoot: value }],
          }),
        JSON.stringify(value),
      ).toThrow(/options\.knowledge\[0\] repoRoot is a Windows drive path/);
      expect(knowledgeEntryProblems([{ path: value }])).toEqual([
        "knowledge[0] path is a Windows drive path and is ignored",
      ]);
      expect(
        knowledgeEntryProblems([{ path: "docs/okf", repoRoot: value }]),
      ).toEqual([
        "knowledge[0] repoRoot is a Windows drive path and is ignored",
      ]);
    }
    expect(existsSync(manifestPath())).toBe(false);
  });

  it("refuses a drive or absolute form that only appears after normalisation", () => {
    const cases: [string, string][] = [
      ["./C:x", "is a Windows drive path"],
      ["a/../C:x", "is a Windows drive path"],
      ["./C:..", "is a Windows drive path"],
      ["./c:", "is a Windows drive path"],
      ["./a:b", "is a Windows drive path"],
      ["./C:/x", "is an absolute path"],
      ["docs/../C:/x", "is an absolute path"],
      // Absolute as written, relative only after normalisation: never
      // silently reinterpreted.
      ["C:/../docs", "is an absolute path"],
      ["C:x/..", "is a Windows drive path"],
    ];
    for (const [value, reason] of cases) {
      expect(
        () =>
          runInit({
            ...defaultOptions(),
            knowledge: [{ path: value, repoRoot: "." }],
          }),
        JSON.stringify(value),
      ).toThrow(`options.knowledge[0] path ${reason};`);
      expect(
        () =>
          runInit({
            ...defaultOptions(),
            knowledge: [{ path: "docs/okf", repoRoot: value }],
          }),
        JSON.stringify(value),
      ).toThrow(`options.knowledge[0] repoRoot ${reason};`);
      expect(knowledgeEntryProblems([{ path: value }])).toEqual([
        `knowledge[0] path ${reason} and is ignored`,
      ]);
      expect(
        knowledgeEntryProblems([{ path: "docs/okf", repoRoot: value }]),
      ).toEqual([`knowledge[0] repoRoot ${reason} and is ignored`]);
    }
    expect(existsSync(manifestPath())).toBe(false);
  });

  it("stores only values it accepts again and that stay inside the worktree", () => {
    const seeds = [
      "C:x",
      "c:x",
      "C:",
      "C:..",
      "a:b",
      "C:/x",
      "c:/",
      "\\\\server\\share",
      "..\\x",
      "\u0000",
      "a\u0000b",
      "",
      ".",
      "..",
      "a/../..",
      "docs/a:b",
      "okf:bundle",
      "ab:c",
      "docs/C:x",
      "c:",
      "../x",
      "x",
      "docs/okf",
      "C:/../docs",
      "./C:x",
      "a/../C:x",
      "./C:..",
      "./C:/x",
      "./c:",
      "docs/../C:/x",
      "./a:b",
    ];
    const prefixes = ["", "./", "a/../", "docs/../", ".//", "a//../"];
    const values = new Set<string>();
    for (const seed of seeds) {
      for (const prefix of prefixes) {
        for (const suffix of ["", "/", "//"]) {
          values.add(`${prefix}${seed}${suffix}`);
          values.add(`${prefix}${seed.replaceAll("/", "//")}${suffix}`);
        }
      }
    }
    const inside = (stored: string): boolean => {
      const win = win32.resolve("D:\\wt", stored);
      const nix = posix.resolve("/wt", stored);
      return (
        (win === "D:\\wt" || win.startsWith("D:\\wt\\")) &&
        (nix === "/wt" || nix.startsWith("/wt/"))
      );
    };
    let accepted = 0;
    for (const value of values) {
      const entries: [string, Record<string, string>][] = [
        ["path", { path: value }],
        ["repoRoot", { path: "docs/okf", repoRoot: value }],
      ];
      for (const [field, entry] of entries) {
        const checked = checkKnowledgeEntry(entry);
        if ("reason" in checked) continue;
        accepted += 1;
        const stored =
          field === "path" ? checked.bundle.path : checked.bundle.repoRoot;
        const label = `${field} ${JSON.stringify(value)} stored as ${JSON.stringify(stored)}`;
        expect(checkKnowledgeEntry(checked.bundle), label).toEqual(checked);
        expect(inside(stored), label).toBe(true);
      }
    }
    // The matrix exercises the acceptance side, not only rejections.
    expect(accepted).toBeGreaterThan(100);
  });
});

describe("model ids with internal whitespace or control characters", () => {
  // Internal placement: a leading or trailing whitespace char is already
  // rejected by the trim check, so this is what pins the new class check.
  const FORBIDDEN: [string, string][] = [
    ["carriage return", "\r"],
    ["tab", "\t"],
    ["vertical tab", "\v"],
    ["form feed", "\f"],
    ["NUL", "\0"],
    ["DEL", "\u007f"],
    ["space", " "],
    ["line separator", "\u2028"],
    ["paragraph separator", "\u2029"],
  ];

  it.each(FORBIDDEN)(
    "rejects a --models value holding an internal %s",
    (_label, char) => {
      expect(() =>
        parseModelsSpec(`reviewer=son${char}net`, DEFAULT_MODELS),
      ).toThrow(/Invalid model id/);
    },
  );

  it("drops a hand-edited manifest model holding an internal carriage return to the role default, and keeps the installed frontmatter parseable", async () => {
    runInit(defaultOptions());
    const manifestPath = join(target, ".ai", "workflow", "manifest.json");
    const seeded = JSON.parse(readFileSync(manifestPath, "utf8"));
    seeded.models.reviewer = "son\rnet";
    seeded.models.implementer = "haiku";
    writeFileSync(manifestPath, `${JSON.stringify(seeded, null, 2)}\n`);

    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", "init", target, "--yes"],
      { cwd: PACKAGE_DIR, encoding: "utf8", timeout: 60_000 },
    );
    expect(result.status, result.stderr).toBe(0);

    const rewritten = JSON.parse(readFileSync(manifestPath, "utf8"));
    // The CR-carrying reviewer id is dropped like any other invalid id;
    // the valid implementer override survives.
    expect(rewritten.models.reviewer).toBe(DEFAULT_MODELS.reviewer);
    expect(rewritten.models.implementer).toBe("haiku");

    // The installed frontmatter stays a parseable YAML mapping: the
    // `model:` line holds the default, not the injected CR.
    const { parse: parseYaml } = await import("yaml");
    const agentFile = readFileSync(
      join(target, ".claude", "agents", "reviewer.md"),
      "utf8",
    );
    const frontmatter = parseYaml(agentFile.split("---\n")[1]);
    expect(frontmatter.model).toBe(DEFAULT_MODELS.reviewer);
  });
});

describe("cli smoke — opencode model lookup over two runs", () => {
  let binDir: string;

  beforeEach(() => {
    binDir = mkdtempSync(join(tmpdir(), "opencode-stand-in-"));
  });

  afterEach(() => {
    rmSync(binDir, { recursive: true, force: true });
  });

  /** Installs with a stand-in `opencode` as the only program on PATH. */
  const installWith = (script: string) => {
    writeFileSync(join(binDir, "opencode"), `#!/bin/sh\n${script}\n`, {
      mode: 0o755,
    });
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/cli.ts",
        "init",
        target,
        "--yes",
        "--harness",
        "opencode",
      ],
      {
        cwd: PACKAGE_DIR,
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, PATH: binDir },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    return result;
  };
  const records = () => {
    const manifest = JSON.parse(
      readFileSync(join(target, ".ai", "workflow", "manifest.json"), "utf8"),
    );
    return [manifest.opencodeModels, manifest.opencodeClassModels];
  };
  const implementer = () =>
    readFileSync(join(target, ".opencode", "agents", "implementer.md"), "utf8");
  const working = "echo github-copilot/claude-sonnet-4.5";

  it("records nothing after a failed lookup, prints the cause escaped, and asks again on the next run", () => {
    const first = installWith("printf 'no\\007 config\\n' >&2; exit 4");
    expect(first.stderr).toContain("exit code 4, error: no\\u0007 config.");
    expect(first.stderr).not.toContain("\u0007");
    expect(records()).toEqual([undefined, undefined]);
    expect(implementer()).not.toContain("model:");

    const second = installWith(working);
    expect(second.stderr).not.toContain("lookup");
    expect(implementer()).toContain("model: github-copilot/claude-sonnet-4.5");
  });

  it("keeps the record of a successful lookup that found no model, so the next run does not ask", () => {
    installWith("echo openai/gpt-5");
    expect(records()).toEqual([{}, undefined]);

    const second = installWith(working);
    expect(second.stderr).toBe("");
    expect(records()).toEqual([{}, undefined]);
    expect(implementer()).not.toContain("model:");
  });
});
