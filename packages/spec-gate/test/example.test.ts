import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runBounded, type Run } from "./canonical/helpers.js";

/**
 * The worked example of docs/example.md lives in `examples/truncate-ellipsis`.
 * This test rebuilds its target repository in a temporary directory, with a
 * fixed author and fixed dates so that the commit ids are the ones the
 * example's files record, and runs the built CLI on the committed spec
 * directory. When a verb changes in a way the example does not follow, or the
 * example is edited by hand, this test fails.
 */

const PKG_DIR = fileURLToPath(new URL("../", import.meta.url));
const CLI = path.join(PKG_DIR, "dist/cli.js");
const EXAMPLE = path.join(PKG_DIR, "examples/truncate-ellipsis");
const SPEC_REL = "specs/truncate-ellipsis";
const DEFAULT_REF = "refs/remotes/origin/main";

function gitEnv(day: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  const date = `2000-01-${String(day).padStart(2, "0")}T00:00:00+0000`;
  return {
    ...env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Example Author",
    GIT_AUTHOR_EMAIL: "author@example.com",
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: "Example Author",
    GIT_COMMITTER_EMAIL: "author@example.com",
    GIT_COMMITTER_DATE: date,
  };
}

async function git(cwd: string, args: string[], day = 1): Promise<string> {
  const run = await runBounded(
    "git",
    ["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args],
    { cwd, env: gitEnv(day), timeoutMs: 20_000 },
  );
  if (run.timedOut || run.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${run.stderr}`);
  }
  return run.stdout.trim();
}

function cli(cwd: string, args: string[]): Promise<Run> {
  return runBounded(process.execPath, [CLI, ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
    timeoutMs: 30_000,
  });
}

/** The page whose pasted output the test compares with the CLI's. */
const EXAMPLE_DOC = fs.readFileSync(
  path.join(PKG_DIR, "docs/example.md"),
  "utf8",
);

/** A report line without its `gate_version`, which changes with every release. */
function withoutGateVersion(line: string): string {
  return line.replace(/"gate_version":"[^"]*"/, '"gate_version":"<version>"');
}

function exampleFile(rel: string): string {
  return fs.readFileSync(path.join(EXAMPLE, SPEC_REL, rel), "utf8");
}

interface Built {
  repo: string;
  baseCommit: string;
  draftCommit: string;
  draftLintFinal: Run;
  draftLint: Run;
  propose: Run;
  proposedSpec: string;
  proposedLog: string;
  proposedLintFinal: Run;
  digest: Run;
  triage: Run;
  triageFile: string;
  status: Run;
  intakeCheck: Run;
  repoCheck: Run;
  exportOw: Run;
  drift: Run;
  planBaseline: Run;
  mergedTip: string;
}

let tmp = "";
let built: Built;

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-example-"));
  const origin = path.join(tmp, "origin.git");
  const repo = path.join(tmp, "work");
  await git(tmp, ["init", "-q", "--bare", "-b", "main", origin]);
  await git(tmp, ["init", "-q", "-b", "main", repo]);
  await git(repo, ["remote", "add", "origin", origin]);

  // Day 1: the repository as it was when the request arrived.
  fs.cpSync(path.join(EXAMPLE, "base"), repo, { recursive: true });
  await git(repo, ["add", "-A"], 1);
  await git(repo, ["commit", "-q", "-m", "Add truncate and its test"], 1);
  const baseCommit = await git(repo, ["rev-parse", "HEAD"], 1);
  await git(repo, ["push", "-q", "origin", "main"], 1);
  await git(repo, ["fetch", "-q", "origin"], 1);

  // Day 2: the draft spec, which is the committed spec directory with the
  // two things `propose` writes taken away.
  await git(repo, ["switch", "-q", "-c", "spec/truncate-ellipsis"], 2);
  const specDir = path.join(repo, SPEC_REL);
  fs.cpSync(path.join(EXAMPLE, SPEC_REL), specDir, { recursive: true });
  fs.rmSync(path.join(specDir, "bindings.log"));
  const proposedSpec = exampleFile("spec.md");
  fs.writeFileSync(
    path.join(specDir, "spec.md"),
    proposedSpec.replace(/^status: proposed$/m, "status: draft"),
  );
  await git(repo, ["add", "specs"], 2);
  await git(
    repo,
    ["commit", "-q", "-m", "Add the draft spec truncate-ellipsis"],
    2,
  );
  const draftCommit = await git(repo, ["rev-parse", "HEAD"], 2);

  const gitInputs = ["--repo", ".", "--default-ref", DEFAULT_REF];
  const draftLint = await cli(repo, ["lint", SPEC_REL, ...gitInputs]);
  const draftLintFinal = await cli(repo, [
    "lint",
    SPEC_REL,
    "--final",
    ...gitInputs,
  ]);
  const intakeCheck = await cli(repo, [
    "intake",
    "file",
    path.join(specDir, "source/ticket.md"),
    "--id",
    "truncate-ellipsis",
    "--repo",
    ".",
    "--check",
  ]);

  // Day 3: `propose`, then the commit of what it wrote.
  const propose = await cli(repo, ["propose", SPEC_REL, ...gitInputs]);
  const proposedLog = fs.existsSync(path.join(specDir, "bindings.log"))
    ? fs.readFileSync(path.join(specDir, "bindings.log"), "utf8")
    : "";
  const proposedSpecBuilt = fs.readFileSync(
    path.join(specDir, "spec.md"),
    "utf8",
  );
  await git(repo, ["add", "specs"], 3);
  await git(
    repo,
    ["commit", "-q", "-m", "Propose the spec truncate-ellipsis"],
    3,
  );
  const proposedLintFinal = await cli(repo, [
    "lint",
    SPEC_REL,
    "--final",
    ...gitInputs,
  ]);
  const digest = await cli(repo, ["digest", SPEC_REL, "--repo", "."]);
  const triage = await cli(repo, ["triage", SPEC_REL]);
  const triageFile = fs.readFileSync(path.join(specDir, "triage.json"), "utf8");
  const status = await cli(repo, ["status", SPEC_REL]);

  // As on the pull request: before the merge.
  const repoCheck = await cli(repo, ["repo-check", ...gitInputs]);

  // The merge of the pull request, stood in for by a push to the default
  // branch of the local origin.
  await git(repo, ["push", "-q", "origin", "spec/truncate-ellipsis:main"], 3);
  await git(repo, ["fetch", "-q", "origin"], 3);
  const mergedTip = await git(repo, ["rev-parse", DEFAULT_REF], 3);
  const exportOw = await cli(repo, [
    "export",
    SPEC_REL,
    "--format",
    "ow",
    ...gitInputs,
  ]);
  const drift = await cli(repo, [
    "drift",
    SPEC_REL,
    ...gitInputs,
    "--to",
    mergedTip,
  ]);
  const planBaseline = await cli(repo, [
    "plan-evidence",
    SPEC_REL,
    "--phase",
    "baseline",
    ...gitInputs,
  ]);

  built = {
    repo,
    baseCommit,
    draftCommit,
    draftLint,
    draftLintFinal,
    propose,
    proposedSpec: proposedSpecBuilt,
    proposedLog,
    proposedLintFinal,
    digest,
    triage,
    triageFile,
    status,
    intakeCheck,
    repoCheck,
    exportOw,
    drift,
    planBaseline,
    mergedTip,
  };
}, 120_000);

afterAll(() => {
  if (tmp !== "") fs.rmSync(tmp, { recursive: true, force: true });
});

describe("examples/truncate-ellipsis", () => {
  it("is rebuilt with the commit ids its files record", () => {
    const meta = JSON.parse(exampleFile("source/meta.json")) as {
      base_commit: string;
      commands_ref: string;
    };
    expect(built.baseCommit).toBe(meta.base_commit);
    expect(built.baseCommit).toBe(meta.commands_ref);
    const entry = JSON.parse(exampleFile("bindings.log").split("\n")[0]!) as {
      commit: string;
    };
    expect(built.draftCommit).toBe(entry.commit);
  });

  it("passes the plain lint and the final lint as a draft, exit 0 and no error", () => {
    for (const run of [built.draftLint, built.draftLintFinal]) {
      expect(run.code, run.stderr).toBe(0);
      const report = JSON.parse(run.stdout) as {
        ok: boolean;
        errors: unknown[];
        skipped: unknown[];
      };
      expect(report.ok).toBe(true);
      expect(report.errors).toEqual([]);
    }
    const final = JSON.parse(built.draftLintFinal.stdout) as {
      mode: string;
      skipped: unknown[];
    };
    expect(final.mode).toBe("final");
    // With git inputs and --final no rule is skipped.
    expect(final.skipped).toEqual([]);
  });

  it("says the source is unchanged", () => {
    expect(built.intakeCheck.code, built.intakeCheck.stderr).toBe(0);
    expect(built.intakeCheck.stdout).toContain('"status":"ok"');
  });

  it("is what propose writes: the same spec.md and bindings.log, byte for byte", () => {
    expect(built.propose.code, built.propose.stderr).toBe(0);
    expect(built.proposedSpec).toBe(exampleFile("spec.md"));
    expect(built.proposedLog).toBe(exampleFile("bindings.log"));
  });

  it("passes the final lint as proposed", () => {
    expect(built.proposedLintFinal.code).toBe(0);
    const report = JSON.parse(built.proposedLintFinal.stdout) as {
      status: string;
      ok: boolean;
      counts: { errors: number };
    };
    expect(report.status).toBe("proposed");
    expect(report.ok).toBe(true);
    expect(report.counts.errors).toBe(0);
  });

  it("has a cold read for the digest the digest verb prints now", () => {
    expect(built.digest.code, built.digest.stderr).toBe(0);
    const printed = built.digest.stdout.trim();
    expect(printed).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(exampleFile("review/coldread.md")).toContain(`digest: ${printed}`);
  });

  it("has a triage.json that triage derives again and leaves as it is", () => {
    expect(built.triage.code, built.triage.stderr).toBe(0);
    const derived = JSON.parse(built.triage.stdout) as { class: string };
    const stored = JSON.parse(exampleFile("triage.json")) as { class: string };
    expect(derived.class).toBe(stored.class);
    expect(built.triageFile).toBe(exampleFile("triage.json"));
  });

  it("reports one propose entry, one answered question and no open residual", () => {
    expect(built.status.code).toBe(0);
    const report = JSON.parse(built.status.stdout) as {
      status: string;
      questions: { total: number; unanswered: number };
      residuals: { open: number };
      bindings_log: { entries: number; propose_commit: string };
    };
    expect(report.status).toBe("proposed");
    expect(report.questions).toMatchObject({ total: 1, unanswered: 0 });
    expect(report.residuals.open).toBe(0);
    expect(report.bindings_log.entries).toBe(1);
    expect(report.bindings_log.propose_commit).toBe(built.draftCommit);
  });

  it("passes the repository check, and exports and drifts cleanly once merged", () => {
    expect(built.repoCheck.code, built.repoCheck.stderr).toBe(0);
    expect(built.exportOw.code, built.exportOw.stderr).toBe(0);
    expect(built.exportOw.stdout).toContain(
      `spec_ref: ${SPEC_REL}@${built.mergedTip}`,
    );
    expect(built.drift.code, built.drift.stderr).toBe(0);
    const report = JSON.parse(built.drift.stdout) as { hits: unknown[] };
    expect(report.hits).toEqual([]);
  });

  it("prints the digest and the report lines that docs/example.md pastes", () => {
    const pasted = EXAMPLE_DOC.split("\n").map(withoutGateVersion);
    for (const run of [
      built.digest,
      built.triage,
      built.status,
      built.repoCheck,
      built.drift,
      built.planBaseline,
    ]) {
      expect(run.code, run.stderr).toBe(0);
      const line = withoutGateVersion(run.stdout.trim());
      expect(pasted, line).toContain(line);
    }
  });
});
