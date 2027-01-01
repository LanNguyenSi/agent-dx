/**
 * `spec-gate init --github-repo <owner>/<name> --branch <name>`: the level
 * the report proposes for `review_enforcement`, with the host and the
 * install replaced by seams.
 *
 * Without the two flags the host is never asked and the report has no
 * proposal. With them the host is asked before anything is written, the
 * token comes from the environment only and never reaches an output, and no
 * run writes `.spec-gate/config.yaml` or proposes a value for `approval`.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ENFORCEMENT_STATES, type Enforcement } from "../../src/host/index.js";
import { runInit, type InitReport } from "../../src/init/index.js";
import { proposalFor } from "../../src/init/proposal.js";
import {
  runInitCommand,
  type InitArgs,
  type InitRun,
  type InitSeams,
} from "../../src/init/verb.js";
import { TOKEN } from "../host/stub.js";
import { scratch, tree } from "./helpers.js";

const ENV = { GITHUB_TOKEN: TOKEN };
const REPO = "acme/widgets";

type Asked = Parameters<InitSeams["readEnforcement"]>[0];

/** Seams that record what they were asked: the host answers `answer`, the install is the real one. */
function seamsOf(answer: Enforcement | Error | (() => never) | string) {
  const asked: Asked[] = [];
  let installs = 0;
  const seams: InitSeams = {
    install: (options) => {
      installs += 1;
      return runInit(options);
    },
    readEnforcement: (options) => {
      asked.push(options);
      if (typeof answer === "function") return answer();
      if (answer instanceof Error) return Promise.reject(answer);
      return Promise.resolve(answer as Enforcement);
    },
  };
  return { seams, asked, installs: () => installs };
}

/** Runs the verb into a fresh directory; the token must be in no output. */
async function run(
  args: Partial<InitArgs>,
  answer: Parameters<typeof seamsOf>[0] = "enforced",
  env: Record<string, string | undefined> = ENV,
) {
  const dir = scratch();
  const made = seamsOf(answer);
  const result = await runInitCommand(
    { harness: "claude", targetDir: dir, ...args },
    env,
    made.seams,
  );
  expect(result.stdout.includes(TOKEN), "the token on stdout").toBe(false);
  expect(result.stderr.includes(TOKEN), "the token on stderr").toBe(false);
  return { ...made, dir, result };
}

type Report = InitReport & { gate_version: string };

function reportOf(result: InitRun): Report {
  expect(result.stderr).toBe("");
  const lines = result.stdout.split("\n").filter((line) => line !== "");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as Report;
}

const HOST = { githubRepo: REPO, branch: "main" };

describe("init: the proposal per answer of the host", () => {
  it("a host that enforces the review: require", async () => {
    const { result, asked } = await run(HOST, "enforced");
    expect(result.exitCode).toBe(0);
    const report = reportOf(result);
    expect(report.proposal).toEqual({
      branch: "main",
      enforcement: "enforced",
      review_enforcement: "require",
      reason: expect.stringContaining("the host enforces a review"),
    });
    expect(asked).toEqual([
      { repository: REPO, branch: "main", token: TOKEN, timeoutMs: 10_000 },
    ]);
  });

  it("a host that cannot be read: report, and the reason says what an approval no longer says", async () => {
    const { result } = await run(HOST, "unknown");
    expect(result.exitCode).toBe(0);
    const { proposal } = reportOf(result);
    expect(proposal).toMatchObject({
      branch: "main",
      enforcement: "unknown",
      review_enforcement: "report",
    });
    expect(proposal!.reason).toContain(
      "could not read whether a review is enforced",
    );
    expect(proposal!.reason).toContain("review-enforcement-unverified");
    expect(proposal!.reason).toContain(
      "no longer says that the host refuses a merge without a review",
    );
  });

  it("readable rules without a review: require, and the reason says a review rule is needed", async () => {
    const { result } = await run(HOST, "not-enforced");
    expect(result.exitCode).toBe(0);
    const { proposal } = reportOf(result);
    expect(proposal).toMatchObject({
      enforcement: "not-enforced",
      review_enforcement: "require",
    });
    expect(proposal!.reason).toContain("a review rule is needed");
    expect(proposal!.reason).toContain("report would change nothing");
  });

  it("every state has a level and a reason of its own, and only unknown proposes report", () => {
    const proposals = ENFORCEMENT_STATES.map((state) =>
      proposalFor("main", state),
    );
    expect(proposals.map((p) => [p.enforcement, p.review_enforcement])).toEqual(
      [
        ["enforced", "require"],
        ["not-enforced", "require"],
        ["unknown", "report"],
      ],
    );
    expect(new Set(proposals.map((p) => p.reason)).size).toBe(3);
    for (const p of proposals) expect(p.reason.length).toBeGreaterThan(40);
  });

  it("the proposal names the branch that was asked about and passes --api-url on", async () => {
    const { result, asked } = await run(
      { githubRepo: REPO, branch: "release/1.x", apiUrl: "https://ghe.test" },
      "unknown",
    );
    expect(reportOf(result).proposal!.branch).toBe("release/1.x");
    expect(asked).toEqual([
      {
        repository: REPO,
        branch: "release/1.x",
        token: TOKEN,
        timeoutMs: 10_000,
        apiUrl: "https://ghe.test",
      },
    ]);
  });

  it("the proposal stands after the targets and before gate_version, and changes nothing else of the report", async () => {
    const plain = await run({});
    const proposed = await run(HOST, "unknown");
    const a = reportOf(plain.result);
    const b = reportOf(proposed.result);
    expect(Object.keys(b)).toEqual([
      "schema",
      "ok",
      "status",
      "targets",
      "proposal",
      "gate_version",
    ]);
    const rest: Partial<Report> = { ...b };
    delete rest.proposal;
    expect(rest).toEqual(a);
  });

  it("the exit code is the one of the install, whatever is proposed", async () => {
    for (const state of ENFORCEMENT_STATES) {
      const dir = scratch();
      const first = seamsOf(state);
      const args = { harness: "claude", targetDir: dir, ...HOST };
      expect((await runInitCommand(args, ENV, first.seams)).exitCode).toBe(0);
      // A file that differs is conflicted: exit 1, with the proposal still there.
      fs.appendFileSync(
        path.join(dir, ".claude/skills/spec-gate/SKILL.md"),
        "edited\n",
      );
      const second = await runInitCommand(args, ENV, seamsOf(state).seams);
      expect(second.exitCode).toBe(1);
      const report = reportOf(second);
      expect(report.ok).toBe(false);
      expect(report.proposal!.enforcement).toBe(state);
    }
  });
});

describe("init without the host flags", () => {
  it("never asks the host, reads no token and reports no proposal", async () => {
    const { result, asked, installs } = await run({}, () => {
      throw new Error("the host was asked");
    });
    expect(asked).toEqual([]);
    expect(installs()).toBe(1);
    expect(result.exitCode).toBe(0);
    const report = reportOf(result);
    expect(Object.keys(report)).not.toContain("proposal");
    expect(Object.keys(report)).toEqual([
      "schema",
      "ok",
      "status",
      "targets",
      "gate_version",
    ]);
  });

  it("is the same with and without a token in the environment", async () => {
    const withToken = await run({}, "unknown", ENV);
    const without = await run({}, "unknown", {});
    expect(reportOf(withToken.result)).toEqual(reportOf(without.result));
    expect(withToken.asked).toEqual([]);
    expect(without.asked).toEqual([]);
  });

  it("a refusal of the install is the line it always was", async () => {
    const { result, asked } = await run({ harness: "claude,nope" });
    expect(asked).toEqual([]);
    expect(result).toEqual({
      exitCode: 2,
      stdout: "",
      stderr:
        "spec-gate: init: unknown_harness: --harness takes all, or a comma separated list of claude, codex and opencode\n",
    });
  });
});

describe("init: host flags that do not fit", () => {
  it.each([
    ["--github-repo alone", { githubRepo: REPO }],
    ["--branch alone", { branch: "main" }],
    ["--api-url alone", { apiUrl: "https://ghe.test" }],
    ["--github-repo with --api-url", { githubRepo: REPO, apiUrl: "https://x" }],
    ["--branch with --api-url", { branch: "main", apiUrl: "https://x" }],
  ])(
    "%s: refused, the host is not asked and nothing is written",
    async (_what, args) => {
      const { result, asked, installs, dir } = await run(args);
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(
        /^spec-gate: init: host_flags_incomplete: --github-repo and --branch are given together/,
      );
      expect(asked).toEqual([]);
      expect(installs()).toBe(0);
      expect(tree(dir)).toEqual([]);
    },
  );

  it.each([
    ["no variable", {}],
    ["an empty variable", { GITHUB_TOKEN: "" }],
    ["a token under another name", { GH_TOKEN: TOKEN }],
    ["whitespace only", { GITHUB_TOKEN: " \t\r\n" }],
  ])(
    "no token (%s): refused, the host is not asked and nothing is written",
    async (_what, env) => {
      const { result, asked, installs, dir } = await run(HOST, "enforced", env);
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(
        /^spec-gate: init: token_missing: --github-repo needs a token in the environment variable GITHUB_TOKEN/,
      );
      expect(asked).toEqual([]);
      expect(installs()).toBe(0);
      expect(tree(dir)).toEqual([]);
    },
  );
});

describe("init: the token and the time limit as the environment holds them", () => {
  it.each([
    ["leading spaces", `  ${TOKEN}`],
    ["a trailing line break", `${TOKEN}\n`],
    ["a trailing CRLF", `${TOKEN}\r\n`],
  ])(
    "%s around GITHUB_TOKEN: the host gets the token as if it had none",
    async (_what, raw) => {
      const { result, asked } = await run(HOST, "enforced", {
        GITHUB_TOKEN: raw,
      });
      expect(result.exitCode).toBe(0);
      expect(asked.map((o) => o.token)).toEqual([TOKEN]);
    },
  );

  it.each([
    ["unset: 10 seconds", {}, 10_000],
    ["a value", { SPEC_GATE_GITHUB_TIMEOUT: "25" }, 25_000],
    [
      "the git setting does not set it",
      { SPEC_GATE_GIT_TIMEOUT: "99" },
      10_000,
    ],
  ])("the time limit of a request, %s", async (_what, extra, timeoutMs) => {
    const { result, asked } = await run(HOST, "enforced", { ...ENV, ...extra });
    expect(result.exitCode).toBe(0);
    expect(asked.map((o) => o.timeoutMs)).toEqual([timeoutMs]);
  });

  it.each([[""], ["3601"]])(
    "refuses SPEC_GATE_GITHUB_TIMEOUT=%j, naming the variable and not the value; the host is not asked and nothing is written",
    async (raw) => {
      const { result, asked, installs, dir } = await run(HOST, "enforced", {
        ...ENV,
        SPEC_GATE_GITHUB_TIMEOUT: raw,
      });
      expect(result).toEqual({
        exitCode: 2,
        stdout: "",
        stderr:
          "spec-gate: init: host_failed: SPEC_GATE_GITHUB_TIMEOUT must be a whole number of seconds from 1 to 3600, written in plain decimal digits; nothing was written\n",
      });
      expect(asked).toEqual([]);
      expect(installs()).toBe(0);
      expect(tree(dir)).toEqual([]);
    },
  );
});

describe("init: what the install would refuse is refused before the host is asked", () => {
  it("an unknown harness: the line of the install, the host never asked, nothing written", async () => {
    const { result, asked, installs, dir } = await run({
      ...HOST,
      harness: "bogus",
    });
    expect(result).toEqual({
      exitCode: 2,
      stdout: "",
      stderr:
        "spec-gate: init: unknown_harness: --harness takes all, or a comma separated list of claude, codex and opencode\n",
    });
    expect(asked).toEqual([]);
    expect(installs()).toBe(0);
    expect(tree(dir)).toEqual([]);
  });

  it("a target directory that does not exist: refused, the host never asked", async () => {
    const missing = path.join(scratch(), "missing");
    const { result, asked, installs } = await run({
      ...HOST,
      targetDir: missing,
    });
    expect(result).toEqual({
      exitCode: 2,
      stdout: "",
      stderr:
        "spec-gate: init: target_not_found: the target directory does not exist\n",
    });
    expect(asked).toEqual([]);
    expect(installs()).toBe(0);
    expect(fs.existsSync(missing)).toBe(false);
  });

  it("an empty target directory name: refused, the host never asked", async () => {
    const { result, asked } = await run({ ...HOST, targetDir: "" });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/^spec-gate: init: empty_target_dir: /);
    expect(asked).toEqual([]);
  });

  it("the same two refusals without a token: the input is named, not the token", async () => {
    const { result, asked } = await run(
      { ...HOST, harness: "bogus" },
      "enforced",
      {},
    );
    expect(result.stderr).toMatch(/^spec-gate: init: unknown_harness: /);
    expect(asked).toEqual([]);
  });
});

describe("init: a host that does not answer", () => {
  it("a failed request: refused with the adapter's text, and nothing is written", async () => {
    const { result, installs, dir } = await run(
      HOST,
      new Error(
        "github: GET /repos/acme/widgets/rules/branches/main answered 500",
      ),
    );
    expect(result).toEqual({
      exitCode: 2,
      stdout: "",
      stderr:
        "spec-gate: init: host_failed: github: GET /repos/acme/widgets/rules/branches/main answered 500; nothing was written\n",
    });
    expect(installs()).toBe(0);
    expect(tree(dir)).toEqual([]);
  });

  it("an option the adapter refuses at once: refused the same way", async () => {
    const { result, installs } = await run(HOST, () => {
      throw new Error("github: repository must be <owner>/<name>");
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe(
      "spec-gate: init: host_failed: github: repository must be <owner>/<name>; nothing was written\n",
    );
    expect(installs()).toBe(0);
  });

  it("something thrown that is no error: its text, and nothing is written", async () => {
    const { result, installs } = await run(HOST, () => {
      throw "no answer";
    });
    expect(result.stderr).toBe(
      "spec-gate: init: host_failed: no answer; nothing was written\n",
    );
    expect(installs()).toBe(0);
  });

  it.each([["maybe"], [""], ["ENFORCED"], ["report"]])(
    "an answer that is no enforcement state (%j): refused, no level is made up",
    async (answer) => {
      const { result, installs, dir } = await run(HOST, answer);
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(
        "spec-gate: init: host_failed: the host adapter returned no enforcement state; nothing was written\n",
      );
      expect(installs()).toBe(0);
      expect(tree(dir)).toEqual([]);
    },
  );
});

describe("init: the token and the settings", () => {
  it("an error text that holds the token is withheld as a whole", async () => {
    const dir = scratch();
    const { seams } = seamsOf(new Error(`github: denied for ${TOKEN}`));
    const result = await runInitCommand(
      { harness: "claude", targetDir: dir, ...HOST },
      ENV,
      seams,
    );
    expect(result).toEqual({
      exitCode: 2,
      stdout: "",
      stderr:
        "spec-gate: init: output_withheld: an output held the token and was withheld; nothing is reported, and nothing was written\n",
    });
    // The run ended before the install.
    expect(tree(dir)).toEqual([]);
  });

  it("a report that would hold the token is withheld too", async () => {
    const dir = scratch();
    const seams: InitSeams = {
      readEnforcement: () => Promise.resolve("enforced"),
      install: (options) => {
        const outcome = runInit(options);
        if (!outcome.ok) return outcome;
        return {
          ok: true,
          report: { ...outcome.report, warnings: [`seen ${TOKEN}`] },
        };
      },
    };
    const result = await runInitCommand(
      { harness: "claude", targetDir: dir, ...HOST },
      ENV,
      seams,
    );
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    // The install ran before the output was withheld, and the line says so.
    expect(result.stderr).toBe(
      "spec-gate: init: output_withheld: an output held the token and was withheld; nothing is reported, and files may have been written\n",
    );
    expect(result.stderr.includes(TOKEN)).toBe(false);
    expect(tree(dir)).not.toEqual([]);
  });

  // A token with a format character: the printed line escapes it, and a text
  // masked earlier holds "?" in its place.
  it.each([
    ["as it is", "ghp_abc\u200bDEF"],
    ["masked", "ghp_abc?DEF"],
  ])(
    "a report that holds such a token %s is withheld",
    async (_label, seen) => {
      const dir = scratch();
      const seams: InitSeams = {
        readEnforcement: () => Promise.resolve("enforced"),
        install: (options) => {
          const outcome = runInit(options);
          if (!outcome.ok) return outcome;
          return {
            ok: true,
            report: { ...outcome.report, warnings: [`seen ${seen}`] },
          };
        },
      };
      const result = await runInitCommand(
        { harness: "claude", targetDir: dir, ...HOST },
        { GITHUB_TOKEN: "ghp_abc\u200bDEF" },
        seams,
      );
      expect([result.exitCode, result.stdout]).toEqual([2, ""]);
      expect(result.stderr).toContain("output_withheld");
    },
  );

  it.each(ENFORCEMENT_STATES.map((state) => [state] as const))(
    "host says %s: no settings file is written and no value for approval is proposed",
    async (state) => {
      const { result, dir } = await run({ ...HOST, harness: "all" }, state);
      const report = reportOf(result);
      expect(Object.keys(report.proposal!)).toEqual([
        "branch",
        "enforcement",
        "review_enforcement",
        "reason",
      ]);
      expect(result.stdout).not.toMatch(/approval\s*:\s*none|"approval"/);
      expect(fs.existsSync(path.join(dir, ".spec-gate"))).toBe(false);
      expect(tree(dir).filter((entry) => entry.includes("config"))).toEqual([]);
      expect(report.targets.map((t) => t.path).join("\n")).not.toContain(
        ".spec-gate",
      );
    },
  );
});
