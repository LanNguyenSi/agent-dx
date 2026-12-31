import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PACKAGE_VERSION } from "../src/assets.js";
import {
  adoptExitCodeForStatus,
  adoptJsonExtras,
  suppressSuccessLine,
} from "../src/doctor.js";
import { runInit } from "../src/init.js";
import { DEFAULT_MODELS } from "../src/models.js";
import type { Profile } from "../src/models.js";
import {
  OPERATOR_HOME_ENV,
  createOperatorManifest,
  updateOperatorManifest,
  upsertOperatorTarget,
} from "../src/operator-manifest.js";
import type { OperatorManifestDefaults } from "../src/operator-manifest.js";
import { withoutShellLookupLimit } from "./shell-env.js";

withoutShellLookupLimit();

/** `true` when running as root: `chmod`-based precondition tests below
 * (an unreadable directory, a read-only operator home) are meaningless for
 * root, which ignores permission bits entirely on most systems. */
const isRoot = process.getuid ? process.getuid() === 0 : false;

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));

let home: string;
let target: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "adopt-operator-home-"));
  target = mkdtempSync(join(tmpdir(), "adopt-target-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(target, { recursive: true, force: true });
});

const operatorManifestPath = () => join(home, "manifest.json");
const repoManifestPath = (dir: string) =>
  join(dir, ".ai", "workflow", "manifest.json");

function runAdopt(...args: string[]) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "adopt", ...args],
    {
      cwd: PACKAGE_DIR,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, [OPERATOR_HOME_ENV]: home },
    },
  );
}

/** Only used by the "adopt then apply" test below, mirroring `apply.test.ts`'s
 * own `runApply` helper (not imported from there: each command test file
 * keeps its own copy rather than sharing test infrastructure across files). */
function runApply(...args: string[]) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "apply", ...args],
    {
      cwd: PACKAGE_DIR,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, [OPERATOR_HOME_ENV]: home },
    },
  );
}

function readOperatorManifest() {
  return JSON.parse(readFileSync(operatorManifestPath(), "utf8"));
}

function readRepoManifest(dir: string) {
  return JSON.parse(readFileSync(repoManifestPath(dir), "utf8"));
}

function setRepoManifestField(
  dir: string,
  patch: Record<string, unknown>,
): void {
  const manifest = readRepoManifest(dir);
  writeFileSync(
    repoManifestPath(dir),
    `${JSON.stringify({ ...manifest, ...patch }, null, 2)}\n`,
    "utf8",
  );
}

/** Installs a fresh repo via `runInit` directly (no CLI spawn), mirroring
 * doctor.test.ts's `makeRepo`. */
function initRepo(options?: {
  profile?: Profile;
  tiers?: boolean;
  models?: Partial<Record<string, string>>;
}): void {
  runInit({
    targetDir: target,
    harnesses: ["claude"],
    models: { ...DEFAULT_MODELS, ...options?.models },
    profile: options?.profile,
    tiers: options?.tiers,
  });
}

/** Seeds a pre-existing operator manifest at `home` through the module's
 * sole write path, mirroring doctor.test.ts's `registerHome`/
 * `writeOperatorManifest` helpers, so a test can register a target against
 * operator defaults that differ from what the target itself was installed
 * with (the `divergent` case). */
function seedOperatorManifest(
  defaults: OperatorManifestDefaults,
  targetPaths: string[] = [],
): void {
  let manifest = createOperatorManifest(defaults, "2026-01-01T00:00:00.000Z");
  for (const path of targetPaths) {
    manifest = upsertOperatorTarget(
      manifest,
      path,
      "0.0.0",
      "2026-01-01T00:00:00.000Z",
    ).manifest;
  }
  const result = updateOperatorManifest(home, () => manifest);
  if (!result.written) {
    throw new Error("seedOperatorManifest: unexpectedly a no-op");
  }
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

const REVIEWER_MD = join(".claude", "agents", "reviewer.md");

function tamper(dir: string): void {
  writeFileSync(join(dir, REVIEWER_MD), "tampered content\n", "utf8");
}

/** Snapshot of every file's mtime and content under `dir`, for a
 * byte-for-byte, mtime-for-mtime before/after comparison: a write that
 * only touches a file's mtime without changing its bytes must still show
 * up as a difference here, which a content-only snapshot (as in
 * apply.test.ts) would miss. */
function snapshotTree(
  dir: string,
): Map<string, { mtimeMs: number; content: string }> {
  const files = new Map<string, { mtimeMs: number; content: string }>();
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        files.set(full, {
          mtimeMs: statSync(full).mtimeMs,
          content: readFileSync(full, "utf8"),
        });
      }
    }
  };
  walk(dir);
  return files;
}

describe("adopt", () => {
  it("no repo manifest: exits 2 with a distinct message, operator home untouched", () => {
    const result = runAdopt(target);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      `No orchestrator-workflow install found in ${target}`,
    );
    expect(result.stderr).toContain("orchestrator-workflow init");
    expect(result.stderr).toContain(
      `orchestrator-workflow apply --target ${target}`,
    );
    expect(existsSync(operatorManifestPath())).toBe(false);
  });

  it("--json: no repo manifest reports the no-repo-manifest error object and exits 2", () => {
    const result = runAdopt(target, "--json");
    expect(result.status).toBe(2);
    expect(() => JSON.parse(result.stdout)).not.toThrow();
    const parsed = JSON.parse(result.stdout);
    expect(parsed.error).toBe("no-repo-manifest");
    expect(parsed.exitCode).toBe(2);
    expect(parsed.target).toBeNull();
    expect(existsSync(operatorManifestPath())).toBe(false);
  });

  it("an unreadable (but present) repo manifest is reported distinctly from a missing one", () => {
    initRepo();
    writeFileSync(repoManifestPath(target), "{ not valid json", "utf8");
    const result = runAdopt(target);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      `Unreadable repository manifest at ${repoManifestPath(target)}`,
    );
    expect(existsSync(operatorManifestPath())).toBe(false);
  });

  it("clean target, no operator manifest yet: bootstraps operator defaults from the repo's own settings and registers it", () => {
    initRepo({
      profile: "minimal",
      tiers: true,
      models: { implementer: "haiku" },
    });
    const repoManifest = readRepoManifest(target);

    const result = runAdopt(target);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      `Adopted ${realpathSync(target)} (registered: new; operator defaults bootstrapped from this repository)`,
    );
    expect(result.stdout).toContain("clean");

    const operatorManifest = readOperatorManifest();
    expect(operatorManifest.defaults.harnesses).toEqual(repoManifest.harnesses);
    expect(operatorManifest.defaults.profile).toBe(repoManifest.profile);
    expect(operatorManifest.defaults.tiers).toBe(repoManifest.tiers);
    expect(operatorManifest.defaults.models).toEqual(repoManifest.models);

    expect(operatorManifest.targets).toHaveLength(1);
    expect(operatorManifest.targets[0].path).toBe(realpathSync(target));
    expect(operatorManifest.targets[0].lastAppliedVersion).toBe(
      repoManifest.version,
    );
  });

  it("drifted target: a kit-owned file edited after install reports drift and exits 1", () => {
    initRepo();
    tamper(target);
    const result = runAdopt(target);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(`drift  ${realpathSync(target)}`);
    expect(result.stdout).toContain(REVIEWER_MD);
  });

  it("--json: drift is reported with driftFiles and exitCode 1", () => {
    initRepo();
    tamper(target);
    const result = runAdopt(target, "--json");
    expect(result.status).toBe(1);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.target.status).toBe("drift");
    expect(parsed.target.driftFiles).toContain(REVIEWER_MD);
    expect(parsed.exitCode).toBe(1);
  });

  it("divergent target against an existing operator manifest: registers it, reports divergent, exits 0", () => {
    initRepo({ profile: "minimal" });
    seedOperatorManifest(defaults({ profile: "full" }));

    const result = runAdopt(target);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      `Adopted ${realpathSync(target)} (registered: new; operator defaults kept)`,
    );
    expect(result.stdout).toContain(`divergent  ${realpathSync(target)}`);

    const operatorManifest = readOperatorManifest();
    // Bootstrapping did not happen: the pre-existing defaults survive
    // unchanged, and only the `targets` array grew.
    expect(operatorManifest.defaults.profile).toBe("full");
    expect(operatorManifest.targets).toHaveLength(1);
    expect(operatorManifest.targets[0].path).toBe(realpathSync(target));
  });

  it("contrast with apply: a target init'ed at an older version registers that version, not PACKAGE_VERSION", () => {
    initRepo();
    setRepoManifestField(target, { version: "0.0.1" });

    const result = runAdopt(target);
    expect(result.status, result.stderr).not.toBe(2);

    const operatorManifest = readOperatorManifest();
    expect(operatorManifest.targets[0].lastAppliedVersion).toBe("0.0.1");
    expect(operatorManifest.targets[0].lastAppliedVersion).not.toBe(
      PACKAGE_VERSION,
    );
  });

  it("adopting twice registers refreshed, with exactly one registry entry", () => {
    initRepo();
    const first = runAdopt(target);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain("registered: new");

    const second = runAdopt(target);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("registered: refreshed");
    expect(second.stdout).toContain("operator defaults kept");

    const operatorManifest = readOperatorManifest();
    expect(operatorManifest.targets).toHaveLength(1);
  });

  it("unreadable operator manifest: exits 2 with a repair message, file left untouched", () => {
    initRepo();
    writeFileSync(operatorManifestPath(), "{not valid json", "utf8");
    const before = readFileSync(operatorManifestPath(), "utf8");

    const result = runAdopt(target);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      `Operator manifest at ${operatorManifestPath()} is unreadable`,
    );
    expect(result.stderr).toContain("orchestrator-workflow setup");
    expect(readFileSync(operatorManifestPath(), "utf8")).toBe(before);
  });

  it("--json: unreadable operator manifest reports the error object and exits 2", () => {
    initRepo();
    writeFileSync(operatorManifestPath(), "{not valid json", "utf8");
    const result = runAdopt(target, "--json");
    expect(result.status).toBe(2);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.error).toBe("operator-manifest-unreadable");
    expect(parsed.exitCode).toBe(2);
  });

  it("--json shape parses and exitCode matches the process exit status", () => {
    initRepo();
    const result = runAdopt(target, "--json");
    expect(() => JSON.parse(result.stdout)).not.toThrow();
    const parsed = JSON.parse(result.stdout);
    expect(parsed.exitCode).toBe(result.status);
    expect(parsed).toEqual({
      operatorHome: home,
      operatorVersion: PACKAGE_VERSION,
      target: {
        path: realpathSync(target),
        status: "clean",
        installedVersion: PACKAGE_VERSION,
        pin: null,
        divergence: { profile: false, tiers: false, models: false },
        driftFiles: null,
        versionLag: false,
        reason: null,
      },
      registered: "new",
      bootstrapped: true,
      exitCode: 0,
    });
  });

  it("the target directory is never written to", () => {
    initRepo();
    const before = snapshotTree(target);

    const result = runAdopt(target);
    expect(result.status, result.stderr).toBe(0);

    const after = snapshotTree(target);
    expect(after).toEqual(before);
  });

  // --- fix-round tests (M1) ---------------------------------------------

  it("--json: a missing target directory reports target-not-a-directory and exits 2 (M1)", () => {
    const missing = join(target, "does-not-exist");
    const result = runAdopt(missing, "--json");
    expect(result.status).toBe(2);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.error).toBe("target-not-a-directory");
    expect(parsed.exitCode).toBe(2);
    expect(parsed.target).toBeNull();
    expect(existsSync(operatorManifestPath())).toBe(false);
  });

  it("--json: a regular file as the target reports target-not-a-directory and exits 2 (M1)", () => {
    const filePath = join(target, "not-a-dir");
    writeFileSync(filePath, "x", "utf8");
    const result = runAdopt(filePath, "--json");
    expect(result.status).toBe(2);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.error).toBe("target-not-a-directory");
    expect(parsed.exitCode).toBe(2);
  });

  it("human mode: a regular file as the target keeps the existing wording, at exit 2 (M1)", () => {
    const filePath = join(target, "not-a-dir");
    writeFileSync(filePath, "x", "utf8");
    const result = runAdopt(filePath);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`Target is not a directory: ${filePath}`);
  });

  // --- fix-round tests (M2) -----------------------------------------------

  it.skipIf(isRoot)(
    "an inaccessible .ai/workflow directory reports unverifiable-repo-manifest, not no-repo-manifest, and does not advise init/apply (M2)",
    () => {
      initRepo();
      const workflowDir = join(target, ".ai", "workflow");
      chmodSync(workflowDir, 0o000);
      try {
        const result = runAdopt(target, "--json");
        expect(result.status).toBe(2);
        const parsed = JSON.parse(result.stdout);
        expect(parsed.error).toBe("unverifiable-repo-manifest");
        expect(parsed.exitCode).toBe(2);
        expect(parsed.message).not.toContain("orchestrator-workflow init");
        expect(parsed.message).not.toContain("orchestrator-workflow apply");
        expect(existsSync(operatorManifestPath())).toBe(false);
      } finally {
        chmodSync(workflowDir, 0o755);
      }
    },
  );

  it.skipIf(isRoot)(
    "an inaccessible manifest.json FILE (directory still accessible) reports unverifiable-repo-manifest, not unreadable-repo-manifest, and gives no repair/reinstall advice (fix-round-2)",
    () => {
      initRepo();
      const manifestFile = repoManifestPath(target);
      chmodSync(manifestFile, 0o000);
      try {
        const result = runAdopt(target, "--json");
        expect(result.status).toBe(2);
        const parsed = JSON.parse(result.stdout);
        expect(parsed.error).toBe("unverifiable-repo-manifest");
        expect(parsed.exitCode).toBe(2);
        expect(parsed.message).not.toContain("repair it");
        expect(parsed.message).not.toContain("orchestrator-workflow apply");
        expect(existsSync(operatorManifestPath())).toBe(false);
      } finally {
        chmodSync(manifestFile, 0o644);
      }
    },
  );

  // --- fix-round tests (L8) -----------------------------------------------

  it("--json: a foreign kit's manifest at the same path is reported distinctly from unreadable (L8)", () => {
    mkdirSync(join(target, ".ai", "workflow"), { recursive: true });
    writeFileSync(
      repoManifestPath(target),
      JSON.stringify({ kit: "some-other-tool", version: "1.0.0" }),
      "utf8",
    );
    const result = runAdopt(target, "--json");
    expect(result.status).toBe(2);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.error).toBe("foreign-manifest");
    expect(parsed.message).toContain("not an orchestrator-workflow manifest");
    expect(existsSync(operatorManifestPath())).toBe(false);
  });

  it.each([
    [
      "an array",
      "unreadable-repo-manifest",
      () => writeFileSync(repoManifestPath(target), "[]"),
    ],
    [
      "without a kit name",
      "unreadable-repo-manifest",
      () => writeFileSync(repoManifestPath(target), '{"version":"1.0.0"}'),
    ],
    [
      "a directory",
      "unverifiable-repo-manifest",
      () => mkdirSync(repoManifestPath(target)),
    ],
    [
      "below a file named .ai",
      "unverifiable-repo-manifest",
      () => {
        rmSync(join(target, ".ai"), { recursive: true });
        writeFileSync(join(target, ".ai"), "x");
      },
    ],
  ])(
    "--json: a manifest path that is %s reports %s and exits 2",
    (_label, code, arrange) => {
      mkdirSync(join(target, ".ai", "workflow"), { recursive: true });
      arrange();
      const result = runAdopt(target, "--json");
      expect(result.status, result.stderr).toBe(2);
      const parsed = JSON.parse(result.stdout);
      expect(parsed).toMatchObject({
        error: code,
        exitCode: 2,
        target: null,
        registered: null,
        bootstrapped: null,
      });
      expect(parsed.message).toContain(repoManifestPath(target));
      expect(parsed.message).not.toContain("to reinstall");
      expect(existsSync(operatorManifestPath())).toBe(false);
    },
  );

  // --- fix-round tests (L6) -----------------------------------------------

  it.skipIf(isRoot)(
    "a read-only operator home exits 2 with operator-manifest-write-failed and creates no manifest (L6)",
    () => {
      initRepo();
      chmodSync(home, 0o500);
      try {
        const result = runAdopt(target, "--json");
        expect(result.status).toBe(2);
        const parsed = JSON.parse(result.stdout);
        expect(parsed.error).toBe("operator-manifest-write-failed");
        expect(parsed.exitCode).toBe(2);
        expect(existsSync(operatorManifestPath())).toBe(false);
      } finally {
        chmodSync(home, 0o700);
      }
    },
  );
  // A lock-timeout counterpart (mirroring doctor.ts's
  // OW_DOCTOR_TEST_LOCK_TIMEOUT_MS hatch) is not added here: that hatch is
  // wired only into `doctor`'s own `--prune` lock-options plumbing in
  // cli.ts, and `adopt`'s `updateOperatorManifest` call takes no lock
  // options at all today. Reusing it generically would mean threading a
  // second, adopt-scoped env-var-to-lockOptions hatch through `adopt`'s
  // action, a production-code change beyond this test-coverage finding's
  // scope; the write-failure branch above already exercises the same
  // catch block's non-timeout arm.

  // --- fix-round tests (L10) -----------------------------------------------

  it("adopting an already-registered target advances the operator manifest's updatedAt (L10)", () => {
    initRepo();
    const first = runAdopt(target);
    expect(first.status, first.stderr).toBe(0);
    const afterFirst = readOperatorManifest().updatedAt;

    const second = runAdopt(target);
    expect(second.status, second.stderr).toBe(0);
    const afterSecond = readOperatorManifest().updatedAt;

    expect(afterSecond).not.toBe(afterFirst);
  });

  // --- fix-round tests (reviewer-listed, unpinned) -------------------------

  it("adopting through a symlink then through the real path yields exactly one entry", () => {
    initRepo();
    const linkedTarget = join(tmpdir(), `adopt-symlink-${process.pid}`);
    symlinkSync(target, linkedTarget);
    try {
      const first = runAdopt(linkedTarget);
      expect(first.status, first.stderr).toBe(0);

      const second = runAdopt(target);
      expect(second.status, second.stderr).toBe(0);

      const operatorManifest = readOperatorManifest();
      expect(operatorManifest.targets).toHaveLength(1);
      expect(operatorManifest.targets[0].path).toBe(realpathSync(target));
    } finally {
      rmSync(linkedTarget, { force: true });
    }
  });

  it("adopt then apply --target: one entry, lastAppliedVersion advances to PACKAGE_VERSION", () => {
    initRepo();
    setRepoManifestField(target, { version: "0.0.1" });

    const adopted = runAdopt(target);
    expect(adopted.status, adopted.stderr).not.toBe(2);
    expect(readOperatorManifest().targets).toHaveLength(1);
    expect(readOperatorManifest().targets[0].lastAppliedVersion).toBe("0.0.1");

    const applied = runApply("--target", target, "--yes");
    expect(applied.status, applied.stderr).toBe(0);

    const operatorManifest = readOperatorManifest();
    expect(operatorManifest.targets).toHaveLength(1);
    expect(operatorManifest.targets[0].lastAppliedVersion).toBe(
      PACKAGE_VERSION,
    );
  });
});

describe("adopt and apply: repository-controlled text is escaped", () => {
  /** ESC, CR, LF and BEL inside one value: a value that can start a line of
   * its own and send a terminal escape unless it is escaped. */
  const EVIL = "\u001b[31m\rA\nB\u0007";
  const ESCAPED = "\\u001b[31m\\rA\\nB\\u0007";
  const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

  /** Renames the target so its last path segment carries {@link EVIL}. */
  function evilTarget(): string {
    const renamed = `${target}${EVIL}`;
    renameSync(target, renamed);
    target = realpathSync(renamed);
    return target;
  }

  const plain = (path: string) => path.replace(EVIL, "");

  /** `init` and `uninstall` take the target as a plain argument. */
  function runCommand(command: string, ...args: string[]) {
    return spawnSync(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", command, ...args],
      {
        cwd: PACKAGE_DIR,
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, [OPERATOR_HOME_ENV]: home },
      },
    );
  }

  const rows: {
    field: string;
    run: () => ReturnType<typeof runAdopt>;
    want: (stream: { stdout: string; stderr: string }) => string[];
  }[] = [
    {
      field: "adopt: adopted path and status path",
      run: () => {
        initRepo();
        return runAdopt(evilTarget());
      },
      want: () => [
        `Adopted ${plain(target)}${ESCAPED} (registered: new`,
        `clean  ${plain(target)}${ESCAPED}`,
      ],
    },
    {
      field: "adopt: installed version and pin",
      run: () => {
        initRepo();
        setRepoManifestField(target, {
          version: `0.0.1${EVIL}`,
          pin: `0.0.2${EVIL}`,
        });
        return runAdopt(target);
      },
      want: () => [`installed 0.0.1${ESCAPED}, pinned at 0.0.2${ESCAPED}`],
    },
    {
      field: "adopt: pin on its own line",
      run: () => {
        initRepo();
        setRepoManifestField(target, {
          version: `0.0.1${EVIL}`,
          pin: `0.0.1${EVIL}`,
        });
        return runAdopt(target);
      },
      want: () => [`pinned at 0.0.1${ESCAPED}`],
    },
    {
      field: "adopt: knowledge warnings",
      run: () => {
        initRepo();
        setRepoManifestField(target, {
          knowledge: [{ path: `docs/kb${EVIL}`, repoRoot: `r${EVIL}` }],
        });
        return runAdopt(target);
      },
      want: () => [
        `knowledge: missing configured knowledge path: docs/kb${ESCAPED}`,
        `knowledge: missing configured knowledge repoRoot: r${ESCAPED}`,
      ],
    },
    {
      field: "adopt: target is not a directory (error message)",
      run: () => runAdopt(`${target}${EVIL}`),
      want: () => [`Target is not a directory: ${target}${ESCAPED}`],
    },
    {
      field: "adopt: no install found (error message)",
      run: () => runAdopt(evilTarget()),
      want: () => [
        `No orchestrator-workflow install found in ${plain(target)}${ESCAPED}`,
      ],
    },
    {
      field: "adopt: unreadable manifest (error message)",
      run: () => {
        initRepo();
        const dir = evilTarget();
        writeFileSync(repoManifestPath(dir), "{ not valid json", "utf8");
        return runAdopt(dir);
      },
      want: () => [
        `Unreadable repository manifest at ${plain(target)}${ESCAPED}`,
      ],
    },
    {
      field: "adopt: foreign manifest (error message)",
      run: () => {
        initRepo();
        setRepoManifestField(target, { kit: "other-tool" });
        return runAdopt(evilTarget());
      },
      want: () => [
        `${plain(target)}${ESCAPED}/.ai/workflow/manifest.json is not an orchestrator-workflow manifest`,
      ],
    },
    {
      field: "init: installing-into line and existing-install line",
      run: () => {
        initRepo();
        setRepoManifestField(target, { version: `0.0.1${EVIL}` });
        return runCommand("init", evilTarget(), "--yes");
      },
      want: () => [
        `Installing into ${plain(target)}${ESCAPED}`,
        `Found existing install (v0.0.1${ESCAPED}, harnesses:`,
      ],
    },
    {
      field: "uninstall: header, removed paths, notes and footer",
      run: () => {
        initRepo();
        tamper(target);
        return runCommand("uninstall", evilTarget(), "--yes");
      },
      want: () => [
        `Uninstalling from ${plain(target)}${ESCAPED}`,
        `  ${plain(target)}${ESCAPED}/AGENTS.md`,
        `${plain(target)}${ESCAPED}/${REVIEWER_MD}: locally edited since install`,
        `uninstalled from ${plain(target)}${ESCAPED}`,
      ],
    },
    {
      field: "uninstall: not-a-directory error",
      run: () => runCommand("uninstall", `${target}${EVIL}`, "--yes"),
      want: () => [`Target is not a directory: ${target}${ESCAPED}`],
    },
    {
      field: "apply: existing-install line (version) and pin skip line",
      run: () => {
        initRepo();
        setRepoManifestField(target, {
          version: `0.0.1${EVIL}`,
          pin: `0.0.2${EVIL}`,
        });
        seedOperatorManifest(defaults());
        return runApply("--target", target, "--yes");
      },
      want: () => [
        `Found existing install (v0.0.1${ESCAPED}, harnesses:`,
        `Repository is pinned at 0.0.2${ESCAPED};`,
      ],
    },
    {
      field:
        "apply: installing-into, registered path and malformed-pin warning",
      run: () => {
        initRepo();
        setRepoManifestField(target, { pin: 5 });
        seedOperatorManifest(defaults());
        return runApply("--target", evilTarget(), "--yes");
      },
      want: () => [
        `Installing into ${plain(target)}${ESCAPED}`,
        `Registered ${plain(target)}${ESCAPED} in the operator manifest`,
        `Ignoring a malformed pin in ${plain(target)}${ESCAPED}/.ai/workflow/manifest.json`,
      ],
    },
    {
      field: "apply: refreshed path of a target already registered",
      run: () => {
        initRepo();
        seedOperatorManifest(defaults(), [evilTarget()]);
        return runApply("--target", target, "--yes");
      },
      want: () => [
        `Refreshed the registry entry for ${plain(target)}${ESCAPED}`,
      ],
    },
  ];

  it.each(rows)("$field", ({ run, want }) => {
    const result = run();
    expect(result.status, result.stderr).toBeLessThanOrEqual(2);
    for (const stream of [result.stdout, result.stderr]) {
      // Only the line breaks of the output itself may remain raw.
      expect(stream.replace(/\n/g, "")).not.toMatch(CONTROL);
    }
    const output = `${result.stdout}\n${result.stderr}`;
    for (const fragment of want(result)) expect(output).toContain(fragment);
  });
});

describe("human output of every command that reads a manifest escapes what the manifest holds", () => {
  /** Characters that survive the path rule but must never reach a terminal
   * raw: a bidirectional override and a line separator. */
  const HOSTILE = "\u202e\u2028";
  const ESCAPED = "\\u202e\\u2028";
  const RAW = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
  const M = (tag: string) => `${tag}${HOSTILE}`;
  const E = (tag: string) => `${tag}${ESCAPED}`;

  type Manifest = Record<string, any>;
  const RETIRED = ".claude/skills/orchestrator-workflow/references";

  /** A model id may hold no white space, so it carries a C1 control and a
   * bidirectional override instead of {@link HOSTILE}. */
  const MODEL_ESCAPED = "x\\u009b\\u202e";
  /** Leaves one opencode model id that no provider prefix resolves. */
  function onlyHostileModel(config: Manifest): void {
    delete config.routing;
    delete config.opencodeModels;
    delete config.opencodeClassModels;
    config.harnesses = ["opencode"];
    config.models = { explorer: "x\u009b\u202e" };
  }

  const rows: {
    field: string;
    /** Edits the target's own manifest; may also create files. */
    patch: (manifest: Manifest) => void;
    args: () => string[];
    /** Fragments that must appear (escaped); a run that never prints the
     * field fails here. */
    want: () => string[];
  }[] = [
    {
      field: "init: installed version, no pin (Found existing install)",
      patch: (m) => (m.version = `0.0.1${M("vi")}`),
      args: () => ["init", target, "--yes"],
      want: () => [`Found existing install (v0.0.1${E("vi")}, harnesses:`],
    },
    {
      field: "apply: installed version, no pin (Found existing install)",
      patch: (m) => (m.version = `0.0.1${M("va")}`),
      args: () => ["apply", "--target", target, "--yes"],
      want: () => [`Found existing install (v0.0.1${E("va")}, harnesses:`],
    },
    {
      field: "doctor: installed version without a pin (operator branch)",
      patch: (m) => (m.version = `0.0.1${M("vd")}`),
      args: () => ["doctor"],
      want: () => [`installed 0.0.1${E("vd")}, operator `],
    },
    {
      field: "adopt: installed version without a pin (operator branch)",
      patch: (m) => (m.version = `0.0.1${M("vo")}`),
      args: () => ["adopt", target],
      want: () => [`installed 0.0.1${E("vo")}, operator `],
    },
    {
      field: "init: unknown opencodeModels key (error line)",
      patch: (m) => (m.opencodeModels = { [`zz${M("oi")}`]: "m" }),
      args: () => ["init", target, "--yes"],
      want: () => [`Unknown opencodeModels key "zz${E("oi")}"`],
    },
    {
      field: "apply: unknown opencodeModels key (error line)",
      patch: (m) => (m.opencodeModels = { [`zz${M("oa")}`]: "m" }),
      args: () => ["apply", "--target", target, "--yes"],
      want: () => [`Unknown opencodeModels key "zz${E("oa")}"`],
    },
    {
      field: "init: retired skill reference key (note)",
      patch: (m) => (m.files[`${RETIRED}/old${M("rr")}.md`] = "0".repeat(64)),
      args: () => ["init", target, "--yes"],
      want: () => [`${RETIRED}/old${E("rr")}.md: now untracked because`],
    },
    {
      field: "init: key under a dropped harness directory (note)",
      patch: (m) => (m.files[`.codex/agents/h${M("hd")}.md`] = "0".repeat(64)),
      args: () => ["init", target, "--yes", "--harness", "claude"],
      want: () => [`.codex/agents/h${E("hd")}.md: now untracked after`],
    },
    {
      field: "apply: retired skill reference key (note)",
      patch: (m) => (m.files[`${RETIRED}/old${M("ra")}.md`] = "0".repeat(64)),
      args: () => ["apply", "--target", target, "--yes"],
      want: () => [`${RETIRED}/old${E("ra")}.md: now untracked because`],
    },
    {
      field: "doctor: drifted file key",
      patch: (m) => {
        writeFileSync(join(target, `h${M("dd")}.md`), "x");
        m.files[`h${M("dd")}.md`] = "0".repeat(64);
      },
      args: () => ["doctor"],
      want: () => [`  h${E("dd")}.md`],
    },
    {
      field: "adopt: drifted file key",
      patch: (m) => {
        writeFileSync(join(target, `h${M("da")}.md`), "x");
        m.files[`h${M("da")}.md`] = "0".repeat(64);
      },
      args: () => ["adopt", target],
      want: () => [`  h${E("da")}.md`],
    },
    {
      field: "uninstall: locally edited file key (kept list and note)",
      patch: (m) => {
        writeFileSync(join(target, `h${M("ul")}.md`), "x");
        m.files[`h${M("ul")}.md`] = "0".repeat(64);
      },
      args: () => ["uninstall", target, "--yes"],
      want: () => [`/h${E("ul")}.md`, `/h${E("ul")}.md: locally edited`],
    },
    {
      field: "init: model id without a provider (warning)",
      patch: (m) => onlyHostileModel(m),
      args: () => ["init", target, "--yes"],
      want: () => [`"${MODEL_ESCAPED}"`],
    },
    {
      field: "apply: model id without a provider (warning)",
      patch: (m) => onlyHostileModel(m),
      args: () => ["apply", "--target", target, "--yes"],
      want: () => [`"${MODEL_ESCAPED}"`],
    },
    {
      field: "setup: model id of the registry (warning and Models line)",
      patch: () => {
        const registry = readOperatorManifest();
        onlyHostileModel(registry.defaults);
        writeFileSync(operatorManifestPath(), JSON.stringify(registry));
      },
      args: () => ["setup", "--yes"],
      want: () => [`"${MODEL_ESCAPED}"`, `explorer=${MODEL_ESCAPED}`],
    },
    {
      field: "uninstall: unknown opencodeModels key (error line)",
      patch: (m) => (m.opencodeModels = { [`zz${M("ou")}`]: "m" }),
      args: () => ["uninstall", target, "--yes"],
      want: () => [`Unknown opencodeModels key "zz${E("ou")}"`],
    },
  ];

  it.each(rows)("$field", ({ patch, args, want }) => {
    initRepo();
    seedOperatorManifest(defaults(), [target]);
    const manifest = readRepoManifest(target);
    patch(manifest);
    writeFileSync(repoManifestPath(target), JSON.stringify(manifest));
    // A stand-in `opencode`: the rows that resolve a model need a catalog on
    // machines with and without opencode.
    const binDir = join(home, "stand-in-bin");
    mkdirSync(binDir);
    writeFileSync(join(binDir, "opencode"), "#!/bin/sh\necho openai/gpt-5\n", {
      mode: 0o755,
    });
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", ...args()],
      {
        cwd: PACKAGE_DIR,
        encoding: "utf8",
        timeout: 60_000,
        env: {
          ...process.env,
          PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
          [OPERATOR_HOME_ENV]: home,
        },
      },
    );
    for (const stream of [result.stdout, result.stderr]) {
      // Only the line breaks of the output itself may remain raw.
      expect(stream.replace(/\n/g, "")).not.toMatch(RAW);
    }
    const output = `${result.stdout}\n${result.stderr}`;
    for (const fragment of want()) expect(output).toContain(fragment);
  });
});

describe("adoptExitCodeForStatus (M3/L5)", () => {
  it("maps all seven TargetStatus values to adopt's exit-code contract", () => {
    expect(adoptExitCodeForStatus("clean")).toBe(0);
    expect(adoptExitCodeForStatus("divergent")).toBe(0);
    expect(adoptExitCodeForStatus("version-lag")).toBe(0);
    expect(adoptExitCodeForStatus("drift")).toBe(1);
    expect(adoptExitCodeForStatus("missing")).toBe(2);
    expect(adoptExitCodeForStatus("no-manifest")).toBe(2);
    expect(adoptExitCodeForStatus("unverifiable")).toBe(2);
  });

  it("adds the error key only for the three exit-2 statuses (M3)", () => {
    expect(adoptJsonExtras("clean")).toEqual({});
    expect(adoptJsonExtras("divergent")).toEqual({});
    expect(adoptJsonExtras("version-lag")).toEqual({});
    expect(adoptJsonExtras("drift")).toEqual({});
    expect(adoptJsonExtras("missing")).toEqual({
      error: "unexpected-target-status",
    });
    expect(adoptJsonExtras("no-manifest")).toEqual({
      error: "unexpected-target-status",
    });
    expect(adoptJsonExtras("unverifiable")).toEqual({
      error: "unexpected-target-status",
    });
  });
});

describe("suppressSuccessLine (fix-round-2)", () => {
  it("suppresses the success line only for the three exit-2 statuses, all seven values covered", () => {
    expect(suppressSuccessLine("clean")).toBe(false);
    expect(suppressSuccessLine("divergent")).toBe(false);
    expect(suppressSuccessLine("version-lag")).toBe(false);
    expect(suppressSuccessLine("drift")).toBe(false);
    expect(suppressSuccessLine("missing")).toBe(true);
    expect(suppressSuccessLine("no-manifest")).toBe(true);
    expect(suppressSuccessLine("unverifiable")).toBe(true);
  });
});

describe("adopt --json: repository-controlled text carries no raw DEL, C1 or bidi character", () => {
  /** DEL, a C1 control and a bidirectional override: valid in a directory
   * name, and none of them is escaped by `JSON.stringify` itself. */
  const HOSTILE = "\u007f\u0085\u202e";
  const RAW = /[\u007f-\u009f\u202e]/;

  const rows: {
    site: string;
    run: () => ReturnType<typeof runAdopt>;
    pick: (parsed: any) => string;
    carrier: () => string;
  }[] = [
    {
      site: "result: target path",
      run: () => {
        initRepo();
        const renamed = `${target}${HOSTILE}`;
        renameSync(target, renamed);
        target = realpathSync(renamed);
        return runAdopt(target, "--json");
      },
      pick: (parsed) => parsed.target.path,
      carrier: () => target,
    },
    {
      site: "usage error: message",
      run: () => runAdopt(`${target}${HOSTILE}`, "--json"),
      pick: (parsed) => parsed.message,
      carrier: () => `${target}${HOSTILE}`,
    },
  ];

  it.each(rows)("$site", ({ run, pick, carrier }) => {
    const result = run();
    expect(result.stdout).not.toMatch(RAW);
    const value = pick(JSON.parse(result.stdout));
    expect(value).toContain(HOSTILE);
    expect(value).toContain(carrier());
  });
});
