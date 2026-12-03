/**
 * `runApproveCheck` and the spec root: the verb tells the adapter about the
 * root of the settings at the `--default-ref` commit, and only when it is not
 * the default, so an adapter built for a repository without the key is built
 * exactly as before.
 */
import { describe, expect, it } from "vitest";
import {
  TOKEN_VARIABLE,
  runApproveCheck,
  type ApproveCheckArgs,
  type ApproveReport,
} from "../../src/approve/index.js";
import type { GitHubHostOptions, HostAdapter } from "../../src/host/index.js";
import { REMOTE_MAIN } from "../lint/git-helpers.js";
import { configWith, rooted } from "./helpers.js";

const HOST = {} as unknown as HostAdapter;

const REPORT = {
  format: "spec-gate-approve/1",
  spec: "tiny-valid",
  approved: true,
} as unknown as ApproveReport;

/** The options the verb gave the adapter for a repository at `dir`. */
async function optionsFor(
  dir: string,
  over: Partial<ApproveCheckArgs> = {},
): Promise<GitHubHostOptions> {
  const seen: GitHubHostOptions[] = [];
  const args: ApproveCheckArgs = {
    specDir: `${dir}/specs/s1`,
    repo: dir,
    defaultRef: REMOTE_MAIN,
    githubRepo: "acme/widgets",
    pr: "7",
    ...over,
  };
  await runApproveCheck(
    args,
    { [TOKEN_VARIABLE]: "spec-gate-root-token-0d2c" },
    {
      createHost: (options) => {
        seen.push(options);
        return HOST;
      },
      check: async () => ({ kind: "report", report: REPORT }),
    },
  );
  expect(seen).toHaveLength(1);
  return seen[0]!;
}

describe("runApproveCheck: the spec root handed to the adapter", () => {
  it("specs_root absent: no specsRoot option", async () => {
    const s = await rooted(null);
    expect(await optionsFor(s.dir)).not.toHaveProperty("specsRoot");
  });

  it("specs_root: specs written out: no specsRoot option", async () => {
    const s = await rooted("specs");
    expect(await optionsFor(s.dir)).not.toHaveProperty("specsRoot");
  });

  it("specs_root: docs/specs: specsRoot docs/specs", async () => {
    const s = await rooted("docs/specs");
    expect(await optionsFor(s.dir)).toMatchObject({
      repository: "acme/widgets",
      pullRequest: 7,
      specsRoot: "docs/specs",
    });
  });

  it("the head naming another root does not reach the adapter: the tip decides", async () => {
    const s = await rooted("docs/specs");
    await s.repo.commit(
      { ".spec-gate/config.yaml": configWith("other/specs") },
      "the pull request changes the root",
    );
    expect(await optionsFor(s.dir)).toMatchObject({ specsRoot: "docs/specs" });
  });

  it("settings that do not parse: no specsRoot option", async () => {
    const s = await rooted(null, {
      config: "specs_root: ../elsewhere\n",
      propose: false,
    });
    expect(await optionsFor(s.dir)).not.toHaveProperty("specsRoot");
  });

  it("a default ref that does not resolve: no specsRoot option", async () => {
    const s = await rooted("docs/specs");
    const options = await optionsFor(s.dir, {
      defaultRef: "refs/remotes/origin/none",
    });
    expect(options).not.toHaveProperty("specsRoot");
  });

  it("a directory that is no repository: no specsRoot option", async () => {
    const options = await optionsFor("/nonexistent/spec-gate-root-test");
    expect(options).not.toHaveProperty("specsRoot");
  });
});
