/**
 * `spec-gate drift` as a command: the exit codes of the three report cases
 * (0 no hit, 1 a hit, 2 a refusal) and the rule that a refused argument or
 * option is never echoed.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { GATE_VERSION } from "../gate-version.js";
import { git, runBounded } from "../canonical/helpers.js";
import { runCli, type CliRun } from "../lint/helpers.js";
import {
  commitOnBranch,
  makeDriftRepo,
  REMOTE_MAIN,
  type DriftRepo,
} from "./helpers.js";

const cliPath = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function repo(
  ...a: Parameters<typeof makeDriftRepo>
): Promise<DriftRepo> {
  const r = await makeDriftRepo(...a);
  roots.push(r.dir);
  return r;
}

function cli(r: DriftRepo, to: string, extra: string[] = []) {
  return runCli([
    "drift",
    r.spec,
    "--repo",
    r.dir,
    "--default-ref",
    REMOTE_MAIN,
    "--to",
    to,
    ...extra,
  ]);
}

describe("spec-gate drift exit codes", () => {
  it("exits 0 and prints the report line when nothing covered changed", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    const run = await cli(r, r.default);
    expect(run.code).toBe(0);
    expect(run.stderr).toBe("");
    const report = JSON.parse(run.stdout) as {
      format: string;
      gate_version: string;
      hits: unknown[];
    };
    expect(report.format).toBe("spec-gate-drift/1");
    expect(report.gate_version).toBe(GATE_VERSION);
    expect(report.hits).toEqual([]);
  });

  it("exits 1 when a covered path changed", async () => {
    const r = await repo({ steps: [{ "src/legacy.ts": "y\n" }] });
    const run = await cli(r, r.default);
    expect(run.code).toBe(1);
    const report = JSON.parse(run.stdout) as { hits: { path: string }[] };
    expect(report.hits.map((h) => h.path)).toEqual(["src/legacy.ts"]);
  });

  it("exits 2 with a named refusal and no report on stdout", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    const run = await cli(r, "deadbeef");
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("spec-gate: drift: to-invalid:");
  });

  it("refuses an unknown option without echoing its value", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    const run = await cli(r, r.default, ["--token=SECRET-VALUE"]);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("drift: unknown-argument");
    expect(run.stderr).not.toContain("SECRET-VALUE");
  });

  it("treats --help among the arguments as an unknown argument: exit 2", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    const run = await cli(r, r.default, ["--help"]);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
  });

  it("prints the help of the verb, which names --to and --allow-unmerged", async () => {
    const run = await runCli(["help", "drift"]);
    expect(run.code).toBe(0);
    const help = run.stdout + run.stderr;
    expect(help).toContain("--to");
    expect(help).toContain("--allow-unmerged");
    expect(help).toContain("base_commit");
  });

  it("refuses a --to ahead of the default branch with exit 2, and with --allow-unmerged reports it, marked", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    const to = await commitOnBranch(r, { "src/legacy.ts": "y\n" });
    const refused = await cli(r, to);
    expect(refused.code).toBe(2);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toContain("spec-gate: drift: to-not-on-default:");

    const run = await cli(r, to, ["--allow-unmerged"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toBe("");
    const report = JSON.parse(run.stdout) as {
      to: string;
      allow_unmerged: boolean;
      hits: { path: string }[];
    };
    expect(report.to).toBe(to);
    expect(report.allow_unmerged).toBe(true);
    expect(report.hits.map((h) => h.path)).toEqual(["src/legacy.ts"]);
  });
});

describe("spec-gate drift with a develop integration branch", () => {
  /** The default ref of a repository that integrates on `develop`. */
  const REMOTE_DEVELOP = "refs/remotes/origin/develop";

  /**
   * The model of a gitflow clone: `origin/HEAD` names `main` and `main`
   * stayed behind, while `develop` holds every commit the run measures.
   */
  async function onDevelop(r: DriftRepo): Promise<void> {
    await git(r.dir, ["update-ref", REMOTE_DEVELOP, r.default]);
    await git(r.dir, ["update-ref", REMOTE_MAIN, r.base]);
    await git(r.dir, [
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    ]);
  }

  function runDrift(r: DriftRepo, defaultRef: string): Promise<CliRun> {
    return runCli([
      "drift",
      r.spec,
      "--repo",
      r.dir,
      "--default-ref",
      defaultRef,
      "--to",
      r.default,
    ]);
  }

  it("measures the range of the branch --default-ref names", async () => {
    const r = await repo({ steps: [{ "src/legacy.ts": "y\n" }] });
    await onDevelop(r);
    const run = await runDrift(r, REMOTE_DEVELOP);
    expect(run.stderr).toBe("");
    expect(run.code).toBe(1);
    const report = JSON.parse(run.stdout) as { hits: { path: string }[] };
    expect(report.hits.map((h) => h.path)).toEqual(["src/legacy.ts"]);
  });

  it("the short form of the value is refused with the lint message", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    await onDevelop(r);
    const run = await runDrift(r, "origin/develop");
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("drift: git-input-invalid:");
    expect(run.stderr).toContain(
      "--default-ref is not a valid full ref name under refs/ (for example refs/remotes/origin/main)",
    );
  });
});

const SECRETVALUE = "drift-secret-4f1a80";

describe("spec-gate drift: a <spec-dir> that starts with a dash is an unknown argument", () => {
  /** Runs `drift` with the spec-dir slot and options given verbatim. */
  function raw(args: string[], cwd?: string) {
    return runBounded(process.execPath, [cliPath, "drift", ...args], {
      timeoutMs: 20_000,
      ...(cwd === undefined ? {} : { cwd }),
    }).then((run) => ({
      code: run.code ?? 1,
      stdout: run.stdout,
      stderr: run.stderr,
    }));
  }

  /** The verb's options, with the <spec-dir> slot filled by `slot`. */
  function withSlot(r: DriftRepo, slot: string[]): string[] {
    return [
      ...slot,
      "--repo",
      r.dir,
      "--default-ref",
      REMOTE_MAIN,
      "--to",
      r.default,
    ];
  }

  it("refuses a <spec-dir> slot that starts with a dash (-x)", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    const run = await raw(withSlot(r, ["-x"]));
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toMatch(
      /^spec-gate: drift: unknown-argument: [^\n]+\n$/,
    );
  });

  it("refuses --token=<v> in the <spec-dir> slot and never echoes the value", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    const run = await raw(withSlot(r, [`--token=${SECRETVALUE}`]));
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("drift: unknown-argument");
    expect(run.stdout).not.toContain(SECRETVALUE);
    expect(run.stderr).not.toContain(SECRETVALUE);
  });

  it("refuses -- --token=<v> after the options and never echoes the value", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    const run = await raw([
      r.spec,
      "--repo",
      r.dir,
      "--default-ref",
      REMOTE_MAIN,
      "--to",
      r.default,
      "--",
      `--token=${SECRETVALUE}`,
    ]);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("drift: unknown-argument");
    expect(run.stdout).not.toContain(SECRETVALUE);
    expect(run.stderr).not.toContain(SECRETVALUE);
  });

  it("takes a real directory named ./-x as the <spec-dir>, not an unknown argument", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    fs.mkdirSync(path.join(r.dir, "-x"));
    // The same directory: the bare `-x` token is the unknown argument, the
    // `./-x` token (a path that does not start with a dash) is a directory.
    const asDash = await raw(withSlot(r, ["-x"]), r.dir);
    expect(asDash.code).toBe(2);
    expect(asDash.stderr).toContain("drift: unknown-argument");
    const asDir = await raw(withSlot(r, ["./-x"]), r.dir);
    expect(asDir.code).toBe(2);
    expect(asDir.stderr).toContain("spec-gate: drift:");
    expect(asDir.stderr).not.toContain("unknown-argument");
  });
});
