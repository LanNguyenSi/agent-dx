/**
 * `repo-check` under `specs_root`: the `log-missing` finding looks at the
 * spec root of the settings at the reference commit (never HEAD's), and a
 * change of the root while a protected spec lies under the old one is
 * `specs-root-moved`.
 */
import { describe, expect, it } from "vitest";
import { repoCheck, type RepoCheckReport } from "../../src/repo/index.js";
import { REMOTE_MAIN, Repo } from "../lint/git-helpers.js";
import { validFiles } from "../lint/helpers.js";

const LOG = "a merged log line\n";
const CONFIG = ".spec-gate/config.yaml";

/** The settings file with `specs_root` set to `root`. */
const rootIs = (root: string): string => `specs_root: ${root}\n`;

/** A `spec.md` that parses, with the given id and status. */
function spec(id: string, status: string): string {
  const text = validFiles()["spec.md"]!;
  return text
    .replace(/^id: .*$/m, `id: ${id}`)
    .replace(/^status: .*$/m, `status: ${status}`);
}

/** A repository whose default branch holds `files`, with a branch `pr` checked out from it. */
async function merged(files: Record<string, string>): Promise<Repo> {
  const repo = await Repo.create();
  await repo.commit({ "README.md": "one\n" }, "init");
  const main = await repo.commit(files, "merged");
  await repo.setRef(REMOTE_MAIN, main);
  await repo.checkout("pr", main);
  return repo;
}

function check(repo: Repo): RepoCheckReport {
  const result = repoCheck({ repo: repo.dir, defaultRef: REMOTE_MAIN });
  if (!result.ok) throw new Error(`usage error: ${result.message}`);
  return result.report;
}

const found = (repo: Repo): string[] =>
  check(repo).findings.map((f) => `${f.path} ${f.code}`);

describe("repo-check under the spec root", { timeout: 120_000 }, () => {
  describe("log-missing looks under the root of the reference", () => {
    it("root docs/specs: a proposed spec the head adds under docs/specs without a log is log-missing", async () => {
      const repo = await merged({ [CONFIG]: rootIs("docs/specs") });
      await repo.commit(
        { "docs/specs/a/spec.md": spec("a", "proposed") },
        "propose",
      );
      expect(found(repo)).toEqual(["docs/specs/a/spec.md log-missing"]);
    });

    it("root docs/specs: the same spec with its log is clean", async () => {
      const repo = await merged({ [CONFIG]: rootIs("docs/specs") });
      await repo.commit(
        {
          "docs/specs/a/spec.md": spec("a", "proposed"),
          "docs/specs/a/bindings.log": LOG,
        },
        "propose",
      );
      expect(found(repo)).toEqual([]);
    });

    it("root docs/specs: a proposed spec at specs/a is off the layout and not judged for a log", async () => {
      const repo = await merged({ [CONFIG]: rootIs("docs/specs") });
      await repo.commit(
        { "specs/a/spec.md": spec("a", "proposed") },
        "propose",
      );
      expect(found(repo)).toEqual([]);
    });

    it("root absent: a proposed spec at docs/specs/a is off the layout and not judged for a log", async () => {
      const repo = await merged({ "README.md": "x\n" });
      await repo.commit(
        { "docs/specs/a/spec.md": spec("a", "proposed") },
        "propose",
      );
      expect(found(repo)).toEqual([]);
    });

    it("root absent: a proposed spec at specs/a without a log is log-missing, as before", async () => {
      const repo = await merged({ "README.md": "x\n" });
      await repo.commit(
        { "specs/a/spec.md": spec("a", "proposed") },
        "propose",
      );
      expect(found(repo)).toEqual(["specs/a/spec.md log-missing"]);
    });

    it("root specs: the same as absent", async () => {
      const repo = await merged({ [CONFIG]: rootIs("specs") });
      await repo.commit(
        { "specs/a/spec.md": spec("a", "proposed") },
        "propose",
      );
      expect(found(repo)).toEqual(["specs/a/spec.md log-missing"]);
    });

    it("a deeper path below the root is not the layout", async () => {
      const repo = await merged({ [CONFIG]: rootIs("docs/specs") });
      await repo.commit(
        { "docs/specs/team/a/spec.md": spec("a", "proposed") },
        "propose",
      );
      expect(found(repo)).toEqual([]);
    });

    it("the head naming another root does not move the judgement: the reference's root decides", async () => {
      const repo = await merged({ "README.md": "x\n" });
      // The pull request adds a proposed spec at specs/ without a log and
      // sets the root to docs/specs in the same commit.
      await repo.commit(
        {
          [CONFIG]: rootIs("docs/specs"),
          "specs/a/spec.md": spec("a", "proposed"),
        },
        "propose and move the root",
      );
      // The reference's root judges the log; the added spec under the old
      // root is also a root change over a protected spec.
      expect(found(repo)).toEqual([
        "specs/a/spec.md log-missing",
        "specs/a/spec.md specs-root-moved",
      ]);
    });
  });

  describe("specs-root-moved", () => {
    const proposed = {
      "specs/a/spec.md": spec("a", "proposed"),
      "specs/a/bindings.log": LOG,
    };
    const supersededText = spec("b", "superseded").replace(
      /^status: superseded$/m,
      "status: superseded\nsuperseded_by: a",
    );

    it("the head changes the root and a proposed spec stays under the old root: a finding at the spec", async () => {
      const repo = await merged(proposed);
      await repo.commit({ [CONFIG]: rootIs("docs/specs") }, "move the root");
      const report = check(repo);
      expect(report.findings.map((f) => `${f.path} ${f.code}`)).toEqual([
        "specs/a/spec.md specs-root-moved",
      ]);
      expect(report.findings[0]!.message).toContain("specs/");
      expect(report.findings[0]!.message).toContain("docs/specs");
      expect(report.findings[0]!.message).toContain("set once");
      expect(report.findings[0]!.message).toContain("status proposed");
      expect(report.ok).toBe(false);
    });

    it("a superseded spec left under the old root: a finding", async () => {
      const repo = await merged({ "specs/b/spec.md": supersededText });
      await repo.commit({ [CONFIG]: rootIs("docs/specs") }, "move the root");
      expect(found(repo)).toEqual(["specs/b/spec.md specs-root-moved"]);
    });

    it("a draft with a merged log left under the old root: a finding", async () => {
      const repo = await merged({
        "specs/a/spec.md": spec("a", "draft"),
        "specs/a/bindings.log": LOG,
      });
      await repo.commit({ [CONFIG]: rootIs("docs/specs") }, "move the root");
      const report = check(repo);
      expect(report.findings.map((f) => `${f.path} ${f.code}`)).toEqual([
        "specs/a/spec.md specs-root-moved",
      ]);
      expect(report.findings[0]!.message).toContain("a bindings.log");
      expect(report.findings[0]!.message).not.toContain("status ");
    });

    it("every protected spec left under the old root is its own finding, a draft without a log is none", async () => {
      const repo = await merged({
        ...proposed,
        "specs/b/spec.md": supersededText,
        "specs/c/spec.md": spec("c", "draft"),
      });
      await repo.commit({ [CONFIG]: rootIs("docs/specs") }, "move the root");
      expect(found(repo)).toEqual([
        "specs/a/spec.md specs-root-moved",
        "specs/b/spec.md specs-root-moved",
      ]);
    });

    it("the root moves from docs/specs to specs and the spec stays under docs/specs: a finding", async () => {
      const repo = await merged({
        [CONFIG]: rootIs("docs/specs"),
        "docs/specs/a/spec.md": spec("a", "proposed"),
        "docs/specs/a/bindings.log": LOG,
      });
      await repo.commit({ [CONFIG]: rootIs("specs") }, "move the root back");
      expect(found(repo)).toEqual(["docs/specs/a/spec.md specs-root-moved"]);
    });

    it("the spec and its log copied to the new root, the old ones kept: a finding for the old spec", async () => {
      const repo = await merged(proposed);
      await repo.commit(
        {
          [CONFIG]: rootIs("docs/specs"),
          "docs/specs/a/spec.md": spec("a", "proposed"),
          "docs/specs/a/bindings.log": LOG,
        },
        "copy the spec to the new root",
      );
      expect(found(repo)).toEqual(["specs/a/spec.md specs-root-moved"]);
    });

    it("the spec and its log moved to the new root: the move is reported with its removals", async () => {
      const repo = await merged(proposed);
      await repo.commit(
        {
          [CONFIG]: rootIs("docs/specs"),
          "docs/specs/a/spec.md": spec("a", "proposed"),
          "docs/specs/a/bindings.log": LOG,
          "specs/a/spec.md": null,
          "specs/a/bindings.log": null,
        },
        "move the root and the spec",
      );
      expect(found(repo)).toEqual([
        "specs/a/bindings.log log-removed",
        "specs/a/spec.md spec-removed",
        "specs/a/spec.md specs-root-moved",
      ]);
    });

    it("one spec moved and a second deleted under the old root: both are reported in full", async () => {
      const repo = await merged({
        ...proposed,
        "specs/b/spec.md": supersededText,
        "specs/b/bindings.log": LOG,
      });
      await repo.commit(
        {
          [CONFIG]: rootIs("docs/specs"),
          "docs/specs/a/spec.md": spec("a", "proposed"),
          "docs/specs/a/bindings.log": LOG,
          "specs/a/spec.md": null,
          "specs/a/bindings.log": null,
          "specs/b/spec.md": null,
          "specs/b/bindings.log": null,
        },
        "move one, delete the other",
      );
      expect(found(repo)).toEqual([
        "specs/a/bindings.log log-removed",
        "specs/a/spec.md spec-removed",
        "specs/a/spec.md specs-root-moved",
        "specs/b/bindings.log log-removed",
        "specs/b/spec.md spec-removed",
        "specs/b/spec.md specs-root-moved",
      ]);
    });

    it("a protected spec outside the layout is judged by its path, whatever the root", async () => {
      const repo = await merged({
        "elsewhere/a/spec.md": spec("a", "proposed"),
        "elsewhere/a/bindings.log": LOG,
      });
      await repo.commit({ [CONFIG]: rootIs("docs/specs") }, "move the root");
      expect(found(repo)).toEqual([]);
    });

    it("a protected spec deeper below the old root is not the layout: no finding", async () => {
      const repo = await merged({
        "specs/team/a/spec.md": spec("a", "proposed"),
        "specs/team/a/bindings.log": LOG,
      });
      await repo.commit({ [CONFIG]: rootIs("docs/specs") }, "move the root");
      expect(found(repo)).toEqual([]);
    });

    it("the root changes and the old root holds only drafts without a log: no finding", async () => {
      const repo = await merged({
        "specs/a/spec.md": spec("a", "draft"),
        "specs/b/spec.md": spec("b", "draft"),
      });
      await repo.commit({ [CONFIG]: rootIs("docs/specs") }, "move the root");
      expect(found(repo)).toEqual([]);
    });

    it("the root changes and the drafts move along with it: no finding", async () => {
      const repo = await merged({ "specs/a/spec.md": spec("a", "draft") });
      await repo.commit(
        {
          [CONFIG]: rootIs("docs/specs"),
          "docs/specs/a/spec.md": spec("a", "draft"),
          "specs/a/spec.md": null,
        },
        "move the root and the draft",
      );
      expect(found(repo)).toEqual([]);
    });

    it("the root changes in a repository without any spec: no finding", async () => {
      const repo = await merged({ "README.md": "x\n" });
      await repo.commit({ [CONFIG]: rootIs("docs/specs") }, "move the root");
      expect(found(repo)).toEqual([]);
    });

    it("the head leaves the root as it is: no finding", async () => {
      const repo = await merged({ ...proposed, [CONFIG]: rootIs("specs") });
      await repo.commit({ "README.md": "changed\n" }, "unrelated");
      expect(found(repo)).toEqual([]);
    });

    it("the head names the default root explicitly where there was none: no finding", async () => {
      const repo = await merged(proposed);
      await repo.commit({ [CONFIG]: rootIs("specs") }, "spell the default");
      expect(found(repo)).toEqual([]);
    });
  });

  describe("specs-root-moved reads three trees", () => {
    const proposed = {
      "specs/a/spec.md": spec("a", "proposed"),
      "specs/a/bindings.log": LOG,
    };

    /**
     * A repository whose branch `pr` forked from the default branch before
     * the default branch gained `proposed`, and changes only the root. The
     * default branch (`tip`) is the reference.
     */
    async function forked(): Promise<{ repo: Repo; tip: string }> {
      const repo = await merged({ "README.md": "x\n" });
      await repo.commit({ [CONFIG]: rootIs("docs/specs") }, "move the root");
      const fork = await repo.sh("rev-parse", "pr~1");
      await repo.checkout("tip", fork);
      const tip = await repo.commit(proposed, "propose after the fork");
      await repo.setRef(REMOTE_MAIN, tip);
      await repo.checkout("pr");
      return { repo, tip };
    }

    it("the default branch gains a proposed spec after the fork and the branch changes only the root: a finding", async () => {
      const { repo } = await forked();
      const report = check(repo);
      expect(report.findings.map((f) => `${f.path} ${f.code}`)).toEqual([
        "specs/a/spec.md specs-root-moved",
      ]);
      expect(report.findings[0]!.message).toContain("status proposed");
      expect(report.findings[0]!.message).toContain("default-branch tip");
    });

    it("the same branch after it merged the default-branch tip: one finding, not one per tree", async () => {
      const { repo } = await forked();
      await repo.sh("merge", "-q", "--no-edit", "tip");
      const report = check(repo);
      expect(report.findings.map((f) => `${f.path} ${f.code}`)).toEqual([
        "specs/a/spec.md specs-root-moved",
      ]);
      // The tree that names the spec first, the diff base, words the message.
      expect(report.findings[0]!.message).toContain(
        "(status proposed at the diff base)",
      );
    });

    it("the spec only the diff base holds under the old root, deleted on both sides: the move of the root is reported with the removals", async () => {
      const repo = await merged(proposed);
      await repo.commit(
        {
          [CONFIG]: rootIs("docs/specs"),
          "specs/a/spec.md": null,
          "specs/a/bindings.log": null,
        },
        "move the root and delete the spec",
      );
      const fork = await repo.sh("rev-parse", "pr~1");
      await repo.checkout("tip", fork);
      const tip = await repo.commit(
        { "specs/a/spec.md": null, "specs/a/bindings.log": null },
        "delete the spec on the default branch",
      );
      await repo.setRef(REMOTE_MAIN, tip);
      await repo.checkout("pr");
      expect(found(repo)).toEqual([
        "specs/a/bindings.log log-removed",
        "specs/a/spec.md spec-removed",
        "specs/a/spec.md specs-root-moved",
      ]);
    });

    it("the change sets the root and adds a proposed spec with its log under the old root: a finding", async () => {
      const repo = await merged({ "README.md": "x\n" });
      await repo.commit(
        { [CONFIG]: rootIs("docs/specs"), ...proposed },
        "move the root and propose under the old one",
      );
      const report = check(repo);
      expect(report.findings.map((f) => `${f.path} ${f.code}`)).toEqual([
        "specs/a/spec.md specs-root-moved",
      ]);
      expect(report.findings[0]!.message).toContain("at HEAD");
    });

    it("the change sets the root and adds a draft without a log under the old root: no finding", async () => {
      const repo = await merged({ "README.md": "x\n" });
      await repo.commit(
        {
          [CONFIG]: rootIs("docs/specs"),
          "specs/a/spec.md": spec("a", "draft"),
        },
        "move the root and start a draft under the old one",
      );
      expect(found(repo)).toEqual([]);
    });

    it("the root changes and no tree holds a protected spec under the old root: no finding", async () => {
      const repo = await merged({ "README.md": "x\n" });
      await repo.commit({ [CONFIG]: rootIs("docs/specs") }, "move the root");
      const fork = await repo.sh("rev-parse", "pr~1");
      await repo.checkout("tip", fork);
      const tip = await repo.commit(
        { "specs/a/spec.md": spec("a", "draft") },
        "a draft without a log after the fork",
      );
      await repo.setRef(REMOTE_MAIN, tip);
      await repo.checkout("pr");
      expect(found(repo)).toEqual([]);
    });
  });
});
