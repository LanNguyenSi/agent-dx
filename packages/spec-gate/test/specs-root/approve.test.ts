/**
 * `specs_root` of `.spec-gate/config.yaml` and the approval check: the spec
 * directory is judged against the root of the settings at the tip of the
 * default branch (never the head of the pull request), and condition 6 asks
 * the host about `<root>/` and `.spec-gate/`. One case per input: the key
 * absent, `specs` and `docs/specs`, a spec under another root, a head that
 * changes the key, and a key that does not parse.
 */
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  REVIEW_ENFORCEMENT_UNVERIFIED_GAP,
  checkApproval,
  type ApproveReport,
  type ApproveResult,
} from "../../src/approve/index.js";
import {
  CONFIG,
  cond,
  failing,
  hostFor,
  land,
  landedPull,
  requestFor,
  type FakeHost,
  type Landed,
  type Scenario,
} from "../approve/helpers.js";
import { REMOTE_MAIN, refreshColdreadIn } from "../lint/git-helpers.js";
import { proposeSpecDir } from "../../src/state/index.js";
import { ID, configWith, keepRooted, rooted, type Rooted } from "./helpers.js";

const ALL_OK = Array(8).fill("ok") as string[];

/** What the check does for `s` and what it asked the host about. */
async function run(
  s: Scenario,
  says: Parameters<typeof hostFor>[1] = {},
): Promise<{ result: ApproveResult; host: FakeHost }> {
  const host = hostFor(s, says);
  const result = await checkApproval(requestFor(s, host));
  return { result, host };
}

function reportOf(result: ApproveResult): ApproveReport {
  if (result.kind !== "report") {
    throw new Error(`the check refused: ${result.message}`);
  }
  return result.report;
}

/** The paths the host was asked the enforcement of, in order. */
const asked = (host: FakeHost): string[] =>
  host.calls
    .filter((call) => call.startsWith("reviewEnforcement "))
    .map((call) => call.slice("reviewEnforcement ".length));

describe("approve-check under the spec root", { timeout: 180_000 }, () => {
  describe("which root the check judges", () => {
    let absent: Scenario;
    let plain: Scenario;
    let docs: Scenario;

    beforeAll(async () => {
      absent = keepRooted(await rooted(null));
      plain = keepRooted(await rooted("specs"));
      docs = keepRooted(await rooted("docs/specs"));
    }, 120_000);

    it("specs_root absent: specs/<name> is approved and the host is asked about specs/", async () => {
      const { result, host } = await run(absent);
      const report = reportOf(result);
      expect(report.conditions.map((c) => c.code)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
      expect(asked(host)).toEqual(["specs/", ".spec-gate/"]);
    });

    it("specs_root: specs is the same as absent", async () => {
      const { result, host } = await run(plain);
      expect(reportOf(result).approved).toBe(true);
      expect(asked(host)).toEqual(["specs/", ".spec-gate/"]);
    });

    it("specs_root: docs/specs approves docs/specs/<name> and the host is asked about docs/specs/", async () => {
      const { result, host } = await run(docs);
      const report = reportOf(result);
      expect(report.conditions.map((c) => c.code)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
      expect(asked(host)).toEqual(["docs/specs/", ".spec-gate/"]);
      expect(cond(report, 6).message).toContain(
        "the host enforces a review for docs/specs/ and .spec-gate/",
      );
    });

    it("the report names the paths the host was asked about, never specs/ for docs/specs", async () => {
      const { result, host } = await run(docs);
      expect(JSON.stringify(reportOf(result))).not.toContain('"specs/"');
      expect(host.calls).not.toContain("reviewEnforcement specs/");
    });
  });

  describe("a spec directory that is not under the root is refused", () => {
    it("specs/<name> when the root is docs/specs", async () => {
      const s = await rooted("docs/specs", {
        at: `specs/${ID}`,
        propose: false,
      });
      const { result, host } = await run(s);
      expect(result.kind).toBe("refused");
      expect(result.kind === "refused" && result.message).toContain(
        "docs/specs/<name>",
      );
      expect(host.calls).toEqual([]);
    });

    it("docs/specs/<name> when the root is absent", async () => {
      const s = await rooted(null, { at: `docs/specs/${ID}`, propose: false });
      const { result } = await run(s);
      expect(result.kind).toBe("refused");
      expect(result.kind === "refused" && result.message).toContain(
        "specs/<name>",
      );
    });

    it("one level too deep below the root", async () => {
      const s = await rooted("docs/specs", {
        at: `docs/specs/team/${ID}`,
        propose: false,
      });
      expect((await run(s)).result.kind).toBe("refused");
    });

    it("the root itself", async () => {
      const s = await rooted("docs/specs", {
        at: "docs/specs",
        propose: false,
      });
      expect((await run(s)).result.kind).toBe("refused");
    });
  });

  describe("the root comes from the tip of the default branch, never from the head", () => {
    /** The pull request head sets `specs_root` to `value` (`null`: removes the key). */
    async function headSets(s: Rooted, value: string | null): Promise<Rooted> {
      const head = await s.repo.commit(
        { ".spec-gate/config.yaml": configWith(value) },
        "the pull request changes the settings",
      );
      return { ...s, head };
    }

    it("the head moves the root to docs/specs while the tip names none: the spec at specs/ is still judged under specs", async () => {
      const s = await headSets(await rooted(null), "docs/specs");
      const { result, host } = await run(s);
      const report = reportOf(result);
      // Condition 7 fails for the change to the settings, and only it.
      expect(failing(report)).toContain(7);
      expect(asked(host)).toEqual(["specs/", ".spec-gate/"]);
    });

    it("the head removes the key while the tip names docs/specs: the spec at docs/specs is still judged under docs/specs", async () => {
      const s = await headSets(await rooted("docs/specs"), null);
      const { result, host } = await run(s);
      const report = reportOf(result);
      expect(failing(report)).toContain(7);
      expect(asked(host)).toEqual(["docs/specs/", ".spec-gate/"]);
    });

    it("the head names another root than the tip: the tip's root decides", async () => {
      const s = await headSets(await rooted("docs/specs"), "other/specs");
      const { result, host } = await run(s);
      expect(result.kind).toBe("report");
      expect(asked(host)).toEqual(["docs/specs/", ".spec-gate/"]);
    });
  });

  describe("a settings file that does not parse", () => {
    it.each([
      ["a parent segment", "../specs"],
      ["an absolute path", "/specs"],
      [".spec-gate", ".spec-gate"],
    ])(
      "specs_root with %s: the settings are config-invalid and specs/ is judged",
      async (_what, value) => {
        const s = await rooted(null, {
          config: `${CONFIG}specs_root: ${JSON.stringify(value)}\n`,
          propose: false,
        });
        const { result, host } = await run(s);
        const report = reportOf(result);
        expect(report.approved).toBe(false);
        expect(report.conditions.map((c) => c.code)).toContain(
          "config-invalid",
        );
        expect(asked(host)).toEqual(["specs/", ".spec-gate/"]);
      },
    );
  });

  describe("condition 6 for the configured root", () => {
    let docs: Scenario;

    beforeAll(async () => {
      docs = keepRooted(await rooted("docs/specs"));
    }, 120_000);

    it("a host that reports no review for docs/specs/ fails the condition and names it", async () => {
      const { result } = await run(docs, {
        enforcement: {
          "docs/specs/": "not-enforced",
          ".spec-gate/": "enforced",
        },
      });
      const report = reportOf(result);
      expect(failing(report)).toEqual([6]);
      expect(cond(report, 6)).toMatchObject({
        ok: false,
        code: "approval-not-enforced",
      });
      expect(cond(report, 6).message).toContain("docs/specs/: not-enforced");
    });

    it("a host that reports no review for .spec-gate/ fails the condition", async () => {
      const { result } = await run(docs, {
        enforcement: {
          "docs/specs/": "enforced",
          ".spec-gate/": "not-enforced",
        },
      });
      expect(failing(reportOf(result))).toEqual([6]);
    });

    it("an answer given for the old path alone leaves docs/specs/ unanswered: host-failed", async () => {
      const { result } = await run(docs, {
        enforcement: { "specs/": "enforced", ".spec-gate/": "enforced" },
      });
      const report = reportOf(result);
      expect(cond(report, 6)).toMatchObject({ ok: false, code: "host-failed" });
      expect(cond(report, 6).message).toContain("docs/specs/");
    });

    it("review_enforcement: report with an unreadable docs/specs/ holds and the gap names docs/specs/", async () => {
      const s = keepRooted(
        await rooted("docs/specs", {
          config: `${configWith("docs/specs")}review_enforcement: report\n`,
        }),
      );
      const { result } = await run(s, {
        enforcement: { "docs/specs/": "unknown", ".spec-gate/": "enforced" },
      });
      const report = reportOf(result);
      expect(cond(report, 6)).toMatchObject({ ok: true, code: "ok" });
      expect(cond(report, 6).message).toContain("docs/specs/");
      const gap = report.gaps.find(
        (g) => g.code === REVIEW_ENFORCEMENT_UNVERIFIED_GAP,
      );
      expect(gap?.message).toContain("docs/specs/");
      expect(report.approved).toBe(true);
    });
  });

  describe("after the merge (--merged)", () => {
    /** The check after the merge, with the host that reports `landed` as merged. */
    async function runLanded(
      landed: Landed,
    ): Promise<{ report: ApproveReport; host: FakeHost }> {
      const host = hostFor(landed, { pullRequest: landedPull(landed) });
      const result = await checkApproval(
        requestFor(landed, host, { merged: true }),
      );
      return { report: reportOf(result), host };
    }

    it("a merge commit under docs/specs is approved and the host is asked about docs/specs/", async () => {
      const { report, host } = await runLanded(
        await land(await rooted("docs/specs"), "merge-commit"),
      );
      expect(report.conditions.map((c) => c.code)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
      expect(asked(host)).toEqual(["docs/specs/", ".spec-gate/"]);
    });

    it("a squash merge under docs/specs is approved", async () => {
      const { report } = await runLanded(
        await land(await rooted("docs/specs"), "squash"),
      );
      expect(report.conditions.map((c) => c.code)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
    });

    it("a rebase merge under docs/specs is approved", async () => {
      const { report } = await runLanded(
        await land(await rooted("docs/specs"), "rebase"),
      );
      expect(report.approved).toBe(true);
    });

    it("a log merged under docs/specs that the tip's log does not extend: bindings-after-merge from the first parent", async () => {
      // A spec merged with its log, then a second pull request that puts it
      // back to draft without the log, edits it and proposes it again from
      // the base commit, where no log exists to compare with.
      const start = await rooted("docs/specs");
      const first = await land(start, "merge-commit");
      const merged = await first.repo.head();
      await first.repo.checkout("pr2", merged);
      const file = path.join(first.spec, "spec.md");
      fs.writeFileSync(
        file,
        fs
          .readFileSync(file, "utf8")
          .replace(/^status: proposed$/m, "status: draft")
          .replace("HTTP 401", "HTTP 403"),
      );
      refreshColdreadIn(first.dir, first.spec);
      await first.repo.commit(
        { [`${start.specPath}/bindings.log`]: null },
        "back to draft, without the log",
      );
      await first.repo.setRef(REMOTE_MAIN, first.c1);
      const result = proposeSpecDir(first.spec, {
        repo: first.dir,
        defaultRef: REMOTE_MAIN,
        base: first.c1,
      });
      await first.repo.setRef(REMOTE_MAIN, merged);
      if (result.kind !== "written") {
        throw new Error(`propose did not write: ${JSON.stringify(result)}`);
      }
      await first.repo.sh("add", "-A");
      const head = await first.repo.commit({}, "propose again");
      await first.repo.checkout("main");
      await first.repo.commit({ "second-filler.txt": "1\n" }, "second filler");
      await first.repo.sh("merge", "-q", "--no-ff", "-m", "merge pr2", head);
      const merge = await first.repo.head();
      await first.repo.setRef(REMOTE_MAIN, merge);
      const { report } = await runLanded({
        ...first,
        head,
        merge,
        landed: merge,
      });
      expect(cond(report, 4)).toMatchObject({
        ok: false,
        code: "bindings-after-merge",
      });
      expect(cond(report, 4).message).toContain(
        "from the first parent of the merge commit: log-rewritten",
      );
    });

    it("a merge under the default root is approved as before", async () => {
      const { report, host } = await runLanded(
        await land(await rooted(null), "merge-commit"),
      );
      expect(report.approved).toBe(true);
      expect(asked(host)).toEqual(["specs/", ".spec-gate/"]);
    });
  });
});
