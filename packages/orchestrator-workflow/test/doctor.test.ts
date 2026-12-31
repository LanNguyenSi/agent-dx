import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  mkdtempSync,
  symlinkSync,
  truncateSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PACKAGE_VERSION } from "../src/assets.js";
import { resolveDoctorLockOptions, runDoctor } from "../src/doctor.js";
import { readInstalledManifest, runInit } from "../src/init.js";
import { DEFAULT_MODELS, DEFAULT_PROFILE } from "../src/models.js";
import type { Profile } from "../src/models.js";
import {
  OPERATOR_HOME_ENV,
  createOperatorManifest,
  readOperatorManifest,
  updateOperatorManifest,
  upsertOperatorTarget,
} from "../src/operator-manifest.js";
import type {
  OperatorManifest,
  OperatorManifestDefaults,
} from "../src/operator-manifest.js";
import { runUninstall } from "../src/uninstall.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));

/** Writes `manifest` through the module's sole write path
 * (`updateOperatorManifest`), for tests that need to seed the file directly
 * rather than through a `mutate` callback of their own. Mirrors the
 * identical helper in operator-manifest.test.ts: no test in this file calls
 * a raw, unlocked writer, since production code has none to call either. */
function writeOperatorManifest(home: string, manifest: OperatorManifest): void {
  const result = updateOperatorManifest(home, () => manifest);
  if (!result.written) {
    throw new Error("writeOperatorManifest test helper: unexpectedly a no-op");
  }
}

let home: string;
const repos: string[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ow-doctor-home-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  for (const repo of repos.splice(0)) {
    rmSync(repo, { recursive: true, force: true });
  }
});

/** Installs a fresh repo (via `runInit` directly, no CLI spawn) and returns
 * its realpath, matching how `upsertOperatorTarget` stores target paths. */
function makeRepo(options?: { profile?: Profile }): string {
  const dir = mkdtempSync(join(tmpdir(), "ow-doctor-repo-"));
  repos.push(dir);
  runInit({
    targetDir: dir,
    harnesses: ["claude"],
    models: { ...DEFAULT_MODELS },
    profile: options?.profile,
  });
  return realpathSync(dir);
}

function defaults(
  overrides?: Partial<OperatorManifestDefaults>,
): OperatorManifestDefaults {
  return {
    harnesses: ["claude"],
    profile: "full",
    tiers: false,
    models: {},
    ...overrides,
  };
}

/** Writes the operator manifest at `home` with `targetPaths` registered. */
function registerHome(
  operatorDefaults: OperatorManifestDefaults,
  targetPaths: string[],
): void {
  let manifest = createOperatorManifest(
    operatorDefaults,
    "2026-01-01T00:00:00.000Z",
  );
  for (const path of targetPaths) {
    manifest = upsertOperatorTarget(
      manifest,
      path,
      "0.0.0",
      "2026-01-01T00:00:00.000Z",
    ).manifest;
  }
  writeOperatorManifest(home, manifest);
}

const REVIEWER_MD = join(".claude", "agents", "reviewer.md");

function tamper(repo: string): void {
  writeFileSync(join(repo, REVIEWER_MD), "tampered content\n", "utf8");
}

function setManifestField(repo: string, patch: Record<string, unknown>): void {
  const manifestPath = join(repo, ".ai", "workflow", "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  writeFileSync(
    manifestPath,
    `${JSON.stringify({ ...manifest, ...patch }, null, 2)}\n`,
    "utf8",
  );
}

/** Overwrites a target's own repo manifest with unparseable JSON, so it
 * exists (the directory stats fine, the file stats fine) but
 * `readInstalledManifest` cannot read it: the `unverifiable` case, distinct
 * from `no-manifest` (file absent) and from `missing` (directory absent). */
function corruptManifest(repo: string): void {
  writeFileSync(
    join(repo, ".ai", "workflow", "manifest.json"),
    "{ not valid json",
    "utf8",
  );
}

function runCli(...args: string[]) {
  return runCliWithEnv({}, ...args);
}

/** Like `runCli`, but with extra environment variables layered on top of
 * the standard `OPERATOR_HOME_ENV` one (e.g. the CLI's test-only
 * `OW_DOCTOR_TEST_LOCK_TIMEOUT_MS` lock-timeout override). */
function runCliWithEnv(extraEnv: Record<string, string>, ...args: string[]) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "doctor", ...args],
    {
      cwd: PACKAGE_DIR,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        // The shell running the tests may set it, and doctor would then warn.
        CLAUDE_CODE_EFFORT_LEVEL: "",
        [OPERATOR_HOME_ENV]: home,
        ...extraEnv,
      },
    },
  );
}

describe("runDoctor: per-target status", () => {
  it("(1) clean: a fresh install matching operator defaults", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, {});
    expect(report.targets).toHaveLength(1);
    expect(report.targets[0].status).toBe("clean");
    expect(report.targets[0].driftFiles).toBeNull();
    expect(report.targets[0].divergence).toEqual({
      profile: false,
      tiers: false,
      models: false,
    });
    expect(report.targets[0].pin).toBeNull();
    expect(report.targets[0].installedVersion).toBe(PACKAGE_VERSION);
    expect(report.exitCode).toBe(0);
  });

  it("(2) drift: a kit-owned file edited after install", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    tamper(repo);
    const report = runDoctor(home, {});
    expect(report.targets[0].status).toBe("drift");
    expect(report.targets[0].driftFiles).toContain(REVIEWER_MD);
    expect(report.exitCode).toBe(1);
  });

  it.each([
    ["is a symbolic link", REVIEWER_MD],
    ["lies behind a symbolic link", join(".claude", "agents")],
  ])(
    "drift: a kit file that %s, although the content behind it matches",
    (_label, linked) => {
      const repo = makeRepo();
      registerHome(defaults(), [repo]);
      const moved = join(home, "moved");
      renameSync(join(repo, linked), moved);
      symlinkSync(moved, join(repo, linked));
      const report = runDoctor(home, {});
      expect(report.targets[0].status).toBe("drift");
      expect(report.targets[0].driftFiles).toContain(REVIEWER_MD);
      expect(report.exitCode).toBe(1);
    },
  );

  it("(3) missing: a registered target directory that no longer exists", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    rmSync(repo, { recursive: true, force: true });
    const report = runDoctor(home, {});
    expect(report.targets[0].status).toBe("missing");
    expect(report.targets[0].installedVersion).toBeNull();
    expect(report.exitCode).toBe(1);
  });

  it("(4) no-manifest: an uninstalled target still present on disk", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    runUninstall({ targetDir: repo, force: true });
    const report = runDoctor(home, {});
    expect(report.targets[0].status).toBe("no-manifest");
    expect(report.exitCode).toBe(1);
  });

  it("(5) divergent: repo profile minimal vs operator profile full", () => {
    const repo = makeRepo({ profile: "minimal" });
    registerHome(defaults({ profile: "full" }), [repo]);
    const report = runDoctor(home, {});
    expect(report.targets[0].status).toBe("divergent");
    expect(report.targets[0].divergence).toEqual({
      profile: true,
      tiers: false,
      models: false,
    });
    expect(report.exitCode).toBe(0);
  });

  it("(6) version-lag: hand-edited version, no pin", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    setManifestField(repo, { version: "0.0.1" });
    const report = runDoctor(home, {});
    expect(report.targets[0].status).toBe("version-lag");
    expect(report.targets[0].installedVersion).toBe("0.0.1");
    expect(report.exitCode).toBe(0);
  });

  it("(7) a pin equal to the repo's own version is clean, not version-lag", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    setManifestField(repo, { version: "0.0.1", pin: "0.0.1" });
    const report = runDoctor(home, {});
    expect(report.targets[0].status).toBe("clean");
    expect(report.targets[0].pin).toBe("0.0.1");
    expect(report.exitCode).toBe(0);
  });

  it("(3b) missing-file drift: a kit-owned file deleted, manifest.json intact", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    rmSync(join(repo, REVIEWER_MD));
    const report = runDoctor(home, {});
    expect(report.targets[0].status).toBe("drift");
    expect(report.targets[0].driftFiles).toContain(REVIEWER_MD);
    expect(report.exitCode).toBe(1);
  });

  it.skipIf(process.getuid?.() === 0)(
    "(mutation-probe a) an unreadable kit-owned file counts as drift for that path, the rest of the registry still reports",
    () => {
      const cleanRepo = makeRepo();
      const unreadableRepo = makeRepo();
      registerHome(defaults(), [cleanRepo, unreadableRepo]);
      const filePath = join(unreadableRepo, REVIEWER_MD);
      chmodSync(filePath, 0o000);
      try {
        const report = runDoctor(home, {});
        const unreadableTarget = report.targets.find(
          (t) => t.path === unreadableRepo,
        );
        expect(unreadableTarget?.status).toBe("drift");
        expect(unreadableTarget?.driftFiles).toContain(REVIEWER_MD);
        const cleanTarget = report.targets.find((t) => t.path === cleanRepo);
        expect(cleanTarget?.status).toBe("clean");
        expect(report.exitCode).toBe(1);
      } finally {
        chmodSync(filePath, 0o644);
      }
    },
  );

  it("(4b) tiers divergence: repo tiers true vs operator tiers false", () => {
    const repo = makeRepo();
    setManifestField(repo, { tiers: true });
    // The operator records the routing the repo was installed with (a
    // routing-less operator manifest is a pre-routing record, see below).
    registerHome(
      defaults({ tiers: false, routing: readInstalledManifest(repo)?.routing }),
      [repo],
    );
    const report = runDoctor(home, {});
    expect(report.targets[0].status).toBe("divergent");
    expect(report.targets[0].divergence).toEqual({
      profile: false,
      tiers: true,
      models: false,
    });
    expect(report.exitCode).toBe(0);
  });

  it("(6b) version-lag: a pin that no longer matches the installed version", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    setManifestField(repo, { version: "0.0.1", pin: "9.9.9" });
    const report = runDoctor(home, {});
    expect(report.targets[0].status).toBe("version-lag");
    expect(report.targets[0].installedVersion).toBe("0.0.1");
    expect(report.targets[0].pin).toBe("9.9.9");
    expect(report.exitCode).toBe(0);
  });

  it("(6c) version-lag: installed matches the running kit, but not the pin", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    setManifestField(repo, { version: PACKAGE_VERSION, pin: "9.9.9" });
    const report = runDoctor(home, {});
    expect(report.targets[0].status).toBe("version-lag");
    expect(report.targets[0].installedVersion).toBe(PACKAGE_VERSION);
    expect(report.targets[0].pin).toBe("9.9.9");
    expect(report.exitCode).toBe(0);
  });

  it("(11) models divergence: operator default implementer differs from the repo's installed model", () => {
    const repo = makeRepo();
    registerHome(defaults({ models: { implementer: "haiku" } }), [repo]);
    const report = runDoctor(home, {});
    expect(report.targets[0].status).toBe("divergent");
    expect(report.targets[0].divergence).toEqual({
      profile: false,
      tiers: false,
      models: true,
    });
    expect(report.exitCode).toBe(0);
  });

  it("knowledge warning: a configured path missing on disk", () => {
    const repo = makeRepo();
    setManifestField(repo, {
      knowledge: [{ path: "docs/kb", repoRoot: "." }],
    });
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, {});
    expect(report.targets[0].knowledgeWarnings).toEqual([
      "missing configured knowledge path: docs/kb",
    ]);
    // A warning is informational: it never changes status or the exit code.
    expect(report.targets[0].status).toBe("clean");
    expect(report.exitCode).toBe(0);
  });

  it("knowledge warning: docs/okf exists but a non-empty knowledge list omits it", () => {
    const repo = makeRepo();
    mkdirSync(join(repo, "docs", "okf"), { recursive: true });
    setManifestField(repo, {
      knowledge: [{ path: "docs/kb", repoRoot: "." }],
    });
    mkdirSync(join(repo, "docs", "kb"), { recursive: true });
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, {});
    expect(report.targets[0].knowledgeWarnings).toEqual([
      "docs/okf/ exists but is not in the configured knowledge list",
    ]);
    expect(report.targets[0].status).toBe("clean");
    expect(report.exitCode).toBe(0);
  });

  it("knowledge warning: no warning when nothing is configured, when docs/okf is configured, or when every configured path exists", () => {
    // Case A: no `knowledge` field at all (absent = today's default docs/okf
    // behaviour); docs/okf need not even exist.
    const repoA = makeRepo();
    registerHome(defaults(), [repoA]);
    expect(runDoctor(home, {}).targets[0].knowledgeWarnings).toBeUndefined();

    // Case B: docs/okf exists and is itself the configured entry.
    const repoB = makeRepo();
    mkdirSync(join(repoB, "docs", "okf"), { recursive: true });
    setManifestField(repoB, {
      knowledge: [{ path: "docs/okf", repoRoot: "." }],
    });
    registerHome(defaults(), [repoB]);
    expect(runDoctor(home, {}).targets[0].knowledgeWarnings).toBeUndefined();

    // Case C: a configured non-default path that exists on disk, and no
    // docs/okf directory to warn about omitting.
    const repoC = makeRepo();
    mkdirSync(join(repoC, "docs", "kb"), { recursive: true });
    setManifestField(repoC, {
      knowledge: [{ path: "docs/kb", repoRoot: "." }],
    });
    registerHome(defaults(), [repoC]);
    expect(runDoctor(home, {}).targets[0].knowledgeWarnings).toBeUndefined();
  });

  it("knowledge: path and repoRoot each resolve against the worktree top level", () => {
    // A workspace-level bundle whose sources live in a sub-repo: the bundle
    // directory is not nested under repoRoot.
    const repoA = makeRepo();
    mkdirSync(join(repoA, "docs", "okf"), { recursive: true });
    mkdirSync(join(repoA, "sub"), { recursive: true });
    setManifestField(repoA, {
      knowledge: [{ path: "docs/okf", repoRoot: "sub" }],
    });
    registerHome(defaults(), [repoA]);
    expect(runDoctor(home, {}).targets[0].knowledgeWarnings).toBeUndefined();

    // A bundle outside docs/okf for a sub-repo's sources.
    const repoB = makeRepo();
    mkdirSync(join(repoB, ".ai", "knowledge", "app"), { recursive: true });
    mkdirSync(join(repoB, "app"), { recursive: true });
    setManifestField(repoB, {
      knowledge: [{ path: ".ai/knowledge/app", repoRoot: "app" }],
    });
    registerHome(defaults(), [repoB]);
    expect(runDoctor(home, {}).targets[0].knowledgeWarnings).toBeUndefined();

    // The same entry with its repoRoot directory absent warns about the
    // repoRoot only.
    rmSync(join(repoB, "app"), { recursive: true, force: true });
    expect(runDoctor(home, {}).targets[0].knowledgeWarnings).toEqual([
      "missing configured knowledge repoRoot: app",
    ]);
  });

  it("knowledge: 'docs/okf/' and './docs/okf' count as configuring docs/okf", () => {
    for (const spelling of ["docs/okf/", "./docs/okf"]) {
      const repo = makeRepo();
      mkdirSync(join(repo, "docs", "okf"), { recursive: true });
      setManifestField(repo, {
        knowledge: [{ path: spelling, repoRoot: "./" }],
      });
      registerHome(defaults(), [repo]);
      expect(
        runDoctor(home, {}).targets[0].knowledgeWarnings,
        spelling,
      ).toBeUndefined();
    }
  });

  it("knowledge: an empty list behaves like an absent field (no docs/okf warning)", () => {
    const repo = makeRepo();
    mkdirSync(join(repo, "docs", "okf"), { recursive: true });
    setManifestField(repo, { knowledge: [] });
    registerHome(defaults(), [repo]);
    expect(runDoctor(home, {}).targets[0].knowledgeWarnings).toBeUndefined();
  });

  it("knowledge: each malformed hand-edited entry is reported with its index and reason", () => {
    const repo = makeRepo();
    mkdirSync(join(repo, "docs", "kb"), { recursive: true });
    setManifestField(repo, {
      knowledge: [
        { path: "docs/kb" },
        { path: "/docs/kb" },
        { path: 42 },
        { path: "docs/kb", repoRoot: "../outside" },
        "docs/okf",
        { path: "." },
      ],
    });
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, {});
    expect(report.targets[0].knowledgeWarnings).toEqual([
      "knowledge[1] path is an absolute path and is ignored",
      "knowledge[2] path is not a string and is ignored",
      "knowledge[3] repoRoot escapes the worktree top level and is ignored",
      "knowledge[4] is not an object and is ignored",
      "knowledge[5] path names the worktree top level itself and is ignored",
    ]);
    expect(report.targets[0].status).toBe("clean");

    // A non-array value is reported once.
    setManifestField(repo, { knowledge: { path: "docs/kb" } });
    expect(runDoctor(home, {}).targets[0].knowledgeWarnings).toEqual([
      "knowledge is not an array and is ignored",
    ]);

    // Every entry dropped: the malformed ones are still reported.
    setManifestField(repo, { knowledge: [{ path: "" }] });
    expect(runDoctor(home, {}).targets[0].knowledgeWarnings).toEqual([
      "knowledge[0] path is empty and is ignored",
    ]);
  });

  it("(mutation-probe b) drift takes precedence over divergent when a target is both", () => {
    const repo = makeRepo({ profile: "minimal" });
    registerHome(defaults({ profile: "full" }), [repo]);
    tamper(repo);
    const report = runDoctor(home, {});
    expect(report.targets[0].status).toBe("drift");
    expect(report.targets[0].divergence?.profile).toBe(true);
    expect(report.exitCode).toBe(1);
  });

  it("drift takes precedence over version-lag when a target is both", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    setManifestField(repo, { version: "0.0.1" });
    tamper(repo);
    const report = runDoctor(home, {});
    expect(report.targets[0].status).toBe("drift");
    expect(report.targets[0].versionLag).toBe(true);
    expect(report.targets[0].driftFiles).toContain(REVIEWER_MD);
    expect(report.exitCode).toBe(1);
  });

  it("a registered target path replaced by a regular file is missing, and is pruned", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    rmSync(repo, { recursive: true, force: true });
    writeFileSync(repo, "not a directory anymore\n", "utf8");
    try {
      const report = runDoctor(home, {});
      expect(report.targets[0].status).toBe("missing");
      expect(report.exitCode).toBe(1);

      const pruneReport = runDoctor(home, { prune: true });
      expect(pruneReport.targets).toHaveLength(0);
      expect(pruneReport.pruned).toEqual([repo]);
    } finally {
      rmSync(repo, { force: true });
    }
  });
});

describe("(12) unverifiable (review round 2, M1/M2)", () => {
  it("a corrupt repo manifest is unverifiable, not no-manifest", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    corruptManifest(repo);
    const report = runDoctor(home, {});
    expect(report.targets[0].status).toBe("unverifiable");
    expect(report.targets[0].reason).toBe("manifest unreadable");
    expect(report.exitCode).toBe(1);
  });

  it.skipIf(process.getuid?.() === 0)(
    "a chmod-000 repo manifest file is unverifiable, not no-manifest",
    () => {
      const repo = makeRepo();
      registerHome(defaults(), [repo]);
      const manifestPath = join(repo, ".ai", "workflow", "manifest.json");
      chmodSync(manifestPath, 0o000);
      try {
        const report = runDoctor(home, {});
        expect(report.targets[0].status).toBe("unverifiable");
        expect(report.targets[0].reason).toBe("manifest unreadable");
        expect(report.exitCode).toBe(1);
      } finally {
        chmodSync(manifestPath, 0o644);
      }
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    "an inaccessible ancestor directory is unverifiable, not missing",
    () => {
      const parent = mkdtempSync(join(tmpdir(), "ow-doctor-parent-"));
      const repoDir = join(parent, "repo");
      mkdirSync(repoDir);
      runInit({
        targetDir: repoDir,
        harnesses: ["claude"],
        models: { ...DEFAULT_MODELS },
      });
      const repo = realpathSync(repoDir);
      registerHome(defaults(), [repo]);
      chmodSync(parent, 0o000);
      try {
        const report = runDoctor(home, {});
        expect(report.targets[0].status).toBe("unverifiable");
        expect(report.targets[0].reason).toBe("directory not accessible");
        expect(report.exitCode).toBe(1);
      } finally {
        chmodSync(parent, 0o755);
        rmSync(parent, { recursive: true, force: true });
      }
    },
  );

  it("a genuinely deleted target directory is still missing, not unverifiable", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    rmSync(repo, { recursive: true, force: true });
    const report = runDoctor(home, {});
    expect(report.targets[0].status).toBe("missing");
  });

  it("an uninstalled target (manifest ENOENT) is still no-manifest, not unverifiable", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    runUninstall({ targetDir: repo, force: true });
    const report = runDoctor(home, {});
    expect(report.targets[0].status).toBe("no-manifest");
  });

  it("--prune never removes an unverifiable target", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    corruptManifest(repo);
    const report = runDoctor(home, { prune: true });
    expect(report.targets.map((t) => t.path)).toEqual([repo]);
    expect(report.targets[0].status).toBe("unverifiable");
    expect(report.pruned).toEqual([]);
    expect(report.exitCode).toBe(1);
  });

  it("a mixed registry (clean + unverifiable) exits 1", () => {
    const cleanRepo = makeRepo();
    const unverifiableRepo = makeRepo();
    corruptManifest(unverifiableRepo);
    registerHome(defaults(), [cleanRepo, unverifiableRepo]);
    const report = runDoctor(home, {});
    expect(report.exitCode).toBe(1);
  });

  it("--json reports the reason for an unverifiable target", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    corruptManifest(repo);
    const result = runCli("--json");
    const parsed = JSON.parse(result.stdout);
    expect(parsed.targets[0].status).toBe("unverifiable");
    expect(parsed.targets[0].reason).toBe("manifest unreadable");
  });

  it("prints the reason line under an unverifiable status line", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    corruptManifest(repo);
    const result = runCli();
    expect(result.stdout).toContain(`unverifiable  ${repo}`);
    expect(result.stdout).toContain("  manifest unreadable");
    expect(result.status).toBe(1);
  });
});

describe("(8) exit-code contract", () => {
  it("no operator manifest exits 2 with the error set and no targets evaluated", () => {
    const report = runDoctor(home, {});
    expect(report.exitCode).toBe(2);
    expect(report.error).toBe("no-operator-manifest");
    expect(report.targets).toEqual([]);
  });

  it("(mutation-probe c) a manifest.json present but unparseable exits 2 with operator-manifest-unreadable, not no-operator-manifest", () => {
    writeFileSync(join(home, "manifest.json"), "{ not valid json", "utf8");
    const report = runDoctor(home, {});
    expect(report.exitCode).toBe(2);
    expect(report.error).toBe("operator-manifest-unreadable");
    expect(report.targets).toEqual([]);
  });

  it("a mixed registry (clean + drift) exits 1", () => {
    const cleanRepo = makeRepo();
    const driftRepo = makeRepo();
    tamper(driftRepo);
    registerHome(defaults(), [cleanRepo, driftRepo]);
    const report = runDoctor(home, {});
    expect(report.exitCode).toBe(1);
  });

  it("a mixed registry (clean + missing) exits 1", () => {
    const cleanRepo = makeRepo();
    const missingRepo = makeRepo();
    // Register while missingRepo still exists (upsert realpaths its
    // argument), then delete it to produce the "missing" case.
    registerHome(defaults(), [cleanRepo, missingRepo]);
    rmSync(missingRepo, { recursive: true, force: true });
    const report = runDoctor(home, {});
    expect(report.exitCode).toBe(1);
  });

  it("an all-clean registry exits 0", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, {});
    expect(report.exitCode).toBe(0);
  });

  it("a divergent-only and version-lag-only registry still exits 0", () => {
    const divergentRepo = makeRepo({ profile: "minimal" });
    const lagRepo = makeRepo();
    setManifestField(lagRepo, { version: "0.0.1" });
    registerHome(defaults({ profile: "full" }), [divergentRepo, lagRepo]);
    const report = runDoctor(home, {});
    expect(report.exitCode).toBe(0);
  });
});

describe("(10) --prune", () => {
  it("removes exactly missing/no-manifest targets, keeps the rest, and persists the registry", () => {
    const cleanRepo = makeRepo();
    const driftRepo = makeRepo();
    tamper(driftRepo);
    const divergentRepo = makeRepo({ profile: "minimal" });
    const lagRepo = makeRepo();
    setManifestField(lagRepo, { version: "0.0.1" });
    const missingRepo = makeRepo();
    const noManifestRepo = makeRepo();
    runUninstall({ targetDir: noManifestRepo, force: true });

    // Register while every target directory still exists (upsert realpaths
    // its argument, which throws for a path that is already gone), then
    // delete `missingRepo`'s directory to produce the "missing" case.
    registerHome(defaults({ profile: "full" }), [
      cleanRepo,
      driftRepo,
      divergentRepo,
      lagRepo,
      missingRepo,
      noManifestRepo,
    ]);
    rmSync(missingRepo, { recursive: true, force: true });

    const report = runDoctor(home, { prune: true });

    const remaining = report.targets.map((t) => t.path).sort();
    expect(remaining).toEqual(
      [cleanRepo, driftRepo, divergentRepo, lagRepo].sort(),
    );
    expect(report.pruned.sort()).toEqual([missingRepo, noManifestRepo].sort());
    // driftRepo remains -> still exit 1 after prune.
    expect(report.exitCode).toBe(1);

    const onDisk = JSON.parse(
      readFileSync(join(home, "manifest.json"), "utf8"),
    );
    const onDiskPaths = (onDisk.targets as { path: string }[])
      .map((t) => t.path)
      .sort();
    expect(onDiskPaths).toEqual(
      [cleanRepo, driftRepo, divergentRepo, lagRepo].sort(),
    );
  });

  it("no-op (no write, nothing pruned) when nothing qualifies", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    const before = readFileSync(join(home, "manifest.json"), "utf8");
    const report = runDoctor(home, { prune: true });
    expect(report.pruned).toEqual([]);
    const after = readFileSync(join(home, "manifest.json"), "utf8");
    expect(after).toBe(before);
  });
});

describe("--prune: operator-manifest lock failures (CLI)", () => {
  it("a foreign lock holder times out to exit 2 with a parseable JSON error", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);

    // A fresh (not stale) lock directory with its own owner file, mimicking
    // another orchestrator-workflow process genuinely holding the lock
    // right now: `withOperatorManifestLock`'s stale-reclaim only kicks in
    // past `staleMs` (default 30s), so this lock is never reclaimed and the
    // CLI's shortened test-only timeout (below) is what actually elapses.
    const lockPath = join(home, ".manifest.lock");
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, "owner"), "some-other-process-token", "utf8");

    try {
      const result = runCliWithEnv(
        { OW_DOCTOR_TEST_LOCK_TIMEOUT_MS: "200" },
        "--prune",
        "--json",
      );
      expect(result.status).toBe(2);
      expect(() => JSON.parse(result.stdout)).not.toThrow();
      const parsed = JSON.parse(result.stdout);
      expect(parsed.exitCode).toBe(2);
      expect(parsed.error).toBe("operator-manifest-locked");
      expect(parsed.targets).toEqual([]);
      expect(parsed.pruned).toEqual([]);
      expect(typeof parsed.message).toBe("string");
    } finally {
      rmSync(lockPath, { recursive: true, force: true });
    }
  });

  it.skipIf(process.getuid?.() === 0)(
    "a read-only operator home (EACCES acquiring the lock) exits 2 with a parseable JSON error",
    () => {
      const repo = makeRepo();
      registerHome(defaults(), [repo]);
      chmodSync(home, 0o500);
      try {
        const result = runCli("--prune", "--json");
        expect(result.status).toBe(2);
        expect(() => JSON.parse(result.stdout)).not.toThrow();
        const parsed = JSON.parse(result.stdout);
        expect(parsed.exitCode).toBe(2);
        expect(parsed.error).toBe("operator-manifest-write-failed");
        expect(parsed.targets).toEqual([]);
        expect(parsed.pruned).toEqual([]);
        expect(typeof parsed.message).toBe("string");
      } finally {
        chmodSync(home, 0o755);
      }
    },
  );
});

describe("(9) CLI --json", () => {
  it("prints one JSON object whose exitCode matches the process exit status", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    const result = runCli("--json");
    expect(() => JSON.parse(result.stdout)).not.toThrow();
    const parsed = JSON.parse(result.stdout);
    expect(parsed.exitCode).toBe(result.status);
    expect(parsed.operatorHome).toBe(resolve(home));
    expect(parsed.operatorVersion).toBe(PACKAGE_VERSION);
    expect(parsed.targets).toEqual([
      {
        path: repo,
        status: "clean",
        installedVersion: PACKAGE_VERSION,
        pin: null,
        divergence: { profile: false, tiers: false, models: false },
        driftFiles: null,
        versionLag: false,
        reason: null,
      },
    ]);
    expect(parsed.pruned).toEqual([]);
    expect(parsed.unvalidatedDropped).toBe(0);
  });

  it("carries knowledge warnings under the knowledgeWarnings key", () => {
    const repo = makeRepo();
    setManifestField(repo, {
      knowledge: [{ path: "docs/kb", repoRoot: "." }],
    });
    registerHome(defaults(), [repo]);
    const result = runCli("--json");
    const parsed = JSON.parse(result.stdout);
    expect(parsed.targets[0].status).toBe("clean");
    expect(parsed.targets[0].knowledgeWarnings).toEqual([
      "missing configured knowledge path: docs/kb",
    ]);
    expect(result.status).toBe(0);
  });

  it("on a missing operator manifest, prints the no-operator-manifest error object and exits 2", () => {
    const result = runCli("--json");
    const parsed = JSON.parse(result.stdout);
    expect(parsed).toEqual({
      operatorHome: resolve(home),
      operatorVersion: PACKAGE_VERSION,
      targets: [],
      pruned: [],
      exitCode: 2,
      unvalidatedDropped: 0,
      error: "no-operator-manifest",
    });
    expect(result.status).toBe(2);
  });
});

describe("CLI human output", () => {
  it("prints the setup hint to stderr and exits 2 when no operator manifest exists", () => {
    const result = runCli();
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      "No operator setup found; run `orchestrator-workflow setup` first.",
    );
    expect(result.stdout).toBe("");
  });

  it("prints each knowledge warning as a detail line under a clean status", () => {
    const repo = makeRepo();
    mkdirSync(join(repo, "docs", "okf"), { recursive: true });
    setManifestField(repo, {
      knowledge: [{ path: "docs/kb", repoRoot: "." }],
    });
    registerHome(defaults(), [repo]);
    const result = runCli();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      [
        `clean  ${repo}`,
        "  knowledge: missing configured knowledge path: docs/kb",
        "  knowledge: docs/okf/ exists but is not in the configured knowledge list",
      ].join("\n"),
    );
  });

  it("prints one line per target and a summary line (no --prune)", () => {
    const cleanRepo = makeRepo();
    const missingRepo = makeRepo();
    // Register while missingRepo still exists (upsert realpaths its
    // argument), then delete it to produce the "missing" case.
    registerHome(defaults(), [cleanRepo, missingRepo]);
    rmSync(missingRepo, { recursive: true, force: true });

    const result = runCli();
    expect(result.stdout).toContain(`clean  ${cleanRepo}`);
    expect(result.stdout).toContain(`missing  ${missingRepo}`);
    expect(result.stdout).toMatch(/\d+ targets:/);
    // missingRepo is present -> exit 1.
    expect(result.status).toBe(1);
  });

  it("pluralizes the summary line's noun for a single target", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);

    const result = runCli();
    expect(result.stdout).toContain("1 target: 1 clean");
    expect(result.stdout).not.toContain("1 targets:");
  });

  it("prints a pruned line with --prune, and drops the pruned target's own status line", () => {
    const cleanRepo = makeRepo();
    const missingRepo = makeRepo();
    registerHome(defaults(), [cleanRepo, missingRepo]);
    rmSync(missingRepo, { recursive: true, force: true });

    const result = runCli("--prune");
    expect(result.stdout).toContain(`clean  ${cleanRepo}`);
    expect(result.stdout).not.toContain(`missing  ${missingRepo}`);
    expect(result.stdout).toMatch(/\d+ targets?:/);
    expect(result.stdout).toContain(`pruned: ${missingRepo}`);
    // missingRepo pruned away, only the clean target remains -> exit 0.
    expect(result.status).toBe(0);
  });

  it("prints a restore hint naming adopt after a non-empty prune, and no hint when nothing was pruned", () => {
    const cleanRepo = makeRepo();
    const missingRepo = makeRepo();
    registerHome(defaults(), [cleanRepo, missingRepo]);
    rmSync(missingRepo, { recursive: true, force: true });

    const pruned = runCli("--prune");
    expect(pruned.stdout).toContain("adopt <dir>");
    expect(pruned.stdout).toContain("restore a pruned target");

    const nothing = runCli("--prune");
    expect(nothing.stdout).toContain("pruned: (none)");
    expect(nothing.stdout).not.toContain("adopt <dir>");
  });

  it("keeps the --json report free of the restore hint and its shape unchanged", () => {
    const cleanRepo = makeRepo();
    const missingRepo = makeRepo();
    registerHome(defaults(), [cleanRepo, missingRepo]);
    rmSync(missingRepo, { recursive: true, force: true });

    const result = runCli("--prune", "--json");
    expect(result.stdout).not.toContain("adopt <dir>");
    const parsed = JSON.parse(result.stdout);
    expect(parsed.pruned).toEqual([missingRepo]);
  });

  it("prints a divergence line and a matching-pin detail line (pin equals the installed version, no version-lag)", () => {
    const repo = makeRepo({ profile: "minimal" });
    setManifestField(repo, { version: "0.0.1", pin: "0.0.1" });
    registerHome(defaults({ profile: "full" }), [repo]);

    const result = runCli();
    expect(result.stdout).toContain(`divergent  ${repo}`);
    expect(result.stdout).toContain("profile: repo=minimal, operator=full");
    expect(result.stdout).toContain("pinned at 0.0.1");
    // Pin matches the installed version, so this is not version-lag: no
    // "installed X, ..." detail line.
    expect(result.stdout).not.toMatch(/installed 0\.0\.1,/);
  });

  it("prints the 'installed X, operator Y' line under a divergent status line, plus the models detail line", () => {
    const repo = makeRepo({ profile: "minimal" });
    setManifestField(repo, { version: "0.0.1" });
    registerHome(
      defaults({ profile: "full", models: { implementer: "haiku" } }),
      [repo],
    );

    const result = runCli();
    expect(result.stdout).toContain(`divergent  ${repo}`);
    expect(result.stdout).toContain("profile: repo=minimal, operator=full");
    expect(result.stdout).toContain("models: implementer");
    expect(result.stdout).toContain(
      `installed 0.0.1, operator ${PACKAGE_VERSION}`,
    );
  });

  it("prints the 'installed X, pinned at Y' line when a pin no longer matches the installed version", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    setManifestField(repo, { version: "0.0.1", pin: "9.9.9" });

    const result = runCli();
    expect(result.stdout).toContain(`version-lag  ${repo}`);
    expect(result.stdout).toContain("installed 0.0.1, pinned at 9.9.9");
    // The standalone pin line is folded into the detail line above, not
    // printed a second time.
    expect(result.stdout.match(/pinned at 9\.9\.9/g)?.length).toBe(1);
  });

  it("prints the tiers divergence detail line (review round 2, L5)", () => {
    const repo = makeRepo();
    setManifestField(repo, { tiers: true });
    registerHome(defaults({ tiers: false }), [repo]);

    const result = runCli();
    expect(result.stdout).toContain(`divergent  ${repo}`);
    expect(result.stdout).toContain("tiers: repo=true, operator=false");
  });

  it("prints the drift file list under a drift status line (review round 2, L5)", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    tamper(repo);

    const result = runCli();
    expect(result.stdout).toContain(`drift  ${repo}`);
    expect(result.stdout).toContain(`  ${REVIEWER_MD}`);
  });

  it("prints divergence and version-lag detail lines under a drift status line too (review round 2, L6)", () => {
    const repo = makeRepo({ profile: "minimal" });
    registerHome(defaults({ profile: "full" }), [repo]);
    setManifestField(repo, { version: "0.0.1" });
    tamper(repo);

    const result = runCli();
    expect(result.stdout).toContain(`drift  ${repo}`);
    expect(result.stdout).toContain("profile: repo=minimal, operator=full");
    expect(result.stdout).toContain(
      `installed 0.0.1, operator ${PACKAGE_VERSION}`,
    );
  });

  it("prints the unvalidatable-entry prune note only when the file actually held one (review round 2, M3)", () => {
    const cleanRepo = makeRepo();
    const missingRepo = makeRepo();
    registerHome(defaults(), [cleanRepo, missingRepo]);
    rmSync(missingRepo, { recursive: true, force: true });

    // No unvalidatable raw entry in the file: the note must not print.
    const withoutUnvalidatable = runCli("--prune");
    expect(withoutUnvalidatable.stdout).toContain(`pruned: ${missingRepo}`);
    expect(withoutUnvalidatable.stdout).not.toContain("raw target");
  });

  it("prints the unvalidatable-entry prune note, with its count, when the file held one (review round 2, M3)", () => {
    const cleanRepo = makeRepo();
    const missingRepo = makeRepo();
    registerHome(defaults(), [cleanRepo, missingRepo]);
    rmSync(missingRepo, { recursive: true, force: true });

    // Inject one raw target entry that `readOperatorManifest`'s own
    // per-entry validation drops (missing `lastAppliedAt`): invisible to
    // the parsed manifest, but still present in the file's raw JSON.
    const manifestPath = join(home, "manifest.json");
    const onDisk = JSON.parse(readFileSync(manifestPath, "utf8"));
    onDisk.targets.push({
      path: "/not/a/real/target",
      lastAppliedVersion: "0.0.0",
    });
    writeFileSync(manifestPath, `${JSON.stringify(onDisk, null, 2)}\n`, "utf8");

    const result = runCli("--prune");
    expect(result.stdout).toContain(`pruned: ${missingRepo}`);
    expect(result.stdout).toContain(
      "1 raw target entry the parser could not validate was dropped",
    );
  });
});

describe("CLI human output: repository-controlled text is escaped", () => {
  /** ESC, CR, LF and BEL inside one value: a value that can start a line of
   * its own and send a terminal escape unless it is escaped. */
  const EVIL = "\u001b[31m\rA\nB\u0007";
  const ESCAPED = "\\u001b[31m\\rA\\nB\\u0007";
  const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

  /** Renames `dir` so its last path segment carries {@link EVIL}. */
  function withEvilName(dir: string): string {
    const renamed = `${dir}${EVIL}`;
    renameSync(dir, renamed);
    repos.push(renamed);
    return renamed;
  }

  const rows: {
    field: string;
    run: () => { args: string[]; env: Record<string, string>; want: string[] };
  }[] = [
    {
      field: "status path (registry path)",
      run: () => {
        const repo = withEvilName(makeRepo());
        registerHome(defaults(), [repo]);
        return {
          args: [],
          env: {},
          want: [`clean  ${repo.replace(EVIL, "")}${ESCAPED}`],
        };
      },
    },
    {
      field: "installed version and pin (version-lag)",
      run: () => {
        const repo = makeRepo();
        setManifestField(repo, {
          version: `0.0.1${EVIL}`,
          pin: `0.0.2${EVIL}`,
        });
        registerHome(defaults(), [repo]);
        return {
          args: [],
          env: {},
          want: [`installed 0.0.1${ESCAPED}, pinned at 0.0.2${ESCAPED}`],
        };
      },
    },
    {
      field: "pin on its own line (pin equals installed version)",
      run: () => {
        const repo = makeRepo();
        setManifestField(repo, {
          version: `0.0.1${EVIL}`,
          pin: `0.0.1${EVIL}`,
        });
        registerHome(defaults(), [repo]);
        return {
          args: [],
          env: {},
          want: [`pinned at 0.0.1${ESCAPED}`],
        };
      },
    },
    {
      field: "knowledge path and repoRoot warnings",
      run: () => {
        const repo = makeRepo();
        setManifestField(repo, {
          knowledge: [{ path: `docs/kb${EVIL}`, repoRoot: `r${EVIL}` }],
        });
        registerHome(defaults(), [repo]);
        return {
          args: [],
          env: {},
          want: [
            `knowledge: missing configured knowledge path: docs/kb${ESCAPED}`,
            `knowledge: missing configured knowledge repoRoot: r${ESCAPED}`,
          ],
        };
      },
    },
    {
      field: "codex warning (config file path from CODEX_HOME)",
      run: () => {
        const repo = makeRepo();
        setManifestField(repo, { harnesses: ["codex"] });
        writeFileSync(join(repo, "AGENTS.md"), "small\n", "utf8");
        const codexHome = join(home, `codex${EVIL}`);
        mkdirSync(codexHome, { recursive: true });
        writeFileSync(
          join(codexHome, "config.toml"),
          "project_doc_max_bytes = 0\n",
          "utf8",
        );
        registerHome(defaults(), [repo]);
        return {
          args: [],
          env: { CODEX_HOME: codexHome },
          want: [
            `codex: codex budget: AGENTS.md is never loaded: the user config file ${join(home, "codex")}${ESCAPED}/config.toml`,
          ],
        };
      },
    },
    {
      field: "pruned target list (registry path)",
      run: () => {
        const repo = withEvilName(makeRepo());
        registerHome(defaults(), [repo]);
        rmSync(repo, { recursive: true, force: true });
        return {
          args: ["--prune"],
          env: {},
          want: [`pruned: ${repo.replace(EVIL, "")}${ESCAPED}`],
        };
      },
    },
    {
      field: "operator home line",
      run: () => {
        const repo = makeRepo();
        registerHome(defaults(), [repo]);
        const evilHome = `${home}${EVIL}`;
        renameSync(home, evilHome);
        home = evilHome;
        return {
          args: [],
          env: {},
          want: [
            `Operator home: ${evilHome.replace(EVIL, "")}${ESCAPED} (kit v`,
          ],
        };
      },
    },
    {
      field: "untracked file name",
      run: () => {
        const repo = makeRepo();
        writeFileSync(
          join(repo, ".claude", "skills", "orchestrator-workflow", `x${EVIL}`),
          "",
          "utf8",
        );
        registerHome(defaults(), [repo]);
        return {
          args: [],
          env: {},
          want: [
            `untracked: ${join(".claude", "skills", "orchestrator-workflow", "x")}${ESCAPED} (kit path not in the manifest)`,
          ],
        };
      },
    },
    {
      field: "manifest files key (rejected, so no drift line)",
      run: () => {
        const repo = makeRepo();
        const manifestPath = join(repo, ".ai", "workflow", "manifest.json");
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
        manifest.files[`.claude/agents/x${EVIL}.md`] = "0".repeat(64);
        writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");
        registerHome(defaults(), [repo]);
        return { args: [], env: {}, want: ["clean  "] };
      },
    },
  ];

  it.each(rows)("$field", ({ run }) => {
    const { args, env, want } = run();
    const result = runCliWithEnv(env, ...args);
    expect(result.status, result.stderr).toBe(0);
    for (const stream of [result.stdout, result.stderr]) {
      // Only the line breaks of the output itself may remain raw.
      expect(stream.replace(/\n/g, "")).not.toMatch(CONTROL);
    }
    for (const fragment of want) expect(result.stdout).toContain(fragment);
    expect(result.stdout).not.toContain("drift");
  });
});

describe("CLI --json combined with --prune", () => {
  it("reflects the post-prune registry in the JSON report", () => {
    const cleanRepo = makeRepo();
    const missingRepo = makeRepo();
    registerHome(defaults(), [cleanRepo, missingRepo]);
    rmSync(missingRepo, { recursive: true, force: true });

    const result = runCli("--json", "--prune");
    const parsed = JSON.parse(result.stdout);
    expect(parsed.targets.map((t: { path: string }) => t.path)).toEqual([
      cleanRepo,
    ]);
    expect(parsed.pruned).toEqual([missingRepo]);
    expect(parsed.exitCode).toBe(0);
    expect(result.status).toBe(0);

    const onDisk = JSON.parse(
      readFileSync(join(home, "manifest.json"), "utf8"),
    );
    expect((onDisk.targets as { path: string }[]).map((t) => t.path)).toEqual([
      cleanRepo,
    ]);
    expect(parsed.unvalidatedDropped).toBe(0);
  });

  it("reports unvalidatedDropped when the file held one raw entry the parser could not validate", () => {
    const cleanRepo = makeRepo();
    const missingRepo = makeRepo();
    registerHome(defaults(), [cleanRepo, missingRepo]);
    rmSync(missingRepo, { recursive: true, force: true });

    // Inject one raw target entry that `readOperatorManifest`'s own
    // per-entry validation drops (missing `lastAppliedAt`): invisible to
    // the parsed manifest, but still present in the file's raw JSON.
    const manifestPath = join(home, "manifest.json");
    const onDisk = JSON.parse(readFileSync(manifestPath, "utf8"));
    onDisk.targets.push({
      path: "/not/a/real/target",
      lastAppliedVersion: "0.0.0",
    });
    writeFileSync(manifestPath, `${JSON.stringify(onDisk, null, 2)}\n`, "utf8");

    const result = runCli("--json", "--prune");
    const parsed = JSON.parse(result.stdout);
    expect(parsed.pruned).toEqual([missingRepo]);
    expect(parsed.unvalidatedDropped).toBe(1);
  });
});

describe("operator-manifest-unreadable", () => {
  it("(9) --json emits the operator-manifest-unreadable error object and exits 2", () => {
    writeFileSync(join(home, "manifest.json"), "{ not valid json", "utf8");
    const result = runCli("--json");
    const parsed = JSON.parse(result.stdout);
    expect(parsed).toEqual({
      operatorHome: resolve(home),
      operatorVersion: PACKAGE_VERSION,
      targets: [],
      pruned: [],
      exitCode: 2,
      unvalidatedDropped: 0,
      error: "operator-manifest-unreadable",
    });
    expect(result.status).toBe(2);
  });

  it("prints the repair hint to stderr, distinct from the no-operator-manifest hint, and exits 2", () => {
    writeFileSync(join(home, "manifest.json"), "{ not valid json", "utf8");
    const result = runCli();
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(join(resolve(home), "manifest.json"));
    expect(result.stderr).toContain("is unreadable; back it up and repair it");
    expect(result.stderr).not.toContain("No operator setup found");
    expect(result.stdout).toBe("");
  });
});

describe("doctor routing normalization", () => {
  it("does not abort or prune a malformed routing target while checking healthy targets", () => {
    const malformed = makeRepo();
    const healthy = makeRepo();
    setManifestField(malformed, { routing: { codxe: {} } });
    registerHome(defaults(), [malformed, healthy]);
    const report = runDoctor(home, { prune: true });
    expect(
      report.targets.find((target) => target.path === malformed),
    ).toMatchObject({ status: "unverifiable", reason: "manifest unreadable" });
    expect(
      report.targets.find((target) => target.path === healthy)?.status,
    ).toBe("clean");
    expect(report.pruned).toEqual([]);
    expect(
      JSON.parse(readFileSync(join(home, "manifest.json"), "utf8")).targets,
    ).toHaveLength(2);
    expect(() =>
      runInit({
        targetDir: malformed,
        harnesses: ["claude"],
        models: { ...DEFAULT_MODELS },
      }),
    ).toThrow(/Unknown harness/);
  });

  it("treats materialized Claude routing as equivalent to legacy defaults", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    expect(
      readInstalledManifest(repo)?.routing?.claude?.implementer?.medium?.model,
    ).toBe("sonnet");
    expect(runDoctor(home, {}).targets[0]).toMatchObject({
      status: "clean",
      divergence: { models: false },
    });
    expect(runDoctor(home, {}).targets[0].divergence?.routing).toBeUndefined();
  });

  it("reports a pre-routing target as clean against a pre-routing operator manifest with equal models", () => {
    const models = {
      ...DEFAULT_MODELS,
      "task-slicer": "sonnet",
      advisor: "opus",
    };
    const repo = mkdtempSync(join(tmpdir(), "ow-doctor-repo-"));
    repos.push(repo);
    runInit({
      targetDir: repo,
      harnesses: ["claude"],
      models,
      tiers: true,
    });
    // Both manifests predate routing: neither records a `routing` field.
    setManifestField(repo, { routing: undefined });
    expect(
      JSON.parse(
        readFileSync(join(repo, ".ai", "workflow", "manifest.json"), "utf8"),
      ).routing,
    ).toBeUndefined();
    registerHome(defaults({ tiers: true, models }), [realpathSync(repo)]);
    expect(
      JSON.parse(readFileSync(join(home, "manifest.json"), "utf8")).defaults
        .routing,
    ).toBeUndefined();
    const target = runDoctor(home, {}).targets[0];
    expect(target.divergence?.routing).toBeUndefined();
    expect(target.status).toBe("clean");
  });

  it("reports routing divergence for a target installed by this version against an operator manifest that records no routing", () => {
    const repo = mkdtempSync(join(tmpdir(), "ow-doctor-repo-"));
    repos.push(repo);
    // The target records the current per-role routing of its tier variants.
    runInit({
      targetDir: repo,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
      tiers: true,
    });
    expect(readInstalledManifest(repo)?.routing).toBeDefined();
    // The operator manifest predates routing, so it reads as the
    // tier-uniform table of that time.
    registerHome(defaults({ tiers: true }), [realpathSync(repo)]);
    expect(
      JSON.parse(readFileSync(join(home, "manifest.json"), "utf8")).defaults
        .routing,
    ).toBeUndefined();
    const target = runDoctor(home, {}).targets[0];
    expect(target.divergence).toEqual({
      profile: false,
      tiers: false,
      models: false,
      routing: true,
    });
    expect(target.status).toBe("divergent");
  });

  it("ignores routing outside the installed harness, profile, and tier scope", () => {
    const repo = makeRepo({ profile: "minimal" });
    registerHome(
      defaults({
        profile: "minimal",
        routing: {
          codex: {
            implementer: { medium: { model: "gpt-custom", effort: "high" } },
          },
          claude: {
            explorer: { medium: { model: "haiku", effort: "high" } },
            implementer: { xhigh: { model: "haiku", effort: "medium" } },
          },
        },
      }),
      [repo],
    );
    expect(runDoctor(home, {}).targets[0].status).toBe("clean");
  });

  it("compares opencode ids when recorded and reports offline gaps for legacy aliases", () => {
    const repo = makeRepo({ profile: "minimal" });
    const routing = {
      opencode: {
        implementer: {
          medium: { model: "provider/pinned", effort: "medium" as const },
        },
        reviewer: {
          high: { model: "provider/pinned", effort: "high" as const },
        },
      },
    };
    runInit({
      targetDir: repo,
      harnesses: ["opencode"],
      models: { ...DEFAULT_MODELS },
      profile: "minimal",
      routing,
    });
    registerHome(defaults({ harnesses: ["opencode"], profile: "minimal" }), [
      repo,
    ]);
    const unknown = runDoctor(home, {}).targets[0];
    expect(unknown.divergence?.routing).toBeUndefined();
    expect(unknown.routingComparisonGaps).toHaveLength(2);
    expect(unknown.routingComparisonGaps?.[0]).toContain(
      "opencode/implementer/medium",
    );
    registerHome(
      defaults({ harnesses: ["opencode"], profile: "minimal", routing }),
      [repo],
    );
    const equal = runDoctor(home, {}).targets[0];
    expect(equal.status).toBe("clean");
    expect(equal.routingComparisonGaps).toBeUndefined();
    registerHome(
      defaults({
        harnesses: ["opencode"],
        profile: "minimal",
        routing: {
          opencode: {
            ...routing.opencode,
            implementer: {
              medium: { model: "provider/other", effort: "medium" },
            },
          },
        },
      }),
      [repo],
    );
    expect(runDoctor(home, {}).targets[0].divergence?.routing).toBe(true);
  });
});

describe("runDoctor: Codex instruction-budget warnings", () => {
  /** A fresh repo whose own repo manifest selects the codex harness (the
   * installed kit files stay a claude install; only the manifest's
   * `harnesses` list matters to the budget check's gate). */
  function makeCodexRepo(): string {
    const repo = makeRepo();
    setManifestField(repo, { harnesses: ["codex"] });
    return repo;
  }

  /** runDoctor options pinning the Codex user-config layer to a directory
   * under the operator-home temp dir and an empty environment, so no test
   * ever reads the real home directory or the real `CODEX_HOME`. */
  function codexRun(
    userHomeDir = join(home, "fake-user-home"),
    env: Record<string, string> = {},
  ) {
    return { codexInputs: { homeDir: userHomeDir, env } };
  }

  /** Writes `<dir>/config.toml` (a Codex config dir), creating `dir`. */
  function writeCodexConfigAt(dir: string, text: string): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.toml"), text, "utf8");
  }

  /** Exactly `bytes` bytes of content: `x` padding ending in a newline at
   * offset `headingOffset - 1`, then `heading` (whose first line therefore
   * starts exactly at byte `headingOffset`), then `y` padding to exactly
   * `bytes`. No other line starts with a `#`. */
  function agentsWithHeadingAt(
    bytes: number,
    headingOffset: number,
    heading: string,
  ): string {
    const before = "x".repeat(headingOffset - 1) + "\n";
    const after = "y".repeat(bytes - headingOffset - heading.length);
    return `${before}${heading}${after}`;
  }

  it("warns with size, the 32768-byte default budget and the first lost heading when no config sets project_doc_max_bytes", () => {
    const repo = makeCodexRepo();
    writeFileSync(
      join(repo, "AGENTS.md"),
      agentsWithHeadingAt(33000, 32768, "## Lost heading\n"),
      "utf8",
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings).toEqual([
      "codex budget: AGENTS.md is 33000 bytes, over the 32768-byte " +
        "project_doc_max_bytes budget from default; Codex silently " +
        'truncates the file; first heading lost entirely: "## Lost heading"',
    ]);
    expect(report.targets[0].status).toBe("clean");
    expect(report.exitCode).toBe(0);
  });

  const OVER_LIMIT = 8 * 1024 * 1024 + 1;
  /** Puts a file outside the repo and links `path` in the repo to it. */
  function linkOutside(repo: string, path: string, text: string): void {
    const outside = join(home, "outside");
    writeFileSync(outside, text, "utf8");
    rmSync(join(repo, path), { force: true });
    symlinkSync(outside, join(repo, path));
  }

  it.each<[string, (repo: string) => void, string]>([
    [
      "AGENTS.md is a link",
      (repo) => linkOutside(repo, "AGENTS.md", "x".repeat(33000)),
      "codex budget: not checked for AGENTS.md: it is a symbolic link",
    ],
    [
      "AGENTS.override.md is a link",
      (repo) => linkOutside(repo, "AGENTS.override.md", "x".repeat(33000)),
      "codex budget: not checked for AGENTS.override.md: it is a symbolic link",
    ],
    [
      "AGENTS.md is over the read limit",
      (repo) => truncateSync(join(repo, "AGENTS.md"), OVER_LIMIT),
      "codex budget: not checked for AGENTS.md: it is over the read limit of 8388608 bytes (8 MiB)",
    ],
    [
      "the project config is a link",
      (repo) => {
        mkdirSync(join(repo, ".codex"));
        linkOutside(
          repo,
          join(".codex", "config.toml"),
          "project_doc_max_bytes = 10\n",
        );
      },
      "/.codex/config.toml: it is a symbolic link; the budget from this layer is unknown",
    ],
    [
      "the project config lies behind a link",
      (repo) => {
        writeCodexConfigAt(join(home, "dir"), "project_doc_max_bytes = 10\n");
        symlinkSync(join(home, "dir"), join(repo, ".codex"));
      },
      "/.codex; the budget from this layer is unknown",
    ],
    [
      "the user config is over the read limit",
      () => {
        const dir = join(home, "fake-user-home", ".codex");
        writeCodexConfigAt(dir, "");
        truncateSync(join(dir, "config.toml"), OVER_LIMIT);
      },
      "/fake-user-home/.codex/config.toml: it is over the read limit of 8388608 bytes (8 MiB)",
    ],
  ])("says what it did not read when %s", (_label, prepare, words) => {
    const repo = makeCodexRepo();
    prepare(repo);
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings).toEqual([
      expect.stringContaining(words),
    ]);
    expect(report.targets[0].status).toBe("clean");
    expect(report.exitCode).toBe(0);
  });

  it("follows a link at the user config, which is the operator's own", () => {
    const repo = makeCodexRepo();
    const dir = join(home, "fake-user-home", ".codex");
    writeCodexConfigAt(join(home, "dotfiles"), "project_doc_max_bytes = 10\n");
    mkdirSync(dir, { recursive: true });
    symlinkSync(
      join(home, "dotfiles", "config.toml"),
      join(dir, "config.toml"),
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings?.[0]).toContain(
      "over the 10-byte project_doc_max_bytes budget from user config",
    );
  });

  it("does not warn for a 30000-byte AGENTS.md inside the 32768-byte default budget", () => {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "x".repeat(30000), "utf8");
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings).toBeUndefined();
    expect(report.exitCode).toBe(0);
  });

  it("does not warn for a 33000-byte AGENTS.md when the manifest selects only claude", () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "AGENTS.md"), "x".repeat(33000), "utf8");
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings).toBeUndefined();
    expect(report.exitCode).toBe(0);
  });

  it("does not warn when the file is exactly the size of the budget", () => {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "x".repeat(33000), "utf8");
    writeCodexConfigAt(
      join(home, "fake-user-home", ".codex"),
      "project_doc_max_bytes = 33000\n",
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings).toBeUndefined();
    expect(report.exitCode).toBe(0);
  });

  it("names the first heading lost even when an earlier heading survives the budget", () => {
    const repo = makeCodexRepo();
    writeFileSync(
      join(repo, "AGENTS.md"),
      "# Kept heading\n" +
        agentsWithHeadingAt(33000 - 15, 32768 - 15, "## Lost heading\n"),
      "utf8",
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    const warning = report.targets[0].codexWarnings?.[0];
    expect(warning).toContain('first heading lost entirely: "## Lost heading"');
    expect(warning).not.toContain("Kept");
    expect(report.exitCode).toBe(0);
  });

  it("says no heading is lost entirely when none starts at or after the budget", () => {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "x".repeat(33000), "utf8");
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings?.[0]).toContain(
      "no heading starts at or after the budget, so no heading is lost entirely",
    );
    expect(report.exitCode).toBe(0);
  });

  it("the user config budget applies when only the user config sets project_doc_max_bytes", () => {
    const repo = makeCodexRepo();
    writeFileSync(
      join(repo, "AGENTS.md"),
      agentsWithHeadingAt(20000, 16384, "## Lost\n"),
      "utf8",
    );
    writeCodexConfigAt(
      join(home, "fake-user-home", ".codex"),
      "project_doc_max_bytes = 16384\n",
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings?.[0]).toContain(
      "is 20000 bytes, over the 16384-byte project_doc_max_bytes budget from user config",
    );
    expect(report.exitCode).toBe(0);
  });

  it("the project config budget applies when only the project config sets project_doc_max_bytes", () => {
    const repo = makeCodexRepo();
    writeFileSync(
      join(repo, "AGENTS.md"),
      agentsWithHeadingAt(20000, 16384, "## Lost\n"),
      "utf8",
    );
    writeCodexConfigAt(join(repo, ".codex"), "project_doc_max_bytes = 16384\n");
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings?.[0]).toContain(
      "is 20000 bytes, over the 16384-byte project_doc_max_bytes budget from project config",
    );
    expect(report.exitCode).toBe(0);
  });

  it("the project config budget wins in both directions when both files set project_doc_max_bytes", () => {
    const smallerProjectRepo = makeCodexRepo();
    writeFileSync(
      join(smallerProjectRepo, "AGENTS.md"),
      agentsWithHeadingAt(20000, 16384, "## Lost\n"),
      "utf8",
    );
    writeCodexConfigAt(
      join(home, "user-larger", ".codex"),
      "project_doc_max_bytes = 65536\n",
    );
    writeCodexConfigAt(
      join(smallerProjectRepo, ".codex"),
      "project_doc_max_bytes = 16384\n",
    );
    const largerProjectRepo = makeCodexRepo();
    writeFileSync(
      join(largerProjectRepo, "AGENTS.md"),
      "x".repeat(33000),
      "utf8",
    );
    writeCodexConfigAt(
      join(home, "user-smaller", ".codex"),
      "project_doc_max_bytes = 16384\n",
    );
    writeCodexConfigAt(
      join(largerProjectRepo, ".codex"),
      "project_doc_max_bytes = 65536\n",
    );
    registerHome(defaults(), [smallerProjectRepo, largerProjectRepo]);
    const smallerRun = runDoctor(home, codexRun(join(home, "user-larger")));
    const smaller = smallerRun.targets.find(
      (target) => target.path === smallerProjectRepo,
    );
    expect(smaller?.codexWarnings?.[0]).toContain(
      "over the 16384-byte project_doc_max_bytes budget from project config",
    );
    expect(smallerRun.exitCode).toBe(0);
    const largerRun = runDoctor(home, codexRun(join(home, "user-smaller")));
    const larger = largerRun.targets.find(
      (target) => target.path === largerProjectRepo,
    );
    expect(larger?.codexWarnings).toBeUndefined();
    expect(largerRun.exitCode).toBe(0);
  });

  it("the default budget applies when the user config file is present but sets no project_doc_max_bytes", () => {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "x".repeat(33000), "utf8");
    writeCodexConfigAt(join(home, "fake-user-home", ".codex"), "");
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings?.[0]).toContain(
      "over the 32768-byte project_doc_max_bytes budget from default",
    );
    expect(report.exitCode).toBe(0);
  });

  it("the default budget applies when no user config file exists", () => {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "x".repeat(33000), "utf8");
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings?.[0]).toContain(
      "over the 32768-byte project_doc_max_bytes budget from default",
    );
    expect(report.exitCode).toBe(0);
  });

  it("a set CODEX_HOME wins over the <home>/.codex fallback for the user config", () => {
    const repo = makeCodexRepo();
    writeFileSync(
      join(repo, "AGENTS.md"),
      agentsWithHeadingAt(20000, 16384, "## Lost\n"),
      "utf8",
    );
    writeCodexConfigAt(
      join(home, "codex-home"),
      "project_doc_max_bytes = 16384\n",
    );
    writeCodexConfigAt(
      join(home, "fake-user-home", ".codex"),
      "project_doc_max_bytes = 40000\n",
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(
      home,
      codexRun(join(home, "fake-user-home"), {
        CODEX_HOME: join(home, "codex-home"),
      }),
    );
    expect(report.targets[0].codexWarnings?.[0]).toContain(
      "over the 16384-byte project_doc_max_bytes budget from user config",
    );
    expect(report.exitCode).toBe(0);
  });

  it("an unset CODEX_HOME falls back to <home>/.codex for the user config", () => {
    const repo = makeCodexRepo();
    writeFileSync(
      join(repo, "AGENTS.md"),
      agentsWithHeadingAt(20000, 16384, "## Lost\n"),
      "utf8",
    );
    writeCodexConfigAt(
      join(home, "fake-user-home", ".codex"),
      "project_doc_max_bytes = 16384\n",
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings?.[0]).toContain(
      "over the 16384-byte project_doc_max_bytes budget from user config",
    );
    expect(report.exitCode).toBe(0);
  });

  it("a user config project_doc_max_bytes of 0 makes Codex load no project instruction file at all", () => {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "small\n", "utf8");
    writeCodexConfigAt(
      join(home, "fake-user-home", ".codex"),
      "project_doc_max_bytes = 0\n",
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings).toEqual([
      "codex budget: AGENTS.md is never loaded: the user config file " +
        join(home, "fake-user-home", ".codex", "config.toml") +
        " sets project_doc_max_bytes = 0, and Codex loads no project " +
        "instruction file at all",
    ]);
    expect(report.exitCode).toBe(0);
  });

  it("a project config project_doc_max_bytes of 0 makes Codex load no project instruction file at all", () => {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "small\n", "utf8");
    writeCodexConfigAt(join(repo, ".codex"), "project_doc_max_bytes = 0\n");
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings).toEqual([
      "codex budget: AGENTS.md is never loaded: the project config file " +
        join(repo, ".codex", "config.toml") +
        " sets project_doc_max_bytes = 0, and Codex loads no project " +
        "instruction file at all",
    ]);
    expect(report.exitCode).toBe(0);
  });

  it("a quoted string in the user config makes Codex refuse to load that configuration", () => {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "small\n", "utf8");
    writeCodexConfigAt(
      join(home, "fake-user-home", ".codex"),
      'project_doc_max_bytes = "abc"\n',
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings).toEqual([
      "codex budget: Codex rejects the user config file " +
        join(home, "fake-user-home", ".codex", "config.toml") +
        ': project_doc_max_bytes = "abc" is not a non-negative integer, ' +
        "so Codex refuses to load that configuration",
    ]);
    expect(report.exitCode).toBe(0);
  });

  it("a negative number in the user config makes Codex refuse to load that configuration", () => {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "small\n", "utf8");
    writeCodexConfigAt(
      join(home, "fake-user-home", ".codex"),
      "project_doc_max_bytes = -5\n",
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings).toEqual([
      "codex budget: Codex rejects the user config file " +
        join(home, "fake-user-home", ".codex", "config.toml") +
        ": project_doc_max_bytes = -5 is not a non-negative integer, " +
        "so Codex refuses to load that configuration",
    ]);
    expect(report.exitCode).toBe(0);
  });

  it("a quoted string in the project config makes Codex refuse to load that configuration", () => {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "small\n", "utf8");
    writeCodexConfigAt(join(repo, ".codex"), 'project_doc_max_bytes = "abc"\n');
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings).toEqual([
      "codex budget: Codex rejects the project config file " +
        join(repo, ".codex", "config.toml") +
        ': project_doc_max_bytes = "abc" is not a non-negative integer, ' +
        "so Codex refuses to load that configuration",
    ]);
    expect(report.exitCode).toBe(0);
  });

  it("a valid user value does not rescue an invalid project config value: Codex rejects the project config", () => {
    const repo = makeCodexRepo();
    writeFileSync(
      join(repo, "AGENTS.md"),
      agentsWithHeadingAt(20000, 16384, "## Lost\n"),
      "utf8",
    );
    writeCodexConfigAt(join(repo, ".codex"), 'project_doc_max_bytes = "abc"\n');
    writeCodexConfigAt(
      join(home, "fake-user-home", ".codex"),
      "project_doc_max_bytes = 16384\n",
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    const warning = report.targets[0].codexWarnings?.[0];
    expect(warning).toContain(
      "Codex rejects the project config file " +
        join(repo, ".codex", "config.toml"),
    );
    expect(warning).toContain('project_doc_max_bytes = "abc"');
    expect(warning).not.toContain("16384");
    expect(warning).not.toContain("user config");
    expect(report.exitCode).toBe(0);
  });

  // @iarna/toml returns an integer outside the safe JS range as
  // BigInt.asIntN(64, literal): the high bits are gone, so doctor cannot
  // tell what the literal was and reports the budget as unknown. Codex
  // itself accepts integers up to 9223372036854775807 and rejects larger
  // ones.
  it("an integer literal beyond the safe JS range whose 64-bit narrowing is positive (99999999999999999999) is reported as unknown, never as rejected or as a budget", () => {
    expectUserBudgetUnknown(
      "project_doc_max_bytes = 99999999999999999999\n",
      "outside the range doctor can read exactly; Codex accepts up to 9223372036854775807",
    );
  });

  it("a project_doc_max_bytes line under a [table] header is not a top-level value, so the default budget applies", () => {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "x".repeat(33000), "utf8");
    writeCodexConfigAt(
      join(home, "fake-user-home", ".codex"),
      "[profiles.x]\nproject_doc_max_bytes = 16384\n",
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings?.[0]).toContain(
      "over the 32768-byte project_doc_max_bytes budget from default",
    );
    expect(report.exitCode).toBe(0);
  });

  it("an inline comment after the value is stripped and the value applies", () => {
    const repo = makeCodexRepo();
    writeFileSync(
      join(repo, "AGENTS.md"),
      agentsWithHeadingAt(20000, 16384, "## Lost\n"),
      "utf8",
    );
    writeCodexConfigAt(
      join(home, "fake-user-home", ".codex"),
      "project_doc_max_bytes = 16384 # note\n",
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings?.[0]).toContain(
      "over the 16384-byte project_doc_max_bytes budget from user config",
    );
    expect(report.exitCode).toBe(0);
  });

  /** For the user config value text `raw`, doctor resolves the budget to
   * `bytes`: a 70000-byte AGENTS.md warns as over that user-config budget. */
  function expectUserBudget(raw: string, bytes: number): void {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "x".repeat(70000), "utf8");
    writeCodexConfigAt(
      join(home, "fake-user-home", ".codex"),
      `project_doc_max_bytes = ${raw}\n`,
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings?.[0]).toContain(
      `over the ${bytes}-byte project_doc_max_bytes budget from user config`,
    );
    expect(report.exitCode).toBe(0);
  }

  for (const [form, bytes] of [
    ["65_536", 65536],
    ["+16384", 16384],
    ["0x10000", 65536],
    ["0o200000", 65536],
    ["0b10000000000000000", 65536],
  ] as const) {
    it(`accepts the TOML integer form ${form} as a ${bytes}-byte budget`, () => {
      expectUserBudget(form, bytes);
    });
  }

  /** Writes the user config with this exact text and expects the warning
   * that says Codex rejects that file, naming the file, quoting the given
   * part of the reason, and comparing no size at all. */
  function expectUserConfigRejected(text: string, contains: string): void {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "small\n", "utf8");
    const userDir = join(home, "fake-user-home", ".codex");
    writeCodexConfigAt(userDir, text);
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    const warning = report.targets[0].codexWarnings?.[0];
    expect(warning).toContain(
      "codex budget: Codex rejects the user config file " +
        join(userDir, "config.toml") +
        ": ",
    );
    expect(warning).toContain(contains);
    expect(warning).toContain(", so Codex refuses to load that configuration");
    expect(warning).not.toContain("bytes, over the");
    expect(report.exitCode).toBe(0);
  }

  /** Writes the user config with this exact text and expects the warning
   * that says the budget of that layer is unknown, never that Codex
   * rejects the file. `cause` is the part of the warning that says why;
   * the warning gives the AGENTS.md size and the default budget for
   * context and makes no size comparison. */
  function expectUserBudgetUnknown(text: string, cause: string): string {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "x".repeat(33000), "utf8");
    const userDir = join(home, "fake-user-home", ".codex");
    writeCodexConfigAt(userDir, text);
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings).toHaveLength(1);
    const warning = report.targets[0].codexWarnings?.[0] ?? "";
    expect(warning).toContain("codex budget: ");
    expect(warning).toContain(cause);
    expect(warning).toContain(join(userDir, "config.toml"));
    expect(warning).toContain(
      "the budget from this layer is unknown, so no size comparison is made " +
        "(AGENTS.md is 33000 bytes, the default budget is 32768 bytes)",
    );
    expect(warning).not.toContain("Codex rejects");
    expect(warning).not.toContain("refuses to load");
    expect(warning).not.toContain("over the");
    expect(report.exitCode).toBe(0);
    return warning;
  }

  it("a radix integer with a sign (+0x64) is a TOML syntax error for doctor's parser, so the budget is unknown", () => {
    const userDir = join(home, "fake-user-home", ".codex");
    const warning = expectUserBudgetUnknown(
      "project_doc_max_bytes = +0x64\n",
      "doctor could not read the user config file " +
        join(userDir, "config.toml") +
        " with its TOML 0.5 parser (Unexpected character",
    );
    expect(warning).toContain(
      "); Codex reads TOML 1.1 and may load the file; the budget from this layer is unknown",
    );
  });

  it("a key set twice is an error for doctor's parser, so the budget is unknown", () => {
    expectUserBudgetUnknown(
      "project_doc_max_bytes = 16384\nproject_doc_max_bytes = 8192\n",
      "with its TOML 0.5 parser (Can't redefine existing key",
    );
  });

  it("a genuine TOML syntax error makes the budget unknown and quotes the parser's first line, never that Codex rejects the file", () => {
    expectUserBudgetUnknown(
      "project_doc_max_bytes = \n",
      "with its TOML 0.5 parser (Unexpected character, expecting string, number, datetime, boolean",
    );
  });

  // TOML 1.0 allows arrays of mixed types; the 0.5 parser refuses them and
  // Codex 0.163.0 loads such a file.
  it("a mixed-type array (TOML 1.0) that doctor's parser refuses makes the budget unknown, never that Codex rejects the file", () => {
    expectUserBudgetUnknown(
      'project_doc_max_bytes = 16384\nmix = [1, "a"]\n',
      "with its TOML 0.5 parser (",
    );
  });

  // TOML 1.1 allows an inline table over several lines; the 0.5 parser
  // refuses it and Codex 0.163.0 loads such a file.
  it("an inline table spread over several lines (TOML 1.1) that doctor's parser refuses makes the budget unknown, never that Codex rejects the file", () => {
    expectUserBudgetUnknown(
      "project_doc_max_bytes = 16384\n" +
        '[mcp_servers.a]\nenv = { A = "1",\n B = "2" }\n',
      "with its TOML 0.5 parser (",
    );
  });

  it("an unreadable project config makes the budget unknown for the project layer and the user value is not consulted", () => {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "x".repeat(33000), "utf8");
    writeCodexConfigAt(join(repo, ".codex"), 'mix = [1, "a"]\n');
    writeCodexConfigAt(
      join(home, "fake-user-home", ".codex"),
      "project_doc_max_bytes = 100\n",
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    const warning = report.targets[0].codexWarnings?.[0] ?? "";
    expect(report.targets[0].codexWarnings).toHaveLength(1);
    expect(warning).toContain(
      "could not read the project config file " +
        join(repo, ".codex", "config.toml"),
    );
    expect(warning).toContain(
      "the budget from this layer is unknown, so no size comparison is made",
    );
    expect(warning).not.toContain("Codex rejects");
    expect(warning).not.toContain("user config");
    expect(report.exitCode).toBe(0);
  });

  it('a string value ("65536") is not a non-negative integer, so Codex rejects the file', () => {
    expectUserConfigRejected(
      'project_doc_max_bytes = "65536"\n',
      'project_doc_max_bytes = "65536" is not a non-negative integer',
    );
  });

  it("a float that is not an integer value (65536.5) is not a non-negative integer, so Codex rejects the file", () => {
    expectUserConfigRejected(
      "project_doc_max_bytes = 65536.5\n",
      "project_doc_max_bytes = 65536.5 is not a non-negative integer",
    );
  });

  // 2^64 narrows to exactly 0 in 64 bits; the test pins that doctor does
  // not read it as the integer 0 ("no project instruction file").
  it("an integer literal beyond the safe JS range that narrows to 0 (18446744073709551616) is reported as unknown, not as the integer 0", () => {
    const warning = expectUserBudgetUnknown(
      "project_doc_max_bytes = 18446744073709551616\n",
      "outside the range doctor can read exactly; Codex accepts up to 9223372036854775807",
    );
    expect(warning).not.toContain("never loaded");
  });

  it("a negative integer literal below -2^63 (-9223372036854775809) is reported as unknown, never as a budget", () => {
    expectUserBudgetUnknown(
      "project_doc_max_bytes = -9223372036854775809\n",
      "outside the range doctor can read exactly; Codex accepts up to 9223372036854775807",
    );
  });

  it("a project_doc_max_bytes of -0 is the integer 0, so Codex loads no project instruction file at all", () => {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "small\n", "utf8");
    writeCodexConfigAt(
      join(home, "fake-user-home", ".codex"),
      "project_doc_max_bytes = -0\n",
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings).toEqual([
      "codex budget: AGENTS.md is never loaded: the user config file " +
        join(home, "fake-user-home", ".codex", "config.toml") +
        " sets project_doc_max_bytes = 0, and Codex loads no project " +
        "instruction file at all",
    ]);
    expect(report.exitCode).toBe(0);
  });

  it("a multi-line string holding a project_doc_max_bytes line is not that key, so the default budget applies", () => {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "x".repeat(33000), "utf8");
    writeCodexConfigAt(
      join(home, "fake-user-home", ".codex"),
      'title = """\nproject_doc_max_bytes = 1\n"""\n',
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings?.[0]).toContain(
      "over the 32768-byte project_doc_max_bytes budget from default",
    );
    expect(report.exitCode).toBe(0);
  });

  it('a quoted top-level key "project_doc_max_bytes" = 16384 is recognised as the budget', () => {
    const repo = makeCodexRepo();
    writeFileSync(
      join(repo, "AGENTS.md"),
      agentsWithHeadingAt(20000, 16384, "## Lost\n"),
      "utf8",
    );
    writeCodexConfigAt(
      join(home, "fake-user-home", ".codex"),
      '"project_doc_max_bytes" = 16384\n',
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings?.[0]).toContain(
      "over the 16384-byte project_doc_max_bytes budget from user config",
    );
    expect(report.exitCode).toBe(0);
  });

  it("an integer just above the safe JS range (9007199254740993, which Codex accepts) is reported as unknown because doctor cannot read it exactly", () => {
    expectUserBudgetUnknown(
      "project_doc_max_bytes = 9007199254740993\n",
      "outside the range doctor can read exactly; Codex accepts up to 9223372036854775807",
    );
  });

  it("a literal whose 64-bit narrowing is negative (9223372036854775808, which Codex rejects) is reported as unknown, never as a rejection, because doctor cannot read it exactly", () => {
    expectUserBudgetUnknown(
      "project_doc_max_bytes = 9223372036854775808\n",
      "outside the range doctor can read exactly; Codex accepts up to 9223372036854775807",
    );
  });

  // Known divergence from Codex, pinned here so it stays visible: TOML
  // spells 65536.0 a float and Codex rejects it, but the TOML parser hands
  // JavaScript the number 65536, exactly the integer, and nothing about it
  // says it was a float. doctor therefore reads a 65536-byte budget.
  it("a float with an integer value (65536.0) is the number 65536 to the parser, so doctor reads it as a budget where Codex would reject the file", () => {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "x".repeat(70000), "utf8");
    writeCodexConfigAt(
      join(home, "fake-user-home", ".codex"),
      "project_doc_max_bytes = 65536.0\n",
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings?.[0]).toContain(
      "over the 65536-byte project_doc_max_bytes budget from user config",
    );
    expect(report.exitCode).toBe(0);
  });

  it("a fenced # line past the budget is not a heading, so no heading is lost entirely", () => {
    const repo = makeCodexRepo();
    writeFileSync(
      join(repo, "AGENTS.md"),
      agentsWithHeadingAt(33000, 32768, "```\n# not a heading\n```\n"),
      "utf8",
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings?.[0]).toContain(
      "no heading starts at or after the budget, so no heading is lost entirely",
    );
    expect(report.exitCode).toBe(0);
  });

  it("a ~~~ line inside a ``` fence past the budget does not close that fence, so the heading under it is still fenced off", () => {
    const repo = makeCodexRepo();
    writeFileSync(
      join(repo, "AGENTS.md"),
      agentsWithHeadingAt(
        33000,
        32768,
        "```\n~~~\n## still fenced\n~~~\n```\n",
      ),
      "utf8",
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings?.[0]).toContain(
      "no heading starts at or after the budget, so no heading is lost entirely",
    );
    expect(report.exitCode).toBe(0);
  });

  it("a directory named AGENTS.override.md is not the instruction file, so AGENTS.md is measured", () => {
    const repo = makeCodexRepo();
    mkdirSync(join(repo, "AGENTS.override.md"));
    writeFileSync(join(repo, "AGENTS.md"), "x".repeat(33000), "utf8");
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings?.[0]).toContain(
      "codex budget: AGENTS.md is 33000 bytes",
    );
    expect(report.exitCode).toBe(0);
  });

  it("AGENTS.override.md is measured instead of AGENTS.md when it exists", () => {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "small\n", "utf8");
    writeFileSync(
      join(repo, "AGENTS.override.md"),
      agentsWithHeadingAt(33000, 32768, "## Lost heading\n"),
      "utf8",
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings?.[0]).toContain(
      "codex budget: AGENTS.override.md is 33000 bytes",
    );
    expect(report.exitCode).toBe(0);
  });

  it("AGENTS.md is not measured when a within-budget AGENTS.override.md exists", () => {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "x".repeat(33000), "utf8");
    writeFileSync(join(repo, "AGENTS.override.md"), "small\n", "utf8");
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings).toBeUndefined();
    expect(report.exitCode).toBe(0);
  });

  it("no warning for a 37330-byte AGENTS.md under a 65536-byte user config budget", () => {
    const repo = makeCodexRepo();
    writeFileSync(join(repo, "AGENTS.md"), "x".repeat(37330), "utf8");
    writeCodexConfigAt(
      join(home, "fake-user-home", ".codex"),
      "project_doc_max_bytes = 65536\n",
    );
    registerHome(defaults(), [repo]);
    const report = runDoctor(home, codexRun());
    expect(report.targets[0].codexWarnings).toBeUndefined();
    expect(report.exitCode).toBe(0);
  });
});

/** Seeds the raw operator manifest file with extra raw fields, bypassing the
 * normalising writer, so a prune has something to drop. */
function patchRawManifest(
  defaultsPatch: Record<string, unknown>,
  topPatch: Record<string, unknown> = {},
): void {
  const path = join(home, "manifest.json");
  const raw = JSON.parse(readFileSync(path, "utf8"));
  const next = {
    ...raw,
    ...topPatch,
    defaults: { ...raw.defaults, ...defaultsPatch },
  };
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, "utf8");
}

/** Registers a clean and a soon-missing repo, deletes the latter, returns it. */
function seedPrunable(): string {
  const cleanRepo = makeRepo();
  const missingRepo = makeRepo();
  registerHome(defaults(), [cleanRepo, missingRepo]);
  rmSync(missingRepo, { recursive: true, force: true });
  return missingRepo;
}

function warningLines(stderr: string): string[] {
  return stderr.split("\n").filter((line) => line.startsWith("warning:"));
}

describe("--prune: backup of the operator manifest", () => {
  const backupPath = () => join(home, "manifest.json.bak");

  it("a prune that removes a target leaves a byte-identical backup and rewrites the manifest", () => {
    seedPrunable();
    const before = readFileSync(join(home, "manifest.json"));
    const result = runCli("--prune");
    expect(result.status).toBe(0);
    expect(readFileSync(backupPath()).equals(before)).toBe(true);
    expect(readFileSync(join(home, "manifest.json")).equals(before)).toBe(
      false,
    );
    expect(result.stderr).toContain(`backup: the previous operator manifest`);
    expect(result.stderr).toContain(backupPath());
  });

  it("a second prune replaces the backup (one generation)", () => {
    seedPrunable();
    runCli("--prune");
    const firstBackup = readFileSync(backupPath(), "utf8");
    const another = makeRepo();
    const reg = JSON.parse(readFileSync(join(home, "manifest.json"), "utf8"));
    registerHome(defaults(), [
      another,
      ...reg.targets.map((t: { path: string }) => t.path),
    ]);
    rmSync(another, { recursive: true, force: true });
    const before = readFileSync(join(home, "manifest.json"));
    expect(runCli("--prune").status).toBe(0);
    const secondBackup = readFileSync(backupPath());
    expect(secondBackup.equals(before)).toBe(true);
    expect(secondBackup.toString("utf8")).not.toBe(firstBackup);
  });

  it("a prune that removes nothing writes no backup and leaves the file untouched", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    patchRawManifest({ extraKey: "x" });
    const before = readFileSync(join(home, "manifest.json"));
    const result = runCli("--prune");
    expect(result.status).toBe(0);
    expect(existsSync(backupPath())).toBe(false);
    expect(readFileSync(join(home, "manifest.json")).equals(before)).toBe(true);
    expect(result.stderr).not.toContain("backup:");
    expect(warningLines(result.stderr)).toEqual([]);
  });

  it("a backup that cannot be written leaves the manifest unchanged and exits 2", () => {
    seedPrunable();
    mkdirSync(backupPath());
    writeFileSync(join(backupPath(), "keep"), "x", "utf8");
    const before = readFileSync(join(home, "manifest.json"));
    const result = runCli("--prune", "--json");
    expect(result.status).toBe(2);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.error).toBe("operator-manifest-write-failed");
    expect(parsed.message).toContain("backup");
    expect(readFileSync(join(home, "manifest.json")).equals(before)).toBe(true);
    expect(readdirSync(home).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("restoring the backup brings back the pruned target and the dropped field", () => {
    const missingRepo = seedPrunable();
    patchRawManifest({ models: { reviewer: "not a valid id!" } });
    const beforeManifest = readOperatorManifest(home);
    const beforeRaw = readFileSync(join(home, "manifest.json"), "utf8");
    expect(beforeManifest?.targets.map((t) => t.path)).toContain(missingRepo);

    expect(runCli("--prune").status).toBe(0);
    const afterRaw = JSON.parse(
      readFileSync(join(home, "manifest.json"), "utf8"),
    );
    expect(afterRaw.targets.map((t: { path: string }) => t.path)).not.toContain(
      missingRepo,
    );

    copyFileSync(backupPath(), join(home, "manifest.json"));
    expect(readFileSync(join(home, "manifest.json"), "utf8")).toBe(beforeRaw);
    expect(readOperatorManifest(home)).toEqual(beforeManifest);
    const doctor = JSON.parse(runCli("--json").stdout);
    expect(doctor.targets.map((t: { path: string }) => t.path)).toContain(
      missingRepo,
    );
    expect(
      JSON.parse(readFileSync(join(home, "manifest.json"), "utf8")).defaults
        .models.reviewer,
    ).toBe("not a valid id!");
  });
});

describe("--prune: warnings for values the rewrite drops", () => {
  const RAW = "SECRETRAWVALUE";
  const cases: [
    string,
    Record<string, unknown>,
    Record<string, unknown>,
    string,
  ][] = [
    [
      "invalid model id",
      { models: { reviewer: `${RAW} bad id` } },
      {},
      "warning: defaults.models.reviewer: not a valid model id, dropped",
    ],
    [
      "non-string model",
      { models: { reviewer: 42 } },
      {},
      "warning: defaults.models.reviewer: not a string, dropped",
    ],
    [
      "unknown role",
      { models: { notARole: "opus" } },
      {},
      "warning: defaults.models.notARole: unknown role, dropped",
    ],
    [
      "unknown harness",
      { harnesses: ["claude", RAW] },
      {},
      "warning: defaults.harnesses[1]: unknown harness, dropped",
    ],
    [
      "invalid profile",
      { profile: RAW },
      {},
      `warning: defaults.profile: not a valid profile, replaced by "${DEFAULT_PROFILE}"`,
    ],
    [
      "non-boolean tiers",
      { tiers: RAW },
      {},
      "warning: defaults.tiers: not a boolean, replaced by false",
    ],
    [
      "unknown defaults key",
      { extraKey: RAW },
      {},
      "warning: defaults.extraKey: unknown key, dropped",
    ],
    [
      "unknown top-level key",
      {},
      { extraTop: RAW },
      "warning: extraTop: unknown top-level key, dropped",
    ],
  ];

  for (const [name, defaultsPatch, topPatch, expected] of cases) {
    it(`${name}: exactly one stderr warning, ${expected}, never the raw value`, () => {
      seedPrunable();
      patchRawManifest(defaultsPatch, topPatch);
      const result = runCli("--prune");
      expect(result.status).toBe(0);
      const lines = warningLines(result.stderr);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toBe(expected);
      expect(result.stderr).not.toContain(RAW);
      expect(result.stdout).not.toContain(RAW);
    });
  }

  it("with --json the warning goes to stderr and stdout is the unchanged object", () => {
    const missingRepo = seedPrunable();
    patchRawManifest({ models: { reviewer: 42 } });
    const result = runCli("--prune", "--json");
    expect(warningLines(result.stderr)).toHaveLength(1);
    const parsed = JSON.parse(result.stdout);
    expect(Object.keys(parsed).sort()).toEqual(
      [
        "operatorHome",
        "operatorVersion",
        "targets",
        "pruned",
        "exitCode",
        "unvalidatedDropped",
      ].sort(),
    );
    expect(parsed.pruned).toEqual([missingRepo]);
  });

  it("a manifest with nothing to drop prints no warning line", () => {
    seedPrunable();
    const result = runCli("--prune");
    expect(result.status).toBe(0);
    expect(warningLines(result.stderr)).toEqual([]);
  });

  it("control characters in an unknown key never reach the warning line", () => {
    seedPrunable();
    patchRawManifest({ "bad\nwarning: forged": 1 });
    const result = runCli("--prune");
    expect(warningLines(result.stderr)).toHaveLength(1);
    expect(result.stderr).not.toContain("bad\n");
  });

  it("a non-prune run prints no warning and writes no backup", () => {
    seedPrunable();
    patchRawManifest({ profile: RAW });
    const result = runCli();
    expect(warningLines(result.stderr)).toEqual([]);
    expect(existsSync(join(home, "manifest.json.bak"))).toBe(false);
  });
});

describe("OW_DOCTOR_TEST_LOCK_TIMEOUT_MS", () => {
  const ignored = ["", "abc", "0", "-5", "Infinity", "1.5", " 200", "0200"];

  it("unset: the production default is used and nothing is warned", () => {
    expect(resolveDoctorLockOptions(undefined, true)).toEqual({});
  });

  for (const value of ignored) {
    it(`${JSON.stringify(value)}: ignored with one warning, default used`, () => {
      const resolved = resolveDoctorLockOptions(value, true);
      expect(resolved.lockOptions).toBeUndefined();
      expect(resolved.warning).toContain("OW_DOCTOR_TEST_LOCK_TIMEOUT_MS");

      const missing = seedPrunable();
      const result = runCliWithEnv(
        { OW_DOCTOR_TEST_LOCK_TIMEOUT_MS: value },
        "--prune",
      );
      expect(result.status).toBe(0);
      const lines = warningLines(result.stderr);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("OW_DOCTOR_TEST_LOCK_TIMEOUT_MS");
      if (value.length > 0) expect(lines[0]).not.toContain(value);
      expect(result.stdout).toContain(missing);
    });
  }

  it('"200": accepted, passed to the lock, no warning, a held lock times out', () => {
    expect(resolveDoctorLockOptions("200", true)).toEqual({
      lockOptions: { timeoutMs: 200, pollMs: 10 },
    });
    seedPrunable();
    const lockPath = join(home, ".manifest.lock");
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, "owner"), "other-process", "utf8");
    try {
      const result = runCliWithEnv(
        { OW_DOCTOR_TEST_LOCK_TIMEOUT_MS: "200" },
        "--prune",
        "--json",
      );
      expect(result.status).toBe(2);
      expect(JSON.parse(result.stdout).error).toBe("operator-manifest-locked");
      expect(warningLines(result.stderr)).toEqual([]);
    } finally {
      rmSync(lockPath, { recursive: true, force: true });
    }
  });

  /** Spawns the CLI asynchronously with the operator lock held by a foreign
   * owner, releases the lock from the test once the CLI is known to be past
   * its environment handling (its warning line, or a fixed delay when none is
   * expected), and returns the outcome. A run that honours the production
   * default waits for the release and succeeds; one that took a shortened
   * timeout gives up with exit 2 before it. */
  async function runPruneWithHeldLock(
    value: string | undefined,
  ): Promise<{ status: number | null; stdout: string; stderr: string }> {
    const lockPath = join(home, ".manifest.lock");
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, "owner"), "other-process", "utf8");
    const extraEnv: Record<string, string> =
      value === undefined ? {} : { OW_DOCTOR_TEST_LOCK_TIMEOUT_MS: value };
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", "doctor", "--prune", "--json"],
      {
        cwd: PACKAGE_DIR,
        env: {
          ...process.env,
          CLAUDE_CODE_EFFORT_LEVEL: "",
          [OPERATOR_HOME_ENV]: home,
          ...extraEnv,
        },
      },
    );
    let stdout = "";
    let stderr = "";
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      setTimeout(() => {
        rmSync(lockPath, { recursive: true, force: true });
      }, 1000);
    };
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
      if (stderr.includes("warning:")) release();
    });
    if (value === undefined) setTimeout(release, 4000);
    const status = await new Promise<number | null>((resolve) => {
      child.on("close", resolve);
    });
    rmSync(lockPath, { recursive: true, force: true });
    return { status, stdout, stderr };
  }

  for (const value of [undefined, "0", "abc", "-5", "Infinity", "1.5"]) {
    it(`${value === undefined ? "unset" : JSON.stringify(value)}: the CLI waits out a held lock with the default timeout and prunes`, async () => {
      const missing = seedPrunable();
      const result = await runPruneWithHeldLock(value);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).pruned).toEqual([missing]);
    }, 60_000);
  }

  it('"200": the CLI gives up on the same held lock with operator-manifest-locked', async () => {
    seedPrunable();
    const lockPath = join(home, ".manifest.lock");
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, "owner"), "other-process", "utf8");
    try {
      const result = runCliWithEnv(
        { OW_DOCTOR_TEST_LOCK_TIMEOUT_MS: "200" },
        "--prune",
        "--json",
      );
      expect(result.status).toBe(2);
      expect(JSON.parse(result.stdout).error).toBe("operator-manifest-locked");
    } finally {
      rmSync(lockPath, { recursive: true, force: true });
    }
  });

  it("an unsafe integer is ignored", () => {
    expect(
      resolveDoctorLockOptions("99999999999999999999", true).lockOptions,
    ).toBeUndefined();
  });

  it("without --prune the variable is not read and nothing is warned", () => {
    expect(resolveDoctorLockOptions("abc", false)).toEqual({});
    seedPrunable();
    const result = runCliWithEnv({ OW_DOCTOR_TEST_LOCK_TIMEOUT_MS: "abc" });
    expect(warningLines(result.stderr)).toEqual([]);
  });
});

describe("runDoctor: run-pointer warnings", () => {
  /** The target as a git repository with one linked work tree outside it. */
  function makeGitRepoWithWorktree(): { repo: string; worktree: string } {
    const repo = makeRepo();
    const git = (cwd: string, ...args: string[]) => {
      const result = spawnSync(
        "git",
        [
          "-c",
          "user.email=test@example.com",
          "-c",
          "user.name=Test",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd, encoding: "utf8" },
      );
      expect(result.status).toBe(0);
    };
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    const outside = mkdtempSync(join(tmpdir(), "ow-doctor-wt-"));
    repos.push(outside);
    const worktree = join(realpathSync(outside), "linked");
    git(repo, "worktree", "add", "-q", worktree, "-b", "linked");
    return { repo, worktree };
  }

  /** A run directory with a regular `00-goal.md`, as its real path. */
  function makeRunDir(withGoal = true): string {
    const dir = mkdtempSync(join(tmpdir(), "ow-doctor-run-"));
    repos.push(dir);
    const real = realpathSync(dir);
    if (withGoal) writeFileSync(join(real, "00-goal.md"), "# goal\n", "utf8");
    return real;
  }

  function writePointer(dir: string, text: string): string {
    mkdirSync(join(dir, ".ai"), { recursive: true });
    const file = join(dir, ".ai", "run");
    writeFileSync(file, text, "utf8");
    return file;
  }

  /** Each form is the pointer text for a given run directory, with the
   * reason the strict reader gives; `null` is a valid pointer. */
  const forms: Array<{
    name: string;
    text: (run: string) => string;
    reason: string | null;
  }> = [
    { name: "valid", text: (run) => `${run}\n`, reason: null },
    {
      name: "not absolute",
      text: (run) => `${basename(run)}\n`,
      reason: "does not hold an absolute path",
    },
    {
      name: "dot-dot segment",
      text: (run) => `${run}/../${basename(run)}\n`,
      reason: "does not hold a normalized path",
    },
    {
      name: "directory missing",
      text: (run) => `${run}-gone\n`,
      reason: "does not name an existing directory",
    },
    {
      name: "names a file",
      text: (run) => `${join(run, "00-goal.md")}\n`,
      reason: "does not name an existing directory",
    },
    {
      name: "no 00-goal.md",
      text: () => `${makeRunDir(false)}\n`,
      reason: "names a directory without a regular 00-goal.md",
    },
    {
      name: "00-goal.md is a directory",
      text: () => {
        const run = makeRunDir(false);
        mkdirSync(join(run, "00-goal.md"));
        return `${run}\n`;
      },
      reason: "names a directory without a regular 00-goal.md",
    },
    {
      name: "symbolic link to the run directory",
      text: (run) => {
        const link = `${run}-link`;
        symlinkSync(run, link);
        repos.push(link);
        return `${link}\n`;
      },
      reason: "does not hold the real path of the run directory",
    },
    { name: "empty", text: () => "\n\n", reason: "is empty" },
  ];

  for (const where of ["target", "linked worktree"] as const) {
    for (const form of forms) {
      it(`${where}: ${form.name} pointer ${form.reason === null ? "gives no warning" : "warns"}, status and exit code stay as without a pointer`, () => {
        const { repo, worktree } = makeGitRepoWithWorktree();
        registerHome(defaults(), [repo]);
        const baseline = runDoctor(home, {});
        const dir = where === "target" ? repo : worktree;
        const file = writePointer(dir, form.text(makeRunDir()));
        const report = runDoctor(home, {});
        if (form.reason === null) {
          expect(report.targets[0].pointerWarnings).toBeUndefined();
        } else {
          const warnings = report.targets[0].pointerWarnings ?? [];
          expect(warnings).toHaveLength(1);
          expect(warnings[0].startsWith(`${file} ${form.reason}`)).toBe(true);
        }
        expect(report.targets[0].status).toBe(baseline.targets[0].status);
        expect(report.exitCode).toBe(baseline.exitCode);
      });
    }
  }

  it("a pointer file that is a symbolic link warns", () => {
    const { repo } = makeGitRepoWithWorktree();
    registerHome(defaults(), [repo]);
    const real = writePointer(makeRunDir(), `${makeRunDir()}\n`);
    mkdirSync(join(repo, ".ai"), { recursive: true });
    symlinkSync(real, join(repo, ".ai", "run"));
    expect(runDoctor(home, {}).targets[0].pointerWarnings).toEqual([
      `${join(repo, ".ai", "run")} is a symbolic link`,
    ]);
  });

  it("warns once per bad pointer when the target and its work tree are both bad", () => {
    const { repo, worktree } = makeGitRepoWithWorktree();
    registerHome(defaults(), [repo]);
    const a = writePointer(repo, "relative\n");
    const b = writePointer(worktree, "relative\n");
    expect(runDoctor(home, {}).targets[0].pointerWarnings).toEqual([
      `${a} does not hold an absolute path`,
      `${b} does not hold an absolute path`,
    ]);
  });

  it("a target that is not a git repository is still scanned for its own pointer", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    const file = writePointer(repo, "relative\n");
    expect(runDoctor(home, {}).targets[0].pointerWarnings).toEqual([
      `${file} does not hold an absolute path`,
    ]);
  });

  it("a worktree path with a space is scanned", () => {
    const { repo } = makeGitRepoWithWorktree();
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "ow-doctor-sp-")));
    repos.push(outside);
    const spaced = join(outside, "with space");
    spawnSync("git", ["worktree", "add", "-q", spaced, "-b", "spaced"], {
      cwd: repo,
    });
    registerHome(defaults(), [repo]);
    const file = writePointer(spaced, "relative\n");
    expect(runDoctor(home, {}).targets[0].pointerWarnings).toEqual([
      `${file} does not hold an absolute path`,
    ]);
  });

  it("a worktree path with a newline is scanned", () => {
    const { repo } = makeGitRepoWithWorktree();
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "ow-doctor-nl-")));
    repos.push(outside);
    const odd = join(outside, "a\nb");
    const added = spawnSync(
      "git",
      ["worktree", "add", "-q", odd, "-b", "newline"],
      { cwd: repo },
    );
    expect(added.status).toBe(0);
    registerHome(defaults(), [repo]);
    const file = writePointer(odd, "relative\n");
    expect(runDoctor(home, {}).targets[0].pointerWarnings).toEqual([
      `${file} does not hold an absolute path`,
    ]);
  });

  it("a target nested in a repository reports no pointer of the enclosing repository's worktrees", () => {
    const { repo, worktree } = makeGitRepoWithWorktree();
    writePointer(repo, "relative\n");
    writePointer(worktree, "relative\n");
    const nested = join(repo, "sub");
    mkdirSync(nested);
    runInit({
      targetDir: nested,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
    });
    registerHome(defaults(), [realpathSync(nested)]);
    expect(runDoctor(home, {}).targets[0].pointerWarnings).toBeUndefined();
  });

  it("a target registered through a symbolic link is not scanned twice", () => {
    const { repo, worktree } = makeGitRepoWithWorktree();
    const link = `${repo}-alias`;
    symlinkSync(repo, link);
    repos.push(link);
    registerHome(defaults(), [repo]);
    // A hand-edited registry may keep a path that is not a real path.
    const manifestFile = join(home, "manifest.json");
    writeFileSync(
      manifestFile,
      readFileSync(manifestFile, "utf8").replace(repo, link),
      "utf8",
    );
    writePointer(repo, "relative\n");
    const worktreeFile = writePointer(worktree, "relative\n");
    const warnings = runDoctor(home, {}).targets[0].pointerWarnings ?? [];
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("does not hold an absolute path");
    expect(warnings[1]).toBe(`${worktreeFile} does not hold an absolute path`);
  });

  it("human output escapes control characters in a warning", () => {
    const { repo } = makeGitRepoWithWorktree();
    const run = makeRunDir();
    const evil = `${run}-evil\u001b[31m\nforged`;
    mkdirSync(evil);
    repos.push(evil);
    writeFileSync(join(evil, "00-goal.md"), "# goal\n", "utf8");
    const link = `${run}-lnk`;
    symlinkSync(evil, link);
    repos.push(link);
    registerHome(defaults(), [repo]);
    writePointer(repo, `${link}\n`);
    const human = runCli();
    expect(human.status).toBe(0);
    expect(human.stdout).not.toContain("\u001b");
    expect(human.stdout.split("\n").some((l) => l.startsWith("forged"))).toBe(
      false,
    );
    expect(human.stdout).toContain("pointer:");
  });

  it("CLI --json carries pointerWarnings and the human output prints pointer: lines, exit 0", () => {
    const { repo, worktree } = makeGitRepoWithWorktree();
    registerHome(defaults(), [repo]);
    const file = writePointer(worktree, "relative\n");
    const json = runCli("--json");
    const parsed = JSON.parse(json.stdout);
    expect(parsed.targets[0].status).toBe("clean");
    expect(parsed.targets[0].pointerWarnings).toEqual([
      `${file} does not hold an absolute path`,
    ]);
    expect(json.status).toBe(0);
    const human = runCli();
    expect(human.status).toBe(0);
    expect(human.stdout).toContain(
      `  pointer: ${file} does not hold an absolute path`,
    );
  });

  /** The `targets` entry of a parsed `--json` report for `path`. */
  function targetOf(parsed: unknown, path: string): Record<string, unknown> {
    const targets = (parsed as { targets: Record<string, unknown>[] }).targets;
    const found = targets.find((target) => target["path"] === path);
    if (found === undefined) throw new Error(`no report row for ${path}`);
    return found;
  }

  it("--prune reports the same pointer warnings as doctor without --prune, in JSON and human output", () => {
    const { repo, worktree } = makeGitRepoWithWorktree();
    const missingRepo = makeRepo();
    registerHome(defaults(), [repo, missingRepo]);
    rmSync(missingRepo, { recursive: true, force: true });
    const file = writePointer(worktree, "relative\n");
    const warning = `${file} does not hold an absolute path`;

    const before = runCli("--json");
    expect(before.status).toBe(1); // `missingRepo` is still registered
    const beforeTarget = targetOf(JSON.parse(before.stdout), repo);
    expect(beforeTarget["pointerWarnings"]).toEqual([warning]);

    const after = runCli("--prune", "--json");
    expect(after.status).toBe(0);
    const afterParsed = JSON.parse(after.stdout);
    expect(afterParsed.pruned).toEqual([missingRepo]);
    const afterTarget = targetOf(afterParsed, repo);
    // Same warnings, same whole report row, same key order in the JSON.
    expect(afterTarget["pointerWarnings"]).toEqual([warning]);
    expect(afterTarget).toEqual(beforeTarget);
    expect(Object.keys(afterTarget)).toEqual(Object.keys(beforeTarget));

    for (const args of [[], ["--prune"]] as const) {
      const human = runCli(...args);
      expect(human.stdout).toContain(`  pointer: ${warning}`);
    }
  });

  it("--prune reports no pointer warning for an unverifiable target, as doctor without --prune does", () => {
    const { repo, worktree } = makeGitRepoWithWorktree();
    const missingRepo = makeRepo();
    registerHome(defaults(), [repo, missingRepo]);
    corruptManifest(repo);
    writePointer(repo, "relative\n");
    writePointer(worktree, "relative\n");
    rmSync(missingRepo, { recursive: true, force: true });

    expect(runDoctor(home, {}).targets).toHaveLength(2);
    expect(runDoctor(home, {}).targets[0].status).toBe("unverifiable");
    expect(runDoctor(home, {}).targets[0].pointerWarnings).toBeUndefined();

    const report = runDoctor(home, { prune: true });
    expect(report.pruned).toEqual([missingRepo]);
    expect(report.targets).toHaveLength(1);
    expect(report.targets[0].status).toBe("unverifiable");
    expect(report.targets[0].pointerWarnings).toBeUndefined();
  });

  it("starts no git while the operator manifest lock is held (--prune)", () => {
    const { repo } = makeGitRepoWithWorktree();
    const missingRepo = makeRepo();
    registerHome(defaults(), [repo, missingRepo]);
    rmSync(missingRepo, { recursive: true, force: true });

    const scratch = mkdtempSync(join(tmpdir(), "ow-doctor-git-shim-"));
    try {
      const shimDir = join(scratch, "bin");
      mkdirSync(shimDir);
      const calls = join(scratch, "git-calls.txt");
      const lockDir = join(home, ".manifest.lock");
      const realGit = (process.env["PATH"] ?? "")
        .split(delimiter)
        .map((dir) => join(dir, "git"))
        .find((candidate) => existsSync(candidate));
      if (realGit === undefined) throw new Error("no git on PATH");
      // A stand-in that records, for every call, whether the lock of the
      // operator manifest is held right then, and passes on to the real git
      // so the run behaves exactly as it does without the stand-in.
      writeFileSync(
        join(shimDir, "git"),
        [
          "#!/bin/sh",
          `if [ -e "${lockDir}" ]; then echo held >>"${calls}"`,
          `else echo free >>"${calls}"; fi`,
          `exec "${realGit}" "$@"`,
          "",
        ].join("\n"),
        "utf8",
      );
      chmodSync(join(shimDir, "git"), 0o755);

      const result = runCliWithEnv(
        { PATH: `${shimDir}${delimiter}${process.env["PATH"] ?? ""}` },
        "--prune",
        "--json",
      );
      expect(result.status).toBe(0);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.pruned).toEqual([missingRepo]);
      expect(parsed.targets).toHaveLength(1);

      expect(existsSync(calls)).toBe(true);
      const lines = readFileSync(calls, "utf8").split("\n").filter(Boolean);
      // The stand-in was reached at all, so the check below is not vacuous.
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.filter((line) => line === "held")).toEqual([]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe("CLI --json: repository-controlled text carries no raw DEL, C1 or bidi character", () => {
  /** DEL, a C1 control and a bidirectional override: valid in a directory
   * name, and none of them is escaped by `JSON.stringify` itself. */
  const HOSTILE = "\u007f\u0085\u202e";
  const RAW = /[\u007f-\u009f\u202e]/;

  /** Renames the directory so its last path segment carries HOSTILE. */
  function hostile(dir: string): string {
    const renamed = `${dir}${HOSTILE}`;
    renameSync(dir, renamed);
    repos.push(renamed);
    return realpathSync(renamed);
  }

  const rows: {
    site: string;
    run: () => { result: ReturnType<typeof runCli>; carrier: string };
    pick: (parsed: any) => string;
  }[] = [
    {
      site: "doctor result: target path",
      run: () => {
        const repo = hostile(makeRepo());
        registerHome(defaults(), [repo]);
        return { result: runCli("--json"), carrier: repo };
      },
      pick: (parsed) => parsed.targets[0].path,
    },
    {
      site: "doctor error object: lock timeout message",
      run: () => {
        const evilHome = `${home}${HOSTILE}`;
        renameSync(home, evilHome);
        home = evilHome;
        registerHome(defaults(), [makeRepo()]);
        const lockPath = join(home, ".manifest.lock");
        mkdirSync(lockPath);
        writeFileSync(join(lockPath, "owner"), "other-process", "utf8");
        const result = runCliWithEnv(
          { OW_DOCTOR_TEST_LOCK_TIMEOUT_MS: "200" },
          "--prune",
          "--json",
        );
        return { result, carrier: home };
      },
      pick: (parsed) => parsed.message,
    },
  ];

  it.each(rows)("$site", ({ run, pick }) => {
    const { result, carrier } = run();
    expect(result.stdout).not.toMatch(RAW);
    const value = pick(JSON.parse(result.stdout));
    expect(value).toContain(HOSTILE);
    expect(value).toContain(carrier);
  });
});

describe("runDoctor: CLAUDE_CODE_EFFORT_LEVEL warning", () => {
  const VARIABLE = "CLAUDE_CODE_EFFORT_LEVEL";
  const WARNING =
    "CLAUDE_CODE_EFFORT_LEVEL is set in the environment of this doctor run: " +
    "it overrides every pinned effort of the Claude Code agents " +
    "(doctor sees only its own shell)";

  function run(env: Record<string, string>) {
    return runDoctor(home, {
      codexInputs: { homeDir: join(home, "fake-user-home"), env },
    });
  }

  it.each<
    [string, Record<string, string>, Array<string[] | "missing">, boolean]
  >([
    ["set, a claude target", { [VARIABLE]: "low" }, [["claude"]], true],
    [
      "set, claude only as the second harness of the second target",
      { [VARIABLE]: "low" },
      [["codex"], ["opencode", "claude"]],
      true,
    ],
    [
      "set, two claude targets give one warning",
      { [VARIABLE]: "max" },
      [["claude"], ["claude"]],
      true,
    ],
    ["not set", {}, [["claude"]], false],
    ["empty", { [VARIABLE]: "" }, [["claude"]], false],
    [
      "set, no target uses claude",
      { [VARIABLE]: "low" },
      [["codex"], ["opencode"], []],
      false,
    ],
    ["set, no target at all", { [VARIABLE]: "low" }, [], false],
    [
      "set, only a target whose directory is gone",
      { [VARIABLE]: "low" },
      ["missing"],
      false,
    ],
  ])("%s", (_name, env, targets, warns) => {
    const repos = targets.map((harnesses) => {
      const repo = makeRepo();
      if (harnesses !== "missing") setManifestField(repo, { harnesses });
      return repo;
    });
    // Registered while each one exists; a missing target is removed after.
    registerHome(defaults(), repos);
    for (const [index, harnesses] of targets.entries()) {
      if (harnesses === "missing") {
        rmSync(repos[index], { recursive: true, force: true });
      }
    }
    const baseline = run({});
    const report = run(env);
    expect(report.envWarnings).toEqual(warns ? [WARNING] : undefined);
    expect(report.targets).toEqual(baseline.targets);
    expect(report.exitCode).toBe(baseline.exitCode);
  });

  it.each([
    ["set", "high", true],
    ["empty", "", false],
  ])(
    "CLI text and --json read the process environment: %s",
    (_name, value, warns) => {
      registerHome(defaults(), [makeRepo()]);
      const human = runCliWithEnv({ [VARIABLE]: value });
      const json = runCliWithEnv({ [VARIABLE]: value }, "--json");
      expect(human.stdout.split("\n").includes(`env: ${WARNING}`)).toBe(warns);
      expect(JSON.parse(json.stdout).envWarnings).toEqual(
        warns ? [WARNING] : undefined,
      );
      expect(human.status).toBe(0);
      expect(json.status).toBe(0);
    },
  );
});

describe("runDoctor: kit paths the manifest does not list", () => {
  function inspect() {
    const report = runDoctor(home, {
      codexInputs: { homeDir: join(home, "fake-user-home"), env: {} },
    });
    return { ...report.targets[0], exitCode: report.exitCode };
  }

  function writeAt(root: string, path: string, text = "own\n"): void {
    const file = join(root, ...path.split("/"));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, "utf8");
  }

  function ledger(repo: string): Record<string, string> {
    return JSON.parse(
      readFileSync(join(repo, ".ai", "workflow", "manifest.json"), "utf8"),
    ).files;
  }

  it("names every file the kit installs for three harnesses and all tiers once the ledger no longer lists it", () => {
    const repo = mkdtempSync(join(tmpdir(), "ow-doctor-repo-"));
    repos.push(repo);
    runInit({
      targetDir: repo,
      harnesses: ["claude", "codex", "opencode"],
      models: { ...DEFAULT_MODELS },
      tiers: true,
      opencodeClassModels: {
        small: "anthropic/claude-haiku-4-5",
        medium: "anthropic/claude-sonnet-4-6",
        large: "anthropic/claude-opus-4-8",
        xlarge: "anthropic/claude-fable-5",
      },
    });
    registerHome(defaults(), [realpathSync(repo)]);
    const installed = Object.keys(ledger(repo))
      .filter((path) => path !== join(".ai", "runs", ".gitkeep"))
      .sort();
    expect(installed).toContain(
      join(".opencode", "agents", "implementer-xhigh.md"),
    );
    const before = inspect();
    expect(before.untrackedFiles).toBeUndefined();

    setManifestField(repo, { files: {} });
    const after = inspect();
    // AGENTS.md and CLAUDE.md exist too and are not kit paths.
    expect(after.untrackedFiles).toEqual(installed);
    expect(after.status).toBe(before.status);
    expect(after.exitCode).toBe(before.exitCode);
  });

  it.each<[string, string, boolean]>([
    [
      "a tier file on an install without tiers",
      ".claude/agents/reviewer-xhigh.md",
      true,
    ],
    [
      "a codex role file on a claude-only install",
      ".codex/agents/advisor-xhigh.toml",
      true,
    ],
    ["an opencode tier file", ".opencode/agents/explorer-low.md", true],
    [
      "a skill reference the kit does not ship",
      ".agents/skills/orchestrator-workflow/references/retired.md",
      true,
    ],
    [
      "a file deeper in a kit skill directory",
      ".opencode/skills/orchestrator-workflow/notes/deep/own.txt",
      true,
    ],
    [
      "a user's role file under another name",
      ".claude/agents/implementer-foo.md",
      false,
    ],
    [
      "the default tier, which has no file of its own",
      ".claude/agents/implementer-medium.md",
      false,
    ],
    [
      "a tier the role does not have",
      ".claude/agents/task-slicer-xhigh.md",
      false,
    ],
    [
      "a role name with another harness's extension",
      ".codex/agents/reviewer.md",
      false,
    ],
    [
      "a directory under a role file name",
      ".opencode/agents/advisor.md/own.md",
      false,
    ],
    [
      "a skill whose name only starts like the kit's",
      ".claude/skills/orchestrator-workflow-own/SKILL.md",
      false,
    ],
    ["a user's own template", ".ai/workflow/templates/own.md", false],
  ])("%s", (_name, path, listed) => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    const before = inspect();
    writeAt(repo, path);
    const after = inspect();
    expect(after.untrackedFiles).toEqual(
      listed ? [join(...path.split("/"))] : undefined,
    );
    expect(after.status).toBe(before.status);
    expect(after.exitCode).toBe(before.exitCode);
  });

  it("lists a file it may not read, so it does not read it", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    const path = join(".claude", "agents", "reviewer-xhigh.md");
    writeAt(repo, ".claude/agents/reviewer-xhigh.md");
    chmodSync(join(repo, path), 0o000);
    expect(inspect().untrackedFiles).toEqual([path]);
  });

  // Root lists a directory whatever its mode, and so does Windows.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "names nothing from a directory it cannot list and keeps the rest",
    () => {
      const repo = makeRepo();
      registerHome(defaults(), [repo]);
      writeAt(repo, ".claude/agents/reviewer-xhigh.md");
      const before = inspect();
      writeAt(repo, ".claude/skills/orchestrator-workflow/locked/own.md");
      const locked = join(
        repo,
        ".claude",
        "skills",
        "orchestrator-workflow",
        "locked",
      );
      chmodSync(locked, 0o000);
      try {
        const after = inspect();
        expect(after.untrackedFiles).toEqual(before.untrackedFiles);
        expect(after.status).toBe(before.status);
        expect(after.exitCode).toBe(before.exitCode);
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );

  it("takes a ledger key spelled with ./ for the same file", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    const files = ledger(repo);
    const spelled = Object.fromEntries(
      Object.entries(files).map(([path, hash]) => [`./${path}`, hash]),
    );
    setManifestField(repo, { files: spelled });
    expect(inspect().untrackedFiles).toBeUndefined();
  });

  /** Links `path` in `repo` to a directory outside it that holds `inside`,
   * or, with no `inside`, to a file there. */
  function link(repo: string, path: string, inside?: string): void {
    const outside = mkdtempSync(join(tmpdir(), "ow-doctor-outside-"));
    repos.push(outside);
    writeAt(outside, inside ?? "file.md");
    const at = join(repo, ...path.split("/"));
    rmSync(at, { recursive: true, force: true });
    mkdirSync(dirname(at), { recursive: true });
    symlinkSync(inside ? outside : join(outside, "file.md"), at);
  }

  it.each<[string, string, string?]>([
    ["a role file", ".claude/agents/reviewer-xhigh.md"],
    ["an agents directory", ".codex/agents", "implementer.toml"],
    ["a harness directory", ".opencode", "agents/explorer.md"],
    [
      "a directory above a skill directory",
      ".claude/skills",
      "orchestrator-workflow/SKILL.md",
    ],
    ["a skill directory", ".agents/skills/orchestrator-workflow", "SKILL.md"],
    [
      "a file in a skill directory",
      ".claude/skills/orchestrator-workflow/own.md",
    ],
    [
      "a directory in a skill directory",
      ".claude/skills/orchestrator-workflow/more",
      "a.md",
    ],
    ["the templates directory", ".ai/workflow/templates", "00-goal.md"],
  ])("lists nothing behind a link: %s", (_name, path, inside) => {
    const repo = mkdtempSync(join(tmpdir(), "ow-doctor-repo-"));
    repos.push(repo);
    // Templates only, so no harness directory is in the way of the link.
    runInit({ targetDir: repo, harnesses: [], models: { ...DEFAULT_MODELS } });
    setManifestField(repo, { files: {} });
    link(repo, path, inside);
    registerHome(defaults(), [realpathSync(repo)]);
    const listed = inspect().untrackedFiles ?? [];
    expect(
      listed.filter((file) => !file.startsWith(join(".ai", "workflow"))),
    ).toEqual([]);
    expect(
      listed.filter((file) => file.startsWith(join(...path.split("/")))),
    ).toEqual([]);
  });

  it("CLI prints one sorted untracked line per file and --json carries untrackedFiles", () => {
    const repo = makeRepo();
    registerHome(defaults(), [repo]);
    writeAt(repo, ".opencode/agents/reviewer.md");
    writeAt(repo, ".claude/agents/advisor-xhigh.md");
    const paths = [
      join(".claude", "agents", "advisor-xhigh.md"),
      join(".opencode", "agents", "reviewer.md"),
    ];
    const human = runCli();
    expect(human.stdout).toContain(
      [
        `clean  ${repo}`,
        ...paths.map(
          (path) => `  untracked: ${path} (kit path not in the manifest)`,
        ),
      ].join("\n"),
    );
    const json = runCli("--json");
    expect(JSON.parse(json.stdout).targets[0].untrackedFiles).toEqual(paths);
    expect(human.status).toBe(0);
    expect(json.status).toBe(0);
  });
});
