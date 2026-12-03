/**
 * The level keys of `.spec-gate/config.yaml` and the lint rule
 * `spec-changes-config`: a spec pull request that writes a level key is an
 * error, whichever way it moves the level, so a level is only ever what the
 * default branch says.
 */
import { describe, expect, it, vi } from "vitest";
import {
  COMMANDS_OK,
  REMOTE_MAIN,
  Repo,
  lintIn,
  ofRule,
  specFiles,
} from "./git-helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const DEFAULT = { defaultRef: REMOTE_MAIN };
const BASE = "approvers: [alice]\nagent_identities: [spec-bot]\n";

/**
 * A default branch whose settings are `before`, and a branch `pr` that
 * writes `after` into them beside its own spec files.
 */
async function headWrites(before: string, after: string) {
  const repo = await Repo.create();
  await repo.commit({ "README.md": "one\n" }, "init");
  const c1 = await repo.commit(
    {
      ".spec-gate/commands.yaml": COMMANDS_OK,
      ".spec-gate/config.yaml": before,
    },
    "settings",
  );
  await repo.setRef(REMOTE_MAIN, c1);
  await repo.checkout("pr", c1);
  await repo.commit(
    { ".spec-gate/config.yaml": after, ...specFiles({ base: c1, ref: c1 }) },
    "spec and settings",
  );
  return lintIn(repo, DEFAULT);
}

describe("spec-changes-config and the level keys", () => {
  it.each([
    [
      "adds review_enforcement: report",
      BASE,
      `${BASE}review_enforcement: report\n`,
    ],
    [
      "lowers review_enforcement from require to report",
      `${BASE}review_enforcement: require\n`,
      `${BASE}review_enforcement: report\n`,
    ],
    [
      "raises review_enforcement from report to require",
      `${BASE}review_enforcement: report\n`,
      `${BASE}review_enforcement: require\n`,
    ],
    ["adds approval: none", BASE, `${BASE}approval: none\n`],
    [
      "switches approval from required to none",
      `${BASE}approval: required\n`,
      `${BASE}approval: none\n`,
    ],
    [
      "switches approval from none to required",
      `${BASE}approval: none\n`,
      `${BASE}approval: required\n`,
    ],
    ["drops approval: none", `${BASE}approval: none\n`, BASE],
  ])(
    "a spec pull request that %s is an error",
    async (_what, before, after) => {
      const report = await headWrites(before, after);
      const findings = ofRule(report, "spec-changes-config");
      expect(findings.map((f) => f.file)).toEqual([
        "repo:.spec-gate/config.yaml",
      ]);
      expect(findings[0]).toMatchObject({
        level: "error",
        code: "spec-changes-config",
      });
    },
  );

  it("a pull request that leaves the levels as they are is clean", async () => {
    const config = `${BASE}review_enforcement: report\napproval: none\n`;
    const repo = await Repo.create();
    await repo.commit({ "README.md": "one\n" }, "init");
    const c1 = await repo.commit(
      {
        ".spec-gate/commands.yaml": COMMANDS_OK,
        ".spec-gate/config.yaml": config,
      },
      "settings",
    );
    await repo.setRef(REMOTE_MAIN, c1);
    await repo.checkout("pr", c1);
    await repo.commit(specFiles({ base: c1, ref: c1 }), "spec");
    const report = lintIn(repo, DEFAULT);
    expect(ofRule(report, "spec-changes-config")).toEqual([]);
    // The settings of the default branch parse with the key set.
    expect(
      [...report.errors, ...report.warnings].filter(
        (f) => f.file === "repo:.spec-gate/config.yaml",
      ),
    ).toEqual([]);
  });
});
