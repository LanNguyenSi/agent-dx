import { describe, expect, it } from "vitest";

import { readAsset } from "../src/assets.js";

// The implementer prompt's closure-chain bullet: when a verify runner takes
// custom checks, the handback checks of each of two points run as one chain
// call instead of one call each: before each commit, and after the last
// commit immediately before handback, or after the last edit with the hygiene
// check over the worktree when there is no commit. The example invocation
// names `-c`. The bullet names each point's members, the commit-message slop
// check over every commit of the range, the rerun rule for a stale result,
// reading a red check's own log, the bundle finding-count comparison against
// the base count the briefing names, the rule that the chain never replaces,
// reorders or extends a named verification set and covers only the checks
// outside that set, and the `tests.executed` reporting. Without a commit the
// hygiene check runs over the worktree instead of the committed range and the
// range checks are reported as not applicable, not as passes. The bullet
// carries no duration and no harness or product name, which the negative case
// pins.

const unwrap = (text: string) => text.replace(/\s+/g, " ");

/**
 * The closure-chain bullet alone: from the line that opens with the custom
 * checks clause through the last wrapped continuation before the next
 * top-level bullet, so a pin cannot be satisfied by unrelated prose
 * elsewhere and the negative scan reads only this bullet. Whitespace is
 * collapsed so a phrase that wraps across a hard line break is still matched.
 */
function closureChainBullet(): string {
  const lines = readAsset("agents/implementer.md").split("\n");
  const start = lines.findIndex((line) =>
    line.startsWith("- When a verify runner takes custom checks"),
  );
  expect(start, "the closure-chain bullet is missing").toBeGreaterThanOrEqual(
    0,
  );
  let end = start + 1;
  while (end < lines.length && !lines[end].startsWith("- ")) {
    end += 1;
  }
  return unwrap(lines.slice(start, end).join(" "));
}

/** The first point: from its label up to where the second point opens. */
function firstPoint(): string {
  const bullet = closureChainBullet();
  const start = bullet.indexOf("Before each commit:");
  expect(
    start,
    "the before-each-commit point is missing",
  ).toBeGreaterThanOrEqual(0);
  const end = bullet.indexOf("After the last commit");
  expect(end, "the after-the-last-commit point is missing").toBeGreaterThan(
    start,
  );
  return bullet.slice(start, end);
}

/** The second point: from its label through the rerun clause that closes it. */
function secondPoint(): string {
  const bullet = closureChainBullet();
  const start = bullet.indexOf("After the last commit");
  expect(
    start,
    "the after-the-last-commit point is missing",
  ).toBeGreaterThanOrEqual(0);
  const end = bullet.indexOf("run it again.");
  expect(end, "the stale rerun clause is missing").toBeGreaterThan(start);
  return bullet.slice(start, end + "run it again.".length);
}

describe("implementer closure-chain bullet", () => {
  it("runs a point's checks as one chain call, not one call each, not after every edit", () => {
    const bullet = closureChainBullet();
    expect(bullet).toContain("one chain call");
    expect(bullet).toContain("not one call each");
    expect(bullet).toContain("not after every edit");
    expect(bullet).toContain("-c <checks>");
  });

  it("names the two points: before each commit and after the last commit, immediately before handback", () => {
    const bullet = closureChainBullet().toLowerCase();
    expect(bullet).toContain("before each commit");
    expect(bullet).toContain("after the last commit");
    expect(bullet).toContain("immediately before handback");
  });

  it("names the first point's members", () => {
    const point = firstPoint();
    expect(point).toContain("hygiene check with `--staged`");
    expect(point).toContain("slop check of the changed files");
    expect(point).toContain("the verify checks the acceptance criteria name");
  });

  it("names the second point's members", () => {
    const point = secondPoint();
    expect(point).toContain("hygiene check over the committed range");
    expect(point).toContain("bundle check over each configured bundle");
    expect(point).toContain("drift check over base..head");
    expect(point).toContain(
      "commit-message slop check over every commit of base..head",
    );
  });

  it("covers the no-commit case: after the last edit, hygiene over the worktree", () => {
    const point = secondPoint();
    expect(point).toContain("when you do not commit");
    expect(point).toContain("after the last edit");
    expect(point).toContain("hygiene check over the worktree");
  });

  it("reports the range checks as not applicable when base..head holds no commit, not as passes", () => {
    const point = secondPoint();
    expect(point).toContain("instead of the committed range");
    expect(point).toContain("When base..head holds no commit");
    expect(point).toContain(
      "report the drift check and the commit-message check as not applicable",
    );
    expect(point).toContain("not as passes");
  });

  it("keeps the second point's checks out of the first point", () => {
    const point = firstPoint();
    expect(point).not.toContain("bundle check");
    expect(point).not.toContain("drift");
    expect(point).not.toContain("commit-message");
  });

  it("reruns the second point when a further commit or edit makes the chain's result stale", () => {
    const point = secondPoint();
    expect(point).toContain(
      "not as passes. A further commit or edit makes the chain's result stale",
    );
    expect(point).toContain("run it again");
  });

  it("reads a red check's own log", () => {
    expect(closureChainBullet()).toContain("read that check's own log");
  });

  it("compares the bundle finding count, read from the full log, with the base count the briefing names", () => {
    const bullet = closureChainBullet();
    expect(bullet).toContain("covers errors only");
    expect(bullet).toContain("from the full log");
    expect(bullet).toContain("base count your briefing names");
    expect(bullet).toContain(
      "a higher count or a newly stale doc is a finding",
    );
  });

  it("never replaces, reorders or extends a named verification set", () => {
    const bullet = closureChainBullet();
    expect(bullet).toContain(
      "never replaces, reorders or extends a named verification set",
    );
    expect(bullet).toContain("runs as the briefing says");
    expect(bullet).toContain("covers only the checks outside that set");
  });

  it("reports every chain check under tests.executed with the envelope or the command and exit code", () => {
    const bullet = closureChainBullet();
    expect(bullet).toContain("Report every chain check");
    expect(bullet).toContain("`tests.executed`");
    expect(bullet).toContain("envelope path");
    expect(bullet).toContain("exact command and exit code");
  });

  it("carries no duration and no harness or product name (placement rule)", () => {
    const bullet = closureChainBullet();
    expect(bullet).not.toMatch(
      /\d+\s*(?:ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b/i,
    );
    const lowered = bullet.toLowerCase();
    for (const name of ["claude", "codex", "opencode", "bash"]) {
      expect(lowered, `the bullet must not name ${name}`).not.toContain(name);
    }
  });
});
