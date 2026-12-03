/**
 * `intake file --carry-from` under `specs_root`: the greenfield draft spec is
 * read from `<root>/<old-id>/` and the new spec is written to
 * `<root>/<new-id>/`, with the root of the settings at the fetched commit.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it, vi } from "vitest";
import { intakeFile } from "../../src/adapters/file.js";
import type { FileIntakeOptions } from "../../src/adapters/file.js";
import { IntakeError, readCarrySource } from "../../src/intake/index.js";

vi.setConfig({ testTimeout: 120_000 });

const execFileAsync = promisify(execFile);

const OLD = "old-spec";
const NEW = "new-spec";
const ROOT = "docs/specs";
const TICKET = "Make the login page load faster.\n\n- keep the form as it is\n";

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
    { cwd, timeout: 30_000, killSignal: "SIGKILL" },
  );
  return stdout.trim();
}

/** A repository with a bare origin whose `main` holds the settings `config`. */
async function makeRepo(root: string, config: string): Promise<string> {
  const repo = path.join(root, "repo");
  const remote = path.join(root, "repo.git");
  fs.mkdirSync(repo);
  fs.mkdirSync(remote);
  await git(repo, "-c", "init.defaultBranch=main", "init", "-q");
  fs.mkdirSync(path.join(repo, ".spec-gate"));
  fs.writeFileSync(path.join(repo, ".spec-gate", "config.yaml"), config);
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "settings");
  await git(remote, "-c", "init.defaultBranch=main", "init", "-q", "--bare");
  await git(repo, "remote", "add", "origin", remote);
  await git(repo, "push", "-q", "origin", "HEAD:main");
  return repo;
}

/** Moves the remote default branch on by one commit; returns the new head. */
async function advanceRemote(repo: string): Promise<string> {
  fs.writeFileSync(path.join(repo, "next.txt"), "next\n");
  await git(repo, "add", "next.txt");
  await git(repo, "commit", "-qm", "next");
  await git(repo, "push", "-q", "origin", "HEAD:main");
  return git(repo, "rev-parse", "HEAD");
}

interface SpecOptions {
  id?: string;
  status?: string;
  /** Lines put into the frontmatter after `status`. */
  extraFrontmatter?: string[];
  /** Replaces the whole Defaults section body. */
  defaults?: string;
  eol?: "\n" | "\r\n";
  bom?: boolean;
}

const GREENFIELD_DEFAULT =
  "- DF-1: The repository gets a test harness the command set can run.\n" +
  "  - reason: greenfield per discovery\n" +
  "  - affects_behavior: true\n";

function specText(commit: string, o: SpecOptions = {}): string {
  const text =
    "---\n" +
    `id: ${o.id ?? OLD}\n` +
    "source: source/meta.json\n" +
    `base_commit: ${commit}\n` +
    `commands_ref: ${commit}\n` +
    `status: ${o.status ?? "draft"}\n` +
    (o.extraFrontmatter ?? []).map((l) => `${l}\n`).join("") +
    "---\n" +
    "\n" +
    "# Faster login page\n" +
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
    (o.defaults ?? GREENFIELD_DEFAULT);
  const eol = o.eol ?? "\n";
  return (o.bom ? "﻿" : "") + text.replace(/\n/g, eol);
}

const STATIC_ROW =
  "- id: TP-2\n  covers: [DF-1]\n  kind: static\n" +
  '  claim: "the test harness runs"\n  check_command_ref: test\n';

const PLAN =
  "- id: TP-1\n  covers: [AC-1]\n  kind: red-first\n" +
  '  claim: "the page renders in under one second"\n' +
  '  input: "a cold load of the login page"\n  expected: "under one second"\n' +
  '  oracle: "AC-1"\n  red_reason: "the page takes three seconds today"\n' +
  STATIC_ROW;

const BINDINGS = "TP-1:\n  status: new\n";
const QUESTIONS = '{\n  "questions": [],\n  "answers": []\n}\n';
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

/** Files of the old spec directory that a carry-over must not copy. */
const NOT_CARRIED: Record<string, string> = {
  "discovery.md": "Test command at commands_ref: none\n",
  "drafts/commands.yaml": 'commands:\n  test:\n    argv: ["npm", "test"]\n',
  "evidence/TP-1.jsonl": "{}\n",
  "review/coldread.md": "---\ndigest: sha256:00\nindependent: true\n---\n",
  "bindings.log": "{}\n",
  "acks.yaml": "[]\n",
};

const PLAN_KEYS = ["spec.md", "testplan.yaml", "bindings.yaml"] as const;

interface Carry {
  root: string;
  repo: string;
  ticket: string;
  oldDir: string;
  newDir: string;
  oldCommit: string;
  newHead: string;
}

/** A repository whose settings name `docs/specs`, with a greenfield draft at `docs/specs/old-spec/`. */
async function greenfield(): Promise<Carry> {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-root-carry-")),
  );
  created.push(root);
  const repo = await makeRepo(root, `specs_root: ${ROOT}\n`);
  const ticket = path.join(root, "ticket.txt");
  fs.writeFileSync(ticket, TICKET);
  await intakeFile({
    sourcePath: ticket,
    id: OLD,
    repo,
    remote: "origin",
    attach: [],
    raw: true,
    check: false,
  });
  const oldDir = path.join(repo, "docs", "specs", OLD);
  const meta = JSON.parse(
    fs.readFileSync(path.join(oldDir, "source", "meta.json"), "utf8"),
  ) as { base_commit: string };
  const oldCommit = meta.base_commit;
  const files: Record<string, string> = {
    "spec.md": specText(oldCommit),
    "testplan.yaml": PLAN,
    "bindings.yaml": BINDINGS,
    "questions.json": QUESTIONS,
    "triage.json": TRIAGE,
    ...NOT_CARRIED,
  };
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(oldDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const newHead = await advanceRemote(repo);
  return {
    root,
    repo,
    ticket,
    oldDir,
    newDir: path.join(repo, "docs", "specs", NEW),
    oldCommit,
    newHead,
  };
}

function carryOptions(c: Carry): FileIntakeOptions {
  return {
    sourcePath: c.ticket,
    id: NEW,
    repo: c.repo,
    remote: "origin",
    attach: [],
    raw: true,
    check: false,
    carryFrom: OLD,
  };
}

describe("intake file --carry-from under specs_root docs/specs", () => {
  it("carries the translation files to docs/specs/<new-id>/ with the new refs", async () => {
    const c = await greenfield();
    await intakeFile(carryOptions(c));
    for (const name of PLAN_KEYS) {
      expect(fs.existsSync(path.join(c.newDir, name)), name).toBe(true);
    }
    const spec = fs.readFileSync(path.join(c.newDir, "spec.md"), "utf8");
    expect(spec).toContain(`id: ${NEW}`);
    expect(spec).toContain(`base_commit: ${c.newHead}`);
    const meta = JSON.parse(
      fs.readFileSync(path.join(c.newDir, "source", "meta.json"), "utf8"),
    ) as { base_commit: string; carried_from?: string };
    expect(meta.base_commit).toBe(c.newHead);
    expect(meta.carried_from).toBe(OLD);
    expect(fs.existsSync(path.join(c.repo, "specs"))).toBe(false);
  });

  it("leaves the old spec as it was and does not carry its evidence or log", async () => {
    const c = await greenfield();
    const before = fs.readFileSync(path.join(c.oldDir, "spec.md"), "utf8");
    await intakeFile(carryOptions(c));
    expect(fs.readFileSync(path.join(c.oldDir, "spec.md"), "utf8")).toBe(
      before,
    );
    expect(fs.existsSync(path.join(c.newDir, "bindings.log"))).toBe(false);
    expect(fs.existsSync(path.join(c.newDir, "evidence"))).toBe(false);
  });

  it("a symlinked docs directory is refused and nothing is written through it", async () => {
    const c = await greenfield();
    const outside = path.join(c.root, "outside");
    fs.renameSync(path.join(c.repo, "docs"), outside);
    fs.symlinkSync(outside, path.join(c.repo, "docs"));
    let error: unknown;
    try {
      await intakeFile(carryOptions(c));
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(IntakeError);
    expect((error as IntakeError).code).toBe("carry-source-invalid");
    expect(fs.existsSync(path.join(outside, "specs", NEW))).toBe(false);
  });

  it("a docs directory that links to a directory inside the repository is refused and named", async () => {
    const c = await greenfield();
    fs.renameSync(path.join(c.repo, "docs"), path.join(c.repo, "real-docs"));
    fs.symlinkSync("real-docs", path.join(c.repo, "docs"));
    let error: unknown;
    try {
      await intakeFile(carryOptions(c));
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(IntakeError);
    expect((error as IntakeError).code).toBe("carry-source-invalid");
    expect((error as IntakeError).message).toContain(
      "docs is a symlink; a regular directory is required",
    );
    expect(fs.existsSync(path.join(c.repo, "real-docs", "specs", NEW))).toBe(
      false,
    );
  });

  it("a symlinked docs/specs directory is refused", async () => {
    const c = await greenfield();
    const outside = path.join(c.root, "outside-specs");
    fs.renameSync(path.join(c.repo, "docs", "specs"), outside);
    fs.symlinkSync(outside, path.join(c.repo, "docs", "specs"));
    let error: unknown;
    try {
      await intakeFile(carryOptions(c));
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(IntakeError);
    expect((error as IntakeError).code).toBe("carry-source-invalid");
    expect(fs.existsSync(path.join(outside, NEW))).toBe(false);
  });

  it("readCarrySource called directly refuses an id that is no spec id, even where the path would lead to a valid source", async () => {
    const c = await greenfield();
    // The same files one level above the spec root: without the id check,
    // `../copy` would resolve to a directory that holds a complete source.
    fs.cpSync(c.oldDir, path.join(c.repo, "docs", "copy"), {
      recursive: true,
    });
    expect(() => readCarrySource(c.repo, OLD, ROOT)).not.toThrow();
    for (const id of ["../copy", "a/b", ".."]) {
      let error: unknown;
      try {
        readCarrySource(c.repo, id, ROOT);
      } catch (err) {
        error = err;
      }
      expect(error, id).toBeInstanceOf(IntakeError);
      expect((error as IntakeError).code, id).toBe("carry-source-invalid");
      expect((error as IntakeError).message, id).toContain("spec ID");
    }
  });
});
