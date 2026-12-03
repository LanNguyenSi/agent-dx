/**
 * `--default-ref` of a repository whose host default branch is `main` while
 * its integration branch is `develop`: the reference is always the commit the
 * option names, never the host default, and the short form of the option
 * value is refused as it is for lint.
 */
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { repoCheck, type RepoCheckReport } from "../../src/repo/index.js";
import { runBounded } from "../canonical/helpers.js";
import { REMOTE_MAIN, Repo } from "../lint/git-helpers.js";

const cliPath = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

/** The default ref of a repository that integrates on `develop`. */
const REMOTE_DEVELOP = "refs/remotes/origin/develop";

/**
 * A repository on the file protocol's model of a gitflow clone: `main` and
 * `develop` have both moved on from their common start, `origin/HEAD` names
 * `main` (as a clone of a host whose default branch is `main` writes it),
 * `refs/remotes/origin/develop` is the develop tip, and `pr` continues
 * develop.
 */
async function gitflowRepo(): Promise<{
  repo: Repo;
  main: string;
  develop: string;
  head: string;
}> {
  const repo = await Repo.create();
  await repo.commit({ "README.md": "one\n" }, "init");
  const start = await repo.head();
  await repo.checkout("develop", start);
  const develop = await repo.commit({ "on-develop.txt": "develop\n" }, "d");
  await repo.setRef(REMOTE_DEVELOP, develop);
  await repo.checkout("main");
  const main = await repo.commit({ "on-main.txt": "main\n" }, "m");
  await repo.setRef(REMOTE_MAIN, main);
  await repo.sh(
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
  );
  await repo.checkout("pr", develop);
  const head = await repo.commit({ "pr.txt": "pr\n" }, "pr work");
  return { repo, main, develop, head };
}

function report(repo: Repo, defaultRef: string): RepoCheckReport {
  const result = repoCheck({ repo: repo.dir, defaultRef });
  if (!result.ok) throw new Error(`refused: ${result.message}`);
  return result.report;
}

describe(
  "repo-check with a develop integration branch",
  { timeout: 60_000 },
  () => {
    it("measures against the commit --default-ref names, not the host default", async () => {
      const { repo, main, develop, head } = await gitflowRepo();
      const r = report(repo, REMOTE_DEVELOP);
      expect(r.reference).toBe(develop);
      expect(r.reference).not.toBe(main);
      expect(r.diff_base).toBe(develop);
      expect(r.head).toBe(head);
    });

    it("the host default branch is still the reference when it is named", async () => {
      const { repo, main, develop } = await gitflowRepo();
      const r = report(repo, REMOTE_MAIN);
      expect(r.reference).toBe(main);
      expect(r.reference).not.toBe(develop);
    });

    it("the short form of the value is refused with the lint message", async () => {
      const { repo } = await gitflowRepo();
      const run = await runBounded(process.execPath, [
        cliPath,
        "repo-check",
        "--repo",
        repo.dir,
        "--default-ref",
        "origin/develop",
      ]);
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain(
        "--default-ref is not a valid full ref name under refs/ (for example refs/remotes/origin/main)",
      );
    });
  },
);
