/**
 * `spec-gate doctor` through the built command: the report shape, the state of
 * every prerequisite against real repositories and a stub of the GitHub API on
 * a loopback port, the exit codes, the refusals that stop before any request is
 * sent, that the token is in no output, and that the run writes nothing. No
 * test talks to the real API.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { git, runBounded, type Run } from "../canonical/helpers.js";
import {
  PROTECTION_PATH,
  protectionJson,
  pullRequestRule,
  REPOSITORY,
  RULES_PATH,
  Stub,
  TOKEN,
} from "../host/stub.js";
import {
  COMMANDS_OK,
  REMOTE_MAIN,
  Repo,
  type Change,
} from "../lint/git-helpers.js";
import { PKG_DIR } from "../init/helpers.js";
import { DOCTOR_ENTRY_IDS } from "../../src/doctor/index.js";

const CLI = path.join(PKG_DIR, "dist/cli.js");

const CONFIG_OK = "approvers: [alice, bob]\nagent_identities: [spec-bot]\n";

let stub: Stub;

beforeAll(async () => {
  stub = await Stub.start();
});
afterAll(async () => {
  await stub.close();
});
beforeEach(() => {
  stub.reset();
});

/** Runs `spec-gate doctor` with `args`; the token must be in no output. */
async function doctor(
  args: string[],
  env: Record<string, string | undefined> = {},
): Promise<Run> {
  // The token of the suite only: one the caller's environment holds is dropped.
  const clean = { ...process.env };
  delete clean["GITHUB_TOKEN"];
  const run = await runBounded(process.execPath, [CLI, "doctor", ...args], {
    env: { ...clean, ...env },
    timeoutMs: 30_000,
  });
  expect(run.timedOut).toBe(false);
  expect(run.stdout.includes(TOKEN), "the token on stdout").toBe(false);
  expect(run.stderr.includes(TOKEN), "the token on stderr").toBe(false);
  return run;
}

/** The host flags for `main` of the stub's repository. */
function host(branch = "main"): string[] {
  return [
    "--github-repo",
    REPOSITORY,
    "--branch",
    branch,
    "--api-url",
    stub.url,
  ];
}

/** The complete host flags with one flag's value replaced (`over`). */
function hostWith(over: Record<string, string>): string[] {
  const base: Record<string, string> = {
    "--github-repo": REPOSITORY,
    "--branch": "main",
    "--api-url": stub.url,
  };
  return Object.entries({ ...base, ...over }).flatMap(([k, v]) => [k, v]);
}

interface Entry {
  id: string;
  state: string;
  reason: string;
}
interface Report {
  format: string;
  ok: boolean;
  entries: Entry[];
  gate_version: string;
}

function reportOf(run: Run): Report {
  expect(run.stderr).toBe("");
  const lines = run.stdout.split("\n").filter((line) => line !== "");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as Report;
}

function state(report: Report, id: string): string {
  return report.entries.find((e) => e.id === id)!.state;
}
function reason(report: Report, id: string): string {
  return report.entries.find((e) => e.id === id)!.reason;
}

/** A repository at `files` (plus a README) with `refs/remotes/origin/main` at its tip. */
async function repo(files: Record<string, Change>): Promise<Repo> {
  const r = await Repo.create();
  await r.commit({ "README.md": "app\n", ...files }, "init");
  await r.setRef(REMOTE_MAIN, await r.head());
  return r;
}

/** A repository that reads ready on the local entries: valid settings and command set. */
function readyFiles(over: Record<string, Change> = {}): Record<string, Change> {
  return {
    ".spec-gate/config.yaml": CONFIG_OK,
    ".spec-gate/commands.yaml": COMMANDS_OK,
    ...over,
  };
}

const paths = (): string[] => stub.hits.map((hit) => hit.path);

describe("spec-gate doctor: the report shape", { timeout: 60_000 }, () => {
  it("is one line with the keys in order, the entries fixed and ordered, one id each", async () => {
    const r = await repo(readyFiles());
    const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
    expect(run.code).toBe(1); // review_enforcement is unknown without the host flags
    const report = reportOf(run);
    expect(Object.keys(report)).toEqual([
      "format",
      "ok",
      "entries",
      "gate_version",
    ]);
    expect(report.format).toBe("spec-gate-doctor/1");
    expect(report.gate_version).toMatch(/^\d+\.\d+\.\d+/);
    expect(report.entries.map((e) => e.id)).toEqual([...DOCTOR_ENTRY_IDS]);
    for (const entry of report.entries) {
      expect(Object.keys(entry)).toEqual(["id", "state", "reason"]);
      expect(["met", "not-met", "unknown"]).toContain(entry.state);
      expect(entry.reason.length).toBeGreaterThan(0);
    }
    expect(report.ok).toBe(report.entries.every((e) => e.state === "met"));
  });
});

describe("spec-gate doctor: review_enforcement", { timeout: 60_000 }, () => {
  const local = readyFiles();

  it("a ruleset that requires a review: met, from one GET", async () => {
    stub.on(RULES_PATH, { json: [pullRequestRule(1)] });
    const r = await repo(local);
    const run = await doctor(
      ["--repo", r.dir, "--default-ref", REMOTE_MAIN, ...host()],
      { GITHUB_TOKEN: TOKEN },
    );
    expect(run.code).toBe(0);
    expect(state(reportOf(run), "review_enforcement")).toBe("met");
    expect(paths()).toEqual([RULES_PATH]);
    expect(stub.hits.every((hit) => hit.method === "GET")).toBe(true);
  });

  it("readable rules and a readable protection, neither requiring a review: not-met", async () => {
    stub.on(RULES_PATH, { json: [{ type: "deletion" }] });
    stub.on(PROTECTION_PATH, { json: protectionJson() });
    const r = await repo(local);
    const run = await doctor(
      ["--repo", r.dir, "--default-ref", REMOTE_MAIN, ...host()],
      { GITHUB_TOKEN: TOKEN },
    );
    expect(reportOf(run).ok).toBe(false);
    expect(state(reportOf(run), "review_enforcement")).toBe("not-met");
    expect(reason(reportOf(run), "review_enforcement")).toContain(
      "requires an approving review",
    );
  });

  it("rulesets and protection unreadable (rules 403, protection 404): unknown", async () => {
    stub.on(RULES_PATH, { status: 403, json: { message: "Forbidden" } });
    stub.on(PROTECTION_PATH, { status: 404, json: { message: "Not Found" } });
    const r = await repo(local);
    const run = await doctor(
      ["--repo", r.dir, "--default-ref", REMOTE_MAIN, ...host()],
      { GITHUB_TOKEN: TOKEN },
    );
    expect(reportOf(run).ok).toBe(false);
    expect(state(reportOf(run), "review_enforcement")).toBe("unknown");
  });

  it("no ruleset and no classic protection at all reads the same way: unknown", async () => {
    stub.on(RULES_PATH, { json: [] });
    stub.on(PROTECTION_PATH, {
      status: 404,
      json: { message: "Branch not protected" },
    });
    const r = await repo(local);
    const run = await doctor(
      ["--repo", r.dir, "--default-ref", REMOTE_MAIN, ...host()],
      { GITHUB_TOKEN: TOKEN },
    );
    expect(state(reportOf(run), "review_enforcement")).toBe("unknown");
    expect(reason(reportOf(run), "review_enforcement")).toContain(
      "no ruleset and no classic protection at all",
    );
  });

  it("a host request that fails is not a hard refusal: the entry is unknown and the run exits 1", async () => {
    stub.on(RULES_PATH, { status: 500, json: { message: "Server Error" } });
    const r = await repo(local);
    const run = await doctor(
      ["--repo", r.dir, "--default-ref", REMOTE_MAIN, ...host()],
      { GITHUB_TOKEN: TOKEN },
    );
    expect(run.code).toBe(1);
    const report = reportOf(run);
    expect(state(report, "review_enforcement")).toBe("unknown");
    // The other prerequisites are still read and reported.
    expect(state(report, "approver")).toBe("met");
    expect(state(report, "settings")).toBe("met");
  });

  it("without the host flags the host is not asked and the entry is unknown", async () => {
    const r = await repo(local);
    const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
    expect(stub.hits).toEqual([]);
    expect(state(reportOf(run), "review_enforcement")).toBe("unknown");
    expect(reason(reportOf(run), "review_enforcement")).toContain(
      "the host was not asked",
    );
  });
});

describe("spec-gate doctor: approver", { timeout: 60_000 }, () => {
  const base = { ".spec-gate/commands.yaml": COMMANDS_OK };

  async function approverState(
    config: string | Change,
  ): Promise<{ state: string; reason: string }> {
    const r = await repo({
      ...base,
      ".spec-gate/config.yaml": config,
    });
    const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
    const report = reportOf(run);
    return {
      state: state(report, "approver"),
      reason: reason(report, "approver"),
    };
  }

  it("non-empty approvers and agent identities that share no account: met", async () => {
    const { state, reason } = await approverState(CONFIG_OK);
    expect(state).toBe("met");
    expect(reason).toContain(
      "cannot know which account an agent actually uses",
    );
  });

  it("empty approvers: not-met", async () => {
    const { state } = await approverState(
      "approvers: []\nagent_identities: [spec-bot]\n",
    );
    expect(state).toBe("not-met");
  });

  it("empty agent identities: not-met", async () => {
    const { state } = await approverState(
      "approvers: [alice]\nagent_identities: []\n",
    );
    expect(state).toBe("not-met");
  });

  it("an approver and an agent identity that are one account (the [bot] form): not-met", async () => {
    // `acme-bot` and `acme-bot[bot]` are one account only for the wide
    // comparison of condition 5; a plain string equality would miss it. The
    // bracket form is quoted because `[` is special in a YAML flow sequence.
    const { state, reason } = await approverState(
      'approvers: [acme-bot]\nagent_identities: ["acme-bot[bot]"]\n',
    );
    expect(state).toBe("not-met");
    expect(reason).toContain("also an approver");
  });

  it("the settings say approval: none: reported as they read and the setting is named", async () => {
    const { state, reason } = await approverState(
      "approval: none\napprovers: [alice]\nagent_identities: [spec-bot]\n",
    );
    expect(state).toBe("met");
    expect(reason).toContain("approval: none");
  });

  it("an invalid settings file leaves the approver unknown, not met", async () => {
    const { state, reason } = await approverState(
      'approvers: "alice"\nagent_identities: [spec-bot]\n',
    );
    expect(state).toBe("unknown");
    expect(reason).toContain("does not parse");
  });

  it("an absent settings file reads as no approvers (not-met), not as an unread source", async () => {
    const r = await repo(base); // no config.yaml at all
    const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
    const report = reportOf(run);
    expect(state(report, "approver")).toBe("not-met");
    expect(state(report, "settings")).toBe("not-met");
  });
});

describe("spec-gate doctor: bindings_log", { timeout: 60_000 }, () => {
  it("not ignored: met", async () => {
    const r = await repo(readyFiles());
    const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
    expect(state(reportOf(run), "bindings_log")).toBe("met");
  });

  it("a gitignore rule that would ignore a new log: not-met, naming the file, line and pattern", async () => {
    const r = await repo(
      readyFiles({ ".gitignore": "specs/*/bindings.log\n" }),
    );
    const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
    expect(reportOf(run).ok).toBe(false);
    expect(state(reportOf(run), "bindings_log")).toBe("not-met");
    const why = reason(reportOf(run), "bindings_log");
    expect(why).toContain(".gitignore:1");
    expect(why).toContain("specs/*/bindings.log");
  });

  it("the spec root the settings name is the root the log is asked under", async () => {
    const r = await repo(
      readyFiles({
        ".spec-gate/config.yaml":
          "approvers: [alice]\nagent_identities: [spec-bot]\nspecs_root: myspecs\n",
        ".gitignore": "myspecs/*/bindings.log\n",
      }),
    );
    const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
    expect(state(reportOf(run), "bindings_log")).toBe("not-met");
    expect(reason(reportOf(run), "bindings_log")).toContain("myspecs");
  });

  it("the ignore rule is read from the working tree, not from the default ref", async () => {
    const r = await repo(readyFiles()); // no ignore rule at the commit
    fs.writeFileSync(path.join(r.dir, ".gitignore"), "specs/*/bindings.log\n");
    const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
    // The commit has no rule, but the working tree does, and that is what git is asked.
    expect(state(reportOf(run), "bindings_log")).toBe("not-met");
  });

  it("an invalid settings file leaves the log unknown, because its root is not known", async () => {
    const r = await repo(
      readyFiles({ ".spec-gate/config.yaml": 'approvers: "alice"\n' }),
    );
    const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
    expect(state(reportOf(run), "bindings_log")).toBe("unknown");
    expect(reason(reportOf(run), "bindings_log")).toContain("spec root");
  });

  it("the root ignore rule is read from the checkout top level, not from a subdirectory named by --repo", async () => {
    // The rule is anchored at the repository root; a --repo naming a tracked
    // subdirectory must still read it, because the ignore question is asked at
    // the top level, not at the directory as given.
    const r = await repo(
      readyFiles({
        ".gitignore": "/specs/*/bindings.log\n",
        "sub/keep.md": "kept\n",
      }),
    );
    const root = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
    expect(state(reportOf(root), "bindings_log")).toBe("not-met");
    const sub = await doctor([
      "--repo",
      path.join(r.dir, "sub"),
      "--default-ref",
      REMOTE_MAIN,
    ]);
    expect(state(reportOf(sub), "bindings_log")).toBe("not-met");
    expect(reason(reportOf(sub), "bindings_log")).toContain(".gitignore:1");
  });
});

describe(
  "spec-gate doctor: command_set and settings",
  { timeout: 60_000 },
  () => {
    it("both present and valid: met", async () => {
      const r = await repo(readyFiles());
      const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
      expect(state(reportOf(run), "command_set")).toBe("met");
      expect(state(reportOf(run), "settings")).toBe("met");
    });

    it("command set absent: not-met; settings present: still met", async () => {
      const r = await repo({ ".spec-gate/config.yaml": CONFIG_OK });
      const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
      expect(state(reportOf(run), "command_set")).toBe("not-met");
      expect(state(reportOf(run), "settings")).toBe("met");
    });

    it("command set invalid: not-met", async () => {
      const r = await repo({
        ".spec-gate/config.yaml": CONFIG_OK,
        ".spec-gate/commands.yaml": "commands:\n  typecheck: nope\n",
      });
      const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
      expect(state(reportOf(run), "command_set")).toBe("not-met");
    });

    it("the command set is read at the default ref, not from the working tree", async () => {
      const r = await repo(readyFiles()); // valid command set at the commit
      fs.writeFileSync(
        path.join(r.dir, ".spec-gate/commands.yaml"),
        "commands:\n  typecheck: nope\n",
      );
      const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
      // The working tree file is broken, but the commit one is valid, and the
      // commit is what the verb reads.
      expect(state(reportOf(run), "command_set")).toBe("met");
    });

    it("settings absent: not-met; the command set is still read on its own", async () => {
      const r = await repo({ ".spec-gate/commands.yaml": COMMANDS_OK });
      const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
      expect(state(reportOf(run), "settings")).toBe("not-met");
      expect(state(reportOf(run), "command_set")).toBe("met");
    });

    it("settings invalid: not-met", async () => {
      const r = await repo({
        ...readyFiles(),
        ".spec-gate/config.yaml": 'approvers: "alice"\n',
      });
      const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
      expect(state(reportOf(run), "settings")).toBe("not-met");
      expect(state(reportOf(run), "command_set")).toBe("met");
    });
  },
);

describe(
  "spec-gate doctor: exit codes, usage errors and refusals",
  {
    timeout: 60_000,
  },
  () => {
    it("0 only when every entry is met", async () => {
      stub.on(RULES_PATH, { json: [pullRequestRule(1)] });
      const r = await repo(readyFiles());
      const run = await doctor(
        ["--repo", r.dir, "--default-ref", REMOTE_MAIN, ...host()],
        { GITHUB_TOKEN: TOKEN },
      );
      expect(run.code).toBe(0);
      expect(reportOf(run).ok).toBe(true);
    });

    it("1 when one entry is not-met or unknown", async () => {
      const r = await repo(readyFiles()); // review_enforcement unknown
      const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
      expect(run.code).toBe(1);
      expect(reportOf(run).ok).toBe(false);
    });

    it.each([
      ["--repo missing", ["--default-ref", REMOTE_MAIN]],
      ["--default-ref missing", ["--repo", "/tmp"]],
      [
        "an unknown option",
        ["--repo", "/tmp", "--default-ref", REMOTE_MAIN, "--nope"],
      ],
    ])("%s: exit 2, nothing on stdout", async (_what, args) => {
      const run = await doctor(args);
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
    });

    it("a default ref that does not resolve: exit 2 on stderr", async () => {
      const r = await repo(readyFiles());
      const run = await doctor([
        "--repo",
        r.dir,
        "--default-ref",
        "refs/nope/x",
      ]);
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr.startsWith("spec-gate: doctor: ")).toBe(true);
    });

    it.each([
      ["--github-repo without --branch", () => ["--github-repo", REPOSITORY]],
      ["--branch without --github-repo", () => ["--branch", "main"]],
      ["--api-url alone", () => ["--api-url", stub.url]],
    ])(
      "%s with a token: exit 2, nothing asked, nothing on stdout",
      async (_what, flags) => {
        stub.on(RULES_PATH, { json: [pullRequestRule(1)] });
        const r = await repo(readyFiles());
        const run = await doctor(
          ["--repo", r.dir, "--default-ref", REMOTE_MAIN, ...flags()],
          { GITHUB_TOKEN: TOKEN },
        );
        expect(run.code).toBe(2);
        expect(run.stdout).toBe("");
        expect(run.stderr.startsWith("spec-gate: doctor: ")).toBe(true);
        expect(stub.hits).toEqual([]);
      },
    );

    it.each([
      [
        "a --github-repo that is not <owner>/<name> (no slash)",
        { "--github-repo": "nonsense" },
      ],
      [
        "a --github-repo that is not <owner>/<name> (too many parts)",
        { "--github-repo": "a/b/c" },
      ],
      ["a --branch that is no branch name", { "--branch": "bad branch" }],
      [
        "an --api-url that is not an https URL",
        { "--api-url": "ftp://127.0.0.1" },
      ],
    ])(
      "%s is a usage error: exit 2, no request, nothing on stdout",
      async (_what, over) => {
        stub.on(RULES_PATH, { json: [pullRequestRule(1)] });
        const r = await repo(readyFiles());
        const run = await doctor(
          ["--repo", r.dir, "--default-ref", REMOTE_MAIN, ...hostWith(over)],
          { GITHUB_TOKEN: TOKEN },
        );
        expect(run.code).toBe(2);
        expect(run.stdout).toBe("");
        expect(run.stderr.startsWith("spec-gate: doctor: ")).toBe(true);
        expect(stub.hits).toEqual([]);
      },
    );

    it("a token of a shape the adapter refuses is a usage error: exit 2, no request, nothing on stdout", async () => {
      stub.on(RULES_PATH, { json: [pullRequestRule(1)] });
      const r = await repo(readyFiles());
      const badToken = "bad token with a space";
      const run = await doctor(
        ["--repo", r.dir, "--default-ref", REMOTE_MAIN, ...host()],
        { GITHUB_TOKEN: badToken },
      );
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr).not.toContain(badToken);
      expect(stub.hits).toEqual([]);
    });

    it("complete host flags without a token: exit 2, the host is not asked", async () => {
      stub.on(RULES_PATH, { json: [pullRequestRule(1)] });
      const r = await repo(readyFiles());
      const run = await doctor([
        "--repo",
        r.dir,
        "--default-ref",
        REMOTE_MAIN,
        ...host(),
      ]); // no GITHUB_TOKEN in env
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("GITHUB_TOKEN");
      expect(stub.hits).toEqual([]);
    });
  },
);

describe("spec-gate doctor: it writes nothing", { timeout: 60_000 }, () => {
  async function fingerprint(dir: string): Promise<string> {
    return [
      await git(dir, ["status", "--porcelain"]),
      await git(dir, ["rev-parse", "HEAD"]),
      await git(dir, ["for-each-ref"]),
      fs.readdirSync(dir).sort().join(","),
    ].join("\n");
  }

  it("the working tree, the index, HEAD and the refs are unchanged after a full read-only run", async () => {
    stub.on(RULES_PATH, { json: [pullRequestRule(1)] });
    const r = await repo(
      readyFiles({ ".gitignore": "specs/*/bindings.log\n" }),
    );
    const before = await fingerprint(r.dir);
    const run = await doctor(
      ["--repo", r.dir, "--default-ref", REMOTE_MAIN, ...host()],
      { GITHUB_TOKEN: TOKEN },
    );
    expect(run.code).toBe(1); // bindings_log is not-met
    expect(await fingerprint(r.dir)).toBe(before);
    expect(stub.hits.every((hit) => hit.method === "GET")).toBe(true);
  });
});
