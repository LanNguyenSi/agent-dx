/**
 * The level keys of `.spec-gate/config.yaml` through the built command and
 * a stub of the GitHub API on a loopback port: what the exit code is, and
 * that the report line says why. No test talks to the real API, and every
 * run is scanned for the token.
 */
import process from "node:process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ApproveReport } from "../../src/approve/index.js";
import { runBounded, type Run } from "../canonical/helpers.js";
import {
  activityJson,
  eventJson,
  EVENTS_PATH,
  P,
  PROTECTION_PATH,
  PULL,
  PULL_PATH,
  pullJson,
  pullRequestRule,
  protectionJson,
  REPOSITORY,
  reviewJson,
  REVIEWS_PATH,
  RULES_PATH,
  sha,
  Stub,
  TOKEN,
} from "../host/stub.js";
import { REMOTE_MAIN, SPEC_REL } from "../lint/git-helpers.js";
import {
  CONFIG,
  OFF_CHAIN,
  build,
  codes,
  cond,
  keep,
  keepLanded,
  land,
  type Landed,
  type Scenario,
} from "./helpers.js";

const cliPath = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

/** What the host can say about the review enforcement of `main`. */
type Enforcement = "enforced" | "not-enforced" | "unknown";

let stub: Stub;

beforeAll(async () => {
  stub = await Stub.start();
});

afterAll(async () => {
  await stub.close();
});

/**
 * A host on which everything holds for the pull request of `s` but the
 * review enforcement, which is as `enforcement` says: a ruleset that
 * requires one approval; rules and a classic protection that are readable
 * and require none; or rules without such a rule and a classic protection
 * that answers 404. With `merge` the pull request is merged at that commit.
 */
function hostOf(s: Scenario, enforcement: Enforcement, merge?: string): void {
  stub.reset();
  stub.on(PULL_PATH, {
    json: pullJson({
      head: { ref: "pr", sha: s.head, repo: { full_name: "dev/widgets" } },
      base: { ref: "main", sha: s.c1, repo: { full_name: REPOSITORY } },
      ...(merge === undefined
        ? {}
        : {
            state: "closed",
            merged: true,
            merged_at: "2024-05-01T12:00:00Z",
            merge_commit_sha: merge,
          }),
    }),
  });
  stub.on(REVIEWS_PATH, { json: [reviewJson("alice", "APPROVED", s.head, 1)] });
  stub.on(RULES_PATH, {
    json: enforcement === "enforced" ? [pullRequestRule(1)] : [],
  });
  if (enforcement === "not-enforced") {
    stub.on(PROTECTION_PATH, { json: protectionJson() });
  } else if (enforcement === "unknown") {
    stub.on(PROTECTION_PATH, { status: 404, json: { message: "Not Found" } });
  }
  stub.on(`${P}/commits`, { json: [{ sha: s.c1 }] });
  stub.on(`${P}/commits/${s.c1}/pulls`, {
    json: [
      {
        number: 3,
        merged_at: "2024-05-01T11:00:00Z",
        merge_commit_sha: s.c1,
        head: { ref: "settings", sha: sha("d") },
        base: { ref: "main", repo: { full_name: REPOSITORY } },
      },
    ],
  });
  stub.on(`${P}/pulls/3/reviews`, {
    json: [reviewJson("bob", "APPROVED", sha("d"), 1)],
  });
  stub.on(`${P}/activity`, {
    json: [
      ...(merge === undefined
        ? []
        : [
            activityJson(OFF_CHAIN, merge, "12:00:00", "pr_merge"),
            activityJson(s.c1, OFF_CHAIN, "11:59:30", "force_push"),
          ]),
      activityJson(sha("0"), s.c1, "09:00:00", "branch_creation"),
    ],
  });
  stub.on(EVENTS_PATH, {
    json: [
      eventJson("labeled", "09:50:00"),
      ...(merge === undefined
        ? []
        : [eventJson("merged", "12:00:00"), eventJson("closed", "12:00:00")]),
    ],
  });
}

/** Runs the built command for `s` against the stub; the token must be in no output. */
async function approveCheck(s: Scenario, extra: string[] = []): Promise<Run> {
  const run = await runBounded(
    process.execPath,
    [
      cliPath,
      "approve-check",
      s.spec,
      "--repo",
      s.dir,
      "--default-ref",
      REMOTE_MAIN,
      "--github-repo",
      REPOSITORY,
      "--pr",
      String(PULL),
      "--api-url",
      stub.url,
      ...extra,
    ],
    { env: { ...process.env, GITHUB_TOKEN: TOKEN }, timeoutMs: 30_000 },
  );
  expect(run.timedOut).toBe(false);
  expect(run.stdout.includes(TOKEN), "the token on stdout").toBe(false);
  expect(run.stderr.includes(TOKEN), "the token on stderr").toBe(false);
  return run;
}

/** The one report line of a run. */
function reportOf(run: Run): ApproveReport {
  expect(run.stderr).toBe("");
  const lines = run.stdout.split("\n").filter((line) => line !== "");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as ApproveReport;
}

const gapCodes = (report: ApproveReport): string[] =>
  report.gaps.map((gap) => gap.code);

describe(
  "spec-gate approve-check and review_enforcement",
  { timeout: 120_000 },
  () => {
    /** The settings of the default branch say nothing, `require` and `report`. */
    const OPEN = {} as Record<"absent" | "require" | "report", Scenario>;
    /** `report`, merged by a squash. */
    let MERGED: Landed;

    beforeAll(async () => {
      OPEN.absent = keep(await build());
      OPEN.require = keep(
        await build({ config: `${CONFIG}review_enforcement: require\n` }),
      );
      const report = `${CONFIG}review_enforcement: report\n`;
      OPEN.report = keep(await build({ config: report }));
      MERGED = keepLanded(
        await land(await build({ config: report }), "squash"),
      );
    }, 240_000);

    it.each(["absent", "require"] as const)(
      "%s, the enforcement cannot be read: exit 1, approval-not-enforced",
      async (level) => {
        hostOf(OPEN[level], "unknown");
        const run = await approveCheck(OPEN[level]);
        expect(run.code).toBe(1);
        const report = reportOf(run);
        expect(report.approved).toBe(false);
        expect(cond(report, 6).code).toBe("approval-not-enforced");
        expect(gapCodes(report)).toEqual([]);
      },
    );

    it("report, the enforcement cannot be read: exit 0, approved, and the report names the gap", async () => {
      hostOf(OPEN.report, "unknown");
      const run = await approveCheck(OPEN.report);
      expect(run.code).toBe(0);
      const report = reportOf(run);
      expect(report.approved).toBe(true);
      expect(codes(report)).toEqual(Array(8).fill("ok"));
      expect(cond(report, 6).message).toContain("could not be verified");
      expect(cond(report, 6).message).toContain(
        "a merge without a review may be possible",
      );
      expect(gapCodes(report)).toEqual(["review-enforcement-unverified"]);
      expect(report.gaps[0]!.message).toContain("condition 6");
      // The classic protection was asked for, and answered that it cannot be read.
      expect(stub.hitsOf(PROTECTION_PATH)).toHaveLength(1);
    });

    it("report, the host reads that no review is required: exit 1, approval-not-enforced", async () => {
      hostOf(OPEN.report, "not-enforced");
      const run = await approveCheck(OPEN.report);
      expect(run.code).toBe(1);
      const report = reportOf(run);
      expect(report.approved).toBe(false);
      expect(cond(report, 6).code).toBe("approval-not-enforced");
      expect(gapCodes(report)).toEqual([]);
    });

    it("report, the host fails to answer about the rules: exit 1, host-failed", async () => {
      hostOf(OPEN.report, "unknown");
      stub.on(RULES_PATH, { status: 500, json: { message: "Server Error" } });
      const run = await approveCheck(OPEN.report);
      expect(run.code).toBe(1);
      const report = reportOf(run);
      expect(cond(report, 6).code).toBe("host-failed");
      expect(gapCodes(report)).toEqual([]);
    });

    it("report, the review is enforced: exit 0 without a gap", async () => {
      hostOf(OPEN.report, "enforced");
      const run = await approveCheck(OPEN.report);
      expect(run.code).toBe(0);
      const report = reportOf(run);
      expect(report.approved).toBe(true);
      expect(gapCodes(report)).toEqual([]);
    });

    it("report after the merge, the enforcement cannot be read: exit 0 with the gap", async () => {
      hostOf(MERGED, "unknown", MERGED.merge);
      const run = await approveCheck(MERGED, ["--merged"]);
      expect(run.code).toBe(0);
      const report = reportOf(run);
      expect(report.mode).toBe("merged");
      expect(report.approved).toBe(true);
      expect(gapCodes(report)).toEqual(["review-enforcement-unverified"]);
    });

    it("report after the merge, no review is required: exit 1", async () => {
      hostOf(MERGED, "not-enforced", MERGED.merge);
      const run = await approveCheck(MERGED, ["--merged"]);
      expect(run.code).toBe(1);
      expect(cond(reportOf(run), 6).code).toBe("approval-not-enforced");
    });
  },
);

describe("spec-gate approve-check and approval", { timeout: 120_000 }, () => {
  /** The settings of the default branch say nothing, `required` and `none`. */
  const OPEN = {} as Record<"absent" | "required" | "none", Scenario>;
  /** `none`, merged by a squash. */
  let MERGED: Landed;

  beforeAll(async () => {
    OPEN.absent = keep(await build());
    OPEN.required = keep(
      await build({ config: `${CONFIG}approval: required\n` }),
    );
    const none = `${CONFIG}approval: none\n`;
    OPEN.none = keep(await build({ config: none }));
    MERGED = keepLanded(await land(await build({ config: none }), "squash"));
  }, 240_000);

  it.each(["absent", "required"] as const)(
    "%s, every condition holds: exit 0, approved, no gap",
    async (level) => {
      hostOf(OPEN[level], "enforced");
      const run = await approveCheck(OPEN[level]);
      expect(run.code).toBe(0);
      const report = reportOf(run);
      expect(report.approved).toBe(true);
      expect(gapCodes(report)).toEqual([]);
    },
  );

  it("none, every condition holds: exit 1, not approved, and the report names the gap", async () => {
    hostOf(OPEN.none, "enforced");
    const run = await approveCheck(OPEN.none);
    expect(run.code).toBe(1);
    const report = reportOf(run);
    expect(codes(report)).toEqual(Array(8).fill("ok"));
    expect(report.approved).toBe(false);
    expect(report.approve_reported).toBe(false);
    expect(gapCodes(report)).toEqual(["approval-disabled"]);
    expect(report.gaps[0]!.message).toContain("approval is none");
  });

  it("none, a condition fails: exit 1, the condition and the gap both say so", async () => {
    hostOf(OPEN.none, "not-enforced");
    const run = await approveCheck(OPEN.none);
    expect(run.code).toBe(1);
    const report = reportOf(run);
    expect(cond(report, 6).code).toBe("approval-not-enforced");
    expect(gapCodes(report)).toEqual(["approval-disabled"]);
  });

  it("none after the merge, every condition holds: exit 1 with the gap", async () => {
    hostOf(MERGED, "enforced", MERGED.merge);
    const run = await approveCheck(MERGED, ["--merged"]);
    expect(run.code).toBe(1);
    const report = reportOf(run);
    expect(report.mode).toBe("merged");
    expect(codes(report)).toEqual(Array(8).fill("ok"));
    expect(report.approved).toBe(false);
    expect(gapCodes(report)).toEqual(["approval-disabled"]);
  });
});

describe(
  "spec-gate approve-check and a probe artefact in the spec directory",
  { timeout: 120_000 },
  () => {
    it("committed at the head: exit 1, condition 4 says probe-artefact-present, the rest holds", async () => {
      const built = await build();
      const head = await built.repo.commit(
        { [`${SPEC_REL}/review/coldread.probe.md`]: "a probe cold read\n" },
        "probe artefact",
      );
      const s = keep({ ...built, head });
      hostOf(s, "enforced");
      const run = await approveCheck(s);
      expect(run.code).toBe(1);
      const report = reportOf(run);
      expect(cond(report, 4).code).toBe("probe-artefact-present");
      expect(report.approved).toBe(false);
    });
  },
);
