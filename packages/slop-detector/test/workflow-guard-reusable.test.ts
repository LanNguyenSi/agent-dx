// The pin and input check of the reusable workflow
// `.github/workflows/workflow-guard.yml`: the shell text of its first step is
// read from the workflow file and run the way GitHub runs `shell: bash`. This
// proves the shell logic, not the values GitHub puts into `job.workflow_*`.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import YAML from "yaml";

const workflow = YAML.parse(
  fs.readFileSync(
    fileURLToPath(
      new URL("../../../.github/workflows/workflow-guard.yml", import.meta.url),
    ),
    "utf8",
  ),
);
const job = workflow.jobs["workflow-guard"];
const STEP = "Validate ref and config inputs";
const step = job.steps.find((s: { name?: string }) => s.name === STEP);

const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const REPO = "LanNguyenSi/agent-dx";
const refOf = (pin: string, repo = REPO) =>
  `${repo}/.github/workflows/workflow-guard.yml@${pin}`;

const pinned: Record<string, string> = {
  INPUT_REF: "",
  INPUT_CONFIG: "",
  PINNED_SHA: SHA,
  PINNED_REPO: REPO,
  PINNED_REF: refOf(SHA),
};

// GitHub writes the text to a file and runs that file.
let dir: string;
let script: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-guard-"));
  script = path.join(dir, "step.sh");
  fs.writeFileSync(script, step.run);
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function runStep(over: Record<string, string>) {
  return spawnSync(
    "bash",
    ["--noprofile", "--norc", "-eo", "pipefail", script],
    {
      // Nothing of the test runner's environment but PATH, to find bash.
      env: { PATH: process.env.PATH, ...pinned, ...over },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
}

const NO_SHA = "is empty, so the pin cannot be verified";
const BAD_SHA = "job.workflow_sha is not a 40-character lowercase hex";
const BAD_REPO = "job.workflow_repository is empty or not an owner/name pair";
const BAD_REF = "input 'ref' must be a full 40-character lowercase hex";
const OTHER_REF = "input 'ref' does not equal the commit";
const BAD_PIN = "was not called with a full 40-hex commit SHA";
const BAD_CONFIG = "input 'config' must be a relative path";

describe("workflow-guard reusable workflow: Validate ref and config inputs", () => {
  it("runs first, under bash, on the values GitHub gives the called workflow", () => {
    expect(job.steps[0].name).toBe(STEP);
    expect(job.defaults.run.shell).toBe("bash");
    // No `if`, `continue-on-error` or `shell` that would weaken the refusal.
    expect(Object.keys(step).sort()).toEqual(["env", "name", "run"]);
    expect(step.env).toEqual({
      INPUT_REF: "${{ inputs.ref }}",
      INPUT_CONFIG: "${{ inputs.config }}",
      PINNED_SHA: "${{ job.workflow_sha }}",
      PINNED_REPO: "${{ job.workflow_repository }}",
      PINNED_REF: "${{ job.workflow_ref }}",
    });
    // No later step may run, or hide a failure, after a refusal.
    for (const later of job.steps.slice(1)) {
      expect(later).not.toHaveProperty("if");
      expect(later).not.toHaveProperty("continue-on-error");
    }
  });

  it.each<[string, Record<string, string>]>([
    ["a full commit pin", {}],
    ["a full commit pin with the matching ref", { INPUT_REF: SHA }],
    ["a config path", { INPUT_CONFIG: "config/slop..v2.yml" }],
  ])("passes %s", (_name, env) => {
    const res = runStep(env);
    expect(res.stdout).not.toContain("::error");
    expect(res.status).toBe(0);
  });

  it.each<[string, Record<string, string>, string]>([
    ["a branch pin", { PINNED_REF: refOf("refs/heads/master") }, BAD_PIN],
    ["a tag pin", { PINNED_REF: refOf("refs/tags/v1") }, BAD_PIN],
    [
      "a branch named like a commit pin",
      { PINNED_REF: refOf(`refs/heads/x@${SHA}`) },
      BAD_PIN,
    ],
    ["text after the commit", { PINNED_REF: refOf(`${SHA}-x`) }, BAD_PIN],
    [
      "a workflow file in a subdirectory",
      { PINNED_REF: `${REPO}/.github/workflows/sub/x.yml@${SHA}` },
      BAD_PIN,
    ],
    ["a pin of another commit", { PINNED_REF: refOf(OTHER_SHA) }, BAD_PIN],
    [
      "a foreign repository",
      { PINNED_REF: refOf(SHA, "someone/else") },
      BAD_PIN,
    ],
    [
      "a workflow ref without a repository",
      { PINNED_REF: `workflow-guard.yml@${SHA}` },
      BAD_PIN,
    ],
    ["an empty commit", { PINNED_SHA: "" }, NO_SHA],
    ["a non-hex commit", { PINNED_SHA: "g".repeat(40) }, BAD_SHA],
    ["an empty repository", { PINNED_REPO: "" }, BAD_REPO],
    ["a repository without an owner", { PINNED_REPO: "agent-dx" }, BAD_REPO],
    [
      "a repository with a third path segment",
      { PINNED_REPO: `${REPO}/x`, PINNED_REF: refOf(SHA, `${REPO}/x`) },
      BAD_REPO,
    ],
    ["a non-hex ref", { INPUT_REF: "master" }, BAD_REF],
    ["a different ref", { INPUT_REF: OTHER_SHA }, OTHER_REF],
    ["an absolute config", { INPUT_CONFIG: "/etc/slop.yml" }, BAD_CONFIG],
    ["a config that is '..'", { INPUT_CONFIG: ".." }, BAD_CONFIG],
    ["a config leading out", { INPUT_CONFIG: "../slop.yml" }, BAD_CONFIG],
    ["a config with '..' inside", { INPUT_CONFIG: "a/../b.yml" }, BAD_CONFIG],
    ["a config with another character", { INPUT_CONFIG: "a;b" }, BAD_CONFIG],
    ["a config starting with '-'", { INPUT_CONFIG: "-slop.yml" }, BAD_CONFIG],
  ])("refuses %s", (_name, env, message) => {
    const res = runStep(env);
    expect(res.stdout).toContain(`::error::workflow-guard: `);
    expect(res.stdout).toContain(message);
    expect(res.status).toBe(1);
  });
});
