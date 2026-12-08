import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * The repo's two okf-kit installs (ci.yml's `okf-anchor-guard` job and
 * okf-staleness.yml) assert the CLI on PATH against the pin the install
 * step exported as OKF_KIT_PIN, exactly like the shipped template: the
 * assert step's `run:` body is the template's, byte for byte, and each copy
 * is replayed here under the shell Actions runs it (`bash --noprofile
 * --norc -eo pipefail`) against a stub `okf-kit` on PATH. The install
 * step's side of the contract (the `OKF_KIT_PIN` line in `$GITHUB_ENV`) is
 * replayed in docs-consistency.test.ts next to the install replay.
 */
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

const ASSERT_STEP = "Assert CLI version equals the pin";
const RETIRED_ASSERT_STEP = "Assert CLI is alive (output, not exit code)";

const TEMPLATE = "packages/okf-kit/templates/okf-staleness.yml";
const REPO_WORKFLOWS = [
  ".github/workflows/ci.yml",
  ".github/workflows/okf-staleness.yml",
];

const readRepoFile = (relPath: string): string =>
  readFileSync(join(repoRoot, relPath), "utf8");

// Small scanner, not a YAML parser (this package carries no YAML
// dependency): finds the `- name: <stepName>` line, then the step's
// `run: |` block, and dedents it to the text the runner's shell executes.
function extractStepRunBody(workflowText: string, stepName: string): string {
  const lines = workflowText.split("\n");
  const stepIndex = lines.findIndex((l) => l.trim() === `- name: ${stepName}`);
  if (stepIndex === -1) {
    throw new Error(`step not found: ${stepName}`);
  }
  let runIndex = -1;
  for (let i = stepIndex + 1; i < lines.length; i += 1) {
    if (lines[i].trim() === "run: |") {
      runIndex = i;
      break;
    }
    if (/^\s*- name: /.test(lines[i])) {
      break;
    }
  }
  if (runIndex === -1) {
    throw new Error(`run: | not found for step: ${stepName}`);
  }
  const runIndent = lines[runIndex].match(/^(\s*)/)?.[1].length ?? 0;
  const bodyLines: string[] = [];
  let contentIndent: number | null = null;
  for (let i = runIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "") {
      bodyLines.push("");
      continue;
    }
    const indent = line.match(/^(\s*)/)?.[1].length ?? 0;
    if (indent <= runIndent) {
      break;
    }
    if (contentIndent === null) {
      contentIndent = indent;
    }
    bodyLines.push(line.slice(contentIndent));
  }
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === "") {
    bodyLines.pop();
  }
  return bodyLines.join("\n");
}

const countSteps = (workflowText: string, stepName: string): number =>
  workflowText.split("\n").filter((l) => l.trim() === `- name: ${stepName}`)
    .length;

const templateText = readRepoFile(TEMPLATE);
const templateBody = extractStepRunBody(templateText, ASSERT_STEP);

// Stub okf-kit on PATH printing `printed` on stdout; `pin` is exported as
// OKF_KIT_PIN only when given, so omitting it replays the unset case. The
// environment is built from scratch: an OKF_KIT_PIN inherited from the
// runner this test itself runs in must not leak into the unset case.
function runAssert(body: string, printed: string, pin?: string) {
  const dir = mkdtempSync(join(tmpdir(), "ow-okf-assert-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const stub = join(bin, "okf-kit");
    writeFileSync(stub, "#!/bin/sh\nprintf '%s' \"${OKF_STUB_OUT}\"\nexit 0\n");
    chmodSync(stub, 0o755);
    const env: Record<string, string> = {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      OKF_STUB_OUT: printed,
    };
    if (pin !== undefined) {
      env.OKF_KIT_PIN = pin;
    }
    const res = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", body],
      { cwd: dir, encoding: "utf8", env },
    );
    return {
      status: res.status,
      output: `${res.stdout}${res.stderr}`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("okf-kit assert step: the repo workflows carry the template's version-equals-pin assertion", () => {
  it("the template's assert step has a non-empty run: body (sanity: not vacuously true)", () => {
    expect(countSteps(templateText, ASSERT_STEP)).toBe(1);
    expect(templateBody.length).toBeGreaterThan(0);
  });

  describe.each(REPO_WORKFLOWS)("%s", (workflow) => {
    const text = readRepoFile(workflow);

    it("has exactly one version-equals-pin assert step and no retired alive-only step", () => {
      expect(countSteps(text, ASSERT_STEP)).toBe(1);
      expect(countSteps(text, RETIRED_ASSERT_STEP)).toBe(0);
    });

    it("its assert run: body equals the template's byte for byte", () => {
      expect(extractStepRunBody(text, ASSERT_STEP)).toBe(templateBody);
    });

    describe("assert run: body, executed", () => {
      const body = extractStepRunBody(text, ASSERT_STEP);

      it("passes and prints the version when the CLI prints the pin", () => {
        const res = runAssert(body, "1.2.3", "1.2.3");
        expect(res.status).toBe(0);
        expect(res.output).toContain("okf-kit 1.2.3");
        expect(res.output).not.toContain("::error");
      });

      it("fails with ::error naming both versions when the CLI prints a different version", () => {
        const res = runAssert(body, "9.9.9", "1.2.3");
        expect(res.status).toBe(1);
        expect(res.output).toContain("::error");
        expect(res.output).toContain(
          "reports 9.9.9, expected the pinned 1.2.3",
        );
      });

      it("fails with the no-output ::error when the CLI prints nothing", () => {
        const res = runAssert(body, "", "1.2.3");
        expect(res.status).toBe(1);
        expect(res.output).toContain("::error");
        expect(res.output).toContain("printed no output");
      });

      it("fails with the no-output ::error when the CLI prints nothing and OKF_KIT_PIN is unset", () => {
        const res = runAssert(body, "");
        expect(res.status).toBe(1);
        expect(res.output).toContain("::error");
        expect(res.output).toContain("printed no output");
      });

      it("fails with an ::error naming OKF_KIT_PIN when the pin is unset", () => {
        const res = runAssert(body, "1.2.3");
        expect(res.status).toBe(1);
        expect(res.output).toContain("::error");
        expect(res.output).toContain("OKF_KIT_PIN is unset");
      });

      it("fails when the pin is set but empty and the CLI prints a version", () => {
        const res = runAssert(body, "1.2.3", "");
        expect(res.status).toBe(1);
        expect(res.output).toContain("OKF_KIT_PIN is unset");
      });
    });
  });
});
