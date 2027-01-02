/**
 * `spec-gate doctor` through the built command: the report shape, the state of
 * every prerequisite against real repositories and a stub of the GitHub API on
 * a loopback port, the exit codes, the refusals that stop before any request is
 * sent, that the token is in no output, and that the run writes nothing. No
 * test talks to the real API.
 */
import crypto from "node:crypto";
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
import { scratch } from "../lint/helpers.js";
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

/**
 * A repository where only the `--default-ref` commit holds `refFiles`, and every
 * other place a read could wrongly go to (the merge base, HEAD, the work tree
 * and a local main that is behind) holds `elsewhere`: the default branch has moved on since HEAD left it.
 */
async function divergedRepo(
  refFiles: Record<string, Change>,
  elsewhere: Record<string, Change>,
): Promise<Repo> {
  const r = await repo(elsewhere);
  const base = await r.head();
  await r.commit(refFiles, "the default branch moves on");
  await r.setRef(REMOTE_MAIN, await r.head());
  await r.checkout("work", base);
  await r.commit({ "work.md": "work\n" }, "on HEAD");
  await r.setRef("refs/heads/main", base);
  expect(await r.sh("merge-base", "HEAD", REMOTE_MAIN)).toBe(base);
  return r;
}

/** Bytes that are not valid UTF-8: a blob no reader can hand on as text. */
const NOT_UTF8 = Buffer.from([0xff, 0xfe, 0x00, 0x01, 0xfd]);

/**
 * A repository whose default-ref commit holds `raw` (bytes written straight
 * into the index, so they stay as given) at those paths, on top of the text
 * `files`; the work tree keeps the text version.
 */
async function repoRawBytes(
  files: Record<string, Change>,
  raw: Record<string, Buffer>,
): Promise<Repo> {
  const r = await repo(files);
  for (const [rel, bytes] of Object.entries(raw)) {
    const blob = path.join(scratch(), `raw-${rel.replace(/[^a-z0-9]/gi, "-")}`);
    fs.writeFileSync(blob, bytes);
    const id = await r.sh("hash-object", "-w", blob);
    await r.sh("update-index", "--add", "--cacheinfo", `100644,${id},${rel}`);
  }
  if (Object.keys(raw).length > 0) {
    await r.sh("commit", "-q", "--allow-empty", "-m", "raw bytes");
  }
  await r.setRef(REMOTE_MAIN, await r.head());
  return r;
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

  it("a depth-1 clone over the file protocol still gets a report: the verb measures no range", async () => {
    // A caller that measured a range would refuse a shallow repository at the
    // resolution, as a usage error with exit 2; the verb reads no range, so a
    // shallow checkout of the default branch reads like any other.
    const r = await repo(readyFiles());
    const base = scratch();
    const dir = fs.mkdtempSync(path.join(base, "shallow-"));
    await git(base, ["clone", "-q", "--depth", "1", `file://${r.dir}`, dir]);
    expect(
      (await git(dir, ["rev-parse", "--is-shallow-repository"])) === "true",
    ).toBe(true);
    const run = await doctor(["--repo", dir, "--default-ref", REMOTE_MAIN]);
    expect(run.code).toBe(1); // review_enforcement is unknown without host flags
    const report = reportOf(run);
    expect(state(report, "settings")).toBe("met");
    expect(state(report, "command_set")).toBe("met");
    expect(state(report, "approver")).toBe("met");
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
    // The reason says what happened (the request failed or its answer could
    // not be used) and never claims the host was not reached: a 500 answers.
    const why = reason(report, "review_enforcement");
    expect(why).toContain("failed or its answer could not be used");
    expect(why).not.toContain("was not reached");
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

  it("SPEC_GATE_GITHUB_TIMEOUT bounds the request: a host that never answers gives unknown", async () => {
    stub.on(RULES_PATH, { hang: "before-headers" });
    stub.on(PROTECTION_PATH, { hang: "before-headers" });
    const r = await repo(local);
    const run = await doctor(
      ["--repo", r.dir, "--default-ref", REMOTE_MAIN, ...host()],
      { GITHUB_TOKEN: TOKEN, SPEC_GATE_GITHUB_TIMEOUT: "1" },
    );
    expect(run.code).toBe(1);
    expect(state(reportOf(run), "review_enforcement")).toBe("unknown");
    // That the value of the variable is the limit is shown in check.test.ts,
    // without a wall-clock bound that a loaded machine could break.
    expect(reason(reportOf(run), "review_enforcement")).toContain("timed out");
  });

  it.each([
    ["0 (below the range)", "0"],
    ["3601 (above the range)", "3601"],
    ["not a number", "10s"],
    ["set but empty", ""],
  ])(
    "SPEC_GATE_GITHUB_TIMEOUT of %s: exit 2 that names the variable, no request",
    async (_what, value) => {
      stub.on(RULES_PATH, { json: [pullRequestRule(1)] });
      const r = await repo(local);
      const run = await doctor(
        ["--repo", r.dir, "--default-ref", REMOTE_MAIN, ...host()],
        { GITHUB_TOKEN: TOKEN, SPEC_GATE_GITHUB_TIMEOUT: value },
      );
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("SPEC_GATE_GITHUB_TIMEOUT");
      expect(stub.hits).toEqual([]);
    },
  );
});

describe("spec-gate doctor: approver", { timeout: 60_000 }, () => {
  const base = { ".spec-gate/commands.yaml": COMMANDS_OK };

  async function approverState(
    config: string | Change,
  ): Promise<{ state: string; reason: string; report: Report }> {
    const r = await repo({
      ...base,
      ".spec-gate/config.yaml": config,
    });
    const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
    const report = reportOf(run);
    return {
      state: state(report, "approver"),
      reason: reason(report, "approver"),
      report,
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
    const {
      state,
      reason: why,
      report,
    } = await approverState(
      "approval: none\napprovers: [alice]\nagent_identities: [spec-bot]\n",
    );
    expect(state).toBe("met");
    expect(why).toContain("approval: none");
    // Both reasons that name the setting end with the one true claim about it,
    // joined to the sentence before.
    const named =
      "; the settings say approval: none, so approve-check never reports an approval for such a repository";
    expect(why.endsWith(`actually uses${named}`)).toBe(true);
    expect(reason(report, "settings")).toBe(
      `.spec-gate/config.yaml at the default ref is present and valid${named}`,
    );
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
  it("not ignored: met, naming the one path that was asked", async () => {
    const r = await repo(readyFiles());
    const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
    expect(state(reportOf(run), "bindings_log")).toBe("met");
    const why = reason(reportOf(run), "bindings_log");
    expect(why).toContain("specs/spec-gate-doctor/bindings.log");
    expect(why).toContain("a rule that matches only particular spec names");
  });

  it("a token with a format character in the ignore pattern: the field is withheld, the run reports", async () => {
    const token = "ghp_abcDEF123\u200b";
    const r = await repo(
      readyFiles({ ".gitignore": `specs/*/bindings.lo[g${token}]\n` }),
    );
    const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN], {
      GITHUB_TOKEN: token,
    });
    expect(state(reportOf(run), "bindings_log")).toBe("not-met");
    expect(reason(reportOf(run), "bindings_log")).toContain(
      ".gitignore:1 (pattern (withheld: it holds GITHUB_TOKEN))",
    );
    expect(run.stdout + run.stderr).not.toContain("ghp_abcDEF123");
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
    // A directory rule such as specs/ is not undone by the advised exception
    // alone, so the reason offers removing the rule too, as propose does.
    expect(why).toContain("or remove the rule");
    expect(why).toContain("specs/spec-gate-doctor/bindings.log");
  });

  it("a rule on the whole spec directory advises removing it: a new exception alone would not help", async () => {
    const r = await repo(readyFiles({ ".gitignore": "specs/\n" }));
    const run = await doctor(["--repo", r.dir, "--default-ref", REMOTE_MAIN]);
    expect(state(reportOf(run), "bindings_log")).toBe("not-met");
    const why = reason(reportOf(run), "bindings_log");
    expect(why).toContain(".gitignore:1 (pattern specs/)");
    expect(why).toContain("or remove the rule");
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

    it.each([
      [
        "valid there, invalid or absent elsewhere",
        readyFiles({
          ".spec-gate/config.yaml": `${CONFIG_OK}specs_root: there\n`,
        }),
        { ".spec-gate/config.yaml": 'approvers: "alice"\n' },
        "met",
        "there",
      ],
      [
        "absent there, valid elsewhere",
        { ".spec-gate/config.yaml": null, ".spec-gate/commands.yaml": null },
        readyFiles({
          ".spec-gate/config.yaml": `${CONFIG_OK}specs_root: elsewhere\n`,
        }),
        "not-met",
        "specs",
      ],
    ])(
      "read at the default ref, never at HEAD, the merge base or the work tree: %s",
      async (
        _what: string,
        refFiles: Record<string, Change>,
        elsewhere: Record<string, Change>,
        expected: string,
        root: string,
      ) => {
        const r = await divergedRepo(refFiles, elsewhere);
        const run = await doctor([
          "--repo",
          r.dir,
          "--default-ref",
          REMOTE_MAIN,
        ]);
        const report = reportOf(run);
        expect(state(report, "settings")).toBe(expected);
        expect(state(report, "command_set")).toBe(expected);
        expect(state(report, "approver")).toBe(expected);
        expect(reason(report, "bindings_log")).toContain(
          ` ${root}/spec-gate-doctor/bindings.log `,
        );
      },
    );

    it.each([
      [
        "a symlinked .spec-gate/config.yaml",
        ".spec-gate/config.yaml",
        "symlink",
        "a path is not a regular file",
      ],
      [
        "a .spec-gate/config.yaml that is not valid UTF-8",
        ".spec-gate/config.yaml",
        "not-utf8",
        "a file is not valid UTF-8",
      ],
      [
        "a symlinked .spec-gate/commands.yaml",
        ".spec-gate/commands.yaml",
        "symlink",
        "a path is not a regular file",
      ],
      [
        "a .spec-gate/commands.yaml that is not valid UTF-8",
        ".spec-gate/commands.yaml",
        "not-utf8",
        "a file is not valid UTF-8",
      ],
    ])(
      "%s in the default-ref commit: the entry is unknown, never read as absent",
      async (_what: string, file: string, shape: string, cause: string) => {
        const files = readyFiles();
        const raw: Record<string, Buffer> = {};
        if (shape === "symlink") files[file] = { linkTo: "README.md" };
        else raw[file] = NOT_UTF8;
        const r = await repoRawBytes(files, raw);
        const run = await doctor([
          "--repo",
          r.dir,
          "--default-ref",
          REMOTE_MAIN,
        ]);
        const report = reportOf(run);
        const onConfig = file.endsWith("config.yaml");
        const entry = onConfig ? "settings" : "command_set";
        expect(state(report, entry)).toBe("unknown");
        // The reason names the known cause, so a symlink or an unreadable file
        // cannot be reported as an absent one.
        expect(reason(report, entry)).toContain(cause);
        // The settings file carries the approver and the spec root, so an
        // unreadable one leaves both of those entries unknown as well; the
        // command set is read on its own.
        expect(state(report, "approver")).toBe(onConfig ? "unknown" : "met");
        expect(state(report, "bindings_log")).toBe(
          onConfig ? "unknown" : "met",
        );
      },
    );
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
  /**
   * A listing of the whole checkout, `.git` included: one line per path with
   * its kind, mode, link target or the hash of its bytes, read with fs only.
   * No git command runs here, so the fingerprint can neither miss a file the
   * run left in `.git` nor refresh the index itself.
   */
  function listing(dir: string): string[] {
    const lines: string[] = [];
    const walk = (rel: string): void => {
      for (const name of fs.readdirSync(path.join(dir, rel))) {
        const relPath = rel === "" ? name : `${rel}/${name}`;
        const abs = path.join(dir, relPath);
        const st = fs.lstatSync(abs);
        if (st.isDirectory()) {
          lines.push(`d ${relPath}`);
          walk(relPath);
        } else if (st.isSymbolicLink()) {
          lines.push(`l ${relPath} ${fs.readlinkSync(abs)}`);
        } else {
          const hash = crypto
            .createHash("sha256")
            .update(fs.readFileSync(abs))
            .digest("hex");
          lines.push(`f ${relPath} ${(st.mode & 0o777).toString(8)} ${hash}`);
        }
      }
    };
    walk("");
    return lines.sort();
  }

  it("the working tree, the index, HEAD and the refs are unchanged after a full read-only run", async () => {
    stub.on(RULES_PATH, { json: [pullRequestRule(1)] });
    const r = await repo(
      readyFiles({ ".gitignore": "specs/*/bindings.log\n" }),
    );
    // The index holds stale stat data of this file, so a git command of the
    // run that refreshes the index would rewrite .git/index and show up.
    const stale = new Date("2001-01-01T00:00:00Z");
    fs.utimesSync(path.join(r.dir, "README.md"), stale, stale);
    const before = listing(r.dir);
    const run = await doctor(
      ["--repo", r.dir, "--default-ref", REMOTE_MAIN, ...host()],
      { GITHUB_TOKEN: TOKEN },
    );
    expect(run.code).toBe(1); // bindings_log is not-met
    expect(listing(r.dir)).toEqual(before);
    expect(stub.hits.every((hit) => hit.method === "GET")).toBe(true);
  });
});
