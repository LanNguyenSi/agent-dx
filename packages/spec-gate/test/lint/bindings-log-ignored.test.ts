import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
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

    // The token of the environment in a field of the rule, each row with the
    // place git reports it in: the pattern, which git writes as it is, or the
    // path of the ignore file, which git quotes.
    const withheld: [string, string, "pattern" | "source", string][] = [
      [
        "a pattern where the token straddles the length cap",
        "madeUpToken0123456789abcdef",
        "pattern",
        "z".repeat(170),
      ],
      [
        "a pattern that holds a token with a quote, as it is",
        'madeUp"Token0123',
        "pattern",
        "",
      ],
      [
        "an excludes file path with a token the mask changes",
        "madeUp\u200bToken0123",
        "source",
        "",
      ],
      [
        "an excludes file path where git writes the quote of the token as JSON does",
        'madeUp"Token0123',
        "source",
        "",
      ],
      [
        "a pattern with the token of a variable that ends in a newline",
        "madeUpToken0123\n",
        "pattern",
        "",
      ],
      [
        "an excludes file path with a quoted token the mask also changes",
        'madeUp"To\u200bken0123',
        "source",
        "",
      ],
    ];

    for (const [name, token, field, padding] of withheld) {
      it(`${name}: the field is withheld`, async () => {
        const repo = await untrackedLog();
        // What git holds: the token as it is read from the variable.
        const held = token.trim();
        let where = ".gitignore:1";
        let shown = "(pattern (withheld: it holds GITHUB_TOKEN))";
        if (field === "pattern") {
          await repo.commit(
            { ".gitignore": `specs/*/bindings.lo[g${padding}${held}]\n` },
            "ignore",
          );
        } else {
          const file = path.join(path.dirname(globalIgnore()), `x-${held}`);
          fs.writeFileSync(file, "*.log\n");
          await repo.sh("config", "core.excludesFile", file);
          where = "(withheld: it holds GITHUB_TOKEN):1";
          shown = "(pattern *.log)";
        }
        vi.stubEnv("GITHUB_TOKEN", token);
        const [finding] = ofLogRule(lintGit(repo, { final: true }));
        expect(finding!.message).toContain(where);
        expect(finding!.message).toContain(shown);
        expect(finding!.message).not.toContain("madeUp");
      });
    }

    it("a log path that holds the token is withheld", async () => {
      const repo = await untrackedLog();
      fs.renameSync(
        path.join(repo.dir, "specs", "s1"),
        path.join(repo.dir, "specs", "madeUpToken0123"),
      );
      await repo.commit({ ".gitignore": "*.log\n" }, "ignore");
      vi.stubEnv("GITHUB_TOKEN", "madeUpToken0123");
      const result = lintSpecDir(
        path.join(repo.dir, "specs", "madeUpToken0123"),
        { final: true, git: { repo: repo.dir, defaultRef: REMOTE_MAIN } },
      );
      if (!result.ok) throw new Error(result.message);
      const finding = ofLogRule(result.report).find(
        (f) => f.code === "log-ignored",
      );
      expect(finding?.message).toContain(
        "(withheld: it holds GITHUB_TOKEN) is not tracked",
      );
      expect(finding?.message).not.toContain("madeUpToken");
    });

    it("without a token in the environment a non-ASCII excludes path is shown unquoted", async () => {
      const repo = await untrackedLog();
      const file = path.join(path.dirname(globalIgnore()), "ausschl\u00fcsse");
      fs.writeFileSync(file, "*.log\n");
      await repo.sh("config", "core.excludesFile", file);
      for (const token of [undefined, "", " \n"]) {
        vi.stubEnv("GITHUB_TOKEN", token);
        const [finding] = ofLogRule(lintGit(repo, { final: true }));
        expect(finding!.message, JSON.stringify(token)).toContain(
          `(${file}:1 (pattern *.log))`,
        );
      }
    });

    it("a draft with no log is not asked about the log, whatever the rules say", async () => {
      const { repo } = await draftRepo();
      await repo.commit({ ".gitignore": "*.log\n" }, "ignore");
      expect(codesOf(lintGit(repo, { final: true }))).toEqual([]);
    });
  },
);
