/**
 * The cold read in the approval check. Condition 4 runs the final lint, so a
 * spec whose cold read is missing, stale or unreadable is not approved
 * (`lint-errors` naming `coldread`); a cold read that says `independent:
 * false` adds the gap `cold-read-not-independent` and changes no condition.
 * The gap is read from git at the commit that is judged.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { COLDREAD_NOT_INDEPENDENT_GAP } from "../../src/approve/index.js";
import { COLDREAD_REL, coldreadText } from "../lint/git-helpers.js";
import {
  build,
  check,
  checkLanded,
  cond,
  failing,
  land,
  review,
  type Built,
} from "./helpers.js";

const ZEROS = `sha256:${"0".repeat(64)}`;

const GAP = {
  code: COLDREAD_NOT_INDEPENDENT_GAP,
  message: expect.stringContaining("independent: false"),
};

/** The spec of `s` with `text` as its cold read (`null`: none) at a new head, approved there. */
async function withColdread(
  s: Built,
  text: string | null,
): Promise<{ s: Built; head: string }> {
  const head = await s.repo.commit({ [COLDREAD_REL]: text }, "cold read");
  return { s: { ...s, head }, head };
}

const approvedAt = (head: string) => ({
  reviews: [review("alice", "APPROVED", head)],
});

describe("the cold read in the approval check", { timeout: 60_000 }, () => {
  it("a fresh, independent cold read: approved, and no gap", async () => {
    const report = await check(await build());
    expect(report.approved).toBe(true);
    expect(cond(report, 4)).toMatchObject({ ok: true, code: "ok" });
    expect(report.gaps).toEqual([]);
    expect(JSON.stringify(report)).not.toContain("coldread-not-checked");
  });

  it("a fresh cold read that says independent: false: approved, with the gap and no failing condition", async () => {
    const report = await check(await build({ independent: false }));
    expect(report.approved).toBe(true);
    expect(failing(report)).toEqual([]);
    expect(report.gaps).toEqual([GAP]);
  });

  it("a stale cold read: condition 4 fails through the final lint, naming coldread; the approval of that head does not stand", async () => {
    const built = await build();
    const { s, head } = await withColdread(built, coldreadText(ZEROS));
    const report = await check(s, approvedAt(head));
    expect(cond(report, 4)).toMatchObject({ ok: false, code: "lint-errors" });
    expect(cond(report, 4).message).toContain("coldread");
    expect(failing(report)).toEqual([4]);
    expect(report.approved).toBe(false);
    // independent, so no gap either
    expect(report.gaps).toEqual([]);
  });

  it("no cold read at the head: condition 4 fails, naming coldread", async () => {
    const { s, head } = await withColdread(await build(), null);
    const report = await check(s, approvedAt(head));
    expect(cond(report, 4)).toMatchObject({ ok: false, code: "lint-errors" });
    expect(cond(report, 4).message).toContain("coldread");
    expect(failing(report)).toEqual([4]);
    expect(report.approved).toBe(false);
    expect(report.gaps).toEqual([]);
  });

  it("a cold read that does not parse: condition 4 fails and there is no gap", async () => {
    const { s, head } = await withColdread(await build(), "no frontmatter\n");
    const report = await check(s, approvedAt(head));
    expect(cond(report, 4)).toMatchObject({ ok: false, code: "lint-errors" });
    expect(cond(report, 4).message).toContain("format");
    expect(report.approved).toBe(false);
    expect(report.gaps).toEqual([]);
  });

  it("a stale cold read that says independent: false fails condition 4 and still names the gap", async () => {
    const { s, head } = await withColdread(
      await build(),
      coldreadText(ZEROS, false),
    );
    const report = await check(s, approvedAt(head));
    expect(failing(report)).toEqual([4]);
    expect(report.gaps).toEqual([GAP]);
    expect(report.approved).toBe(false);
  });

  it("the cold read is judged as the commit holds it: a fresh one in the work tree does not rescue a stale commit, and the gap is read from the commit", async () => {
    const built = await build();
    const fresh = fs.readFileSync(
      path.join(built.spec, "review", "coldread.md"),
      "utf8",
    );
    const { s, head } = await withColdread(built, coldreadText(ZEROS, false));
    fs.writeFileSync(path.join(s.spec, "review", "coldread.md"), fresh);
    const report = await check(s, approvedAt(head));
    expect(cond(report, 4)).toMatchObject({
      ok: false,
      code: "worktree-not-head",
    });
    expect(report.approved).toBe(false);
    // the work tree says independent: true, the commit says false
    expect(report.gaps).toEqual([GAP]);
  });

  it("after the merge: the cold read at the tip of the default branch is judged, and its gap is reported", async () => {
    const landed = await land(await build({ independent: false }), "squash");
    const report = await checkLanded(landed);
    expect(report.approved).toBe(true);
    expect(report.gaps).toEqual([GAP]);
    const clean = await checkLanded(await land(await build(), "squash"));
    expect(clean.approved).toBe(true);
    expect(clean.gaps).toEqual([]);
  });
});
