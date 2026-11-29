/**
 * End to end, through the built CLI: a greenfield draft spec cannot pass
 * `lint --final` under its own spec ID; once the command set on the remote
 * default branch holds its command, a carry-over to a new spec ID passes
 * `lint --final` and `digest`.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, expect, it, vi } from "vitest";
import { splitSourceLines } from "../src/formats/index.js";

vi.setConfig({ testTimeout: 180_000 });

const execFileAsync = promisify(execFile);
const HELPER_TIMEOUT_MS = 60_000;
const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const REMOTE_MAIN = "refs/remotes/origin/main";

const created: string[] = [];
afterAll(() => {
  for (const dir of created.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args],
    { cwd, timeout: HELPER_TIMEOUT_MS, killSignal: "SIGKILL" },
  );
  return stdout.trim();
}

async function cli(
  cwd: string,
  ...args: string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [cliPath, ...args],
      { cwd, timeout: HELPER_TIMEOUT_MS, killSignal: "SIGKILL" },
    );
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      code: e.code ?? 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

const TICKET = "Make the login page load faster.\n";
const COMMANDS = 'commands:\n  test:\n    argv: ["npm", "test"]\n';

function ledgerLine(): string {
  const split = splitSourceLines(TICKET);
  if (!split.ok || split.value.length !== 1) {
    throw new Error("the ticket must be one source line");
  }
  return split.value[0]!.id;
}

function greenfieldSpec(commit: string): string {
  return (
    "---\n" +
    "id: old-spec\n" +
    "source: source/meta.json\n" +
    `base_commit: ${commit}\n` +
    `commands_ref: ${commit}\n` +
    "status: draft\n" +
    "retired_ids: []\n" +
    "---\n" +
    "\n" +
    "## Goal\n" +
    "\n" +
    "- GOAL: The login page loads faster.\n" +
    "\n" +
    "## Acceptance\n" +
    "\n" +
    "- AC-1: The login page renders in under one second.\n" +
    "  - source: SL-1\n" +
    "  - owner: alice\n" +
    "\n" +
    "## Non-goals\n" +
    "\n" +
    "- NG-1: The login form does not change.\n" +
    "\n" +
    "## Defaults\n" +
    "\n" +
    "- DF-1: The repository gets a test harness the command set can run.\n" +
    "  - reason: greenfield per discovery\n" +
    "  - affects_behavior: true\n" +
    "\n" +
    "## Source ledger\n" +
    "\n" +
    `- SL-1: ${ledgerLine()} -> AC-1, NG-1\n`
  );
}

const PLAN =
  "- id: TP-1\n  covers: [AC-1]\n  kind: red-first\n" +
  '  claim: "the page renders in under one second"\n' +
  '  input: "a cold load of the login page"\n  expected: "under one second"\n' +
  '  oracle: "AC-1"\n  red_reason: "the page takes three seconds today"\n' +
  "- id: TP-2\n  covers: [DF-1]\n  kind: static\n" +
  '  claim: "the test harness runs"\n  check_command_ref: test\n';

const TRIAGE = `${JSON.stringify(
  {
    single_goal: { value: "yes", evidence: "one goal" },
    code_related: { value: "yes", evidence: "the login page" },
    core_is_decision: { value: "no", evidence: "states the behaviour" },
    scope_within_request: { value: "yes", evidence: "asked for" },
    multiple_repos: { value: "no", evidence: "one repository" },
    trivial: { value: "no", evidence: "touches rendering" },
    blocking_unknowns: [],
    class: "actionable",
    rule_version: 1,
  },
  null,
  2,
)}\n`;

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}

async function lintFinal(
  repo: string,
  id: string,
): Promise<{ code: number; rules: string[]; stderr: string }> {
  const run = await cli(
    repo,
    "lint",
    path.join(repo, "specs", id),
    "--final",
    "--repo",
    repo,
    "--default-ref",
    REMOTE_MAIN,
  );
  const report = JSON.parse(run.stdout === "" ? "{}" : run.stdout) as {
    errors?: { rule: string }[];
  };
  return {
    code: run.code,
    rules: (report.errors ?? []).map((e) => e.rule),
    stderr: run.stderr,
  };
}

it("a greenfield spec carried over after the command set merged passes lint --final and digest", async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-carry-e2e-")),
  );
  created.push(root);
  const repo = path.join(root, "repo");
  const remote = path.join(root, "remote.git");
  const other = path.join(root, "other");
  fs.mkdirSync(repo);
  fs.mkdirSync(remote);
  await git(remote, "-c", "init.defaultBranch=main", "init", "-q", "--bare");
  await git(repo, "-c", "init.defaultBranch=main", "init", "-q");
  fs.writeFileSync(path.join(repo, "README.md"), "app\n");
  await git(repo, "add", "README.md");
  await git(repo, "commit", "-qm", "init");
  await git(repo, "remote", "add", "origin", remote);
  await git(repo, "push", "-q", "origin", "HEAD:main");
  await git(repo, "checkout", "-qb", "spec-old");

  // The first run: intake, translation with the greenfield default.
  const ticket = path.join(root, "ticket.txt");
  fs.writeFileSync(ticket, TICKET);
  const intake = await cli(repo, "intake", "file", ticket, "--id", "old-spec");
  expect([intake.code, intake.stderr]).toEqual([0, ""]);
  const oldDir = path.join(repo, "specs", "old-spec");
  const oldMeta = JSON.parse(
    fs.readFileSync(path.join(oldDir, "source", "meta.json"), "utf8"),
  ) as { base_commit: string };
  writeFiles(oldDir, {
    "spec.md": greenfieldSpec(oldMeta.base_commit),
    "testplan.yaml": PLAN,
    "bindings.yaml": "TP-1:\n  status: new\n",
    "questions.json": '{\n  "questions": [],\n  "answers": []\n}\n',
    "triage.json": TRIAGE,
    "discovery.md": "Test command at commands_ref: none\n",
    "drafts/commands.yaml": COMMANDS,
  });
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "old spec");
  await git(repo, "fetch", "-q", "origin");
  const stuck = await lintFinal(repo, "old-spec");
  expect(stuck.code).toBe(1);
  expect(stuck.rules).toContain("static-command-unknown");

  // The command set lands on the remote default branch in a pull request of its own.
  await git(root, "clone", "-q", remote, other);
  writeFiles(other, { ".spec-gate/commands.yaml": COMMANDS });
  await git(other, "add", "-A");
  await git(other, "commit", "-qm", "command set");
  await git(other, "push", "-q", "origin", "HEAD:main");
  const merged = await git(other, "rev-parse", "HEAD");

  // The second run: a new branch from the new default head, the carry-over.
  await git(repo, "fetch", "-q", "origin");
  await git(repo, "checkout", "-qb", "spec-new", REMOTE_MAIN);
  // The old spec is on the old branch; bring its directory over unchanged.
  await git(repo, "checkout", "spec-old", "--", "specs/old-spec");
  const carry = await cli(
    repo,
    "intake",
    "file",
    ticket,
    "--id",
    "new-spec",
    "--carry-from",
    "old-spec",
  );
  expect([carry.code, carry.stderr]).toEqual([0, ""]);
  const newDir = path.join(repo, "specs", "new-spec");
  const newMeta = JSON.parse(
    fs.readFileSync(path.join(newDir, "source", "meta.json"), "utf8"),
  ) as { base_commit: string; commands_ref: string };
  expect(newMeta.base_commit).toBe(merged);
  expect(newMeta.commands_ref).toBe(merged);
  expect(fs.existsSync(path.join(newDir, "discovery.md"))).toBe(false);
  // The old spec is not part of the new pull request.
  fs.rmSync(oldDir, { recursive: true });
  await git(repo, "reset", "-q");

  // The cold read for the new digest, committed with the spec.
  const digest = await cli(repo, "digest", newDir, "--repo", repo);
  expect([digest.code, digest.stderr]).toEqual([0, ""]);
  const value = digest.stdout.trim();
  expect(value).toMatch(/^sha256:[0-9a-f]{64}$/);
  writeFiles(newDir, {
    "review/coldread.md": `---\ndigest: ${value}\nindependent: true\n---\n\nNo findings.\n`,
  });
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "new spec");

  const final = await lintFinal(repo, "new-spec");
  expect([final.code, final.rules, final.stderr]).toEqual([0, [], ""]);
  const again = await cli(repo, "digest", newDir, "--repo", repo);
  expect([again.code, again.stdout.trim()]).toEqual([0, value]);
});
