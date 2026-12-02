import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { lintSpecDir } from "../../src/lint/index.js";
import { REMOTE_MAIN, type Repo } from "./git-helpers.js";
import {
  codesOf,
  draftRepo,
  lintGit,
  ofLogRule,
  proposedRepo,
} from "../state/helpers.js";
import { isolateGitHome } from "../state/ignore-helpers.js";

const LOG_PATH = "specs/s1/bindings.log";

/** A proposed spec whose log is in the work tree and not in the index. */
async function untrackedLog(): Promise<Repo> {
  const { repo } = await proposedRepo();
  await repo.sh("rm", "--cached", "-q", LOG_PATH);
  // `Repo.commit` runs `git add -A`, which would take the log back.
  await repo.sh("commit", "-q", "-m", "forget the log");
  expect(fs.existsSync(path.join(repo.dir, LOG_PATH))).toBe(true);
  return repo;
}

describe(
  "the bindings-log rule and an ignored log",
  { timeout: 60_000 },
  () => {
    const globalIgnore = isolateGitHome();

    it("an untracked log under a matching root rule is log-ignored, at proposed and under --final", async () => {
      const repo = await untrackedLog();
      expect(codesOf(lintGit(repo))).toEqual([]);
      await repo.commit({ ".gitignore": "*.log\n" }, "ignore");
      expect(codesOf(lintGit(repo))).toEqual(["log-ignored"]);
      expect(codesOf(lintGit(repo, { final: true }))).toEqual(["log-ignored"]);
      const [finding] = ofLogRule(lintGit(repo, { final: true }));
      expect(finding).toMatchObject({
        file: "bindings.log",
        code: "log-ignored",
      });
      expect(finding!.message).toContain(LOG_PATH);
      expect(finding!.message).toContain(".gitignore:1 (pattern *.log)");
      expect(finding!.message).toContain("!specs/*/bindings.log");
    });

    it("a tracked log under a matching rule is not reported: git tracks it", async () => {
      const { repo } = await proposedRepo();
      await repo.commit({ ".gitignore": "*.log\n" }, "ignore");
      expect(await repo.sh("ls-files", LOG_PATH)).toBe(LOG_PATH);
      expect(codesOf(lintGit(repo))).toEqual([]);
      expect(codesOf(lintGit(repo, { final: true }))).toEqual([]);
    });

    it("an exception for the log after the rule is not reported", async () => {
      const repo = await untrackedLog();
      await repo.commit(
        { ".gitignore": "*.log\n!specs/*/bindings.log\n" },
        "ignore",
      );
      expect(codesOf(lintGit(repo, { final: true }))).toEqual([]);
    });

    it("an untracked log that no rule matches is not reported", async () => {
      const repo = await untrackedLog();
      await repo.commit({ ".gitignore": "*.tmp\n" }, "ignore");
      expect(codesOf(lintGit(repo, { final: true }))).toEqual([]);
    });

    it("a nested specs/.gitignore is reported with its source", async () => {
      const repo = await untrackedLog();
      await repo.commit({ "specs/.gitignore": "*.log\n" }, "nested");
      const [finding] = ofLogRule(lintGit(repo, { final: true }));
      expect(finding!.code).toBe("log-ignored");
      expect(finding!.message).toContain("specs/.gitignore:1");
    });

    it("a rule in .git/info/exclude is reported with its source", async () => {
      const repo = await untrackedLog();
      fs.mkdirSync(path.join(repo.dir, ".git", "info"), { recursive: true });
      const exclude = path.join(repo.dir, ".git", "info", "exclude");
      fs.writeFileSync(exclude, "bindings.log\n");
      const [finding] = ofLogRule(lintGit(repo, { final: true }));
      expect(finding!.code).toBe("log-ignored");
      expect(finding!.message).toContain(".git/info/exclude:1");
      fs.writeFileSync(exclude, "");
      expect(codesOf(lintGit(repo, { final: true }))).toEqual([]);
    });

    it("a global ignore file is reported, and its absence is not", async () => {
      const repo = await untrackedLog();
      expect(codesOf(lintGit(repo, { final: true }))).toEqual([]);
      fs.writeFileSync(globalIgnore(), "*.log\n");
      expect(codesOf(lintGit(repo, { final: true }))).toEqual(["log-ignored"]);
    });

    it("an off-layout spec with an untracked, ignored log is spec-off-layout alone: the layout decides first", async () => {
      const repo = await untrackedLog();
      // The `*.log` rule keeps the log out of the commit that moves the spec.
      fs.writeFileSync(path.join(repo.dir, ".gitignore"), "*.log\n");
      fs.mkdirSync(path.join(repo.dir, "other"));
      fs.renameSync(
        path.join(repo.dir, "specs", "s1"),
        path.join(repo.dir, "other", "s1"),
      );
      await repo.sh("add", "-A");
      await repo.sh("commit", "-q", "-m", "move the spec off the layout");
      expect(
        fs.existsSync(path.join(repo.dir, "other", "s1", "bindings.log")),
      ).toBe(true);
      expect(await repo.sh("ls-files", "other/s1/bindings.log")).toBe("");
      for (const final of [false, true]) {
        const result = lintSpecDir(path.join(repo.dir, "other", "s1"), {
          final,
          git: { repo: repo.dir, defaultRef: REMOTE_MAIN },
        });
        if (!result.ok) throw new Error(result.message);
        expect(codesOf(result.report), String(final)).toEqual([
          "spec-off-layout",
        ]);
      }
    });

    it("a draft with no log is not asked about the log, whatever the rules say", async () => {
      const { repo } = await draftRepo();
      await repo.commit({ ".gitignore": "*.log\n" }, "ignore");
      expect(codesOf(lintGit(repo, { final: true }))).toEqual([]);
    });
  },
);
