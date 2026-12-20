/**
 * `SPEC_GATE_GIT_TIMEOUT` through the built CLI, for the verbs that start
 * git other than the two intake verbs (their cases are in `intake.test.ts` and
 * `timeout-calls.test.ts`): a refused value stops the verb with exit 2 before
 * its first git call, and a valid one is the limit of its git calls.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runBounded } from "../canonical/helpers.js";
import { STATIC_PLAN, plainHistory, specFiles } from "../lint/git-helpers.js";
import { VALID_SPEC_DIR, scratch, specDir } from "../lint/helpers.js";

const cliPath = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const REAL_GIT = fs.realpathSync(
  ["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"].find((p) =>
    fs.existsSync(p),
  )!,
);
const SHA = "0123456789abcdef0123456789abcdef01234567";

/** A `git` first on PATH that logs each call, then runs the real one or hangs. */
function shim(): { dir: string; log: string } {
  const dir = fs.mkdtempSync(path.join(scratch(), "shim-"));
  const log = path.join(dir, "calls.log");
  fs.writeFileSync(
    path.join(dir, "git"),
    [
      "#!/bin/sh",
      `echo "$@" >> "${log}"`,
      'if [ -n "$SHIM_SLEEP" ]; then exec sleep "$SHIM_SLEEP"; fi',
      `exec "${REAL_GIT}" "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return { dir, log };
}

async function cli(
  args: string[],
  env: Record<string, string>,
  shimDir?: string,
) {
  const base = { ...process.env };
  delete base["SPEC_GATE_GIT_TIMEOUT"];
  const run = await runBounded(process.execPath, [cliPath, ...args], {
    env: {
      ...base,
      ...(shimDir === undefined
        ? {}
        : { PATH: `${shimDir}${path.delimiter}${base["PATH"] ?? ""}` }),
      ...env,
    },
    timeoutMs: 30_000,
  });
  if (run.timedOut) throw new Error(`spec-gate ${args.join(" ")} hung`);
  return { code: run.code ?? 1, stdout: run.stdout, stderr: run.stderr };
}

/** Every verb that can start git, with the arguments that get it past parsing. */
const GIT_VERBS: Record<string, string[]> = {
  digest: ["digest", "specs/s1"],
  lint: ["lint", "specs/s1"],
  propose: ["propose", "specs/s1"],
  bind: ["bind", "specs/s1", "TP-1", "--status", "new"],
  answer: [
    "answer",
    "specs/s1",
    "QN-1",
    "--channel",
    "file",
    "--author",
    "x",
    "--answer",
    "y",
  ],
  "coldread archive": ["coldread", "archive", "specs/s1"],
  "repo-check": ["repo-check", "--repo", "."],
  doctor: [
    "doctor",
    "--repo",
    ".",
    "--default-ref",
    "refs/remotes/origin/main",
  ],
  export: ["export", "specs/s1"],
  closure: [
    "closure",
    "specs/s1",
    "--repo",
    ".",
    "--default-ref",
    "refs/remotes/origin/main",
    "--start",
    SHA,
  ],
  drift: [
    "drift",
    "specs/s1",
    "--repo",
    ".",
    "--default-ref",
    "refs/remotes/origin/main",
    "--to",
    SHA,
  ],
  "plan-evidence": [
    "plan-evidence",
    "specs/s1",
    "--phase",
    "baseline",
    "--repo",
    ".",
    "--default-ref",
    "refs/remotes/origin/main",
  ],
  "approve-check": [
    "approve-check",
    "specs/s1",
    "--repo",
    ".",
    "--default-ref",
    "refs/remotes/origin/main",
    "--github-repo",
    "owner/name",
    "--pr",
    "1",
  ],
};

const REFUSAL =
  "SPEC_GATE_GIT_TIMEOUT must be a whole number of seconds from 1 to 3600, written in plain decimal digits";

const REFUSED = ["", "abc", "0", "3601", " 45", "45 ", "1.5"];

describe("a refused SPEC_GATE_GIT_TIMEOUT stops every verb that starts git, before its first git call", () => {
  for (const [verb, args] of Object.entries(GIT_VERBS)) {
    it(`${verb}: exit 2, a message that names the setting, no git started`, async () => {
      const { dir, log } = shim();
      for (const value of REFUSED) {
        const run = await cli(args, { SPEC_GATE_GIT_TIMEOUT: value }, dir);
        const label = `${verb} with ${JSON.stringify(value)}`;
        expect(run.code, label).toBe(2);
        expect(run.stdout, label).toBe("");
        // exactly one line: the verb did not run on after the refusal
        expect(run.stderr, label).toBe(`spec-gate: ${REFUSAL}\n`);
        if (value.trim() !== "") {
          expect(run.stderr.replace("1 to 3600", ""), label).not.toContain(
            value,
          );
        }
        expect(fs.existsSync(log), label).toBe(false);
      }
    });
  }

  it("the same verbs run on with the variable unset, and with a valid value (lint of a spec directory)", async () => {
    const { dir, log } = shim();
    const unset = await cli(["lint", VALID_SPEC_DIR], {}, dir);
    expect(unset.code).toBe(0);
    for (const value of ["1", "45", "3600"]) {
      const run = await cli(
        ["lint", VALID_SPEC_DIR],
        { SPEC_GATE_GIT_TIMEOUT: value },
        dir,
      );
      expect(run.code, value).toBe(0);
      expect(run.stdout, value).toBe(unset.stdout);
    }
    expect(fs.existsSync(log)).toBe(false);
  });
});

describe("a valid SPEC_GATE_GIT_TIMEOUT is the limit of the git calls of a verb that has no flag", () => {
  /** A repository with a committed spec, and a git that hangs for a minute. */
  async function hanging() {
    const { repo, c1 } = await plainHistory();
    await repo.commit(
      specFiles({ base: c1, ref: c1, plan: STATIC_PLAN, repo }),
      "spec",
    );
    return { repo, ...shim() };
  }

  it("digest: a git that hangs is stopped after the limit, and the message names the limit and the setting", async () => {
    const { repo, dir, log } = await hanging();
    const run = await cli(
      ["digest", repo.spec, "--repo", repo.dir],
      { SPEC_GATE_GIT_TIMEOUT: "1", SHIM_SLEEP: "60" },
      dir,
    );
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("git-failed");
    expect(run.stderr).toContain("within 1 seconds");
    expect(run.stderr).toContain("SPEC_GATE_GIT_TIMEOUT");
    expect(run.stderr).not.toContain(repo.dir);
    // the first call hung and ended the verb
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("lint with git rules: a git that hangs ends the run through the timeout path with exit 2", async () => {
    const { repo, dir, log } = await hanging();
    const run = await cli(
      [
        "lint",
        repo.spec,
        "--repo",
        repo.dir,
        "--default-ref",
        "refs/remotes/origin/main",
      ],
      { SPEC_GATE_GIT_TIMEOUT: "1", SHIM_SLEEP: "60" },
      dir,
    );
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    // the lint maps a git failure to one fixed line
    expect(run.stderr).toBe("spec-gate: git could not be read\n");
    // the first call hung and ended the run: no second git call followed
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
  });
});

describe("a verb that starts no git ignores SPEC_GATE_GIT_TIMEOUT", () => {
  // The cheapest invocation of each: a valid spec directory or a refusal that
  // comes before any git. Each runs once without the variable and once with a
  // value every git verb refuses; the two runs must not differ.
  // eslint-disable-next-line no-unused-vars
  const VERBS: Record<string, (fixture: string) => string[]> = {
    triage: (d) => ["triage", d],
    status: (d) => ["status", d],
    questions: (d) => ["questions", d],
    "lint-ack": (d) => ["lint-ack", d, "no-such-rule", "X", "--reason", "r"],
    "source-lines": (d) => ["source-lines", d],
    init: (d) => ["init", "--target-dir", path.join(d, "no-such-target-dir")],
  };

  for (const [verb, argsFor] of Object.entries(VERBS)) {
    it(`${verb}: the same exit code, stdout and stderr with an invalid value as without it`, async () => {
      const { dir, log } = shim();
      const args = argsFor(specDir());
      const unset = await cli(args, {}, dir);
      for (const value of ["abc", ""]) {
        const run = await cli(args, { SPEC_GATE_GIT_TIMEOUT: value }, dir);
        const label = `${verb} with ${JSON.stringify(value)}`;
        expect(run.code, label).toBe(unset.code);
        expect(run.stdout, label).toBe(unset.stdout);
        expect(run.stderr, label).toBe(unset.stderr);
        expect(run.stderr, label).not.toContain("SPEC_GATE_GIT_TIMEOUT");
      }
      expect(fs.existsSync(log), verb).toBe(false);
    });
  }
});
