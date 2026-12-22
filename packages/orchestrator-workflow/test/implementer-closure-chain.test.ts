import { describe, expect, it } from "vitest";

import { readAsset } from "../src/assets.js";

// The implementer prompt's handback-check bullet: two points, before each
// commit and before handback, each with its list of checks, and a closing
// paragraph for a verify runner that takes custom checks. There the checks of
// a point run as one chain call instead of one call each; the first chain adds
// the verify checks the acceptance criteria name, the second runs after the
// last commit immediately before handback, or after the last edit with the
// hygiene check over the worktree when there is no commit, and adds the
// commit-message slop check over every commit of the range. The paragraph also
// holds the rerun rule for a stale result, reading a red check's own log, the
// bundle finding-count comparison against the base count the briefing names,
// and the `tests.executed` reporting. Without a commit in the range the range
// checks are reported as not applicable, not as passes. The bullet carries no
// duration and no harness or product name, which the negative case pins.

const unwrap = (text: string) => text.replace(/\s+/g, " ");

/**
 * The handback-check bullet alone: from the line that opens with the two
 * points through the last wrapped continuation before the next top-level
 * bullet, so a pin cannot be satisfied by unrelated prose elsewhere and the
 * negative scan reads only this bullet. Whitespace is collapsed so a phrase
 * that wraps across a hard line break is still matched.
 */
function checkBullet(): string {
  const lines = readAsset("agents/implementer.md").split("\n");
  const start = lines.findIndex((line) =>
    line.startsWith("- Run these checks at two points"),
  );
  expect(start, "the handback-check bullet is missing").toBeGreaterThanOrEqual(
    0,
  );
  let end = start + 1;
  while (end < lines.length && !lines[end].startsWith("- ")) {
    end += 1;
  }
  return unwrap(lines.slice(start, end).join(" "));
}

/** The part of the bullet from one opening phrase up to the next one. */
function between(from: string, to: string): string {
  const bullet = checkBullet();
  const start = bullet.indexOf(from);
  expect(start, `"${from}" is missing`).toBeGreaterThanOrEqual(0);
  const end = bullet.indexOf(to);
  expect(end, `"${to}" is missing`).toBeGreaterThan(start);
  return bullet.slice(start, end);
}

/** The list of the first point. */
const firstPoint = () => between("Before each commit:", "Before handback:");

/** The list of the second point. */
const secondPoint = () =>
  between("Before handback:", "Report the bundle and drift checks");

/** The paragraph that applies when the verify runner takes custom checks. */
function chain(): string {
  const bullet = checkBullet();
  const start = bullet.indexOf("When a verify runner takes custom checks");
  expect(start, "the chain paragraph is missing").toBeGreaterThanOrEqual(0);
  return bullet.slice(start);
}

describe("implementer handback checks", () => {
  it("runs a point's checks as one chain call, not one call each, not after every edit", () => {
    const paragraph = chain();
    expect(paragraph).toContain("one chain call");
    expect(paragraph).toContain("not one call each");
    expect(paragraph).toContain("not after every edit");
    expect(paragraph).toContain("-c <checks>");
  });

  it("names the two points: before each commit and after the last commit, immediately before handback", () => {
    const bullet = checkBullet().toLowerCase();
    expect(bullet).toContain("before each commit");
    expect(bullet).toContain("after the last commit");
    expect(bullet).toContain("immediately before handback");
  });

  it("names the first point's members", () => {
    const point = firstPoint();
    expect(point).toContain("hygiene check with `--staged`");
    expect(point).toContain("slop check of the changed files");
    expect(point).toContain("slop check of the draft commit message");
    expect(chain()).toContain(
      "The first chain adds the verify checks the acceptance criteria name. The second runs after the last commit, immediately before handback, and adds",
    );
  });

  it("names the second point's members", () => {
    const point = secondPoint();
    expect(point).toContain("hygiene check over the committed range");
    expect(point).toContain("bundle check over each configured bundle");
    expect(point).toContain("drift check over base..head");
    expect(chain()).toContain(
      "adds the commit-message slop check over every commit of base..head, both with and without `--pack review-slop`.",
    );
  });

  it("covers the no-commit case: after the last edit, hygiene over the worktree", () => {
    const paragraph = chain();
    expect(paragraph).toContain("When you do not commit");
    expect(paragraph).toContain("after the last edit");
    expect(paragraph).toContain("hygiene check over the worktree");
  });

  it("reports the range checks as not applicable when base..head holds no commit, not as passes", () => {
    const paragraph = chain();
    expect(paragraph).toContain("instead of the committed range");
    expect(paragraph).toContain("When base..head holds no commit");
    expect(paragraph).toContain(
      "report the drift check and the commit-message check as not applicable",
    );
    expect(paragraph).toContain("not as passes");
  });

  it("keeps the second point's checks out of the first point", () => {
    const point = firstPoint();
    expect(point).not.toContain("bundle check");
    expect(point).not.toContain("drift");
    expect(point).not.toContain("commit-message");
  });

  it("reruns the second point when a further commit or edit makes the chain's result stale", () => {
    const paragraph = chain();
    expect(paragraph).toContain(
      "not as passes. A further commit or edit makes the chain's result stale",
    );
    expect(paragraph).toContain("run it again");
  });

  it("reads a red check's own log", () => {
    expect(chain()).toContain("read that check's own log");
  });

  it("compares the bundle finding count, read from the full log, with the base count the briefing names", () => {
    const paragraph = chain();
    expect(paragraph).toContain("covers errors only");
    expect(paragraph).toContain("from the full log");
    expect(paragraph).toContain("base count your briefing names");
    expect(paragraph).toContain(
      "a higher count or a newly stale doc is a finding",
    );
  });

  it("reports every chain check under tests.executed with the envelope or the command and exit code", () => {
    const paragraph = chain();
    expect(paragraph).toContain("Report every chain check");
    expect(paragraph).toContain("`tests.executed`");
    expect(paragraph).toContain("envelope path");
    expect(paragraph).toContain("exact command and exit code");
  });

  it("carries no duration and no harness or product name (placement rule)", () => {
    const bullet = checkBullet();
    expect(bullet).not.toMatch(
      /\d+\s*(?:ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b/i,
    );
    const lowered = bullet.toLowerCase();
    for (const name of ["claude", "codex", "opencode", "bash"]) {
      expect(lowered, `the bullet must not name ${name}`).not.toContain(name);
    }
  });
});
