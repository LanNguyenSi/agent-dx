import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const PKG = join(import.meta.dirname, "..");
// These tests spawn the real CLI through tsx; give them more than vitest's
// 5 s default and keep the child kill timer below that bound.
const REAL_PROCESS_TEST_MS = 40_000;
const CHILD_KILL_MS = 15_000;

function helpText(args: string[]): string {
  const r = spawnSync(
    process.execPath,
    ["--import", "tsx", join(PKG, "src", "cli.ts"), ...args, "--help"],
    { cwd: PKG, encoding: "utf8", timeout: CHILD_KILL_MS },
  );
  expect(r.status).toBe(0);
  // Commander wraps long descriptions at the terminal width, so compare on one
  // whitespace-collapsed line and assert phrases, never whole lines.
  return r.stdout.replace(/\s+/g, " ");
}

function mainSource(): string {
  return readFileSync(join(PKG, "src", "main.ts"), "utf8");
}

describe("help texts describe what the commands do", () => {
  it(
    "init --yes names --sink, the detected-sink order and the skipped Stop-hook offer",
    () => {
      const help = helpText(["init"]);
      expect(help).toContain(
        "Non-interactive; uses --sink, else the detected sink (agent-tasks token, Linear key, gh on PATH, else markdown-file), and skips the Stop-hook offer",
      );
      expect(help).not.toContain("markdown-file fallback");
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "scan --silent names the one-line stderr error with exit 0 and the exit-1 guards",
    () => {
      const help = helpText(["scan"]);
      expect(help).toContain(
        "On a scan error print one line to stderr and exit 0 (Stop-hook mode)",
      );
      expect(help).toContain(
        "an unsupported Node version or an invalid option still exits 1",
      );
      expect(help).not.toContain("exit 0 always");
      expect(help).not.toContain("Never throw");
    },
    REAL_PROCESS_TEST_MS,
  );

  it("update says status only, with no milestone wording", () => {
    const help = helpText(["update"]);
    expect(help).toContain("Update a friction's status.");
    expect(help).not.toContain("M2");
    expect(help).not.toContain("milestone");
  });

  it("main.ts carries none of the stale phrases", () => {
    const src = mainSource();
    expect(src).not.toContain("markdown-file fallback");
    expect(src).not.toContain("exit 0 always");
    expect(src).not.toContain("M2");
  });
});
