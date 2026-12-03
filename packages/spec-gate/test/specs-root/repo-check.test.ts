/**
 * `repo-check` under `specs_root`: the `log-missing` finding looks at the
 * spec root of the settings at the reference commit (never HEAD's), and a
 * root that moves away from a proposed spec is `specs-root-moved`.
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
      expect(found(repo)).toEqual(["specs/a/spec.md log-missing"]);
    });
  });

  describe("specs-root-moved", () => {
    const proposed = {
      "specs/a/spec.md": spec("a", "proposed"),
      "specs/a/bindings.log": LOG,
    };

    it("the head moves the root away from a proposed spec that stays: a finding at the spec", async () => {
      const repo = await merged(proposed);
      await repo.commit({ [CONFIG]: rootIs("docs/specs") }, "move the root");
      const report = check(repo);
      expect(report.findings.map((f) => `${f.path} ${f.code}`)).toEqual([
        "specs/a/spec.md specs-root-moved",
      ]);
      expect(report.findings[0]!.message).toContain("specs/");
      expect(report.findings[0]!.message).toContain("docs/specs");
      expect(report.ok).toBe(false);
    });

    it("the head moves the root and no spec of the diff base is under the old root: no finding", async () => {
      const repo = await merged({ "README.md": "x\n" });
      await repo.commit({ [CONFIG]: rootIs("docs/specs") }, "move the root");
      expect(found(repo)).toEqual([]);
    });

    it("the head moves the root and the old root holds only a draft: no finding", async () => {
      const repo = await merged({ "specs/a/spec.md": spec("a", "draft") });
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

    it("the root moves from docs/specs to specs and the spec stays under docs/specs: a finding", async () => {
      const repo = await merged({
        [CONFIG]: rootIs("docs/specs"),
        "docs/specs/a/spec.md": spec("a", "proposed"),
        "docs/specs/a/bindings.log": LOG,
      });
      await repo.commit({ [CONFIG]: rootIs("specs") }, "move the root back");
      expect(found(repo)).toEqual(["docs/specs/a/spec.md specs-root-moved"]);
    });

    const moveTo = (extra: Record<string, string | null>) => ({
      [CONFIG]: rootIs("docs/specs"),
      "specs/a/spec.md": null,
      "specs/a/bindings.log": null,
      ...extra,
    });

    it("the head moves the root and the spec with its log unchanged: no finding", async () => {
      const repo = await merged(proposed);
      await repo.commit(
        moveTo({
          "docs/specs/a/spec.md": spec("a", "proposed"),
          "docs/specs/a/bindings.log": LOG,
        }),
        "move the root and the spec",
      );
      expect(found(repo)).toEqual([]);
    });

    it("the head moves the root and the spec, and the log grows at the new place: no finding", async () => {
      const repo = await merged(proposed);
      await repo.commit(
        moveTo({
          "docs/specs/a/spec.md": spec("a", "proposed"),
          "docs/specs/a/bindings.log": `${LOG}one more line\n`,
        }),
        "move the root and the spec",
      );
      expect(found(repo)).toEqual([]);
    });

    it("the head moves the root and the spec but not the log: every removal is reported", async () => {
      const repo = await merged(proposed);
      await repo.commit(
        {
          [CONFIG]: rootIs("docs/specs"),
          "docs/specs/a/spec.md": spec("a", "proposed"),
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

    it("the head moves the root and the spec with a rewritten log: a finding", async () => {
      const repo = await merged(proposed);
      await repo.commit(
        moveTo({
          "docs/specs/a/spec.md": spec("a", "proposed"),
          "docs/specs/a/bindings.log": "a fresh log line\n",
        }),
        "move the root, restart the log",
      );
      expect(found(repo)).toContain("specs/a/spec.md specs-root-moved");
    });

    it("a same-id draft at the new root, the proposed spec removed: a finding", async () => {
      const repo = await merged(proposed);
      await repo.commit(
        moveTo({ "docs/specs/a/spec.md": spec("a", "draft") }),
        "move the root, a draft with the same id",
      );
      expect(found(repo)).toContain("specs/a/spec.md specs-root-moved");
    });

    it("a same-id draft at the new root that carries the old log unchanged: a finding", async () => {
      const repo = await merged(proposed);
      await repo.commit(
        moveTo({
          "docs/specs/a/spec.md": spec("a", "draft"),
          "docs/specs/a/bindings.log": LOG,
        }),
        "move the root, back to draft",
      );
      expect(found(repo)).toContain("specs/a/spec.md specs-root-moved");
    });

    it("a same-id proposed spec with a fresh log at the new root: a finding", async () => {
      const repo = await merged(proposed);
      await repo.commit(
        moveTo({
          "docs/specs/a/spec.md": spec("a", "proposed"),
          "docs/specs/a/bindings.log": "a fresh log line\n",
        }),
        "move the root, a fresh log",
      );
      expect(found(repo)).toContain("specs/a/spec.md specs-root-moved");
    });

    it("a proposed spec at the new root without any log: a finding", async () => {
      const repo = await merged(proposed);
      await repo.commit(
        moveTo({ "docs/specs/a/spec.md": spec("a", "proposed") }),
        "move the root, no log",
      );
      expect(found(repo)).toContain("specs/a/spec.md specs-root-moved");
    });

    it("a superseded spec left under the old root: a finding", async () => {
      const superseded = spec("a", "superseded").replace(
        /^status: superseded$/m,
        "status: superseded\nsuperseded_by: b",
      );
      const repo = await merged({ "specs/a/spec.md": superseded });
      await repo.commit({ [CONFIG]: rootIs("docs/specs") }, "move the root");
      expect(found(repo)).toEqual(["specs/a/spec.md specs-root-moved"]);
    });

    it("a draft with a merged log left under the old root: a finding", async () => {
      const repo = await merged({
        "specs/a/spec.md": spec("a", "draft"),
        "specs/a/bindings.log": LOG,
      });
      await repo.commit({ [CONFIG]: rootIs("docs/specs") }, "move the root");
      expect(found(repo)).toEqual(["specs/a/spec.md specs-root-moved"]);
    });

    it("a superseded spec moved with its log: no finding", async () => {
      const superseded = spec("a", "superseded").replace(
        /^status: superseded$/m,
        "status: superseded\nsuperseded_by: b",
      );
      const repo = await merged({
        "specs/a/spec.md": superseded,
        "specs/a/bindings.log": LOG,
      });
      await repo.commit(
        moveTo({
          "docs/specs/a/spec.md": superseded,
          "docs/specs/a/bindings.log": LOG,
        }),
        "move the root and the spec",
      );
      expect(found(repo)).toEqual([]);
    });

    it("the spec of the new root has another id: a finding", async () => {
      const repo = await merged(proposed);
      await repo.commit(
        {
          [CONFIG]: rootIs("docs/specs"),
          "docs/specs/a/spec.md": spec("other", "proposed"),
          "docs/specs/a/bindings.log": LOG,
        },
        "move the root, another spec at the name",
      );
      expect(found(repo)).toContain("specs/a/spec.md specs-root-moved");
    });

    it("a proposed spec outside the layout is judged by its path, not by the root", async () => {
      const repo = await merged({
        "elsewhere/a/spec.md": spec("a", "proposed"),
        "elsewhere/a/bindings.log": LOG,
      });
      await repo.commit({ [CONFIG]: rootIs("docs/specs") }, "move the root");
      expect(found(repo)).toEqual([]);
    });
  });
});
