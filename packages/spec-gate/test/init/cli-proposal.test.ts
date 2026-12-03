/**
 * `spec-gate init --github-repo <owner>/<name> --branch <name>` through the
 * built command, against a stub of the GitHub API on a loopback port: what
 * the report proposes for `review_enforcement`, that the run without the
 * flags asks nothing, and that the token is in no output. No test talks to
 * the real API.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runBounded, type Run } from "../canonical/helpers.js";
import {
  P,
  PROTECTION_PATH,
  protectionJson,
  pullRequestRule,
  REPOSITORY,
  RULES_PATH,
  Stub,
  TOKEN,
} from "../host/stub.js";
import { PKG_DIR, scratch, tree } from "./helpers.js";

const CLI = path.join(PKG_DIR, "dist/cli.js");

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

/** Runs `spec-gate init` with `args`; the token must be in no output. */
async function init(
  args: string[],
  env: Record<string, string | undefined> = { GITHUB_TOKEN: TOKEN },
): Promise<Run> {
  // The token of the suite only: one the caller's environment holds is dropped.
  const clean = { ...process.env };
  delete clean["GITHUB_TOKEN"];
  const run = await runBounded(process.execPath, [CLI, "init", ...args], {
    env: { ...clean, ...env },
    timeoutMs: 30_000,
  });
  expect(run.timedOut).toBe(false);
  expect(run.stdout.includes(TOKEN), "the token on stdout").toBe(false);
  expect(run.stderr.includes(TOKEN), "the token on stderr").toBe(false);
  return run;
}

/** The host flags for `main` of the stub's repository. */
const host = (branch = "main"): string[] => [
  "--github-repo",
  REPOSITORY,
  "--branch",
  branch,
  "--api-url",
  stub.url,
];

interface Proposal {
  branch: string;
  enforcement: string;
  review_enforcement: string;
  reason: string;
}

function reportOf(run: Run): { ok: boolean; proposal?: Proposal } {
  expect(run.stderr).toBe("");
  const lines = run.stdout.split("\n").filter((line) => line !== "");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as { ok: boolean; proposal?: Proposal };
}

const paths = (): string[] => stub.hits.map((hit) => hit.path);

describe("spec-gate init with the host flags", { timeout: 60_000 }, () => {
  it("a ruleset that requires a review: proposes require, from one request", async () => {
    stub.on(RULES_PATH, { json: [pullRequestRule(1)] });
    const dir = scratch();
    const run = await init(["-t", dir, ...host()]);
    expect(run.code).toBe(0);
    expect(reportOf(run).proposal).toMatchObject({
      branch: "main",
      enforcement: "enforced",
      review_enforcement: "require",
    });
    expect(paths()).toEqual([RULES_PATH]);
    expect(stub.hits.every((hit) => hit.method === "GET")).toBe(true);
  });

  it("rulesets and protection both unreadable: proposes report", async () => {
    stub.on(RULES_PATH, { status: 403, json: { message: "Forbidden" } });
    stub.on(PROTECTION_PATH, { status: 404, json: { message: "Not Found" } });
    const dir = scratch();
    const run = await init(["-t", dir, ...host()]);
    expect(run.code).toBe(0);
    const { proposal } = reportOf(run);
    expect(proposal).toMatchObject({
      enforcement: "unknown",
      review_enforcement: "report",
    });
    expect(proposal!.reason).toContain("review-enforcement-unverified");
    expect(paths()).toEqual([RULES_PATH, PROTECTION_PATH]);
  });

  it("readable rules and protection without a review: proposes require and says a review rule is needed", async () => {
    stub.on(RULES_PATH, { json: [{ type: "deletion" }] });
    stub.on(PROTECTION_PATH, { json: protectionJson() });
    const dir = scratch();
    const run = await init(["-t", dir, ...host()]);
    expect(run.code).toBe(0);
    const { proposal } = reportOf(run);
    expect(proposal).toMatchObject({
      enforcement: "not-enforced",
      review_enforcement: "require",
    });
    expect(proposal!.reason).toContain("a review rule is needed");
  });

  it("no ruleset and no classic protection (rules [] and protection 404): unknown, so report, and the reason says that an unprotected branch reads this way", async () => {
    stub.on(RULES_PATH, { json: [] });
    stub.on(PROTECTION_PATH, {
      status: 404,
      json: { message: "Branch not protected" },
    });
    const dir = scratch();
    const run = await init(["-t", dir, ...host()]);
    expect(run.code).toBe(0);
    const { proposal } = reportOf(run);
    expect(proposal).toMatchObject({
      enforcement: "unknown",
      review_enforcement: "report",
    });
    expect(proposal!.reason).toContain(
      "the branch has no ruleset and no classic protection at all, which reads the same way",
    );
    expect(proposal!.reason).toContain(
      "A ruleset that requires an approving review is readable with any token that can read the repository and keeps require working",
    );
    expect(paths()).toEqual([RULES_PATH, PROTECTION_PATH]);
  });

  it("rulesets unreadable and a readable protection without a requirement (rules 403): unknown, so report", async () => {
    stub.on(RULES_PATH, { status: 403, json: { message: "Forbidden" } });
    stub.on(PROTECTION_PATH, { json: protectionJson() });
    const dir = scratch();
    const run = await init(["-t", dir, ...host()]);
    expect(run.code).toBe(0);
    expect(reportOf(run).proposal).toMatchObject({
      enforcement: "unknown",
      review_enforcement: "report",
    });
    expect(paths()).toEqual([RULES_PATH, PROTECTION_PATH]);
  });

  it.each([
    [
      "an unknown harness",
      () => ["-H", "bogus", "-t", scratch()],
      "unknown_harness",
    ],
    [
      "a target directory that does not exist",
      () => ["-t", path.join(scratch(), "missing")],
      "target_not_found",
    ],
  ])(
    "%s with the host flags: refused before any request is sent",
    async (_what, args, code) => {
      stub.on(RULES_PATH, { json: [pullRequestRule(1)] });
      const run = await init([...args(), ...host()]);
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr.startsWith(`spec-gate: init: ${code}: `)).toBe(true);
      expect(stub.hits).toEqual([]);
    },
  );

  it("asks about the branch it was given, and about no pull request", async () => {
    stub.on(`${P}/rules/branches/release/1.x`, { json: [pullRequestRule(2)] });
    const dir = scratch();
    const run = await init(["-t", dir, ...host("release/1.x")]);
    expect(run.code).toBe(0);
    expect(reportOf(run).proposal).toMatchObject({
      branch: "release/1.x",
      review_enforcement: "require",
    });
    expect(paths()).toEqual([`${P}/rules/branches/release/1.x`]);
  });

  it("installs the files as without the flags and writes no settings file", async () => {
    stub.on(RULES_PATH, { status: 404, json: { message: "Not Found" } });
    stub.on(PROTECTION_PATH, { status: 403, json: { message: "Forbidden" } });
    const plain = scratch();
    const proposed = scratch();
    expect((await init(["-H", "all", "-t", plain], {})).code).toBe(0);
    const run = await init(["-H", "all", "-t", proposed, ...host()]);
    expect(run.code).toBe(0);
    expect(reportOf(run).proposal!.review_enforcement).toBe("report");
    expect(tree(proposed)).toEqual(tree(plain));
    expect(fs.existsSync(path.join(proposed, ".spec-gate"))).toBe(false);
    expect(run.stdout).not.toMatch(/approval\s*:\s*none|"approval"/);
  });

  it("a host that fails: exit 2, one line on stderr, nothing on stdout and nothing written", async () => {
    stub.on(RULES_PATH, { status: 500, json: { message: "Server Error" } });
    const dir = scratch();
    const run = await init(["-t", dir, ...host()]);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toBe(
      `spec-gate: init: host_failed: github: GET ${RULES_PATH} answered 500; nothing was written\n`,
    );
    expect(tree(dir)).toEqual([]);
  });

  it.each([
    ["a repository that is no <owner>/<name>", ["--github-repo", "acme"]],
    ["a branch that is no branch name", ["--branch", "a..b/../c d"]],
  ])(
    "%s: exit 2, the host is not asked, nothing written",
    async (_what, over) => {
      const dir = scratch();
      const run = await init(["-t", dir, ...host(), ...over]);
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr).toMatch(/^spec-gate: init: host_failed: github: /);
      expect(run.stderr.trimEnd().split("\n")).toHaveLength(1);
      expect(stub.hits).toEqual([]);
      expect(tree(dir)).toEqual([]);
    },
  );

  it("without a token: exit 2, the host is not asked, nothing written", async () => {
    const dir = scratch();
    const run = await init(["-t", dir, ...host()], {});
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toMatch(/^spec-gate: init: token_missing: /);
    expect(stub.hits).toEqual([]);
    expect(tree(dir)).toEqual([]);
  });

  it.each([
    ["--github-repo without --branch", () => ["--github-repo", REPOSITORY]],
    ["--branch without --github-repo", () => ["--branch", "main"]],
    ["--api-url alone", () => ["--api-url", stub.url]],
  ])("%s: exit 2, nothing asked and nothing written", async (_what, flags) => {
    const dir = scratch();
    const run = await init(["-t", dir, ...flags()]);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toMatch(/^spec-gate: init: host_flags_incomplete: /);
    expect(stub.hits).toEqual([]);
    expect(tree(dir)).toEqual([]);
  });
});

describe("spec-gate init without the host flags", { timeout: 60_000 }, () => {
  it("has no proposal in its report, with a token in the environment or without", async () => {
    for (const env of [{ GITHUB_TOKEN: TOKEN }, {}]) {
      const dir = scratch();
      const run = await init(["-t", dir], env);
      expect(run.code).toBe(0);
      const report = reportOf(run);
      expect(Object.keys(report)).toEqual([
        "schema",
        "ok",
        "status",
        "targets",
        "gate_version",
      ]);
    }
    expect(stub.hits).toEqual([]);
  });

  it("the help names the two flags and where the token comes from", async () => {
    const run = await runBounded(process.execPath, [CLI, "help", "init"], {
      timeoutMs: 30_000,
    });
    expect(run.code).toBe(0);
    const help = run.stdout.replace(/\s+/g, " ");
    expect(help).toContain("--github-repo <owner/name>");
    expect(help).toContain("--branch <name>");
    expect(help).toContain("--api-url <url>");
    expect(help).toContain("GITHUB_TOKEN");
    expect(help).not.toContain("--token");
  });
});
