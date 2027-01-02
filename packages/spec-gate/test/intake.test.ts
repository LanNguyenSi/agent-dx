import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, expect, it, vi } from "vitest";
import { GATE_VERSION } from "./gate-version.js";
import { splitSourceLines } from "../src/formats/index.js";
import {
  gitEnv,
  IntakeError,
  parseFetchHead,
  ProcessFailure,
  runProcess,
  writeSource,
} from "../src/intake/index.js";
import { intakeFile } from "../src/adapters/file.js";
import type { SourceMeta } from "../src/intake/index.js";

const execFileAsync = promisify(execFile);

/** No helper that runs git or the CLI may hang the suite. */
const HELPER_TIMEOUT_MS = 30_000;

/** The suite waits on git up to HELPER_TIMEOUT_MS per helper call; the 5 s default is below that. */
vi.setConfig({ testTimeout: 60_000 });

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const TICKET =
  "Goal: make the login page faster\n\n" +
  "- run the tests before shipping\n" +
  "```\n" +
  "npm test\n" +
  "```\n";

interface Fixture {
  /** The temporary root; deleted after all tests. */
  root: string;
  /** The target repository (git toplevel). */
  repo: string;
  /** The bare repository used as origin. */
  remote: string;
  /** The head commit of the remote default branch, empty when nothing was pushed. */
  remoteHead: string;
}

const created: string[] = [];

afterAll(() => {
  for (const dir of created.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function git(
  cwd: string,
  ...args: string[]
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("git", args, {
    cwd,
    timeout: HELPER_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
}

/**
 * A temporary repository with a bare origin. `defaultBranch` is the remote's
 * branch name; `push: false` leaves the remote with no commits;
 * `attachRemote: false` leaves the repository without any remote.
 */
async function makeFixture(
  options: {
    defaultBranch?: string;
    attachRemote?: boolean;
    push?: boolean;
  } = {},
): Promise<Fixture> {
  const branch = options.defaultBranch ?? "main";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-intake-"));
  created.push(root);
  const repo = path.join(root, "repo");
  const remote = path.join(root, "remote.git");
  fs.mkdirSync(repo);
  fs.mkdirSync(remote);
  await git(repo, "-c", `init.defaultBranch=${branch}`, "init", "-q");
  await git(repo, "config", "user.email", "t@example.com");
  await git(repo, "config", "user.name", "t");
  fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
  await git(repo, "add", "base.txt");
  await git(repo, "commit", "-qm", "base");
  let remoteHead = "";
  if (options.attachRemote !== false) {
    await git(
      remote,
      "-c",
      `init.defaultBranch=${branch}`,
      "init",
      "-q",
      "--bare",
    );
    await git(repo, "remote", "add", "origin", remote);
    if (options.push !== false) {
      await git(repo, "push", "-q", "origin", `HEAD:${branch}`);
      remoteHead = (await git(repo, "rev-parse", "HEAD")).stdout.trim();
    }
  }
  return { root, repo, remote, remoteHead };
}

function writeTicket(repo: string, text = TICKET): string {
  fs.writeFileSync(path.join(repo, "ticket.txt"), text);
  return "ticket.txt";
}

interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

async function runCli(
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<CliRun> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [cliPath, ...args],
      {
        cwd,
        env: env ?? process.env,
        timeout: HELPER_TIMEOUT_MS,
        killSignal: "SIGKILL",
      },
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

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function readMeta(repo: string, id: string): SourceMeta {
  return JSON.parse(
    fs.readFileSync(
      path.join(repo, "specs", id, "source", "meta.json"),
      "utf8",
    ),
  ) as SourceMeta;
}

function metaExists(repo: string, id: string): boolean {
  return fs.existsSync(path.join(repo, "specs", id, "source", "meta.json"));
}

const META_KEYS = [
  "adapter",
  "origin",
  "fetched_at",
  "sha256",
  "trust",
  "sections",
  "attachments",
  "raw",
  "lines",
  "base_commit",
  "commands_ref",
];

it("intake file writes ticket.md byte for byte and a complete meta.json", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-smoke"],
    fx.repo,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);

  const bytes = fs.readFileSync(path.join(fx.repo, "ticket.txt"));
  expect(
    fs.readFileSync(
      path.join(fx.repo, "specs", "sg-smoke", "source", "ticket.md"),
    ),
  ).toEqual(bytes);

  const metaPath = path.join(
    fx.repo,
    "specs",
    "sg-smoke",
    "source",
    "meta.json",
  );
  const raw = fs.readFileSync(metaPath, "utf8");
  const meta = JSON.parse(raw) as SourceMeta;

  expect(Object.keys(meta)).toEqual(META_KEYS);
  expect(raw).toBe(`${JSON.stringify(meta, null, 2)}\n`);

  expect(meta.adapter).toBe("file");
  expect(meta.trust).toBe("untrusted");
  expect(meta.origin).toBe(ticket);
  expect(meta.fetched_at).toMatch(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
  );
  expect(meta.sha256).toBe(sha256(bytes));
  expect(meta.sections).toEqual([
    { name: "body", author: null, sha256: sha256(bytes) },
  ]);
  expect(meta.attachments).toEqual([]);
  expect(meta.raw).toBe(true);

  const split = splitSourceLines(bytes.toString("utf8"));
  if (!split.ok) throw new Error(split.errors[0]!.message);
  expect(meta.lines).toEqual(
    split.value.map((l) => ({ id: l.id, kind: l.kind })),
  );

  expect(meta.base_commit).toMatch(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
  expect(meta.base_commit).toBe(fx.remoteHead);
  expect(meta.commands_ref).toBe(meta.base_commit);
});

it("--author is recorded as the author of the body section", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-author", "--author", "alice"],
    fx.repo,
  );
  expect(run.code).toBe(0);
  expect(readMeta(fx.repo, "sg-author").sections).toEqual([
    {
      name: "body",
      author: "alice",
      sha256: sha256(fs.readFileSync(path.join(fx.repo, "ticket.txt"))),
    },
  ]);
});

it("--no-raw skips ticket.md but keeps sha256, origin and lines", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-noraw", "--no-raw"],
    fx.repo,
  );
  expect(run.code).toBe(0);
  const sourceDir = path.join(fx.repo, "specs", "sg-noraw", "source");
  expect(fs.readdirSync(sourceDir)).toEqual(["meta.json"]);
  const meta = readMeta(fx.repo, "sg-noraw");
  expect(meta.raw).toBe(false);
  expect(meta.origin).toBe(ticket);
  expect(meta.sha256).toBe(
    sha256(fs.readFileSync(path.join(fx.repo, "ticket.txt"))),
  );
  expect(meta.lines.length).toBeGreaterThan(0);
});

it("an existing specs/<id>/source/ is refused and nothing is overwritten", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  expect(
    (await runCli(["intake", "file", ticket, "--id", "sg-twice"], fx.repo))
      .code,
  ).toBe(0);
  const before = fs.readFileSync(
    path.join(fx.repo, "specs", "sg-twice", "source", "ticket.md"),
  );
  fs.writeFileSync(path.join(fx.repo, "ticket.txt"), "rewritten\n");
  // The refusal comes before any remote access: a broken remote changes nothing.
  fs.rmSync(fx.remote, { recursive: true, force: true });
  const run = await runCli(
    ["intake", "file", "ticket.txt", "--id", "sg-twice"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("source-exists");
  expect(
    fs.readFileSync(
      path.join(fx.repo, "specs", "sg-twice", "source", "ticket.md"),
    ),
  ).toEqual(before);
  expect(readMeta(fx.repo, "sg-twice").sha256).toBe(sha256(TICKET));
});

it("an id that fails isSpecId exits non-zero and writes nothing", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  for (const bad of [
    "Bad-ID",
    "has space",
    "UPPER",
    "trailing-",
    "a".repeat(65),
  ]) {
    const run = await runCli(
      ["intake", "file", ticket, `--id=${bad}`],
      fx.repo,
    );
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("invalid-spec-id");
  }
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

it("--id is required", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const run = await runCli(["intake", "file", ticket], fx.repo);
  expect(run.code).not.toBe(0);
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

it("a usage error of intake file exits 2 with the usage message on stderr", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const cases: [string, string[]][] = [
    ["missing --id", ["intake", "file", ticket, "--check"]],
    [
      "unknown option",
      ["intake", "file", ticket, "--id", "sg-usage", "--nope"],
    ],
    ["missing <path>", ["intake", "file", "--id", "sg-usage"]],
  ];
  for (const [label, args] of cases) {
    const run = await runCli(args, fx.repo);
    expect([label, run.code]).toEqual([label, 2]);
    expect([label, run.stderr]).toEqual([
      label,
      expect.stringContaining("Usage: spec-gate intake file"),
    ]);
  }
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

it("intake file --help exits 0 and names its options", async () => {
  const fx = await makeFixture();
  const run = await runCli(["intake", "file", "--help"], fx.repo);
  expect(run.code).toBe(0);
  expect(run.stdout).toContain("--id <spec-id>");
  expect(run.stderr).toBe("");
});

it("a symlink source is refused", async () => {
  const fx = await makeFixture();
  writeTicket(fx.repo);
  fs.symlinkSync(
    path.join(fx.repo, "ticket.txt"),
    path.join(fx.repo, "link.txt"),
  );
  const run = await runCli(
    ["intake", "file", "link.txt", "--id", "sg-link"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("source-not-a-file");
  expect(run.stderr).toContain("symlink");
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

it("a directory source is refused", async () => {
  const fx = await makeFixture();
  fs.mkdirSync(path.join(fx.repo, "dirsrc"));
  const run = await runCli(
    ["intake", "file", "dirsrc", "--id", "sg-dir"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("source-not-a-file");
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

it("a missing source file is refused", async () => {
  const fx = await makeFixture();
  const run = await runCli(
    ["intake", "file", "nope.txt", "--id", "sg-nope"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("source-missing");
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

it("base_commit and commands_ref are the remote head, not the local HEAD", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  // The local branch moves ahead of the remote and stays checked out.
  fs.writeFileSync(path.join(fx.repo, "later.txt"), "later\n");
  await git(fx.repo, "add", "later.txt");
  await git(fx.repo, "commit", "-qm", "ahead of origin");
  const localHead = (await git(fx.repo, "rev-parse", "HEAD")).stdout.trim();
  expect(localHead).not.toBe(fx.remoteHead);

  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-remote"],
    fx.repo,
  );
  expect(run.code).toBe(0);
  const meta = readMeta(fx.repo, "sg-remote");
  expect(meta.base_commit).toBe(fx.remoteHead);
  expect(meta.commands_ref).toBe(fx.remoteHead);
  expect(meta.base_commit).not.toBe(localHead);
});

it("the remote default branch may be named other than main", async () => {
  const fx = await makeFixture({ defaultBranch: "trunk" });
  const ticket = writeTicket(fx.repo);
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-trunk"],
    fx.repo,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  expect(readMeta(fx.repo, "sg-trunk").base_commit).toBe(fx.remoteHead);
});

it("a repository with no remote fails with a named error and writes nothing", async () => {
  const fx = await makeFixture({ attachRemote: false });
  const ticket = writeTicket(fx.repo);
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-norem"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("no-remote");
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

it("a remote with no commits fails with a named error and writes nothing", async () => {
  const fx = await makeFixture({ push: false });
  const ticket = writeTicket(fx.repo);
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-empty"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("no-default-branch");
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

async function expectSecret(
  content: string,
  pattern: string,
  line: number,
  notPrinted: string,
): Promise<void> {
  const fx = await makeFixture();
  fs.writeFileSync(path.join(fx.repo, "ticket.txt"), content);
  const run = await runCli(
    ["intake", "file", "ticket.txt", "--id", "sg-secret"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain(pattern);
  expect(run.stderr).toContain(`line ${line}`);
  expect(run.stderr).not.toContain(notPrinted);
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
}

it("a private key header is refused", async () => {
  await expectSecret(
    "header\n-----BEGIN OPENSSH PRIVATE KEY-----\nblob\n-----END OPENSSH PRIVATE KEY-----\n",
    "private-key",
    2,
    "-----BEGIN OPENSSH PRIVATE KEY-----",
  );
});

it("an AWS access key id is refused", async () => {
  await expectSecret(
    "the key is AKIAIOSFODNN7EXAMPLE\n",
    "aws-access-key-id",
    1,
    "AKIAIOSFODNN7EXAMPLE",
  );
});

it("a GitHub token is refused", async () => {
  await expectSecret(
    `auth ghp_${"a".repeat(36)}\n`,
    "github-token",
    1,
    `ghp_${"a".repeat(36)}`,
  );
  await expectSecret(
    `auth github_pat_${"b".repeat(40)}\n`,
    "github-token",
    1,
    `github_pat_${"b".repeat(40)}`,
  );
});

it("a Slack token is refused", async () => {
  await expectSecret("one\nxoxb-1234567890\n", "slack-token", 2, "xoxb-");
});

it("a generic secret assignment is refused", async () => {
  await expectSecret(
    'notes\npassword = "supersecretvalue123"\n',
    "secret-assignment",
    2,
    "supersecretvalue123",
  );
});

it("near-miss values that are not secrets are accepted", async () => {
  const fx = await makeFixture();
  fs.writeFileSync(
    path.join(fx.repo, "ticket.txt"),
    [
      `ghp_${"a".repeat(19)}`,
      "AKIAIOSFODNN7EXAMP",
      'token: "short"',
      "xoxq-1234567890",
      "BEGIN PRIVATE KEY here",
      "ghx_" + "a".repeat(40),
      "",
    ].join("\n"),
  );
  const run = await runCli(
    ["intake", "file", "ticket.txt", "--id", "sg-near"],
    fx.repo,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  expect(metaExists(fx.repo, "sg-near")).toBe(true);
});

it("--attach records name, sha256, size and type and copies nothing", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  fs.mkdirSync(path.join(fx.root, "elsewhere"));
  const notes = path.join(fx.root, "elsewhere", "notes.md");
  const diagram = path.join(fx.root, "elsewhere", "sketch.zzz");
  fs.writeFileSync(notes, "# notes\n");
  fs.writeFileSync(diagram, "binary-ish");
  const run = await runCli(
    [
      "intake",
      "file",
      ticket,
      "--id",
      "sg-attach",
      "--attach",
      notes,
      "--attach",
      diagram,
    ],
    fx.repo,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  const meta = readMeta(fx.repo, "sg-attach");
  expect(meta.attachments).toEqual([
    {
      name: "notes.md",
      sha256: sha256("# notes\n"),
      size: "# notes\n".length,
      type: "text/markdown",
    },
    {
      name: "sketch.zzz",
      sha256: sha256("binary-ish"),
      size: 10,
      type: "application/octet-stream",
    },
  ]);
  // Nothing was copied into the spec directory.
  expect(
    fs.readdirSync(path.join(fx.repo, "specs", "sg-attach", "source")),
  ).toEqual(["meta.json", "ticket.md"]);
});

it("a missing attachment is an error and writes nothing", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-attach", "--attach", "nope.png"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("attachment-missing");
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

it("--check on an unchanged file exits 0 with status ok and does not fetch", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  expect(
    (await runCli(["intake", "file", ticket, "--id", "sg-check"], fx.repo))
      .code,
  ).toBe(0);
  // Break the remote: a check must still pass because it never fetches.
  fs.rmSync(fx.remote, { recursive: true, force: true });
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-check", "--check"],
    fx.repo,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  expect(JSON.parse(run.stdout)).toEqual({
    status: "ok",
    gate_version: GATE_VERSION,
  });
});

// The report of the check reaches the writer as serialised text.
it("--check withholds a field of its report that holds the token", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const args = ["intake", "file", ticket, "--id", "sg-held-check"];
  expect((await runCli(args, fx.repo)).code).toBe(0);
  const run = await runCli([...args, "--check"], fx.repo, {
    ...process.env,
    GITHUB_TOKEN: "status",
  });
  expect([run.code, run.stderr]).toEqual([0, ""]);
  expect(JSON.parse(run.stdout)).toEqual({
    "(withheld: it holds GITHUB_TOKEN)": "ok",
    gate_version: GATE_VERSION,
  });
});

it("--check after a changed file exits 1 and names the changed, added and removed line ids", async () => {
  const fx = await makeFixture();
  writeTicket(fx.repo, "alpha\nbravo\n");
  expect(
    (
      await runCli(
        ["intake", "file", "ticket.txt", "--id", "sg-drift"],
        fx.repo,
      )
    ).code,
  ).toBe(0);
  const metaPath = path.join(
    fx.repo,
    "specs",
    "sg-drift",
    "source",
    "meta.json",
  );
  const ticketPath = path.join(fx.repo, "ticket.txt");
  const metaBefore = fs.readFileSync(metaPath);
  const ticketBefore = fs.readFileSync(
    path.join(fx.repo, "specs", "sg-drift", "source", "ticket.md"),
  );

  const oldSplit = splitSourceLines("alpha\nbravo\n");
  if (!oldSplit.ok) throw new Error("fixture must split");

  // One line rewritten and one added at the end.
  fs.writeFileSync(ticketPath, "alpha\nbravo edited\ndelta\n");
  const addedSplit = splitSourceLines("alpha\nbravo edited\ndelta\n");
  if (!addedSplit.ok) throw new Error("fixture must split");
  const addedRun = await runCli(
    ["intake", "file", "ticket.txt", "--id", "sg-drift", "--check"],
    fx.repo,
  );
  expect(addedRun.code).toBe(1);
  const addedDrift = JSON.parse(addedRun.stdout) as {
    status: string;
    gate_version: string;
    changed_lines: { old: string; new: string }[];
    added: string[];
    removed: string[];
  };
  expect(addedDrift.status).toBe("source-drift");
  expect(addedDrift.gate_version).toBe(GATE_VERSION);
  expect(addedDrift.changed_lines).toEqual([
    { old: oldSplit.value[1]!.id, new: addedSplit.value[1]!.id },
  ]);
  expect(addedDrift.added).toEqual([addedSplit.value[2]!.id]);
  expect(addedDrift.removed).toEqual([]);

  // Lines dropped from the end are reported as removed.
  fs.writeFileSync(ticketPath, "alpha\n");
  const removedRun = await runCli(
    ["intake", "file", "ticket.txt", "--id", "sg-drift", "--check"],
    fx.repo,
  );
  expect(removedRun.code).toBe(1);
  const removedDrift = JSON.parse(removedRun.stdout) as {
    status: string;
    changed_lines: unknown[];
    added: string[];
    removed: string[];
  };
  expect(removedDrift.status).toBe("source-drift");
  expect(removedDrift.changed_lines).toEqual([]);
  expect(removedDrift.added).toEqual([]);
  expect(removedDrift.removed).toEqual([oldSplit.value[1]!.id]);

  // The check wrote nothing.
  expect(fs.readFileSync(metaPath)).toEqual(metaBefore);
  expect(
    fs.readFileSync(
      path.join(fx.repo, "specs", "sg-drift", "source", "ticket.md"),
    ),
  ).toEqual(ticketBefore);
});

it("--check with no recorded source fails with a named error", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-never", "--check"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("meta-missing");
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

// One row per way the recorded meta file is not a file the check may read:
// the check refuses it as `meta-unusable` instead of following a link,
// reading a directory, or reading without a size bound.
const metaRefusals: [
  string,
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  (metaPath: string) => void,
  string,
  string?,
][] = [
  [
    "a symlink",
    (metaPath) => {
      fs.renameSync(metaPath, `${metaPath}.real`);
      fs.symlinkSync("meta.json.real", metaPath);
    },
    "must be a regular file, not a link or a directory",
  ],
  [
    "a directory",
    (metaPath) => {
      fs.rmSync(metaPath);
      fs.mkdirSync(metaPath);
    },
    "must be a regular file, not a link or a directory",
  ],
  [
    "over the size limit",
    (metaPath) => {
      fs.writeFileSync(metaPath, "x".repeat(4 * 1024 * 1024 + 1));
    },
    "the limit is 4194304",
  ],
];
for (const [what, make, says, code = "meta-unusable"] of metaRefusals) {
  it(`--check refuses a recorded meta.json that is ${what} as ${code}`, async () => {
    const fx = await makeFixture();
    const ticket = writeTicket(fx.repo);
    expect(
      (await runCli(["intake", "file", ticket, "--id", "sg-meta"], fx.repo))
        .code,
    ).toBe(0);
    const metaPath = path.join(
      fx.repo,
      "specs",
      "sg-meta",
      "source",
      "meta.json",
    );
    make(metaPath);
    const run = await runCli(
      ["intake", "file", ticket, "--id", "sg-meta", "--check"],
      fx.repo,
    );
    expect(run.code).toBe(2);
    expect(run.stderr).toContain(code);
    expect(run.stderr).toContain("specs/sg-meta/source/meta.json");
    expect(run.stderr).toContain(says);
  });
}

// One row per directory level between the repository and the recorded
// meta.json: a link at any of them is refused as `meta-unusable` and named,
// whether it leads to a real directory or loops back to itself, and a level
// that is missing or is a file is still `meta-missing`. `root` is the spec
// root of the working tree; a root of two segments puts the intake below
// `docs/specs` first.
const metaDirectories: [
  string,
  string,
  // eslint-disable-next-line no-unused-vars
  (repo: string) => void,
  string,
  string,
][] = [
  [
    "source/ is a link to a real directory",
    "specs",
    (repo) => {
      const dir = path.join(repo, "specs", "sg-meta");
      fs.renameSync(path.join(dir, "source"), path.join(dir, "elsewhere"));
      fs.symlinkSync("elsewhere", path.join(dir, "source"));
    },
    "meta-unusable",
    "specs/sg-meta/source is a link",
  ],
  [
    "source/ is a link to itself",
    "specs",
    (repo) => {
      const source = path.join(repo, "specs", "sg-meta", "source");
      fs.rmSync(source, { recursive: true });
      fs.symlinkSync("source", source);
    },
    "meta-unusable",
    "specs/sg-meta/source is a link",
  ],
  [
    "the spec directory is a link",
    "specs",
    (repo) => {
      const specs = path.join(repo, "specs");
      fs.renameSync(path.join(specs, "sg-meta"), path.join(specs, "elsewhere"));
      fs.symlinkSync("elsewhere", path.join(specs, "sg-meta"));
    },
    "meta-unusable",
    "specs/sg-meta is a link",
  ],
  [
    "the spec root is a link",
    "specs",
    (repo) => {
      fs.renameSync(path.join(repo, "specs"), path.join(repo, "elsewhere"));
      fs.symlinkSync("elsewhere", path.join(repo, "specs"));
    },
    "meta-unusable",
    "specs is a link",
  ],
  [
    "the first directory of a two-segment spec root is a link",
    "docs/specs",
    (repo) => {
      fs.renameSync(path.join(repo, "docs"), path.join(repo, "elsewhere"));
      fs.symlinkSync("elsewhere", path.join(repo, "docs"));
    },
    "meta-unusable",
    "docs is a link",
  ],
  [
    "the last directory of a two-segment spec root is a link",
    "docs/specs",
    (repo) => {
      const docs = path.join(repo, "docs");
      fs.renameSync(path.join(docs, "specs"), path.join(docs, "elsewhere"));
      fs.symlinkSync("elsewhere", path.join(docs, "specs"));
    },
    "meta-unusable",
    "docs/specs is a link",
  ],
  [
    "source/ is missing",
    "specs",
    (repo) => {
      fs.rmSync(path.join(repo, "specs", "sg-meta", "source"), {
        recursive: true,
      });
    },
    "meta-missing",
    "specs/sg-meta/source/meta.json cannot be read; run intake file first",
  ],
  [
    "source is a file",
    "specs",
    (repo) => {
      const source = path.join(repo, "specs", "sg-meta", "source");
      fs.rmSync(source, { recursive: true });
      fs.writeFileSync(source, "not a directory\n");
    },
    "meta-missing",
    "specs/sg-meta/source/meta.json cannot be read; run intake file first",
  ],
];
for (const [what, root, make, code, says] of metaDirectories) {
  it(`--check with ${what}: ${code}`, async () => {
    const fx = await makeFixture();
    const ticket = writeTicket(fx.repo);
    expect(
      (await runCli(["intake", "file", ticket, "--id", "sg-meta"], fx.repo))
        .code,
    ).toBe(0);
    if (root !== "specs") {
      fs.mkdirSync(path.join(fx.repo, ".spec-gate"));
      fs.writeFileSync(
        path.join(fx.repo, ".spec-gate", "config.yaml"),
        `specs_root: ${root}\n`,
      );
      fs.mkdirSync(path.join(fx.repo, "docs"));
      fs.renameSync(
        path.join(fx.repo, "specs"),
        path.join(fx.repo, ...root.split("/")),
      );
    }
    make(fx.repo);
    const run = await runCli(
      ["intake", "file", ticket, "--id", "sg-meta", "--check"],
      fx.repo,
    );
    expect(run.code).toBe(2);
    expect(run.stderr).toContain(code);
    expect(run.stderr).toContain(says);
  });
}

it("without --repo the git toplevel of the current directory is the target", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  // Run from the repository root so the toplevel is the repository itself.
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-toplevel"],
    fx.repo,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  const nested = path.join(fx.repo, "deep", "nest");
  fs.mkdirSync(nested, { recursive: true });
  const fromNested = await runCli(
    ["intake", "file", "../../ticket.txt", "--id", "sg-toplevel-nested"],
    nested,
  );
  expect([fromNested.code, fromNested.stderr]).toEqual([0, ""]);
  expect(metaExists(fx.repo, "sg-toplevel")).toBe(true);
  expect(metaExists(fx.repo, "sg-toplevel-nested")).toBe(true);
  // The origin is the path relative to the repository, not the path as given.
  expect(readMeta(fx.repo, "sg-toplevel-nested").origin).toBe("ticket.txt");
});

// `origin` publishes no local path outside the repository: it is the file's
// path relative to the target repository, with forward slashes, and its name
// only when the file is outside. Real paths are compared, so a repository
// reached through a linked directory behaves as the real one, and a linked
// directory inside the repository is followed to its real place.
const originCases: {
  what: string;
  id: string;
  origin: string;
  /** Set where the case holds on one platform's file system only. */
  only?: NodeJS.Platform;
  // eslint-disable-next-line no-unused-vars
  run: (fx: Fixture) => Promise<{ args: string[]; cwd: string }>;
}[] = [
  {
    what: "a relative argument from a nested directory, with subdirectories",
    id: "sg-origin-nested",
    origin: "deep/nest/ticket.txt",
    run: async (fx) => {
      const nested = path.join(fx.repo, "deep", "nest");
      fs.mkdirSync(nested, { recursive: true });
      fs.writeFileSync(path.join(nested, "ticket.txt"), TICKET);
      return {
        args: ["deep/nest/ticket.txt", "--id", "sg-origin-nested"],
        cwd: fx.repo,
      };
    },
  },
  {
    what: "a relative argument from a nested directory to a sibling directory",
    id: "sg-origin-sibling",
    origin: "deep/other/ticket.txt",
    run: async (fx) => {
      const nested = path.join(fx.repo, "deep", "nest");
      fs.mkdirSync(nested, { recursive: true });
      fs.mkdirSync(path.join(fx.repo, "deep", "other"));
      fs.writeFileSync(
        path.join(fx.repo, "deep", "other", "ticket.txt"),
        TICKET,
      );
      return {
        args: ["../other/ticket.txt", "--id", "sg-origin-sibling"],
        cwd: nested,
      };
    },
  },
  {
    // At the repository root, so that the first segment starts with two dots
    // and the file name alone would be a different value.
    what: "a directory whose name starts with two dots is no climb out",
    id: "sg-origin-dots",
    origin: "..notes/ticket.txt",
    run: async (fx) => {
      fs.mkdirSync(path.join(fx.repo, "..notes"));
      fs.writeFileSync(path.join(fx.repo, "..notes", "ticket.txt"), TICKET);
      return {
        args: ["..notes/ticket.txt", "--id", "sg-origin-dots"],
        cwd: fx.repo,
      };
    },
  },
  {
    what: "the ticket outside the repository, given absolute",
    id: "sg-origin-out-abs",
    origin: "outside.txt",
    run: async (fx) => {
      const outside = path.join(fx.root, "outside.txt");
      fs.writeFileSync(outside, TICKET);
      return {
        args: [outside, "--id", "sg-origin-out-abs", "--repo", fx.repo],
        cwd: fx.root,
      };
    },
  },
  {
    what: "the ticket outside the repository, given as a relative climb",
    id: "sg-origin-out-rel",
    origin: "outside.txt",
    run: async (fx) => {
      fs.writeFileSync(path.join(fx.root, "outside.txt"), TICKET);
      return {
        args: ["../outside.txt", "--id", "sg-origin-out-rel"],
        cwd: fx.repo,
      };
    },
  },
  {
    what: "a file below a linked directory inside the repository that leaves it",
    id: "sg-origin-link-out",
    origin: "ticket.txt",
    run: async (fx) => {
      const real = path.join(fx.root, "real-outside");
      fs.mkdirSync(real);
      fs.writeFileSync(path.join(real, "ticket.txt"), TICKET);
      fs.symlinkSync(real, path.join(fx.repo, "alias"), "dir");
      return {
        args: ["alias/ticket.txt", "--id", "sg-origin-link-out"],
        cwd: fx.repo,
      };
    },
  },
  {
    what: "a linked directory inside the repository that stays inside",
    id: "sg-origin-link-in",
    origin: "docs/ticket.txt",
    run: async (fx) => {
      fs.mkdirSync(path.join(fx.repo, "docs"));
      fs.writeFileSync(path.join(fx.repo, "docs", "ticket.txt"), TICKET);
      fs.symlinkSync("docs", path.join(fx.repo, "alias"), "dir");
      return {
        args: ["alias/ticket.txt", "--id", "sg-origin-link-in"],
        cwd: fx.repo,
      };
    },
  },
  {
    // The default macOS volume finds a name in any letter case.
    what: "a name typed in another letter case than the file's",
    id: "sg-origin-case",
    origin: "docs/ticket.txt",
    only: "darwin",
    run: async (fx) => {
      fs.mkdirSync(path.join(fx.repo, "docs"));
      fs.writeFileSync(path.join(fx.repo, "docs", "ticket.txt"), TICKET);
      return {
        args: ["DOCS/Ticket.TXT", "--id", "sg-origin-case"],
        cwd: fx.repo,
      };
    },
  },
  {
    // The open follows `lk` and climbs from `inner/deep`.
    what: "a climb after a linked directory, from the place the link leads to",
    id: "sg-origin-link-climb",
    origin: "inner/ticket.txt",
    run: async (fx) => {
      fs.mkdirSync(path.join(fx.repo, "inner", "deep"), { recursive: true });
      fs.mkdirSync(path.join(fx.repo, "docs"));
      fs.writeFileSync(path.join(fx.repo, "inner", "ticket.txt"), TICKET);
      fs.symlinkSync("../inner/deep", path.join(fx.repo, "docs", "lk"), "dir");
      return {
        args: ["docs/lk/../ticket.txt", "--id", "sg-origin-link-climb"],
        cwd: fx.repo,
      };
    },
  },
  {
    what: "the repository itself reached through a linked directory",
    id: "sg-origin-linked-repo",
    origin: "docs/ticket.txt",
    run: async (fx) => {
      fs.mkdirSync(path.join(fx.repo, "docs"));
      fs.writeFileSync(path.join(fx.repo, "docs", "ticket.txt"), TICKET);
      const link = path.join(fx.root, "link-to-repo");
      fs.symlinkSync(fx.repo, link, "dir");
      return {
        args: [
          path.join(fx.repo, "docs", "ticket.txt"),
          "--id",
          "sg-origin-linked-repo",
          "--repo",
          link,
        ],
        cwd: fx.root,
      };
    },
  },
];
for (const c of originCases) {
  const skipped = c.only !== undefined && c.only !== process.platform;
  it.skipIf(skipped)(`origin of intake file: ${c.what}`, async () => {
    const fx = await makeFixture();
    const { args, cwd } = await c.run(fx);
    const run = await runCli(["intake", "file", ...args], cwd);
    expect([run.code, run.stderr]).toEqual([0, ""]);
    expect(readMeta(fx.repo, c.id).origin).toBe(c.origin);
  });
}

it("--repo selects the target repository", async () => {
  const fx = await makeFixture();
  writeTicket(fx.repo);
  // The working directory (the temporary root) is not inside a git repository.
  const run = await runCli(
    [
      "intake",
      "file",
      path.join(fx.repo, "ticket.txt"),
      "--id",
      "sg-repo",
      "--repo",
      fx.repo,
    ],
    fx.root,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  expect(metaExists(fx.repo, "sg-repo")).toBe(true);
  expect(fs.existsSync(path.join(fx.root, "specs"))).toBe(false);
  // The absolute argument is recorded as the repository-relative path.
  expect(readMeta(fx.repo, "sg-repo").origin).toBe("ticket.txt");
});

it("--remote selects which remote sets base_commit and commands_ref", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  // A second remote whose default-branch head is a different commit.
  const other = path.join(fx.root, "other.git");
  const seed = path.join(fx.root, "seed");
  fs.mkdirSync(other);
  fs.mkdirSync(seed);
  await git(other, "-c", "init.defaultBranch=main", "init", "-q", "--bare");
  await git(seed, "-c", "init.defaultBranch=main", "init", "-q");
  await git(seed, "config", "user.email", "t@example.com");
  await git(seed, "config", "user.name", "t");
  fs.writeFileSync(path.join(seed, "s.txt"), "seed\n");
  await git(seed, "add", "s.txt");
  await git(seed, "commit", "-qm", "seed");
  await git(seed, "push", "-q", other, "main");
  const otherHead = (await git(seed, "rev-parse", "HEAD")).stdout.trim();
  await git(fx.repo, "remote", "add", "second", other);

  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-remote-opt", "--remote", "second"],
    fx.repo,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  const meta = readMeta(fx.repo, "sg-remote-opt");
  expect(meta.base_commit).toBe(otherHead);
  expect(meta.commands_ref).toBe(otherHead);
  expect(meta.base_commit).not.toBe(fx.remoteHead);
});

// ---------------------------------------------------------------------------
// The integration branch: --branch
// ---------------------------------------------------------------------------

/**
 * Pushes a `develop` branch to the remote, one commit past the default
 * branch, and returns its head. The remote's own HEAD keeps naming the
 * default branch, as in a repository that integrates on `develop` while its
 * host default is `main`.
 */
async function pushDevelop(fx: Fixture, branch = "develop"): Promise<string> {
  const base = (await git(fx.repo, "rev-parse", "HEAD")).stdout.trim();
  fs.writeFileSync(path.join(fx.repo, "on-develop.txt"), "on develop\n");
  await git(fx.repo, "add", "on-develop.txt");
  await git(fx.repo, "commit", "-qm", "on develop");
  const head = (await git(fx.repo, "rev-parse", "HEAD")).stdout.trim();
  await git(fx.repo, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  await git(fx.repo, "reset", "-q", "--hard", base);
  return head;
}

it("--branch sets base_commit and commands_ref to the head of that branch", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const develop = await pushDevelop(fx);
  expect(develop).not.toBe(fx.remoteHead);

  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-branch", "--branch", "develop"],
    fx.repo,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  const meta = readMeta(fx.repo, "sg-branch");
  expect(meta.base_commit).toBe(develop);
  expect(meta.commands_ref).toBe(develop);
  expect(meta.base_commit).not.toBe(fx.remoteHead);
});

it("without --branch the remote default branch still sets the refs", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const develop = await pushDevelop(fx);

  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-nobranch"],
    fx.repo,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  const meta = readMeta(fx.repo, "sg-nobranch");
  expect(meta.base_commit).toBe(fx.remoteHead);
  expect(meta.commands_ref).toBe(fx.remoteHead);
  expect(meta.base_commit).not.toBe(develop);
});

it("--branch names the branch even when the remote HEAD names no branch", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const develop = await pushDevelop(fx);
  // The host default is unusable: intake must not read it at all here.
  await git(fx.remote, "update-ref", "refs/tags/trunk", fx.remoteHead);
  fs.writeFileSync(path.join(fx.remote, "HEAD"), "ref: refs/tags/trunk\n");

  const run = await runCli(
    [
      "intake",
      "file",
      ticket,
      "--id",
      "sg-branch-nohead",
      "--branch",
      "develop",
    ],
    fx.repo,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  expect(readMeta(fx.repo, "sg-branch-nohead").base_commit).toBe(develop);
});

it("--branch and --remote combine: the branch of the named remote is fetched", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const other = path.join(fx.root, "second.git");
  fs.mkdirSync(other);
  await git(other, "-c", "init.defaultBranch=main", "init", "-q", "--bare");
  await git(fx.repo, "push", "-q", other, "HEAD:refs/heads/main");
  fs.writeFileSync(path.join(fx.repo, "on-side.txt"), "on side\n");
  await git(fx.repo, "add", "on-side.txt");
  await git(fx.repo, "commit", "-qm", "on side");
  const side = (await git(fx.repo, "rev-parse", "HEAD")).stdout.trim();
  await git(fx.repo, "push", "-q", other, "HEAD:refs/heads/side");
  await git(fx.repo, "remote", "add", "second", other);

  const run = await runCli(
    [
      "intake",
      "file",
      ticket,
      "--id",
      "sg-branch-remote",
      "--remote",
      "second",
      "--branch",
      "side",
    ],
    fx.repo,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  const meta = readMeta(fx.repo, "sg-branch-remote");
  expect(meta.base_commit).toBe(side);
  expect(meta.commands_ref).toBe(side);
});

it("a branch the remote does not have is refused and writes nothing", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-nosuch", "--branch", "nosuch"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("fetch-failed");
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

for (const hostile of ["-x", "-", "", "a b", "a/../b", "a//b", "a.lock"]) {
  it(`--branch ${JSON.stringify(hostile)} is refused before any fetch`, async () => {
    const fx = await makeFixture();
    const ticket = writeTicket(fx.repo);
    // The remote is gone: only a refusal that needs no fetch stays named by
    // the branch, and no ls-remote and no fetch may run.
    fs.rmSync(fx.remote, { recursive: true, force: true });
    const before = await refSnapshot(fx.repo);

    const run = await runCli(
      ["intake", "file", ticket, "--id", "sg-badbranch", `--branch=${hostile}`],
      fx.repo,
    );
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("bad-branch");
    expect(run.stderr).not.toContain("no-remote");
    expect(await refSnapshot(fx.repo)).toBe(before);
    expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
  });
}

// ---------------------------------------------------------------------------
// The configured remote is trusted as configured
// ---------------------------------------------------------------------------

/** A non-bare repository on a local path, with one commit on main. */
async function makeLocalRepo(fx: Fixture, name: string): Promise<string> {
  const dir = path.join(fx.root, name);
  fs.mkdirSync(dir);
  await git(dir, "-c", "init.defaultBranch=main", "init", "-q");
  await git(dir, "config", "user.email", "t@example.com");
  await git(dir, "config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "l.txt"), `${name}\n`);
  await git(dir, "add", "l.txt");
  await git(dir, "commit", "-qm", name);
  return (await git(dir, "rev-parse", "HEAD")).stdout.trim();
}

it("a configured remote whose URL is a local path gives that repository's default-branch head", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const localHead = await makeLocalRepo(fx, "local-upstream");
  expect(localHead).not.toBe(fx.remoteHead);
  await git(
    fx.repo,
    "remote",
    "add",
    "localpath",
    path.join(fx.root, "local-upstream"),
  );
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-localurl", "--remote", "localpath"],
    fx.repo,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  const meta = readMeta(fx.repo, "sg-localurl");
  expect(meta.base_commit).toBe(localHead);
  expect(meta.commands_ref).toBe(localHead);
});

it("a url.<base>.insteadOf rewrite to a local path is honoured as configured", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const localHead = await makeLocalRepo(fx, "insteadof-upstream");
  expect(localHead).not.toBe(fx.remoteHead);
  const bogus = "https://upstream.invalid/rewritten.git";
  await git(fx.repo, "remote", "add", "rewritten", bogus);
  await git(
    fx.repo,
    "config",
    `url.${path.join(fx.root, "insteadof-upstream")}.insteadOf`,
    bogus,
  );
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-insteadof", "--remote", "rewritten"],
    fx.repo,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  expect(readMeta(fx.repo, "sg-insteadof").base_commit).toBe(localHead);
});

// ---------------------------------------------------------------------------
// The remote head: ref names, tags, local state
// ---------------------------------------------------------------------------

async function refSnapshot(repo: string): Promise<string> {
  return (await git(repo, "for-each-ref", "--format=%(refname) %(objectname)"))
    .stdout;
}

async function isShallow(repo: string): Promise<boolean> {
  return (
    (await git(repo, "rev-parse", "--is-shallow-repository")).stdout.trim() ===
    "true"
  );
}

/** Pushes a new commit to the remote default branch and returns its id. */
async function pushNewCommit(fx: Fixture, name: string): Promise<string> {
  fs.writeFileSync(path.join(fx.repo, name), `${name}\n`);
  await git(fx.repo, "add", name);
  await git(fx.repo, "commit", "-qm", name);
  await git(fx.repo, "push", "-q", "origin", "HEAD:refs/heads/main");
  return (await git(fx.repo, "rev-parse", "HEAD")).stdout.trim();
}

for (const kind of ["annotated", "lightweight"] as const) {
  it(`${kind === "annotated" ? "an" : "a"} ${kind} tag named like the default branch does not change base_commit`, async () => {
    const fx = await makeFixture();
    const ticket = writeTicket(fx.repo);
    const tagged = fx.remoteHead;
    if (kind === "annotated") {
      await git(fx.repo, "tag", "-a", "main", "-m", "tag", tagged);
    } else {
      await git(fx.repo, "tag", "main", tagged);
    }
    await git(fx.repo, "push", "-q", "origin", "refs/tags/main:refs/tags/main");
    const head = await pushNewCommit(fx, "after-tag.txt");
    expect(head).not.toBe(tagged);

    const run = await runCli(
      ["intake", "file", ticket, "--id", "sg-tag"],
      fx.repo,
    );
    expect([run.code, run.stderr]).toEqual([0, ""]);
    const meta = readMeta(fx.repo, "sg-tag");
    expect(meta.base_commit).toBe(head);
    expect(meta.commands_ref).toBe(head);
    expect(
      (await git(fx.repo, "cat-file", "-t", meta.base_commit)).stdout.trim(),
    ).toBe("commit");
  });
}

it("the fetch writes no local ref, fetches no tag and prunes nothing", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  await git(fx.repo, "tag", "-a", "remote-only", "-m", "t", fx.remoteHead);
  await git(
    fx.repo,
    "push",
    "-q",
    "origin",
    "refs/tags/remote-only:refs/tags/remote-only",
  );
  await git(fx.repo, "tag", "-d", "remote-only");
  // A remote-tracking ref whose branch the remote does not have: a prune
  // would delete it, and a missing tracking ref would be created by a fetch.
  await git(fx.repo, "update-ref", "refs/remotes/origin/gone", fx.remoteHead);
  await git(fx.repo, "update-ref", "-d", "refs/remotes/origin/main");
  const head = await pushNewCommit(fx, "ahead.txt");
  await git(fx.repo, "update-ref", "-d", "refs/remotes/origin/main");
  const before = await refSnapshot(fx.repo);

  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-norefs"],
    fx.repo,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  expect(readMeta(fx.repo, "sg-norefs").base_commit).toBe(head);
  expect(await refSnapshot(fx.repo)).toBe(before);
  expect(before).toContain("refs/remotes/origin/gone");
  expect(before).not.toContain("refs/remotes/origin/main");
  expect((await git(fx.repo, "tag", "-l")).stdout).toBe("");
});

for (const hostile of ["--depth=1", "--prune", "-x"]) {
  it(`a remote HEAD naming the branch ${hostile} is refused and changes nothing`, async () => {
    const fx = await makeFixture();
    const ticket = writeTicket(fx.repo);
    await git(fx.remote, "update-ref", `refs/heads/${hostile}`, fx.remoteHead);
    fs.writeFileSync(
      path.join(fx.remote, "HEAD"),
      `ref: refs/heads/${hostile}\n`,
    );
    const before = await refSnapshot(fx.repo);

    const run = await runCli(
      ["intake", "file", ticket, "--id", "sg-hostile"],
      fx.repo,
    );
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("bad-default-branch");
    expect(await isShallow(fx.repo)).toBe(false);
    expect(await refSnapshot(fx.repo)).toBe(before);
    expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
  });
}

it("a remote HEAD outside refs/heads/ is refused", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  await git(fx.remote, "update-ref", "refs/tags/trunk", fx.remoteHead);
  fs.writeFileSync(path.join(fx.remote, "HEAD"), "ref: refs/tags/trunk\n");
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-outside"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("bad-default-branch");
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

it("a branch that cannot be fetched is a fetch-failed error and writes nothing", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  // The remote advertises HEAD but hides the branch from a fetch.
  await git(fx.remote, "config", "uploadpack.hideRefs", "refs/heads/main");
  const before = await refSnapshot(fx.repo);
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-nofetch"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("fetch-failed");
  expect(await refSnapshot(fx.repo)).toBe(before);
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

/** What a case does to the fixture; the arguments after the ticket and the id. */
// The base no-unused-vars rule reads the names in a signature as variables.
// eslint-disable-next-line no-unused-vars
type Withheld = (fx: Fixture) => Promise<string[]>;

const TOKEN = "madeUpToken0123";
const HELD = "(withheld: it holds GITHUB_TOKEN)";

const renamedRemote = async (fx: Fixture): Promise<string[]> => {
  await git(fx.repo, "remote", "rename", "origin", TOKEN);
  return ["--remote", TOKEN];
};

// A message of this verb that holds the token keeps its code and gives way
// after it: a name of a remote, a branch or a directory, and a path.
it.each<[string, Withheld, string]>([
  [
    "a remote that is not configured",
    async () => ["--remote", TOKEN],
    "no-remote",
  ],
  [
    "a remote that cannot be read",
    async (fx) => {
      await git(fx.repo, "remote", "add", TOKEN, path.join(fx.root, "gone"));
      return ["--remote", TOKEN];
    },
    "no-remote",
  ],
  [
    "a remote that names no default branch",
    async (fx) => {
      fs.writeFileSync(
        path.join(fx.remote, "HEAD"),
        "ref: refs/heads/nothing\n",
      );
      return renamedRemote(fx);
    },
    "no-default-branch",
  ],
  [
    "a remote whose HEAD names no branch",
    async (fx) => {
      await git(fx.remote, "update-ref", "refs/tags/trunk", fx.remoteHead);
      fs.writeFileSync(path.join(fx.remote, "HEAD"), "ref: refs/tags/trunk\n");
      return renamedRemote(fx);
    },
    "bad-default-branch",
  ],
  [
    "a branch and a remote of a failed fetch",
    async (fx) => [...(await renamedRemote(fx)), "--branch", TOKEN],
    "fetch-failed",
  ],
  [
    "a --repo directory that is no work tree",
    async (fx) => {
      const dir = path.join(fx.root, TOKEN);
      fs.mkdirSync(dir);
      return ["--repo", dir];
    },
    "repo-invalid",
  ],
  [
    "an attachment path",
    async () => ["--attach", `${TOKEN}.png`],
    "attachment-missing",
  ],
])("intake file withholds the token in %s", async (_name, prepare, code) => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const args = await prepare(fx);
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-held", ...args],
    fx.repo,
    { ...process.env, GITHUB_TOKEN: TOKEN },
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toBe(`spec-gate: ${code}: ${HELD}\n`);
  expect(run.stderr + run.stdout).not.toContain(TOKEN);
});

it("a GIT_DIR of the caller does not redirect base_commit", async () => {
  const fx = await makeFixture();
  const decoy = await makeFixture();
  const ticket = writeTicket(fx.repo);
  await pushNewCommit(decoy, "decoy.txt");
  const decoyHead = (await git(decoy.repo, "rev-parse", "HEAD")).stdout.trim();
  expect(decoyHead).not.toBe(fx.remoteHead);

  const run = await runCli(
    [
      "intake",
      "file",
      path.join(fx.repo, ticket),
      "--id",
      "sg-env",
      "--repo",
      fx.repo,
    ],
    fx.root,
    {
      ...process.env,
      GIT_DIR: path.join(decoy.repo, ".git"),
      GIT_WORK_TREE: decoy.repo,
    },
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  expect(readMeta(fx.repo, "sg-env").base_commit).toBe(fx.remoteHead);
});

it("gitEnv drops every GIT_ variable and sets the switches", () => {
  const env = gitEnv({
    PATH: "/bin",
    GIT_DIR: "/decoy",
    GIT_CONFIG_PARAMETERS: "'remote.origin.url'='/decoy'",
    GIT_TERMINAL_PROMPT: "1",
  });
  expect(env["PATH"]).toBe("/bin");
  expect(env["GIT_DIR"]).toBeUndefined();
  expect(env["GIT_CONFIG_PARAMETERS"]).toBeUndefined();
  expect(env["GIT_TERMINAL_PROMPT"]).toBe("0");
  expect(env["GIT_NO_REPLACE_OBJECTS"]).toBe("1");
  expect(env["GIT_NO_LAZY_FETCH"]).toBe("1");
  expect(env["GIT_OPTIONAL_LOCKS"]).toBe("0");
});

it("a timeout kills the whole process group of a git call", async () => {
  const fx = await makeFixture();
  const pidFile = path.join(fx.root, "grandchild.pid");
  const script =
    "const {spawn}=require('node:child_process');" +
    "const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});" +
    "require('node:fs').writeFileSync(process.argv[1],String(c.pid));" +
    "setInterval(()=>{},1000);";
  let failure: unknown;
  try {
    await runProcess(process.execPath, ["-e", script, pidFile], {
      env: process.env,
      timeoutMs: 2000,
    });
  } catch (err) {
    failure = err;
  }
  expect(failure).toBeInstanceOf(ProcessFailure);
  expect((failure as ProcessFailure).kind).toBe("timeout");
  const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
  const alive = (): boolean => {
    try {
      process.kill(grandchild, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 50 && alive(); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const stillAlive = alive();
  if (stillAlive) process.kill(grandchild, "SIGKILL");
  expect(stillAlive).toBe(false);
}, 20_000);

// ---------------------------------------------------------------------------
// --git-timeout and SPEC_GATE_GIT_TIMEOUT
// ---------------------------------------------------------------------------

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A remote whose upload-pack answers its first `answered` calls through the
 * real git and then never answers; the pid of the sleeping child is written
 * to a file. `answered: 0` hangs `ls-remote`, `answered: 1` lets `ls-remote`
 * through and hangs the fetch. With `say`, the hanging call first writes that
 * line to stderr, as a remote that complains before it stops answering does.
 */
async function makeHangingRemote(
  answered = 0,
  say?: string,
): Promise<{ fx: Fixture; pidFile: string }> {
  const fx = await makeFixture();
  const pidFile = path.join(fx.root, "hang.pid");
  const counter = path.join(fx.root, "calls.count");
  const script = path.join(fx.root, "hang.sh");
  fs.writeFileSync(
    script,
    `#!/bin/sh\nn=$(cat "${counter}" 2>/dev/null || echo 0)\nn=$((n + 1))\necho $n > "${counter}"\n` +
      `if [ $n -le ${answered} ]; then exec git upload-pack "$@"; fi\n` +
      (say === undefined ? "" : `echo '${say}' >&2\n`) +
      `sleep 20 &\necho $! > "${pidFile}"\nwait\n`,
    { mode: 0o755 },
  );
  await git(fx.repo, "config", "remote.origin.uploadpack", script);
  return { fx, pidFile };
}

async function expectHangTimedOut(
  run: CliRun,
  pidFile: string,
  started: number,
  code: "no-remote" | "fetch-failed" = "no-remote",
): Promise<void> {
  expect(run.code).toBe(2);
  expect(run.stdout).toBe("");
  expect(run.stderr).toContain(`spec-gate: ${code}:`);
  expect(run.stderr).toContain("within 1 seconds");
  expect(Date.now() - started).toBeLessThan(10_000);
  const hung = Number(fs.readFileSync(pidFile, "utf8"));
  for (let i = 0; i < 50 && pidAlive(hung); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const stillAlive = pidAlive(hung);
  if (stillAlive) process.kill(hung, "SIGKILL");
  expect(stillAlive).toBe(false);
}

it("--git-timeout 1 stops a hanging remote after one second and kills its process group", async () => {
  const { fx, pidFile } = await makeHangingRemote();
  const ticket = writeTicket(fx.repo);
  const started = Date.now();
  const run = await runCli(
    [
      "intake",
      "file",
      ticket,
      "--id",
      "sg-hang",
      "--repo",
      fx.repo,
      "--git-timeout",
      "1",
    ],
    fx.repo,
  );
  await expectHangTimedOut(run, pidFile, started);
  // The remote hung in silence, so the message has nothing to add.
  expect(run.stderr).toBe(
    `spec-gate: no-remote: remote "origin" cannot be read: git${TIMED_OUT}\n`,
  );
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
}, 60_000);

/**
 * The fixed words a failed call to a remote may end its message with. They
 * are written out here, not read from the source: these are the only texts a
 * message about a remote may hold behind its own lead, so a row that compares
 * a whole line with them also proves that nothing git wrote is in it.
 */
const HINT =
  "; git's own text is not shown because it can hold credentials: run the same git ls-remote or git fetch by hand to read it";
const REASON = {
  timedOut: "; reason: the connection to the remote timed out",
  host: "; reason: the host name of the remote could not be resolved",
  hostKey: "; reason: ssh did not accept the host key of the remote",
  certificate: "; reason: the certificate of the remote was not accepted",
  access:
    "; reason: the remote asked for credentials or refused the ones it was given",
  repository: "; reason: the repository was not found at the remote",
  branch: "; reason: the branch was not found at the remote",
  url: "; reason: the URL of the remote or of its proxy is malformed, or its protocol is not supported",
  connection: "; reason: no connection to the remote could be made",
} as const;

const TIMED_OUT =
  " did not finish within 1 seconds; the limit is set with --git-timeout or SPEC_GATE_GIT_TIMEOUT";

function literal(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The one stderr line of a failed read of `remote`, as a pattern: the lead of
 * the verb, how the call ended, and `ending`. With `branch` the call is the
 * fetch of that branch, without it the HEAD read. Without `ending` any of the
 * fixed endings is accepted, and nothing else.
 */
function remoteFailureLine(
  remote: string,
  branch?: string,
  ending?: string,
): RegExp {
  const lead =
    branch === undefined
      ? `spec-gate: no-remote: remote "${remote}" cannot be read: git`
      : `spec-gate: fetch-failed: cannot fetch "${branch}" from "${remote}": git`;
  const call = branch === undefined ? "ls-remote" : "fetch";
  const endings =
    ending === undefined ? ["", HINT, ...Object.values(REASON)] : [ending];
  return new RegExp(
    `^${literal(lead)}(?: ${call} exited with status \\d+|${literal(TIMED_OUT)})` +
      `(?:${endings.map(literal).join("|")})\n$`,
  );
}

// A remote that writes a line and then never answers: the timeout message ends
// with fixed words, the reason when the line names one and the hint when it
// does not, and with nothing when the remote hung in silence (the row above).
for (const [name, say, ending] of [
  ["a line that names no known reason", "fatal: waiting for QXZVKMWP", HINT],
  [
    "a line that names a known reason",
    "fatal: unable to access it: Could not resolve host: QXZVKMWP.invalid",
    REASON.host,
  ],
] as const) {
  it(`--git-timeout 1 on a remote that writes ${name} before it hangs: the message ends with fixed words`, async () => {
    const { fx, pidFile } = await makeHangingRemote(0, say);
    const ticket = writeTicket(fx.repo);
    const started = Date.now();
    const run = await runCli(
      [
        "intake",
        "file",
        ticket,
        "--id",
        "sg-hang-line",
        "--repo",
        fx.repo,
        "--git-timeout",
        "1",
      ],
      fx.repo,
    );
    await expectHangTimedOut(run, pidFile, started);
    expect(run.stderr).toBe(
      `spec-gate: no-remote: remote "origin" cannot be read: git${TIMED_OUT}${ending}\n`,
    );
  }, 60_000);
}

it("--git-timeout 1 stops a fetch that hangs after ls-remote answered", async () => {
  const { fx, pidFile } = await makeHangingRemote(1);
  const ticket = writeTicket(fx.repo);
  const started = Date.now();
  const run = await runCli(
    [
      "intake",
      "file",
      ticket,
      "--id",
      "sg-hang-fetch",
      "--repo",
      fx.repo,
      "--git-timeout",
      "1",
    ],
    fx.repo,
  );
  await expectHangTimedOut(run, pidFile, started, "fetch-failed");
  expect(
    fs.readFileSync(path.join(fx.root, "calls.count"), "utf8").trim(),
  ).toBe("2");
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
}, 60_000);

it("--git-timeout 1 stops the fetch of the branch --branch names, which is the only remote call", async () => {
  const { fx, pidFile } = await makeHangingRemote(0);
  const ticket = writeTicket(fx.repo);
  const started = Date.now();
  const run = await runCli(
    [
      "intake",
      "file",
      ticket,
      "--id",
      "sg-hang-branch",
      "--repo",
      fx.repo,
      "--branch",
      "develop",
      "--git-timeout",
      "1",
    ],
    fx.repo,
  );
  await expectHangTimedOut(run, pidFile, started, "fetch-failed");
  // Without a named branch the first remote call is the HEAD read of
  // `ls-remote`; with one it is the fetch of the named branch, alone.
  expect(
    fs.readFileSync(path.join(fx.root, "calls.count"), "utf8").trim(),
  ).toBe("1");
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
}, 60_000);

it("SPEC_GATE_GIT_TIMEOUT=1 stops a hanging remote after one second and kills its process group", async () => {
  const { fx, pidFile } = await makeHangingRemote();
  const ticket = writeTicket(fx.repo);
  const started = Date.now();
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-hang", "--repo", fx.repo],
    fx.repo,
    { ...process.env, SPEC_GATE_GIT_TIMEOUT: "1" },
  );
  await expectHangTimedOut(run, pidFile, started);
}, 60_000);

it("a refused git timeout exits 2 before any git call, with the value not echoed, for the flag and the env", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-intake-"));
  created.push(root);
  const notARepo = path.join(root, "plain");
  fs.mkdirSync(notARepo);
  const ticket = path.join(root, "ticket.txt");
  fs.writeFileSync(ticket, TICKET);
  for (const extra of [[], ["--check"]]) {
    const byFlag = await runCli(
      [
        "intake",
        "file",
        ticket,
        "--id",
        "sg-bad",
        "--repo",
        notARepo,
        "--git-timeout",
        "9999",
        ...extra,
      ],
      root,
    );
    expect([byFlag.code, byFlag.stdout]).toEqual([2, ""]);
    expect(byFlag.stderr).toContain("bad-git-timeout");
    expect(byFlag.stderr).not.toContain("9999");
    const byEnv = await runCli(
      [
        "intake",
        "file",
        ticket,
        "--id",
        "sg-bad",
        "--repo",
        notARepo,
        ...extra,
      ],
      root,
      { ...process.env, SPEC_GATE_GIT_TIMEOUT: "" },
    );
    expect([byEnv.code, byEnv.stdout]).toEqual([2, ""]);
    expect(byEnv.stderr).toContain("bad-git-timeout");
  }
  expect(fs.existsSync(path.join(notARepo, "specs"))).toBe(false);
  // Without --repo the repository would be found with git; the refusal still
  // comes first, so the error is the timeout and not a missing repository.
  const noRepo = await runCli(
    ["intake", "file", ticket, "--id", "sg-bad", "--git-timeout", "0x10"],
    notARepo,
  );
  expect([noRepo.code, noRepo.stdout]).toEqual([2, ""]);
  expect(noRepo.stderr).toContain("bad-git-timeout");
  expect(noRepo.stderr).not.toContain("no-git-toplevel");
}, 60_000);

it("a valid --git-timeout leaves a normal run unchanged, and the flag wins over a bad env", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const run = await runCli(
    [
      "intake",
      "file",
      ticket,
      "--id",
      "sg-ok",
      "--repo",
      fx.repo,
      "--git-timeout",
      "30",
    ],
    fx.repo,
    { ...process.env, SPEC_GATE_GIT_TIMEOUT: "abc" },
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  expect(readMeta(fx.repo, "sg-ok").base_commit).toBe(fx.remoteHead);
}, 60_000);

// ---------------------------------------------------------------------------
// --remote
// ---------------------------------------------------------------------------

it("--remote naming a path or a URL is refused and the value is not echoed", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  for (const [value, secret] of [
    [".", null],
    ["..", null],
    ["-x", null],
    [fx.remote, fx.remote],
    ["https://user:pa55w0rdvalue@example.invalid/r.git", "pa55w0rdvalue"],
    ["host:path", "host:path"],
    ["/abs/path", "/abs/path"],
  ] as const) {
    const run = await runCli(
      ["intake", "file", ticket, "--id", "sg-remote-bad", `--remote=${value}`],
      fx.repo,
    );
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("bad-remote");
    if (secret !== null) expect(run.stderr).not.toContain(secret);
    expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
  }
});

it("--remote naming a remote that is not configured is refused", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-remote-none", "--remote", "nope"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("no-remote");
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

/** Whether any three characters in a row of `secret` stand in `text`. */
function showsPartOf(text: string, secret: string): boolean {
  for (let i = 0; i + 3 <= secret.length; i++) {
    if (text.includes(secret.slice(i, i + 3))) return true;
  }
  return false;
}

/**
 * A remote `unreadable` that cannot be read, and how it is made to fail. The
 * call that fails is the HEAD read (`ls-remote`) unless the row names a
 * branch.
 */
interface Unreadable {
  /** The row rests on a file mode that root ignores. */
  needsNoRoot?: boolean;
  name: string;
  /** The URL of the remote; `port` is the one of the `http` server, if any. */
  // eslint-disable-next-line no-unused-vars
  url: (fx: Fixture, port: number) => string;
  /** More git configuration, added as `key value` pairs before the run. */
  config?: [string, string][];
  /** `--branch <name>`: the call that fails is then the fetch of it. */
  branch?: string;
  /** A fake `ssh` first on PATH that writes this line and fails at once. */
  ssh?: string;
  /**
   * A fake `git` first on PATH whose `ls-remote` writes this to stderr and
   * exits with 128; every other call goes to the real git.
   */
  git?: string;
  /**
   * A server on loopback that answers every request with this status (a 401
   * asks for Basic credentials). `"hang"` answers 401 until a request brings
   * credentials and then never answers.
   */
  http?: number | "hang";
}

/**
 * Runs `use` with the port of a loopback HTTP server that behaves as
 * `mode` says (see {@link Unreadable.http}), and closes the server after it.
 */
async function withServer<T>(
  mode: number | "hang",
  // eslint-disable-next-line no-unused-vars
  use: (port: number) => Promise<T>,
): Promise<T> {
  const server = http.createServer((req, res) => {
    if (mode === "hang" && req.headers.authorization !== undefined) return;
    const status = mode === "hang" ? 401 : mode;
    if (status === 401) {
      res.setHeader("WWW-Authenticate", 'Basic realm="spec-gate test"');
    }
    res.statusCode = status;
    res.end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    return await use((server.address() as AddressInfo).port);
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
}

/** The real git, for a fake one that hands most calls on to it. */
async function realGit(): Promise<string> {
  return (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
}

/** `dir` in front of the PATH of this process, as the environment of a run. */
function pathFirst(dir: string, env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const base = env ?? process.env;
  return { ...base, PATH: `${dir}${path.delimiter}${base["PATH"] ?? ""}` };
}

async function intakeFrom(
  fx: Fixture,
  row: Unreadable,
  port = 0,
): Promise<CliRun> {
  const ticket = writeTicket(fx.repo);
  await git(fx.repo, "remote", "add", "unreadable", row.url(fx, port));
  for (const [key, value] of row.config ?? []) {
    await git(fx.repo, "config", "--add", key, value);
  }
  let env: NodeJS.ProcessEnv | undefined;
  if (row.ssh !== undefined || row.git !== undefined) {
    const bin = path.join(fx.root, "bin");
    const said = path.join(fx.root, "said.txt");
    fs.mkdirSync(bin);
    fs.writeFileSync(said, row.ssh ?? row.git ?? "");
    fs.writeFileSync(
      path.join(bin, row.ssh !== undefined ? "ssh" : "git"),
      row.ssh !== undefined
        ? `#!/bin/sh\ncat "${said}" >&2\nexit 255\n`
        : `#!/bin/sh\ncase " $* " in *" ls-remote "*) cat "${said}" >&2; exit 128;; esac\nexec "${await realGit()}" "$@"\n`,
      { mode: 0o755 },
    );
    env = pathFirst(bin);
  }
  return runCli(
    [
      "intake",
      "file",
      ticket,
      "--id",
      "sg-unreadable",
      "--remote",
      "unreadable",
      ...(row.http === "hang" ? ["--git-timeout", "1"] : []),
      ...(row.branch === undefined ? [] : ["--branch", row.branch]),
    ],
    fx.repo,
    env,
  );
}

/** The run of `intake` against the remote of `row`, with its server if any. */
async function intakeOf(fx: Fixture, row: Unreadable): Promise<CliRun> {
  return row.http === undefined
    ? intakeFrom(fx, row)
    : withServer(row.http, (port) => intakeFrom(fx, row, port));
}

const SECRET = "QXZVKMWP";

// No helper of the machine is asked for the credentials of a loopback server.
const NO_HELPER: [string, string] = ["credential.helper", ""];

/**
 * Remotes whose URL, proxy or credential helper holds a secret, read by the
 * real git: whatever git, curl or the shell of the helper write about it, the
 * one stderr line is the lead of the verb and one of the fixed endings, and
 * no three characters in a row of the secret stand in it.
 */
const secretRemotes: Unreadable[] = [
  { name: "a password", url: () => `http://user:${SECRET}@127.0.0.1:1/r.git` },
  {
    name: "a password that holds a slash",
    url: () => `http://user:pa/${SECRET}@127.0.0.1:1/r.git`,
  },
  {
    name: "a password that holds a question mark",
    url: () => `http://user:pa?${SECRET}@127.0.0.1:1/r.git`,
  },
  {
    name: "a password that holds a number sign",
    url: () => `http://user:pa#${SECRET}@127.0.0.1:1/r.git`,
  },
  {
    name: "a password that holds a quote",
    url: () => `http://user:pa'${SECRET}@127.0.0.1:1/r.git`,
  },
  {
    name: "a password that holds an equals sign",
    url: () => `http://user:pa=${SECRET}@127.0.0.1:1/r.git`,
  },
  {
    name: "a password that holds a scheme mark",
    url: () => `http://user:pa://${SECRET}@127.0.0.1:1/r.git`,
  },
  {
    name: "a password that holds white space",
    url: () => `http://user:pa ${SECRET}@127.0.0.1:1/r.git`,
  },
  {
    name: "a token as the user name",
    url: () => `http://${SECRET}@127.0.0.1:1/r.git`,
  },
  {
    name: "a token as the user name that holds a slash, which git repeats as a host",
    url: () => `http://${SECRET}/TYUIOPAS@host.invalid/r.git`,
  },
  {
    name: "a secret where the port stands",
    url: () => `http://u:${SECRET}/r.git`,
  },
  {
    name: "a secret in the host, in front of an escaped at sign",
    url: () => `http://u:${SECRET}%40host/r.git`,
  },
  {
    name: "a git:// URL with a password",
    url: () => `git://user:${SECRET}@git.invalid/r.git`,
  },
  {
    name: "a git:// URL with a password that holds a slash",
    url: () => `git://user:${SECRET}/TYUIOPAS@git.invalid/r.git`,
  },
  {
    name: "a git:// URL whose host is a secret and whose path holds git@",
    url: () => `git://u:${SECRET}/git@h.invalid/r.git`,
  },
  {
    name: "a double-slash path with user information",
    url: () => `//user:${SECRET}@host.invalid/r.git`,
  },
  {
    name: "a user at host with a path",
    url: () => `${SECRET}@host.invalid/r.git`,
  },
  {
    name: "a query string on an http URL",
    url: () => `http://127.0.0.1:1/r.git?private_token=${SECRET}`,
  },
  {
    name: "a query string that holds a quote",
    url: () =>
      `http://127.0.0.1:1/r.git?private_token=${SECRET.slice(0, 4)}'${SECRET.slice(4)}`,
  },
  {
    name: "a query string on a double-slash path",
    url: () => `//host.invalid/r.git?token=${SECRET}`,
  },
  {
    name: "a secret in the path",
    url: () => `http://127.0.0.1:1/${SECRET}/r.git`,
  },
  {
    name: "a second scheme mark in the path",
    url: () => `http://127.0.0.1:1/${SECRET}://r.git`,
  },
  {
    name: "white space in the path",
    url: () => `http://127.0.0.1:1/${SECRET} r.git`,
  },
  {
    name: "a format character in the path",
    url: () => `http://127.0.0.1:1/${SECRET}\u200b.git`,
  },
  {
    name: "a fragment on an http URL",
    url: () => `http://127.0.0.1:1/r.git#${SECRET}`,
  },
  {
    name: "a plain URL that an insteadOf rule turns into one with a password",
    url: () => "http://127.0.0.1:1/r.git",
    config: [
      [
        `url.http://user:${SECRET}@127.0.0.1:1/.insteadOf`,
        "http://127.0.0.1:1/",
      ],
    ],
  },
  {
    name: "a password, asked for the branch main",
    url: () => `http://user:${SECRET}@127.0.0.1:1/r.git`,
    branch: "main",
  },
  {
    name: "a malformed proxy that holds a secret",
    url: () => "http://127.0.0.1:1/r.git",
    config: [["http.proxy", `http://u:${SECRET}`]],
  },
  {
    name: "a credential helper whose shell error names a secret, in front of a remote that refuses",
    url: (_fx, port) => `http://127.0.0.1:${port}/r.git`,
    http: 401,
    config: [NO_HELPER, ["credential.helper", `!no-such-helper-${SECRET}`]],
  },
  {
    name: "a credential helper whose shell error names a secret, in front of a remote that hangs",
    url: (_fx, port) => `http://127.0.0.1:${port}/r.git`,
    http: "hang",
    config: [
      NO_HELPER,
      [
        "credential.helper",
        `!f() { no-such-helper; echo username=u; echo password=${SECRET}; }; f`,
      ],
    ],
  },
];

for (const row of secretRemotes) {
  it(`a remote that cannot be read (${row.name}) shows fixed words only and no part of the secret`, async () => {
    const fx = await makeFixture();
    const run = await intakeOf(fx, row);
    expect(run.code).toBe(2);
    expect(run.stderr).toMatch(remoteFailureLine("unreadable", row.branch));
    expect(showsPartOf(run.stderr, SECRET)).toBe(false);
    expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
  });
}

/**
 * The failures a call to a remote recognises, one row per phrase: the message
 * names the reason in fixed words. The real git fails the real way wherever
 * loopback, a name under `.invalid` or a fake ssh can make it; a fake git
 * writes the line where the failure needs a server this suite does not have
 * (a certificate) or where its wording belongs to the curl of the machine.
 * Text that is not recognised gives the hint, and a failure in silence gives
 * no clause at all.
 */
const reasons: [Unreadable, string][] = [
  [
    {
      name: "a connection that timed out, as ssh words it",
      url: () => "git@host.invalid:p/r.git",
      ssh: "ssh: connect to host host.invalid port 22: Operation timed out\n",
    },
    REASON.timedOut,
  ],
  [
    {
      name: "a connection that timed out, which is also one that failed",
      url: () => "http://host.invalid/r.git",
      git: "fatal: unable to access 'http://host.invalid/r.git/': Failed to connect to host.invalid port 80: Connection timed out\n",
    },
    REASON.timedOut,
  ],
  [
    {
      name: "a host name curl cannot resolve",
      url: () => "http://host.invalid/r.git",
    },
    REASON.host,
  ],
  [
    {
      name: "a host name git cannot look up",
      url: () => "git://host.invalid/r.git",
    },
    REASON.host,
  ],
  [
    {
      name: "a host key ssh does not accept",
      url: () => "ssh://git@host.invalid/p/r.git",
      ssh: "Host key verification failed.\n",
    },
    REASON.hostKey,
  ],
  [
    {
      name: "a certificate that is not accepted",
      url: () => "https://host.invalid/r.git",
      git: "fatal: unable to access 'https://host.invalid/r.git/': SSL certificate problem: self signed certificate\n",
    },
    REASON.certificate,
  ],
  [
    {
      name: "a server that asks for credentials nobody can type",
      url: (_fx, port) => `http://127.0.0.1:${port}/r.git`,
      http: 401,
      config: [NO_HELPER],
    },
    REASON.access,
  ],
  [
    {
      name: "a server that refuses the credentials of a helper",
      url: (_fx, port) => `http://127.0.0.1:${port}/r.git`,
      http: 401,
      config: [
        NO_HELPER,
        ["credential.helper", "!f() { echo username=u; echo password=p; }; f"],
      ],
    },
    REASON.access,
  ],
  [
    {
      name: "a server that answers 403",
      url: (_fx, port) => `http://127.0.0.1:${port}/r.git`,
      http: 403,
    },
    REASON.access,
  ],
  [
    {
      name: "an ssh server that refuses the key",
      url: () => "git@host.invalid:p/r.git",
      ssh: "git@host.invalid: Permission denied (publickey).\n",
    },
    REASON.access,
  ],
  [
    {
      name: "a server that answers 404",
      url: (_fx, port) => `http://127.0.0.1:${port}/r.git`,
      http: 404,
    },
    REASON.repository,
  ],
  [
    {
      name: "a path that is no repository",
      url: (fx) => path.join(fx.root, "no-such-store"),
    },
    REASON.repository,
  ],
  [
    {
      name: "a branch the remote does not have",
      url: (fx) => fx.remote,
      branch: "no-such-branch",
    },
    REASON.branch,
  ],
  [
    {
      name: "a URL curl rejects",
      url: () => "http://host.invalid/r.git",
      git: "fatal: unable to access 'http://host.invalid:x/r.git/': URL rejected: Port number was not a decimal number between 0 and 65535\n",
    },
    REASON.url,
  ],
  [
    {
      name: "a proxy curl cannot read",
      url: () => "http://host.invalid/r.git",
      git: "fatal: unable to access 'http://host.invalid/r.git/': Unsupported proxy syntax in 'proxy.invalid:x'\n",
    },
    REASON.url,
  ],
  [
    {
      name: "a scheme git has no helper for",
      url: () => "nosuchscheme://host.invalid/r.git",
    },
    REASON.url,
  ],
  [
    {
      name: "an http port nothing listens on",
      url: () => "http://127.0.0.1:1/r.git",
    },
    REASON.connection,
  ],
  [
    {
      name: "a git port nothing listens on",
      url: () => "git://127.0.0.1:1/r.git",
    },
    REASON.connection,
  ],
  [
    {
      name: "a server that answers 500, which is no known reason",
      url: (_fx, port) => `http://127.0.0.1:${port}/r.git`,
      http: 500,
    },
    HINT,
  ],
  [
    {
      name: "a repository named after certificates behind a closed port",
      url: () => "http://127.0.0.1:1/certificates.git",
    },
    REASON.connection,
  ],
  [
    {
      name: "a missing branch named after a certificate",
      url: (fx) => fx.remote,
      branch: "renew-certificate",
    },
    REASON.branch,
  ],
  [
    {
      name: "a certificate another verifier words its own way",
      url: () => "https://host.invalid/r.git",
      git: "fatal: unable to access 'https://host.invalid/r.git/': server certificate verification failed. CAfile: none CRLfile: none\n",
    },
    REASON.certificate,
  ],
  [
    {
      name: "a certificate for another host",
      url: () => "https://host.invalid/r.git",
      git: "fatal: unable to access 'https://host.invalid/r.git/': SSL: no alternative certificate subject name matches target host name 'host.invalid'\n",
    },
    REASON.certificate,
  ],
  [
    {
      name: "a file of the local repository that cannot be written",
      needsNoRoot: true,
      url: (fx) => {
        const file = path.join(fx.repo, ".git", "FETCH_HEAD");
        fs.writeFileSync(file, "", { mode: 0o400 });
        return fx.remote;
      },
      branch: "main",
    },
    HINT,
  ],
  [
    {
      name: "an ssh server that does not know the repository",
      url: () => "git@host.invalid:p/r.git",
      ssh: "ERROR: Repository not found.\n",
    },
    REASON.repository,
  ],
  [
    {
      name: "a command that is missing on the way to the repository",
      url: () => "git@host.invalid:p/r.git",
      ssh: "/srv/repository/bin/ssh-wrapper: command not found\n",
    },
    HINT,
  ],
  [
    {
      name: "a git that fails without a word",
      url: () => "http://host.invalid/r.git",
      git: "",
    },
    "",
  ],
];

for (const [row, ending] of reasons) {
  // Root writes a read-only file, so the row that needs one proves nothing.
  const asRoot = row.needsNoRoot === true && process.getuid?.() === 0;
  it.skipIf(asRoot)(
    `a remote that cannot be read (${row.name}) ends its message with ${ending === "" ? "nothing" : JSON.stringify(ending)}`,
    async () => {
      const fx = await makeFixture();
      const run = await intakeOf(fx, row);
      expect(run.code).toBe(2);
      expect(run.stderr).toMatch(
        remoteFailureLine("unreadable", row.branch, ending),
      );
      expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
    },
  );
}

// The reasons are recognised by the untranslated wording, so the two calls
// that talk to a remote ask for it and leave the rest of the caller's locale
// as it is; a call that stays local keeps the caller's locale whole. Each row
// is the locale of the caller and what the three calls then run with.
const locales: [
  string,
  Record<string, string>,
  Record<string, string | undefined>,
][] = [
  [
    "LC_ALL set: its value moves to the other categories",
    { LC_ALL: "de_DE.UTF-8", LANG: "fr_FR.UTF-8" },
    {
      LC_ALL: undefined,
      LC_MESSAGES: "C",
      LC_CTYPE: "de_DE.UTF-8",
      LC_COLLATE: "de_DE.UTF-8",
      LANG: "fr_FR.UTF-8",
    },
  ],
  [
    "LC_ALL empty: the categories the caller set stay",
    {
      LC_ALL: "",
      LC_MESSAGES: "de_DE.UTF-8",
      LC_CTYPE: "fr_FR.UTF-8",
      LANG: "de_DE.UTF-8",
    },
    {
      LC_ALL: undefined,
      LC_MESSAGES: "C",
      LC_CTYPE: "fr_FR.UTF-8",
      LC_COLLATE: undefined,
      LANG: "de_DE.UTF-8",
    },
  ],
  [
    "no locale at all: only the messages are set",
    {},
    {
      LC_ALL: undefined,
      LC_MESSAGES: "C",
      LC_CTYPE: undefined,
      LANG: undefined,
    },
  ],
];

for (const [name, locale, remote] of locales) {
  it(`the calls to a remote run with untranslated messages (${name})`, async () => {
    const fx = await makeFixture();
    const ticket = writeTicket(fx.repo);
    const bin = path.join(fx.root, "bin");
    fs.mkdirSync(bin);
    // A git that writes the environment of three calls to a file each and
    // then runs the real one.
    fs.writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\nfor call in ls-remote fetch check-ref-format; do\n` +
        `  case " $* " in *" $call "*) env > "${fx.root}/$call.env";; esac\ndone\n` +
        `exec "${await realGit()}" "$@"\n`,
      { mode: 0o755 },
    );
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (key !== "LANG" && key !== "LANGUAGE" && !key.startsWith("LC_")) {
        env[key] = value;
      }
    }
    const run = await runCli(
      ["intake", "file", ticket, "--id", "sg-locale"],
      fx.repo,
      pathFirst(bin, { ...env, ...locale }),
    );
    expect(run.code).toBe(0);
    const seen = (call: string): Record<string, string | undefined> => {
      const set = new Map(
        fs
          .readFileSync(path.join(fx.root, `${call}.env`), "utf8")
          .split("\n")
          .map((line) => line.split("=", 2) as [string, string]),
      );
      return Object.fromEntries(
        [...new Set([...Object.keys(remote), ...Object.keys(locale)])].map(
          (key) => [key, set.get(key)],
        ),
      );
    };
    expect(seen("ls-remote")).toEqual({ ...locale, ...remote });
    expect(seen("fetch")).toEqual({ ...locale, ...remote });
    expect(seen("check-ref-format")).toEqual(locale);
  });
}

// ---------------------------------------------------------------------------
// Error paths of the repository, the attachments and meta.json
// ---------------------------------------------------------------------------

it("--repo naming a file is a bad-repo error", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-badrepo", "--repo", ticket],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("bad-repo");
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

it("outside a git repository and without --repo the error is no-git-toplevel", async () => {
  const fx = await makeFixture();
  writeTicket(fx.repo);
  const run = await runCli(
    ["intake", "file", path.join(fx.repo, "ticket.txt"), "--id", "sg-notop"],
    fx.root,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("no-git-toplevel");
  expect(fs.existsSync(path.join(fx.root, "specs"))).toBe(false);
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

it("a repository with an unreadable config is repo-invalid and says what git said", async () => {
  const fx = await makeFixture();
  writeTicket(fx.repo);
  // A .git/config git refuses: the layout lookup exits non-zero and says why,
  // and that reason is what intake carries, not the fixed text it would use
  // for a refusal that said nothing.
  fs.writeFileSync(
    path.join(fx.repo, ".git", "config"),
    "[core\n  bogus = x\n",
  );
  const run = await runCli(
    ["intake", "file", path.join(fx.repo, "ticket.txt"), "--id", "sg-badcfg"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("repo-invalid");
  expect(run.stderr).toContain("bad config");
  expect(run.stderr).not.toContain("git refused it");
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

const SOURCE_LIMIT = 4 * 1024 * 1024;
const ATTACHMENT_LIMIT = 256 * 1024 * 1024;

/** A sparse file of `size` zero bytes: no disk space is used. */
function sparseFile(file: string, size: number): void {
  fs.writeFileSync(file, "");
  fs.truncateSync(file, size);
}

function zeroHash(size: number): string {
  const hash = createHash("sha256");
  const chunk = Buffer.alloc(1024 * 1024);
  for (let left = size; left > 0; left -= chunk.length) {
    hash.update(chunk.subarray(0, Math.min(left, chunk.length)));
  }
  return hash.digest("hex");
}

// A source of exactly the limit is over the limit of characters, so it is
// refused later, by another rule: what is pinned here is which rule refuses.
it.each([
  ["at the limit", SOURCE_LIMIT, [], "input-too-large"],
  ["one over", SOURCE_LIMIT + 1, [], "source-too-large"],
  ["one over, --check", SOURCE_LIMIT + 1, ["--check"], "source-too-large"],
])(
  "a source %s is refused and writes nothing",
  async (_label, size, extra, code) => {
    const fx = await makeFixture();
    const ticket = writeTicket(fx.repo, "a".repeat(size));
    const run = await runCli(
      ["intake", "file", ticket, "--id", "sg-big", ...extra],
      fx.repo,
    );
    expect(run.code).toBe(2);
    expect(run.stderr).toContain(code);
    expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
  },
);

// Neither may block the open: the CLI run is ended after its time limit.
it.each([
  ["source", "fifo", [], "source-not-a-file"],
  ["source, --check", "fifo", ["--check"], "source-not-a-file"],
  ["attachment", "ticket.txt", ["--attach", "fifo"], "not a regular file"],
  [
    "attachment device",
    "ticket.txt",
    ["--attach", os.devNull],
    "not a regular file",
  ],
])(
  "a %s that is no regular file is refused at once",
  async (_label, source, extra, message) => {
    const fx = await makeFixture();
    writeTicket(fx.repo);
    await execFileAsync("mkfifo", [path.join(fx.repo, "fifo")]);
    const run = await runCli(
      ["intake", "file", source, "--id", "sg-fifo", ...extra],
      fx.repo,
    );
    expect(run.code).toBe(2);
    expect(run.stderr).toContain(message);
    expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
  },
);

it("a linked attachment is followed and hashed across chunks", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 7);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  fs.writeFileSync(path.join(fx.repo, "real.bin"), bytes);
  fs.symlinkSync("real.bin", path.join(fx.repo, "shot.png"));
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-attlink", "--attach", "shot.png"],
    fx.repo,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  expect(readMeta(fx.repo, "sg-attlink").attachments).toEqual([
    {
      name: "shot.png",
      sha256: sha256(bytes),
      size: bytes.length,
      type: "image/png",
    },
  ]);
});

it("an attachment of exactly the limit is recorded", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  sparseFile(path.join(fx.repo, "big.bin"), ATTACHMENT_LIMIT);
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-attmax", "--attach", "big.bin"],
    fx.repo,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  expect(readMeta(fx.repo, "sg-attmax").attachments[0]).toMatchObject({
    sha256: zeroHash(ATTACHMENT_LIMIT),
    size: ATTACHMENT_LIMIT,
  });
});

it("an attachment one over the limit is refused and writes nothing", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  sparseFile(path.join(fx.repo, "big.bin"), ATTACHMENT_LIMIT + 1);
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-attbig", "--attach", "big.bin"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("attachment-too-large");
  expect(run.stderr).toContain("268435456 bytes (256 MiB)");
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

// The size the file system reports is no proof: the bytes that arrive count.
it("an attachment that reports a small size is still stopped at the limit", async () => {
  const fx = await makeFixture();
  writeTicket(fx.repo);
  const big = path.join(fx.repo, "big.bin");
  sparseFile(big, ATTACHMENT_LIMIT + 1);
  const real = fs.fstatSync;
  const spy = vi.spyOn(fs, "fstatSync").mockImplementation(((fd: number) => {
    const stat = real(fd);
    if (stat.size > ATTACHMENT_LIMIT) stat.size = 0;
    return stat;
  }) as typeof fs.fstatSync);
  try {
    await expect(
      intakeFile({
        sourcePath: path.join(fx.repo, "ticket.txt"),
        id: "sg-attlie",
        repo: fx.repo,
        remote: "origin",
        attach: [big],
        raw: true,
        check: false,
      }),
    ).rejects.toMatchObject({ code: "attachment-too-large" });
  } finally {
    spy.mockRestore();
  }
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

// A name is swapped right after the open of the source or of the attachment,
// so everything that is read or checked has to come from the descriptor that
// open returned, and `origin` never names what was put in its place. The last
// two rows are about the comparison behind `origin`: it is made before the
// source is closed (afterwards the inode number may belong to another file,
// as it does at once on some Linux file systems), and it compares the device
// as well as the inode number.
it.each([
  [
    "the source becomes a link after the open",
    "ticket.txt",
    "ticket.txt",
    "link",
    "ticket.txt",
  ],
  [
    "the source becomes a link to where it was moved after the open",
    "ticket.txt",
    "ticket.txt",
    "link-back",
    "ticket.txt",
  ],
  [
    "a directory above the source becomes a link after the open",
    "docs/ticket.txt",
    "docs",
    "directory-link",
    "ticket.txt",
  ],
  [
    "the attachment becomes a link after the open",
    "ticket.txt",
    "shot.png",
    "link",
    "ticket.txt",
  ],
  [
    "the attachment becomes a directory after the open",
    "ticket.txt",
    "shot.png",
    "directory",
    "ticket.txt",
  ],
  [
    "the source is removed and its directory swapped after the close",
    "docs/ticket.txt",
    "docs",
    "replaced-after-close",
    "docs/ticket.txt",
  ],
  [
    "the resolved path is on another device with the same inode number",
    "docs/ticket.txt",
    "docs",
    "other-device",
    "ticket.txt",
  ],
])(
  "%s: what was opened is recorded",
  async (_label, source, swapped, becomes, origin) => {
    const fx = await makeFixture();
    for (const dir of ["docs", "elsewhere"]) {
      fs.mkdirSync(path.join(fx.repo, dir));
    }
    fs.writeFileSync(path.join(fx.repo, source), TICKET);
    // Where the source is removed, this file is made only afterwards, so that
    // it can get the freed inode number.
    const elsewhere = path.join(fx.repo, "elsewhere", "ticket.txt");
    if (becomes !== "replaced-after-close") {
      fs.writeFileSync(elsewhere, "other\n");
    }
    const attached = Buffer.from("the attachment that was opened\n");
    fs.writeFileSync(path.join(fx.repo, "shot.png"), attached);
    fs.writeFileSync(path.join(fx.repo, "other"), "something else\n");
    const name = path.join(fx.repo, swapped);
    const opened = path.join(
      fx.repo,
      swapped === "shot.png" ? swapped : source,
    );
    const sourceFile = fs.statSync(path.join(fx.repo, source), {
      bigint: true,
    });
    const realOpen = fs.openSync;
    const realClose = fs.closeSync;
    const realLstat = fs.lstatSync;
    let swaps = 0;
    let sourceOpens = 0;
    let sourceFd: number | undefined;
    const swap = (): void => {
      swaps += 1;
      if (becomes === "replaced-after-close") {
        fs.rmSync(path.join(fx.repo, source));
        fs.writeFileSync(elsewhere, "other\n");
      }
      fs.renameSync(name, `${name}.opened`);
      if (becomes === "link") fs.symlinkSync("other", name);
      else if (becomes === "link-back") {
        fs.symlinkSync(`${swapped}.opened`, name);
      } else if (becomes === "directory") fs.mkdirSync(name);
      else fs.symlinkSync("elsewhere", name);
    };
    const spies = [
      vi.spyOn(fs, "openSync").mockImplementation(((
        ...args: Parameters<typeof fs.openSync>
      ) => {
        const fd = realOpen(...args);
        // Counted by the file behind the descriptor, whatever name led to it.
        const file = fs.fstatSync(fd, { bigint: true });
        if (file.dev === sourceFile.dev && file.ino === sourceFile.ino) {
          sourceOpens += 1;
        }
        if (args[0] === path.join(fx.repo, source)) sourceFd ??= fd;
        const atOpen =
          becomes !== "replaced-after-close" && becomes !== "other-device";
        if (atOpen && args[0] === opened && swaps === 0) swap();
        return fd;
      }) as typeof fs.openSync),
      vi.spyOn(fs, "closeSync").mockImplementation((fd: number) => {
        realClose(fd);
        const due = becomes === "replaced-after-close" && fd === sourceFd;
        if (due && swaps === 0) swap();
      }),
      vi.spyOn(fs, "lstatSync").mockImplementation(((
        file: string,
        options?: { bigint?: boolean },
      ) => {
        const stat = realLstat(file, options);
        // Only the comparison behind `origin` asks for bigint numbers.
        if (becomes === "other-device" && options?.bigint === true) {
          swaps += 1;
          (stat as fs.BigIntStats).dev += 1n;
        }
        return stat;
      }) as typeof fs.lstatSync),
    ];
    try {
      await intakeFile({
        sourcePath: path.join(fx.repo, source),
        id: "sg-swap",
        repo: fx.repo,
        remote: "origin",
        attach: [path.join(fx.repo, "shot.png")],
        raw: true,
        check: false,
      });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(swaps).toBe(1);
    expect(sourceOpens).toBe(1);
    expect(readMeta(fx.repo, "sg-swap").origin).toBe(origin);
    expect(
      fs.readFileSync(
        path.join(fx.repo, "specs", "sg-swap", "source", "ticket.md"),
        "utf8",
      ),
    ).toBe(TICKET);
    expect(readMeta(fx.repo, "sg-swap").attachments).toEqual([
      {
        name: "shot.png",
        sha256: sha256(attached),
        size: attached.length,
        type: "image/png",
      },
    ]);
  },
);

it("an attachment that is a directory is refused and writes nothing", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  fs.mkdirSync(path.join(fx.repo, "adir"));
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-attdir", "--attach", "adir"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("attachment-missing");
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

it("--check refuses a meta.json that is not usable and writes nothing", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  expect(
    (await runCli(["intake", "file", ticket, "--id", "sg-badmeta"], fx.repo))
      .code,
  ).toBe(0);
  const metaPath = path.join(
    fx.repo,
    "specs",
    "sg-badmeta",
    "source",
    "meta.json",
  );
  const good = readMeta(fx.repo, "sg-badmeta");
  const goodLine = good.lines[0]!;
  const bad: [string, string][] = [
    ["malformed", "{"],
    ["wrong shape", '{"sha256": 1, "lines": "no"}'],
    ["empty object", "{}"],
    ["null", "null"],
    ["array", "[]"],
    [
      "entry without kind",
      JSON.stringify({ sha256: good.sha256, lines: [{ id: goodLine.id }] }),
    ],
    [
      "entry that is null",
      JSON.stringify({ sha256: good.sha256, lines: [null] }),
    ],
    [
      "entry that is no line id",
      JSON.stringify({
        sha256: "0".repeat(64),
        lines: [{ id: "x", kind: "text" }],
      }),
    ],
  ];
  for (const [label, content] of bad) {
    fs.writeFileSync(metaPath, content);
    const run = await runCli(
      ["intake", "file", ticket, "--id", "sg-badmeta", "--check"],
      fx.repo,
    );
    expect([label, run.code]).toEqual([label, 2]);
    expect([label, run.stderr]).toEqual([
      label,
      expect.stringContaining("meta-invalid"),
    ]);
    expect(run.stderr).not.toContain("    at ");
    expect(run.stdout).toBe("");
    expect(fs.readFileSync(metaPath, "utf8")).toBe(content);
  }
});

it("--check exits 0 for an unchanged file, 1 for drift and 2 for an error", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  await runCli(["intake", "file", ticket, "--id", "sg-codes"], fx.repo);
  const args = ["intake", "file", ticket, "--id", "sg-codes", "--check"];
  expect((await runCli(args, fx.repo)).code).toBe(0);
  fs.writeFileSync(path.join(fx.repo, ticket), "something else\n");
  expect((await runCli(args, fx.repo)).code).toBe(1);
  const missing = await runCli(
    ["intake", "file", ticket, "--id", "sg-none", "--check"],
    fx.repo,
  );
  expect(missing.code).toBe(2);
});

it("--check reports drift with empty lists when the hash differs but every line id is the same", async () => {
  const fx = await makeFixture();
  writeTicket(fx.repo, "alpha\nbravo\n");
  await runCli(["intake", "file", "ticket.txt", "--id", "sg-same"], fx.repo);
  // A trailing newline changes the bytes, not the normalised lines.
  fs.writeFileSync(path.join(fx.repo, "ticket.txt"), "alpha\nbravo\n\n\n");
  const run = await runCli(
    ["intake", "file", "ticket.txt", "--id", "sg-same", "--check"],
    fx.repo,
  );
  expect(run.code).toBe(1);
  expect(JSON.parse(run.stdout)).toEqual({
    status: "source-drift",
    changed_lines: [],
    added: [],
    removed: [],
    gate_version: GATE_VERSION,
  });
});

// ---------------------------------------------------------------------------
// Writing: refusals, atomicity
// ---------------------------------------------------------------------------

it("a source/ that appears as a dangling symlink is source-exists and is left alone", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  fs.mkdirSync(path.join(fx.repo, "specs", "sg-dangle"), { recursive: true });
  const link = path.join(fx.repo, "specs", "sg-dangle", "source");
  fs.symlinkSync(path.join(fx.root, "nowhere"), link);
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-dangle"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("source-exists");
  expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  expect(fs.readdirSync(path.join(fx.repo, "specs", "sg-dangle"))).toEqual([
    "source",
  ]);
});

it("a symlinked specs directory is source-not-in-repo and the target stays empty", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const outside = path.join(fx.root, "outside-specs");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(fx.repo, "specs"));
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-symspecs"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("source-not-in-repo");
  expect(fs.readdirSync(outside)).toEqual([]);
  expect(fs.lstatSync(path.join(fx.repo, "specs")).isSymbolicLink()).toBe(true);
});

it("a symlinked specs/<id> directory is source-not-in-repo and the target stays empty", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const outside = path.join(fx.root, "outside-id");
  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(fx.repo, "specs"));
  fs.symlinkSync(outside, path.join(fx.repo, "specs", "sg-symid"));
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-symid"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("source-not-in-repo");
  expect(fs.readdirSync(outside)).toEqual([]);
  expect(fs.readdirSync(path.join(fx.repo, "specs"))).toEqual(["sg-symid"]);
  expect(
    fs.lstatSync(path.join(fx.repo, "specs", "sg-symid")).isSymbolicLink(),
  ).toBe(true);
});

it("a specs path that is a file is a write-failed error, not a stack trace", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  fs.writeFileSync(path.join(fx.repo, "specs"), "i am a file\n");
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-wf"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("write-failed");
  expect(run.stderr).not.toContain("    at ");
  expect(fs.readFileSync(path.join(fx.repo, "specs"), "utf8")).toBe(
    "i am a file\n",
  );
});

it("ticket.md is written before meta.json and a failed write removes everything", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-write-"));
  created.push(root);
  const renames: string[] = [];
  const real = fs.renameSync;
  const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    renames.push(path.basename(String(to)));
    if (path.basename(String(to)) === "meta.json") {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    }
    real(from, to);
  });
  try {
    let failure: unknown;
    try {
      writeSource(
        root,
        "sg-half",
        "specs/sg-half/source",
        {
          ticket: Buffer.from("raw\n"),
          meta: "{}\n",
        },
        { root: "specs" },
      );
    } catch (err) {
      failure = err;
    }
    expect(failure).toBeInstanceOf(IntakeError);
    expect((failure as IntakeError).code).toBe("write-failed");
    expect((failure as IntakeError).message).toContain("ENOSPC");
  } finally {
    spy.mockRestore();
  }
  expect(renames).toEqual(["ticket.md", "meta.json"]);
  expect(fs.readdirSync(root)).toEqual([]);
});

it("a failed write keeps a specs directory that already existed", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-write-"));
  created.push(root);
  fs.mkdirSync(path.join(root, "specs", "other"), { recursive: true });
  const spy = vi.spyOn(fs, "renameSync").mockImplementation(() => {
    throw Object.assign(new Error("boom"), { code: "EIO" });
  });
  try {
    expect(() =>
      writeSource(
        root,
        "sg-keep",
        "specs/sg-keep/source",
        {
          ticket: null,
          meta: "{}\n",
        },
        { root: "specs" },
      ),
    ).toThrow(/write-failed.*EIO/);
  } finally {
    spy.mockRestore();
  }
  expect(fs.readdirSync(path.join(root, "specs"))).toEqual(["other"]);
});

// ---------------------------------------------------------------------------
// Secret scan: forms and encodings
// ---------------------------------------------------------------------------

it("a keyword inside an identifier is refused", async () => {
  await expectSecret(
    'DB_PASSWORD="supersecretvalue123"\n',
    "secret-assignment",
    1,
    "supersecretvalue123",
  );
  await expectSecret(
    'AWS_SECRET_ACCESS_KEY="wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY"\n',
    "secret-assignment",
    1,
    "wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY",
  );
  await expectSecret(
    'x\naccess_token: "abcdefghijklmnop"\n',
    "secret-assignment",
    2,
    "abcdefghijklmnop",
  );
});

it("apiKey and api-key assignments are refused", async () => {
  await expectSecret(
    'apiKey = "abcdefghijklmnopqrst"\n',
    "secret-assignment",
    1,
    "abcdefghijklmnopqrst",
  );
  await expectSecret(
    "x-api-key: 'abcdefghijklmnopqrst'\n",
    "secret-assignment",
    1,
    "abcdefghijklmnopqrst",
  );
});

it("a JSON or YAML key with a closing quote is refused", async () => {
  await expectSecret(
    '{\n  "password": "supersecretvalue123"\n}\n',
    "secret-assignment",
    2,
    "supersecretvalue123",
  );
  await expectSecret(
    "'token': 'abcdefghijklmnop'\n",
    "secret-assignment",
    1,
    "abcdefghijklmnop",
  );
});

it("a PGP private key block header is refused", async () => {
  await expectSecret(
    "a\n-----BEGIN PGP PRIVATE KEY BLOCK-----\nblob\n",
    "private-key",
    2,
    "BEGIN PGP PRIVATE KEY BLOCK",
  );
});

it("a ghr_ token is refused", async () => {
  await expectSecret(
    `refresh ghr_${"c".repeat(36)}\n`,
    "github-token",
    1,
    `ghr_${"c".repeat(36)}`,
  );
});

it("widened near-misses are accepted", async () => {
  const fx = await makeFixture();
  fs.writeFileSync(
    path.join(fx.repo, "ticket.txt"),
    [
      "token_count = 12",
      'max_tokens: "10"',
      '"secret_santa": "tiny"',
      "the password: use the vault",
      "api_key_name = unset",
      "-----BEGIN PGP PUBLIC KEY BLOCK-----",
      "ghq_" + "a".repeat(40),
      "",
    ].join("\n"),
  );
  const run = await runCli(
    ["intake", "file", "ticket.txt", "--id", "sg-near2"],
    fx.repo,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  expect(metaExists(fx.repo, "sg-near2")).toBe(true);
});

it("a very long assignment line is scanned without stalling", async () => {
  const fx = await makeFixture();
  fs.writeFileSync(
    path.join(fx.repo, "ticket.txt"),
    `${"token".repeat(40_000)}\n${'password="'.repeat(2000)}\n`,
  );
  const started = Date.now();
  const run = await runCli(
    ["intake", "file", "ticket.txt", "--id", "sg-long"],
    fx.repo,
  );
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(run.code === 0 || run.code === 2).toBe(true);
});

it("UTF-16 input and NUL bytes are refused with a named error", async () => {
  for (const [label, bytes] of [
    [
      "utf-16le bom",
      Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from('password = "supersecretvalue123"\n', "utf16le"),
      ]),
    ],
    ["utf-16be bom", Buffer.from([0xfe, 0xff, 0x00, 0x61, 0x00, 0x0a])],
    ["nul byte", Buffer.from("fine\nline\0with nul\n")],
    ["bom only", Buffer.from([0xff, 0xfe, 0x68, 0x69, 0x0a])],
  ] as const) {
    const fx = await makeFixture();
    fs.writeFileSync(path.join(fx.repo, "ticket.txt"), bytes);
    const run = await runCli(
      ["intake", "file", "ticket.txt", "--id", "sg-enc"],
      fx.repo,
    );
    expect([label, run.code]).toEqual([label, 2]);
    expect(run.stderr).toContain("source-encoding");
    expect(run.stderr).not.toContain("supersecretvalue123");
    expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
  }
});

// ---------------------------------------------------------------------------
// Remote head details
// ---------------------------------------------------------------------------

it("FETCH_HEAD must hold exactly one for-merge entry for this branch", () => {
  const sha = "a".repeat(40);
  const other = "b".repeat(40);
  const entry = `${sha}\t\tbranch 'main' of /somewhere\n`;
  expect(parseFetchHead(entry, "main")).toBe(sha);
  expect(
    parseFetchHead(`${"c".repeat(64)}\t\tbranch 'main' of u\n`, "main"),
  ).toBe("c".repeat(64));
  for (const [label, content] of [
    ["two entries", `${entry}${other}\t\tbranch '---a' of /somewhere\n`],
    ["no entry", ""],
    ["no commit id", `zzzz\t\tbranch 'main' of /somewhere\n`],
    ["not for merge", `${sha}\tnot-for-merge\tbranch 'main' of /s\n`],
    ["other branch", `${sha}\t\tbranch 'trunk' of /somewhere\n`],
    ["a tag", `${sha}\t\ttag 'main' of /somewhere\n`],
  ] as const) {
    expect(() => parseFetchHead(content, "main"), label).toThrow(
      /fetch-failed/,
    );
  }
});

it("a stale FETCH_HEAD cannot stand in for a failed fetch", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  fs.writeFileSync(
    path.join(fx.repo, ".git", "FETCH_HEAD"),
    `${fx.remoteHead}\t\tbranch 'main' of ${fx.remote}\n`,
  );
  await git(fx.remote, "config", "uploadpack.hideRefs", "refs/heads/main");
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-stale"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("fetch-failed");
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

it("a repo config fetch.writeFetchHEAD=false cannot leave a stale FETCH_HEAD", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  const staleHead = fx.remoteHead;
  const freshHead = await pushNewCommit(fx, "fresh.txt");
  expect(freshHead).not.toBe(staleHead);
  // A FETCH_HEAD from an older fetch of the same branch, and the config that
  // would keep git from overwriting it.
  fs.writeFileSync(
    path.join(fx.repo, ".git", "FETCH_HEAD"),
    `${staleHead}\t\tbranch 'main' of ${fx.remote}\n`,
  );
  await git(fx.repo, "config", "fetch.writeFetchHEAD", "false");
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-wfh"],
    fx.repo,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  const meta = readMeta(fx.repo, "sg-wfh");
  expect(meta.base_commit).toBe(freshHead);
  expect(meta.base_commit).not.toBe(staleHead);
});

it("a directory named like the remote is not used as one", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  // `git ls-remote sneaky` would read this directory as a repository path.
  const bare = path.join(fx.repo, "sneaky");
  fs.mkdirSync(bare);
  await git(bare, "-c", "init.defaultBranch=main", "init", "-q", "--bare");
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-dirremote", "--remote", "sneaky"],
    fx.repo,
  );
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("no-remote");
  expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
});

it("a branch that points at a tag object is peeled to its commit", async () => {
  const fx = await makeFixture();
  const ticket = writeTicket(fx.repo);
  await git(fx.repo, "tag", "-a", "obj", "-m", "t", fx.remoteHead);
  await git(fx.repo, "push", "-q", "origin", "refs/tags/obj:refs/tags/obj");
  const tagObject = (await git(fx.repo, "rev-parse", "obj")).stdout.trim();
  expect(tagObject).not.toBe(fx.remoteHead);
  // Only a hand-written ref can name a non-commit object as a branch head.
  fs.writeFileSync(
    path.join(fx.remote, "refs", "heads", "main"),
    `${tagObject}\n`,
  );
  const run = await runCli(
    ["intake", "file", ticket, "--id", "sg-peel"],
    fx.repo,
  );
  expect([run.code, run.stderr]).toEqual([0, ""]);
  expect(readMeta(fx.repo, "sg-peel").base_commit).toBe(fx.remoteHead);
});

it("runProcess reports a missing program and an oversized output", async () => {
  const missing = await runProcess("spec-gate-no-such-program", [], {
    env: process.env,
    timeoutMs: 5000,
  }).catch((err: unknown) => err);
  expect(missing).toBeInstanceOf(ProcessFailure);
  expect((missing as ProcessFailure).kind).toBe("spawn");
  expect((missing as ProcessFailure).message).toContain("not installed");

  const big = await runProcess(
    process.execPath,
    ["-e", "process.stdout.write('x'.repeat(100000))"],
    { env: process.env, timeoutMs: 10_000, maxOutputBytes: 1000 },
  ).catch((err: unknown) => err);
  expect(big).toBeInstanceOf(ProcessFailure);
  expect((big as ProcessFailure).kind).toBe("output");
});
