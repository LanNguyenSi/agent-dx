/**
 * `intake file --carry-from <old-id>`: a greenfield draft spec is carried
 * over to a new spec ID. One test per row of the truth table of the verb;
 * every refusal is checked to leave the repository as it was.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it, vi } from "vitest";
import { intakeFile } from "../src/adapters/file.js";
import type { FileIntakeOptions } from "../src/adapters/file.js";
import { parseSpec, parseTestPlan } from "../src/formats/index.js";
import { IntakeError } from "../src/intake/index.js";
import { isGreenfieldSpec } from "../src/intake/carry.js";

vi.setConfig({ testTimeout: 120_000 });

const execFileAsync = promisify(execFile);
const HELPER_TIMEOUT_MS = 30_000;
const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const OLD = "old-spec";
const NEW = "new-spec";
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
    { cwd, timeout: HELPER_TIMEOUT_MS, killSignal: "SIGKILL" },
  );
  return stdout.trim();
}

/** A repository with a bare origin whose default branch `main` has one commit. */
async function makeRepo(root: string, name: string): Promise<string> {
  const repo = path.join(root, name);
  const remote = path.join(root, `${name}.git`);
  fs.mkdirSync(repo);
  fs.mkdirSync(remote);
  await git(repo, "-c", "init.defaultBranch=main", "init", "-q");
  fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
  await git(repo, "add", "base.txt");
  await git(repo, "commit", "-qm", "base");
  await git(remote, "-c", "init.defaultBranch=main", "init", "-q", "--bare");
  await git(repo, "remote", "add", "origin", remote);
  await git(repo, "push", "-q", "origin", "HEAD:main");
  return repo;
}

/** Moves the remote default branch on by one commit; returns the new head. */
async function advanceRemote(repo: string, file = "next.txt"): Promise<string> {
  fs.writeFileSync(path.join(repo, file), `${file}\n`);
  await git(repo, "add", file);
  await git(repo, "commit", "-qm", file);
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
  "review/coldread.probe.md":
    "---\ndigest: sha256:00\nindependent: true\n---\n",
  "bindings.log": "{}\n",
  "acks.yaml": "[]\n",
};

interface Carry {
  root: string;
  repo: string;
  ticket: string;
  oldDir: string;
  newDir: string;
  /** The refs of the old intake. */
  oldCommit: string;
  /** The remote default head the carry-over must record. */
  newHead: string;
}

/** The text of the old spec.md for the commit of the old intake. */
// eslint-disable-next-line no-unused-vars
type SpecFor = (commit: string) => string;

interface CarryOptions {
  spec?: SpecOptions | SpecFor;
  files?: Record<string, string | null>;
  oldRaw?: boolean;
  oldAuthor?: string;
  ticketText?: string;
}

/**
 * A repository with a greenfield draft spec `specs/old-spec/` written by a
 * plain intake plus the translator's files, and a remote default branch that
 * has moved on since that intake.
 */
async function greenfield(o: CarryOptions = {}): Promise<Carry> {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-carry-")),
  );
  created.push(root);
  const repo = await makeRepo(root, "repo");
  const ticket = path.join(root, "ticket.txt");
  fs.writeFileSync(ticket, o.ticketText ?? TICKET);
  await intakeFile({
    sourcePath: ticket,
    id: OLD,
    repo,
    remote: "origin",
    attach: [],
    raw: o.oldRaw ?? true,
    check: false,
    author: o.oldAuthor,
  });
  const oldDir = path.join(repo, "specs", OLD);
  const meta = JSON.parse(
    fs.readFileSync(path.join(oldDir, "source", "meta.json"), "utf8"),
  ) as { base_commit: string };
  const oldCommit = meta.base_commit;
  const files: Record<string, string | null> = {
    "spec.md":
      typeof o.spec === "function"
        ? o.spec(oldCommit)
        : specText(oldCommit, o.spec),
    "testplan.yaml": PLAN,
    "bindings.yaml": BINDINGS,
    "questions.json": QUESTIONS,
    "triage.json": TRIAGE,
    ...NOT_CARRIED,
    ...o.files,
  };
  for (const [rel, text] of Object.entries(files)) {
    if (text === null) continue;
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
    newDir: path.join(repo, "specs", NEW),
    oldCommit,
    newHead,
  };
}

// eslint-disable-next-line no-unused-vars
type Swap = (spec: string) => void;

/** The path to replace by a symlink, and the name its real content moves to. */
// eslint-disable-next-line no-unused-vars
type PickPath = (c: Carry) => string[];
// eslint-disable-next-line no-unused-vars
type PickFile = (c: Carry) => string;

function carryOptions(
  c: Carry,
  extra: Partial<FileIntakeOptions> = {},
): FileIntakeOptions {
  return {
    sourcePath: c.ticket,
    id: NEW,
    repo: c.repo,
    remote: "origin",
    attach: [],
    raw: true,
    check: false,
    carryFrom: OLD,
    ...extra,
  };
}

/** Every path under `dir` (outside `.git`) with its content hash or link target. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (abs: string, rel: string): void => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (rel === "" && entry.name === ".git") continue;
      const childAbs = path.join(abs, entry.name);
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        out[childRel] = `link:${fs.readlinkSync(childAbs)}`;
      } else if (entry.isDirectory()) {
        out[childRel] = "dir";
        walk(childAbs, childRel);
      } else {
        out[childRel] = createHash("sha256")
          .update(fs.readFileSync(childAbs))
          .digest("hex");
      }
    }
  };
  walk(dir, "");
  return out;
}

/** Runs the carry-over and expects the refusal `code`, with nothing written. */
async function expectRefused(
  c: Carry,
  code: string,
  extra: Partial<FileIntakeOptions> = {},
  watch: string[] = [],
): Promise<IntakeError> {
  const before = [c.repo, ...watch].map(snapshot);
  let caught: unknown;
  try {
    await intakeFile(carryOptions(c, extra));
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(IntakeError);
  expect((caught as IntakeError).code).toBe(code);
  expect([c.repo, ...watch].map(snapshot)).toEqual(before);
  return caught as IntakeError;
}

function read(file: string): Buffer {
  return fs.readFileSync(file);
}

function frontmatterValue(spec: string, key: string): string | undefined {
  return new RegExp(`^${key}: (.*)$`, "m").exec(spec)?.[1];
}

/** Indexes of the lines (split at `\n`) in which two texts differ. */
function differingLines(a: string, b: string): number[] {
  const la = a.split("\n");
  const lb = b.split("\n");
  expect(lb.length).toBe(la.length);
  return la.flatMap((line, i) => (line === lb[i] ? [] : [i]));
}

async function runCli(
  args: string[],
  cwd: string,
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

describe("a carry-over that is written", () => {
  it("writes a fresh source/ with the remote head and copies exactly the carried files", async () => {
    const c = await greenfield();
    const oldBefore = snapshot(c.oldDir);
    const run = await intakeFile(carryOptions(c));
    expect(run).toEqual({ stdout: "", exitCode: 0 });

    // The copy set: no discovery.md, drafts, evidence, review (the probe
    // cold read included), log or acks.
    expect(Object.keys(snapshot(c.newDir)).sort()).toEqual([
      "bindings.yaml",
      "questions.json",
      "source",
      "source/meta.json",
      "source/ticket.md",
      "spec.md",
      "testplan.yaml",
      "triage.json",
    ]);
    for (const name of [
      "testplan.yaml",
      "bindings.yaml",
      "questions.json",
      "triage.json",
    ]) {
      expect(read(path.join(c.newDir, name))).toEqual(
        read(path.join(c.oldDir, name)),
      );
    }
    expect(read(path.join(c.newDir, "source", "ticket.md"))).toEqual(
      read(c.ticket),
    );
    // The old spec directory is byte-unchanged.
    expect(snapshot(c.oldDir)).toEqual(oldBefore);
  });

  it("sets the refs exactly as a plain intake: the new meta.json, never the old frontmatter", async () => {
    const c = await greenfield();
    await intakeFile(carryOptions(c));
    await intakeFile({
      ...carryOptions(c, { id: "plain-spec" }),
      carryFrom: undefined,
    });
    const meta = JSON.parse(
      fs.readFileSync(path.join(c.newDir, "source", "meta.json"), "utf8"),
    ) as Record<string, unknown>;
    const plain = JSON.parse(
      fs.readFileSync(
        path.join(c.repo, "specs", "plain-spec", "source", "meta.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(meta["base_commit"]).toBe(c.newHead);
    expect(meta["commands_ref"]).toBe(c.newHead);
    expect(c.newHead).not.toBe(c.oldCommit);
    // Every key of a plain intake in its order, then carried_from last.
    expect(Object.keys(meta)).toEqual([...Object.keys(plain), "carried_from"]);
    expect(meta["carried_from"]).toBe(OLD);
    const rest = { ...meta };
    delete rest["fetched_at"];
    delete rest["carried_from"];
    const plainRest = { ...plain };
    delete plainRest["fetched_at"];
    expect(rest).toEqual(plainRest);

    const spec = fs.readFileSync(path.join(c.newDir, "spec.md"), "utf8");
    expect(frontmatterValue(spec, "base_commit")).toBe(meta["base_commit"]);
    expect(frontmatterValue(spec, "commands_ref")).toBe(meta["commands_ref"]);
    expect(frontmatterValue(spec, "id")).toBe(NEW);
    const old = fs.readFileSync(path.join(c.oldDir, "spec.md"), "utf8");
    expect(frontmatterValue(old, "base_commit")).toBe(c.oldCommit);
  });

  it.each([
    ["LF", {}],
    ["CRLF", { eol: "\r\n" as const }],
    ["a byte order mark", { bom: true }],
    ["a retired_ids list", { extraFrontmatter: ["retired_ids: [AC-7, TP-9]"] }],
    [
      "a block retired_ids list, CRLF and a byte order mark",
      {
        extraFrontmatter: ["retired_ids:", "  - AC-7"],
        eol: "\r\n" as const,
        bom: true,
      },
    ],
  ])(
    "spec.md differs from the old one in exactly the id, base_commit and commands_ref lines (%s)",
    async (_label, spec: SpecOptions) => {
      const c = await greenfield({ spec });
      await intakeFile(carryOptions(c));
      const oldBytes = read(path.join(c.oldDir, "spec.md"));
      const newBytes = read(path.join(c.newDir, "spec.md"));
      const oldText = oldBytes.toString("utf8");
      const newText = newBytes.toString("utf8");
      const eol = spec.eol ?? "\n";
      const lines = differingLines(oldText, newText);
      expect(lines).toEqual([1, 3, 4]);
      const newLines = newText.split("\n");
      const cr = eol === "\r\n" ? "\r" : "";
      expect(newLines[1]).toBe(`id: ${NEW}${cr}`);
      expect(newLines[3]).toBe(`base_commit: ${c.newHead}${cr}`);
      expect(newLines[4]).toBe(`commands_ref: ${c.newHead}${cr}`);
      // The line ends and the byte order mark are kept.
      expect(newText.startsWith("﻿")).toBe(spec.bom === true);
      expect(newText.split("\r\n").length).toBe(oldText.split("\r\n").length);
      // Every other byte is identical: replacing the three values back gives the old bytes.
      const restored = newText
        .replace(`id: ${NEW}`, `id: ${OLD}`)
        .replace(`base_commit: ${c.newHead}`, `base_commit: ${c.oldCommit}`)
        .replace(`commands_ref: ${c.newHead}`, `commands_ref: ${c.oldCommit}`);
      expect(Buffer.from(restored, "utf8")).toEqual(oldBytes);
    },
  );

  it("carries questions.json and triage.json only when the old spec has them", async () => {
    const c = await greenfield({
      files: { "questions.json": null, "triage.json": null },
    });
    await intakeFile(carryOptions(c));
    expect(Object.keys(snapshot(c.newDir)).sort()).toEqual([
      "bindings.yaml",
      "source",
      "source/meta.json",
      "source/ticket.md",
      "spec.md",
      "testplan.yaml",
    ]);
  });

  it("accepts --no-raw when the old intake was --no-raw too", async () => {
    const c = await greenfield({ oldRaw: false });
    await intakeFile(carryOptions(c, { raw: false }));
    const meta = JSON.parse(
      fs.readFileSync(path.join(c.newDir, "source", "meta.json"), "utf8"),
    ) as { raw: boolean };
    expect(meta.raw).toBe(false);
    expect(fs.existsSync(path.join(c.newDir, "source", "ticket.md"))).toBe(
      false,
    );
  });

  it("the CLI exits 0, prints nothing and writes the carry-over", async () => {
    const c = await greenfield();
    const run = await runCli(
      ["intake", "file", c.ticket, "--id", NEW, "--carry-from", OLD],
      c.repo,
    );
    expect(run).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(fs.existsSync(path.join(c.newDir, "spec.md"))).toBe(true);
  });

  it("a meta.json of an older release with an absolute origin is still checked and carried, and is not rewritten", async () => {
    const c = await greenfield();
    const metaPath = path.join(c.oldDir, "source", "meta.json");
    // An `origin` as a release before the repository-relative rule recorded
    // it: the absolute path of the source file, in an otherwise unchanged
    // `meta.json`.
    const old = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<
      string,
      unknown
    >;
    old["origin"] = c.ticket;
    fs.writeFileSync(metaPath, `${JSON.stringify(old, null, 2)}\n`);
    const metaBefore = fs.readFileSync(metaPath);

    const check = await runCli(
      ["intake", "file", c.ticket, "--id", OLD, "--check", "--repo", c.repo],
      c.root,
    );
    expect([check.code, check.stderr]).toEqual([0, ""]);
    expect(JSON.parse(check.stdout)).toMatchObject({ status: "ok" });
    expect(fs.readFileSync(metaPath)).toEqual(metaBefore);

    const run = await intakeFile(carryOptions(c));
    expect(run).toEqual({ stdout: "", exitCode: 0 });
    expect(fs.readFileSync(metaPath)).toEqual(metaBefore);
    const newMeta = JSON.parse(
      fs.readFileSync(path.join(c.newDir, "source", "meta.json"), "utf8"),
    ) as { origin: string };
    expect(newMeta.origin).toBe("ticket.txt");
  });
});

describe("carry-source-invalid", () => {
  it("the old spec directory does not exist", async () => {
    const c = await greenfield();
    fs.rmSync(c.oldDir, { recursive: true });
    const err = await expectRefused(c, "carry-source-invalid");
    expect(err.message).toContain("does not exist");
  });

  it("the old spec path is a file", async () => {
    const c = await greenfield();
    fs.rmSync(c.oldDir, { recursive: true });
    fs.writeFileSync(c.oldDir, "not a directory\n");
    const err = await expectRefused(c, "carry-source-invalid");
    expect(err.message).toContain("not a regular directory");
  });

  it.each([
    ["specs/<old>", (c: Carry) => [c.oldDir, "real-old"]],
    ["specs", (c: Carry) => [path.join(c.repo, "specs"), "real-specs"]],
    ["spec.md", (c: Carry) => [path.join(c.oldDir, "spec.md"), "real-spec.md"]],
    [
      "source/meta.json",
      (c: Carry) => [
        path.join(c.oldDir, "source", "meta.json"),
        "real-meta.json",
      ],
    ],
    ["source", (c: Carry) => [path.join(c.oldDir, "source"), "real-source"]],
    [
      "source/ticket.md",
      (c: Carry) => [
        path.join(c.oldDir, "source", "ticket.md"),
        "real-ticket.md",
      ],
    ],
  ])(
    "%s is a symlink to a path inside the repository",
    async (_label, pick: PickPath) => {
      const c = await greenfield();
      const [linked, realName] = pick(c) as [string, string];
      // Move the real thing elsewhere inside the repository, link to it.
      const real = path.join(path.dirname(linked), realName);
      fs.renameSync(linked, real);
      fs.symlinkSync(real, linked);
      const err = await expectRefused(c, "carry-source-invalid");
      expect(err.message).toContain("is a symlink");
    },
  );

  it.each([
    ["spec.md", (c: Carry) => path.join(c.oldDir, "spec.md")],
    [
      "source/meta.json",
      (c: Carry) => path.join(c.oldDir, "source", "meta.json"),
    ],
    [
      "source/ticket.md",
      (c: Carry) => path.join(c.oldDir, "source", "ticket.md"),
    ],
  ])(
    "%s has a second hard link, so it may be a file outside the repository",
    async (_label, pick: PickFile) => {
      const c = await greenfield();
      // A name outside the work tree for the same file: the read through the
      // name inside the repository would read it.
      fs.linkSync(pick(c), path.join(c.root, "outside-link"));
      const err = await expectRefused(c, "carry-source-invalid");
      expect(err.message).toContain("more than one hard link");
    },
  );

  it.each([
    [
      "another regular file is put at the path",
      (spec: string) => {
        fs.writeFileSync(`${spec}.next`, fs.readFileSync(spec));
        fs.renameSync(`${spec}.next`, spec);
      },
      "changed while it was being read",
    ],
    [
      "a symlink is put at the path",
      (spec: string) => {
        fs.renameSync(spec, `${spec}.real`);
        fs.symlinkSync(`${spec}.real`, spec);
      },
      "is a symlink",
    ],
  ])(
    "spec.md is swapped after the check and before the open: %s",
    async (_label, swap: Swap, message: string) => {
      const c = await greenfield();
      const spec = path.join(c.oldDir, "spec.md");
      const realOpen = fs.openSync;
      let swapped = false;
      const spy = vi.spyOn(fs, "openSync").mockImplementation(((
        p: fs.PathLike,
        ...rest: unknown[]
      ) => {
        if (!swapped && String(p) === spec) {
          swapped = true;
          swap(spec);
        }
        return Reflect.apply(realOpen, fs, [p, ...rest]) as number;
      }) as typeof fs.openSync);
      try {
        // The swap is the change under test, so the repository is compared
        // for the new spec only.
        let caught: unknown;
        try {
          await intakeFile(carryOptions(c));
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(IntakeError);
        expect((caught as IntakeError).code).toBe("carry-source-invalid");
        expect((caught as IntakeError).message).toContain(message);
        expect(swapped).toBe(true);
        expect(fs.existsSync(c.newDir)).toBe(false);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("specs/<old> resolves to a spec directory of another repository", async () => {
    const c = await greenfield();
    const other = await makeRepo(c.root, "other");
    const otherSpec = path.join(other, "specs", OLD);
    fs.mkdirSync(path.dirname(otherSpec), { recursive: true });
    fs.renameSync(c.oldDir, otherSpec);
    fs.symlinkSync(otherSpec, c.oldDir);
    const err = await expectRefused(c, "carry-source-invalid", {}, [other]);
    expect(err.message).toContain("resolves outside the repository");
  });

  it.each(["../other/specs/old-spec", "other/specs/old-spec", "/abs", "Old"])(
    "--carry-from %s is not a spec ID: the old spec is never found by a path",
    async (carryFrom) => {
      const c = await greenfield();
      const other = await makeRepo(c.root, "other");
      fs.cpSync(c.oldDir, path.join(other, "specs", OLD), { recursive: true });
      const err = await expectRefused(
        c,
        "carry-source-invalid",
        { carryFrom },
        [other],
      );
      expect(err.message).toContain("is not a spec ID");
    },
  );
});

describe("carry-not-greenfield", () => {
  it.each([
    ["no default at all", { spec: { defaults: "" } }],
    [
      "a default with another reason",
      {
        spec: {
          defaults: GREENFIELD_DEFAULT.replace(
            "greenfield per discovery",
            "the request names no harness",
          ),
        },
      },
    ],
    [
      "the greenfield default with affects_behavior: false",
      {
        spec: {
          defaults: GREENFIELD_DEFAULT.replace(
            "affects_behavior: true",
            "affects_behavior: false",
          ),
        },
      },
    ],
  ])(
    "%s, with the static row still naming DF-1",
    async (_label, o: CarryOptions) => {
      const c = await greenfield(o);
      await expectRefused(c, "carry-not-greenfield");
    },
  );

  it("the greenfield default without a static row covering it", async () => {
    const c = await greenfield({
      files: {
        "testplan.yaml": PLAN.replace("covers: [DF-1]", "covers: [AC-1]"),
      },
    });
    await expectRefused(c, "carry-not-greenfield");
  });

  it("the greenfield default covered only by a row that is not static", async () => {
    const c = await greenfield({
      files: {
        "testplan.yaml": PLAN.replace(
          "covers: [DF-1]",
          "covers: [AC-1]",
        ).replace(
          "covers: [AC-1]\n  kind: red-first",
          "covers: [AC-1, DF-1]\n  kind: red-first",
        ),
      },
    });
    await expectRefused(c, "carry-not-greenfield");
  });

  it("the greenfield default covered by a static row without check_command_ref", async () => {
    // The test-plan parser already requires check_command_ref on a static
    // row, so the old directory is refused before the greenfield check ...
    const c = await greenfield({
      files: {
        "testplan.yaml": PLAN.replace("  check_command_ref: test\n", ""),
      },
    });
    const err = await expectRefused(c, "carry-file-invalid");
    expect(err.message).toContain("testplan.yaml does not parse");
    // ... and the greenfield check does not rely on that on its own.
    const spec = parseSpec(specText(c.oldCommit));
    const plan = parseTestPlan(PLAN);
    if (!spec.ok || !plan.ok) throw new Error("fixture does not parse");
    expect(isGreenfieldSpec(spec.value, plan.value)).toBe(true);
    const withoutRef = plan.value.map((row) => {
      const copy = { ...row };
      delete copy.check_command_ref;
      return copy;
    });
    expect(isGreenfieldSpec(spec.value, withoutRef)).toBe(false);
  });
});

describe("carry-not-draft", () => {
  it("the old spec is proposed", async () => {
    const c = await greenfield({ spec: { status: "proposed" } });
    const err = await expectRefused(c, "carry-not-draft");
    expect(err.message).toContain("status proposed");
  });
});

describe("carry-file-invalid", () => {
  it.each(["spec.md", "testplan.yaml", "bindings.yaml"])(
    "%s is missing",
    async (name) => {
      const c = await greenfield({ files: { [name]: null } });
      const err = await expectRefused(c, "carry-file-invalid");
      expect(err.message).toContain(`${name} does not exist`);
    },
  );

  it.each([
    ["spec.md", "no frontmatter\n"],
    ["testplan.yaml", "- id: TP-1\n  kind: nonsense\n"],
    ["bindings.yaml", "TP-1:\n  status: nonsense\n"],
    ["questions.json", "{ not json"],
    ["triage.json", '{ "single_goal": 1 }\n'],
  ])("%s does not parse", async (name, text) => {
    const c = await greenfield({ files: { [name]: text } });
    const err = await expectRefused(c, "carry-file-invalid");
    expect(err.message).toContain(`${name} does not parse`);
  });

  it("spec.md is not valid UTF-8", async () => {
    const c = await greenfield();
    const file = path.join(c.oldDir, "spec.md");
    const text = fs.readFileSync(file, "utf8");
    const at = text.indexOf("loads faster.");
    fs.writeFileSync(
      file,
      Buffer.concat([
        Buffer.from(text.slice(0, at), "utf8"),
        Buffer.from([0xff]),
        Buffer.from(text.slice(at), "utf8"),
      ]),
    );
    const err = await expectRefused(c, "carry-file-invalid");
    expect(err.message).toContain("spec.md is not valid UTF-8");
  });

  it("a carried file is a directory", async () => {
    const c = await greenfield({ files: { "bindings.yaml": null } });
    fs.mkdirSync(path.join(c.oldDir, "bindings.yaml"));
    const err = await expectRefused(c, "carry-file-invalid");
    expect(err.message).toContain("bindings.yaml is not a regular file");
  });
});

describe("a file of the old spec over the size limit of spec files", () => {
  const LIMIT = 4 * 1024 * 1024;

  it.each([
    ["spec.md", "carry-file-invalid"],
    ["testplan.yaml", "carry-file-invalid"],
    ["questions.json", "carry-file-invalid"],
    ["source/meta.json", "carry-source-differs"],
    ["source/ticket.md", "carry-source-differs"],
  ])(
    "%s is refused before it is loaded, as %s, and nothing is written",
    async (name, code) => {
      const c = await greenfield();
      // A file that is one byte too long, made without writing the bytes: the
      // refusal is made on the size, so none of them is read.
      fs.truncateSync(path.join(c.oldDir, name), LIMIT + 1);
      const err = await expectRefused(c, code);
      expect(err.message).toContain(
        `specs/${OLD}/${name} is ${LIMIT + 1} bytes, the limit is ${LIMIT}`,
      );
      expect(fs.existsSync(c.newDir)).toBe(false);
    },
  );

  it("a file of exactly the limit is read and refused for what it holds", async () => {
    const c = await greenfield();
    fs.truncateSync(path.join(c.oldDir, "questions.json"), LIMIT);
    const err = await expectRefused(c, "carry-file-invalid");
    expect(err.message).toContain("questions.json does not parse");
    expect(err.message).not.toContain("the limit is");
  });
});

describe("carry-source-differs: the old source cannot be compared", () => {
  it("source/ of the old spec is missing", async () => {
    const c = await greenfield();
    fs.rmSync(path.join(c.oldDir, "source"), { recursive: true });
    const err = await expectRefused(c, "carry-source-differs");
    expect(err.message).toContain("source does not exist");
  });

  it("source/meta.json of the old spec is missing", async () => {
    const c = await greenfield();
    fs.rmSync(path.join(c.oldDir, "source", "meta.json"));
    const err = await expectRefused(c, "carry-source-differs");
    expect(err.message).toContain("meta.json does not exist");
  });

  it("source/meta.json of the old spec is not JSON", async () => {
    const c = await greenfield({ files: { "source/meta.json": "{" } });
    const err = await expectRefused(c, "carry-source-differs");
    expect(err.message).toContain("is not strict JSON");
  });

  it("source/meta.json of the old spec is a JSON array", async () => {
    const c = await greenfield({ files: { "source/meta.json": "[]\n" } });
    const err = await expectRefused(c, "carry-source-differs");
    expect(err.message).toContain("is not a JSON object");
  });

  it("source/meta.json of the old spec repeats the sha256 key with the same value", async () => {
    const c = await greenfield();
    const file = path.join(c.oldDir, "source", "meta.json");
    const text = fs.readFileSync(file, "utf8");
    const line = /^ *"sha256": .*,$/m.exec(text)?.[0];
    expect(line).toBeDefined();
    fs.writeFileSync(file, text.replace(line!, `${line!}\n${line!}`));
    const err = await expectRefused(c, "carry-source-differs");
    expect(err.message).toContain("duplicate-key");
  });

  it("source/meta.json of the old spec names another adapter, all else equal", async () => {
    const c = await greenfield();
    const file = path.join(c.oldDir, "source", "meta.json");
    const text = fs.readFileSync(file, "utf8");
    expect(text).toContain('"adapter": "file"');
    fs.writeFileSync(
      file,
      text.replace('"adapter": "file"', '"adapter": "github"'),
    );
    const err = await expectRefused(c, "carry-source-differs");
    expect(err.message).toContain("the adapter differs");
  });

  it.each(["meta.json", "ticket.md"])(
    "source/%s of the old spec is a directory",
    async (name) => {
      const c = await greenfield();
      const file = path.join(c.oldDir, "source", name);
      fs.rmSync(file);
      fs.mkdirSync(file);
      const err = await expectRefused(c, "carry-source-differs");
      expect(err.message).toContain(`${name} is not a regular file`);
    },
  );

  it.runIf(process.getuid?.() !== 0).each(["meta.json", "ticket.md"])(
    "source/%s of the old spec cannot be read",
    async (name) => {
      const c = await greenfield();
      const file = path.join(c.oldDir, "source", name);
      const before = snapshot(c.repo);
      fs.chmodSync(file, 0o000);
      let caught: unknown;
      try {
        await intakeFile(carryOptions(c));
      } catch (err) {
        caught = err;
      } finally {
        fs.chmodSync(file, 0o644);
      }
      expect(caught).toBeInstanceOf(IntakeError);
      expect((caught as IntakeError).code).toBe("carry-source-differs");
      expect((caught as IntakeError).message).toContain("cannot be read");
      expect(snapshot(c.repo)).toEqual(before);
    },
  );
});

describe("carry-source-differs", () => {
  it("the file has other bytes than the old source", async () => {
    const c = await greenfield();
    fs.writeFileSync(c.ticket, `${TICKET}one more line\n`);
    const err = await expectRefused(c, "carry-source-differs");
    expect(err.message).toContain("the hash of the file");
  });

  it("the old ticket.md was edited although meta.json still names the same hash", async () => {
    const c = await greenfield();
    fs.writeFileSync(
      path.join(c.oldDir, "source", "ticket.md"),
      "an edited request\n",
    );
    const err = await expectRefused(c, "carry-source-differs");
    expect(err.message).toContain("the bytes of the file");
  });

  it("another author on the body section", async () => {
    const c = await greenfield({ oldAuthor: "alice" });
    const err = await expectRefused(c, "carry-source-differs", {
      author: "bob",
    });
    expect(err.message).toContain("the sections");
  });

  it("an attachment the old intake did not record", async () => {
    const c = await greenfield();
    const extra = path.join(c.root, "shot.png");
    fs.writeFileSync(extra, "png");
    const err = await expectRefused(c, "carry-source-differs", {
      attach: [extra],
    });
    expect(err.message).toContain("the attachments");
  });

  it("--no-raw against a raw old intake", async () => {
    const c = await greenfield();
    await expectRefused(c, "carry-source-differs", { raw: false });
  });

  it("raw against a --no-raw old intake", async () => {
    const c = await greenfield({ oldRaw: false });
    await expectRefused(c, "carry-source-differs", { raw: true });
  });

  it("--no-raw against an old intake recorded raw: false that holds a ticket.md", async () => {
    const c = await greenfield({ oldRaw: false });
    fs.writeFileSync(path.join(c.oldDir, "source", "ticket.md"), TICKET);
    const err = await expectRefused(c, "carry-source-differs", { raw: false });
    expect(err.message).toContain("raw (--no-raw)");
  });
});

describe("carry-frontmatter-unchangeable", () => {
  it.each([
    [
      "id as a folded block scalar",
      (commit: string) =>
        specText(commit).replace(`id: ${OLD}\n`, `id: >-\n  ${OLD}\n`),
    ],
    [
      "base_commit as a literal block scalar",
      (commit: string) =>
        specText(commit).replace(
          `base_commit: ${commit}\n`,
          `base_commit: |-\n  ${commit}\n`,
        ),
    ],
    [
      "commands_ref with a quoted key",
      (commit: string) =>
        specText(commit).replace(
          `commands_ref: ${commit}\n`,
          `"commands_ref": ${commit}\n`,
        ),
    ],
  ])("%s", async (_label, spec: SpecFor) => {
    const c = await greenfield({ spec });
    await expectRefused(c, "carry-frontmatter-unchangeable");
  });
});

describe("source-exists and carry-same-id", () => {
  it.each([
    "spec.md",
    "testplan.yaml",
    "bindings.yaml",
    "questions.json",
    "triage.json",
  ])("a %s already in specs/<new>/", async (name) => {
    const c = await greenfield();
    fs.mkdirSync(c.newDir, { recursive: true });
    fs.writeFileSync(path.join(c.newDir, name), "already here\n");
    await expectRefused(c, "source-exists");
  });

  it("a dangling symlink at specs/<new>/spec.md", async () => {
    const c = await greenfield();
    fs.mkdirSync(c.newDir, { recursive: true });
    fs.symlinkSync(
      path.join(c.root, "nowhere"),
      path.join(c.newDir, "spec.md"),
    );
    await expectRefused(c, "source-exists");
  });

  it("specs/<new>/source/ already exists", async () => {
    const c = await greenfield();
    fs.mkdirSync(path.join(c.newDir, "source"), { recursive: true });
    await expectRefused(c, "source-exists");
  });

  it("--carry-from names the new spec ID", async () => {
    const c = await greenfield();
    await expectRefused(c, "carry-same-id", { id: OLD });
  });
});

describe("--carry-from with --check", () => {
  it("is a usage error in process", async () => {
    const c = await greenfield();
    await expectRefused(c, "usage", { check: true });
  });

  it("is a usage error of the CLI: exit 2, nothing written", async () => {
    const c = await greenfield();
    const before = snapshot(c.repo);
    const run = await runCli(
      ["intake", "file", c.ticket, "--id", NEW, "--carry-from", OLD, "--check"],
      c.repo,
    );
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("--carry-from");
    expect(snapshot(c.repo)).toEqual(before);
  });

  it("a refusal of the CLI exits 2 with the code on stderr", async () => {
    const c = await greenfield({ spec: { status: "proposed" } });
    const run = await runCli(
      ["intake", "file", c.ticket, "--id", NEW, "--carry-from", OLD],
      c.repo,
    );
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toMatch(/^spec-gate: carry-not-draft: /);
  });
});

describe("a write that fails half way", () => {
  it.each([
    "specs/new-spec/testplan.yaml",
    "specs/new-spec/source/ticket.md",
    "specs/new-spec/source/meta.json",
  ])(
    "removes everything this call created (failure before %s)",
    async (failAt) => {
      const c = await greenfield();
      const err = await expectRefused(c, "write-failed", {
        writeHooks: {
          beforeWrite: (file) => {
            if (file === failAt) throw new Error("injected");
          },
        },
      });
      expect(err.message).toContain("nothing was left behind");
    },
  );

  it("keeps a specs/<new>/ that existed before and removes only what it wrote", async () => {
    const c = await greenfield();
    fs.mkdirSync(c.newDir, { recursive: true });
    fs.writeFileSync(path.join(c.newDir, "notes.txt"), "mine\n");
    await expectRefused(c, "write-failed", {
      writeHooks: {
        beforeWrite: (file) => {
          if (file.endsWith("meta.json")) throw new Error("injected");
        },
      },
    });
  });
});

describe("a carried file is written exclusively", () => {
  it("writes the whole file when the system writes it in small pieces", async () => {
    const c = await greenfield();
    // At most three bytes per call, as a short write may return.
    const real = fs.writeSync.bind(fs);
    let calls = 0;
    const spy = vi.spyOn(fs, "writeSync").mockImplementation(((
      ...args: Parameters<typeof real>
    ) => {
      calls += 1;
      const [fd, data, offset, length] = args as unknown as [
        number,
        Buffer,
        number,
        number,
      ];
      return real(fd, data, offset, Math.min(3, length));
    }) as typeof fs.writeSync);
    try {
      await intakeFile(carryOptions(c));
    } finally {
      spy.mockRestore();
    }
    expect(calls).toBeGreaterThan(10);
    expect(read(path.join(c.newDir, "testplan.yaml"))).toEqual(
      read(path.join(c.oldDir, "testplan.yaml")),
    );
    expect(read(path.join(c.newDir, "spec.md")).length).toBe(
      read(path.join(c.oldDir, "spec.md")).length,
    );
  });

  it("leaves a temporary file it did not create where it is", async () => {
    const c = await greenfield();
    const tmp = path.join(c.newDir, `.testplan.yaml.tmp-${process.pid}`);
    const before = snapshot(c.repo);
    let caught: unknown;
    try {
      await intakeFile(
        carryOptions(c, {
          writeHooks: {
            beforeWrite: (file) => {
              if (file === "specs/new-spec/testplan.yaml") {
                fs.writeFileSync(tmp, "someone else's\n");
              }
            },
          },
        }),
      );
    } catch (err) {
      caught = err;
    }
    expect((caught as IntakeError).code).toBe("write-failed");
    expect((caught as IntakeError).message).toContain("EEXIST");
    expect(snapshot(c.repo)).toEqual({
      ...before,
      "specs/new-spec": "dir",
      [`specs/new-spec/.testplan.yaml.tmp-${process.pid}`]: createHash("sha256")
        .update("someone else's\n")
        .digest("hex"),
    });
  });

  it("removes its temporary file when the write fails after the open", async () => {
    const c = await greenfield();
    let spy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const err = await expectRefused(c, "write-failed", {
        writeHooks: {
          beforeWrite: (file) => {
            if (file !== "specs/new-spec/spec.md") return;
            spy = vi.spyOn(fs, "writeSync").mockImplementationOnce(() => {
              throw Object.assign(new Error("no space left"), {
                code: "ENOSPC",
              });
            });
          },
        },
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(err.message).toContain("ENOSPC");
    } finally {
      spy?.mockRestore();
    }
  });

  it.each([
    ["a regular file", "file"],
    ["a symlink to a file outside the repository", "link"],
    ["a dangling symlink", "dangling"],
  ] as const)(
    "never replaces %s that appears at a carried target, and removes only what it wrote",
    async (_label, kind) => {
      const c = await greenfield();
      const outside = path.join(c.root, "outside");
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, "target.txt"), "outside\n");
      const target = path.join(c.newDir, "testplan.yaml");
      const plant = (): void => {
        if (kind === "file") fs.writeFileSync(target, "planted\n");
        else if (kind === "link") {
          fs.symlinkSync(path.join(outside, "target.txt"), target);
        } else fs.symlinkSync(path.join(c.root, "nowhere"), target);
      };
      const before = snapshot(c.repo);
      const outsideBefore = snapshot(outside);
      const oldBefore = snapshot(c.oldDir);
      let caught: unknown;
      try {
        await intakeFile(
          carryOptions(c, {
            writeHooks: {
              beforeWrite: (file) => {
                if (file === "specs/new-spec/testplan.yaml") plant();
              },
            },
          }),
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(IntakeError);
      expect((caught as IntakeError).code).toBe("write-failed");
      const planted =
        kind === "file"
          ? createHash("sha256").update("planted\n").digest("hex")
          : `link:${
              kind === "link"
                ? path.join(outside, "target.txt")
                : path.join(c.root, "nowhere")
            }`;
      // Only the planted entry (and the directory it keeps alive) is left.
      expect(snapshot(c.repo)).toEqual({
        ...before,
        "specs/new-spec": "dir",
        "specs/new-spec/testplan.yaml": planted,
      });
      expect(snapshot(outside)).toEqual(outsideBefore);
      expect(snapshot(c.oldDir)).toEqual(oldBefore);
    },
  );
});
