import { describe, expect, it } from "vitest";

import { readAsset } from "../src/assets.js";

// The implementer prompt tells the agent how to wait for a long run. The
// bullet keeps the foreground rule and the sentence "a run that outlives your
// turn is not evidence", and adds tool-agnostic rules: set the call's time
// limit to the harness maximum; only when a run can outlast it, start it
// detached in its own process group under its own timeout so it outlives the
// call's limit but not a hang, with its output and exit code written to files,
// and wait with blocking calls; if you stop waiting, which the bullet's
// triggers name (the call's limit is near and the run cannot finish within
// your turn, or the run's log shows no progress), kill its group and check
// that nothing of yours is left running, and a passed time-budget checkpoint
// is named there as no such trigger, pointing at the time-budget rule above,
// which lets a running check finish; otherwise wait until it finishes
// before you end your turn; read the exit code and the summary and open the
// log only on failure. The bullet carries no duration and no harness or
// product name, which the negative case pins.

const unwrap = (text: string) => text.replace(/\s+/g, " ");

/**
 * The waiting-rule bullet alone: from the line that opens with the foreground
 * clause through the last wrapped continuation before the next top-level
 * bullet, so a pin cannot be satisfied by unrelated prose elsewhere and the
 * negative scan reads only this bullet. Whitespace is collapsed so a phrase
 * that wraps across a hard line break is still matched.
 */
function waitRuleBullet(): string {
  const lines = readAsset("agents/implementer.md").split("\n");
  const start = lines.findIndex((line) =>
    line.startsWith("- Run long tests, builds, and probes"),
  );
  expect(start, "the foreground/wait bullet is missing").toBeGreaterThanOrEqual(
    0,
  );
  let end = start + 1;
  while (end < lines.length && !lines[end].startsWith("- ")) {
    end += 1;
  }
  return unwrap(lines.slice(start, end).join(" "));
}

describe("implementer waiting-rule bullet", () => {
  it("keeps the foreground rule and the run-outlives-your-turn sentence verbatim", () => {
    const bullet = waitRuleBullet();
    expect(bullet).toContain("in the foreground");
    expect(bullet).toContain("a run that outlives your turn is not evidence");
  });

  it("sets the call's time limit to the harness maximum", () => {
    expect(waitRuleBullet()).toContain("harness maximum");
  });

  it("bounds the detached run itself in its own process group under its own timeout", () => {
    const bullet = waitRuleBullet();
    expect(bullet).toContain("process group");
    expect(bullet).toContain("timeout");
    expect(bullet).toContain("outlives the call's limit but not a hang");
  });

  it("kills the whole group and checks for leftovers when you stop waiting", () => {
    const bullet = waitRuleBullet();
    expect(bullet).toContain("kill its whole group");
    expect(bullet).toContain("nothing of yours is left running");
  });

  it("keeps a passed time-budget checkpoint out of the stop triggers, pointing at the time-budget rule", () => {
    const bullet = waitRuleBullet();
    expect(bullet).toContain(
      "A passed time-budget checkpoint is not a trigger to stop waiting: the time-budget rule above lets a running check finish",
    );
  });

  it("names when to stop waiting: the call's limit is near, or the run's log shows no progress", () => {
    const bullet = waitRuleBullet();
    expect(bullet).toContain("if you stop waiting for it");
    expect(bullet).toContain("the call's limit is near");
    expect(bullet).toContain("cannot finish within your turn");
    expect(bullet).toContain("or the run's log shows no progress");
    const start = bullet.indexOf("(the call's limit");
    expect(start, "the stop-trigger list is missing").toBeGreaterThanOrEqual(0);
    expect(bullet.slice(start, bullet.indexOf(")", start))).not.toContain(
      "time-budget",
    );
  });

  it("awaits the run with blocking calls on an exit-code file, never with many short calls", () => {
    const bullet = waitRuleBullet();
    expect(bullet).toContain("blocking");
    expect(bullet).toContain("exit-code file");
    expect(bullet).toContain("never with many short calls");
  });

  it("waits until the run finishes before you end your turn", () => {
    expect(waitRuleBullet()).toContain("before you end your turn");
  });

  it("reads the exit code and summary and opens the log only on failure", () => {
    expect(waitRuleBullet()).toContain("only on failure");
  });

  it("carries no duration and no harness or product name (placement rule)", () => {
    const bullet = waitRuleBullet();
    expect(bullet).not.toMatch(
      /\d+\s*(?:ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b/i,
    );
    const lowered = bullet.toLowerCase();
    for (const name of ["claude", "codex", "opencode", "bash"]) {
      expect(lowered, `the bullet must not name ${name}`).not.toContain(name);
    }
  });
});
