/**
 * The cold read in the approval check. Condition 4 runs the final lint, so a
 * spec whose cold read is missing, stale or unreadable is not approved
 * (`lint-errors` naming `coldread`); a cold read that says `independent:
 * false` adds the gap `cold-read-not-independent` and changes no condition.
 * The gap is read from git at the commit that is judged. When the final lint
 * found nothing against the cold read but git holds none at the exact path
 * that parses, the gap `cold-read-not-resolved` says so.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  COLDREAD_NOT_INDEPENDENT_GAP,
  COLDREAD_NOT_RESOLVED_GAP,
} from "../../src/approve/index.js";
import { LintGitError } from "../../src/lint/git/index.js";
import { COLDREAD_REL, coldreadText } from "../lint/git-helpers.js";
import {
  afterMerge,
  build,
  check,
  checkLanded,
  cond,
  failing,
  land,
  review,
  type Built,
} from "./helpers.js";

const seam = vi.hoisted(() => ({
  /**
   * What git answers for the cold read at its exact path: `undefined` the
   * repository itself, `"throw"` a failed read, `null` an absent file, bytes
   * the blob. The lint reads the work tree and is not affected.
   */
  cold: undefined as undefined | "throw" | null | Buffer,
}));

vi.mock("../../src/state/git.js", async (original) => {
  const actual = await original<typeof import("../../src/state/git.js")>();
  return {
    ...actual,
    regularBlobBytes: (repo: string, commit: string, repoPath: string) => {
      if (repoPath.endsWith("/review/coldread.md") && seam.cold !== undefined) {
        if (seam.cold === "throw") {
          throw new LintGitError("git-failed", "git could not be run");
        }
        return seam.cold;
      }
      return actual.regularBlobBytes(repo, commit, repoPath);
    },
  };
});

beforeEach(() => {
  seam.cold = undefined;
});

const ZEROS = `sha256:${"0".repeat(64)}`;

const GAP = {
  code: COLDREAD_NOT_INDEPENDENT_GAP,
  message: expect.stringContaining("independent: false"),
};

const UNRESOLVED = {
  code: COLDREAD_NOT_RESOLVED_GAP,
  message: expect.stringContaining("could not be read or parsed from git"),
};

/** True when a file name differing only in case names the same file here. */
function foldsCase(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "case-probe-"));
  try {
    fs.writeFileSync(path.join(dir, "probe.txt"), "x");
    return fs.existsSync(path.join(dir, "PROBE.TXT"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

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

  it("a test plan that does not parse and no cold read: condition 4 fails, the coldread rule is skipped, and no cold-read gap is named", async () => {
    const built = await build();
    const plan = COLDREAD_REL.replace("review/coldread.md", "testplan.yaml");
    const head = await built.repo.commit(
      { [COLDREAD_REL]: null, [plan]: "rows: [unclosed\n" },
      "broken plan, no cold read",
    );
    const report = await check({ ...built, head }, approvedAt(head));
    expect(cond(report, 4)).toMatchObject({ ok: false, code: "lint-errors" });
    expect(report.approved).toBe(false);
    const codes = report.gaps.map((g) => g.code);
    expect(codes).not.toContain(COLDREAD_NOT_RESOLVED_GAP);
    expect(codes).not.toContain(COLDREAD_NOT_INDEPENDENT_GAP);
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

  it("after the merge, the checkout off the tip: the gap is the cold read at the tip that is judged, not the one at HEAD", async () => {
    // HEAD (the head of the pull request) says independent: true, the tip
    // says false: the gap is there. And the other way round: none.
    const toTip = async (headSays: boolean, tipSays: boolean) => {
      const merged = await land(
        await build({ independent: headSays }),
        "squash",
      );
      const m = await afterMerge(merged, {
        [COLDREAD_REL]: coldreadText(ZEROS, tipSays),
      });
      await m.repo.sh("checkout", "-q", "--detach", m.head);
      const report = await checkLanded(m);
      expect(report.head).toBe(m.head);
      expect(report.default_commit).toBe(m.landed);
      expect(cond(report, 4).code).toBe("checkout-not-default-tip");
      return report;
    };
    expect((await toTip(true, false)).gaps).toEqual([GAP]);
    expect((await toTip(false, true)).gaps).toEqual([]);
  });

  it("a cold read that is not UTF-8 at the commit: condition 4 fails on it and there is no gap, though a lenient decoding would read independent: false", async () => {
    const built = await build();
    const text = coldreadText(
      fs
        .readFileSync(path.join(built.spec, "review", "coldread.md"), "utf8")
        .match(/sha256:[0-9a-f]{64}/)![0],
      false,
    );
    fs.writeFileSync(
      path.join(built.spec, "review", "coldread.md"),
      Buffer.concat([Buffer.from(text), Buffer.from([0xff, 0xfe, 0x0a])]),
    );
    const head = await built.repo.commit({}, "a cold read that is not UTF-8");
    const report = await check({ ...built, head }, approvedAt(head));
    expect(cond(report, 4)).toMatchObject({ ok: false, code: "lint-errors" });
    expect(cond(report, 4).message).toContain("file");
    expect(report.approved).toBe(false);
    expect(report.gaps).toEqual([]);
  });
});

describe("the gap cold-read-not-resolved", { timeout: 60_000 }, () => {
  it("git reads no file at the exact path although the lint found the cold read: the gap, and nothing else changes", async () => {
    seam.cold = null;
    const report = await check(await build());
    expect(report.approved).toBe(true);
    expect(failing(report)).toEqual([]);
    expect(report.gaps).toEqual([UNRESOLVED]);
  });

  it("a git read that fails: the gap", async () => {
    seam.cold = "throw";
    const report = await check(await build());
    expect(report.approved).toBe(true);
    expect(report.gaps).toEqual([UNRESOLVED]);
  });

  it("bytes that are not UTF-8: the gap", async () => {
    seam.cold = Buffer.from([0x2d, 0x2d, 0x2d, 0xff, 0x0a]);
    const report = await check(await build());
    expect(report.approved).toBe(true);
    expect(report.gaps).toEqual([UNRESOLVED]);
  });

  it("text that does not parse: the gap", async () => {
    seam.cold = Buffer.from("No findings.\n");
    const report = await check(await build());
    expect(report.approved).toBe(true);
    expect(report.gaps).toEqual([UNRESOLVED]);
  });

  it("a cold read that git reads and that says independent: false gives the other gap, one that says true gives none", async () => {
    seam.cold = Buffer.from(coldreadText(ZEROS, false));
    expect((await check(await build())).gaps).toEqual([GAP]);
    seam.cold = Buffer.from(coldreadText(ZEROS, true));
    expect((await check(await build())).gaps).toEqual([]);
  });

  it("the light profile needs no cold read: none at the commit, no gap, condition 4 holds", async () => {
    const built = await build();
    const field = (value: string) => ({ value, evidence: "a note" });
    const triage = JSON.stringify({
      single_goal: field("yes"),
      code_related: field("yes"),
      core_is_decision: field("no"),
      scope_within_request: field("yes"),
      multiple_repos: field("no"),
      trivial: field("yes"),
      blocking_unknowns: [],
      class: "no-spec-needed",
      rule_version: 1,
    });
    const head = await built.repo.commit(
      { "specs/s1/triage.json": triage, [COLDREAD_REL]: null },
      "a light spec without a cold read",
    );
    const report = await check({ ...built, head }, approvedAt(head));
    expect(cond(report, 4)).toMatchObject({ ok: true, code: "ok" });
    expect(report.approved).toBe(true);
    expect(report.gaps).toEqual([]);
  });

  it("the lint found something against the cold read: condition 4 fails on it and there is no second gap", async () => {
    seam.cold = null;
    const { s, head } = await withColdread(await build(), null);
    const report = await check(s, approvedAt(head));
    expect(cond(report, 4).message).toContain("coldread");
    expect(report.gaps).toEqual([]);
  });

  it.skipIf(!foldsCase())(
    "a file under another case (review/COLDREAD.md) on a volume that folds case: the lint reads it, git holds none at the exact path: the gap",
    async () => {
      const built = await build({ independent: false });
      const dir = path.join(built.spec, "review");
      const text = fs.readFileSync(path.join(dir, "coldread.md"), "utf8");
      fs.rmSync(path.join(dir, "coldread.md"));
      fs.writeFileSync(path.join(dir, "COLDREAD.md"), text);
      // The index of a repository on such a volume keeps the old case.
      await built.repo.sh("config", "core.ignorecase", "false");
      await built.repo.sh("rm", "-q", "--cached", COLDREAD_REL);
      const head = await built.repo.commit(
        {},
        "the cold read under another case",
      );
      expect(
        (
          await built.repo.sh(
            "ls-tree",
            "--name-only",
            `${head}:specs/s1/review`,
          )
        ).split("\n"),
      ).toEqual(["COLDREAD.md"]);
      const report = await check({ ...built, head }, approvedAt(head));
      expect(cond(report, 4)).toMatchObject({ ok: true, code: "ok" });
      expect(report.approved).toBe(true);
      expect(report.gaps).toEqual([UNRESOLVED]);
    },
  );
});
