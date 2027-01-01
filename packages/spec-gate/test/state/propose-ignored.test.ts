import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { proposeSpecDir } from "../../src/state/index.js";
import {
  checkIgnore,
  LintGitError,
  describeIgnore,
} from "../../src/lint/git/exec.js";
import { commitSpec, draftRepo, gitOf, specExists } from "./helpers.js";
import { isolateGitHome } from "./ignore-helpers.js";

// A switch for the one case that needs git to fail: everything else runs the
// real check.
const forced = vi.hoisted(() => ({ failure: false }));
vi.mock("../../src/lint/git/exec.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/lint/git/exec.js")>();
  return {
    ...actual,
    checkIgnore: (repo: string, repoPath: string) => {
      if (forced.failure) {
        throw new actual.LintGitError("git-failed", "forced");
      }
      return actual.checkIgnore(repo, repoPath);
    },
  };
});

/** Every file of the work tree outside `.git`, to prove that a refusal wrote nothing. */
function workTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (sub: string) => {
    for (const entry of fs.readdirSync(path.join(dir, sub), {
      withFileTypes: true,
    })) {
      if (sub === "" && entry.name === ".git") continue;
      const rel = sub === "" ? entry.name : `${sub}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else out[rel] = fs.readFileSync(path.join(dir, rel), "utf8");
    }
  };
  walk("");
  return out;
}

const LOG_PATH = "specs/s1/bindings.log";

describe(
  "spec-gate propose and an ignored bindings.log",
  {
    timeout: 60_000,
  },
  () => {
    const globalIgnore = isolateGitHome();

    it("a root .gitignore rule that matches the log refuses, names the file, line and pattern, and writes nothing", async () => {
      const { repo } = await draftRepo();
      await repo.commit({ ".gitignore": "node_modules\n*.log\n" }, "ignore");
      const before = workTree(repo.dir);
      const result = proposeSpecDir(repo.spec, gitOf(repo));
      expect(result.kind).toBe("refused");
      const message = (result as { message: string }).message;
      expect(message).toContain(LOG_PATH);
      expect(message).toContain(".gitignore:2");
      expect(message).toContain("pattern *.log");
      expect(message).toContain("!specs/*/bindings.log");
      expect(message).not.toMatch(/fatal|usage:/i);
      expect(workTree(repo.dir)).toEqual(before);
      expect(specExists(repo, "bindings.log")).toBe(false);
    });

    it("the same rule with an exception after it passes and writes the log", async () => {
      const { repo } = await draftRepo();
      await repo.commit(
        { ".gitignore": "*.log\n!specs/*/bindings.log\n" },
        "ignore",
      );
      const result = proposeSpecDir(repo.spec, gitOf(repo));
      expect(result.kind).toBe("written");
      expect(specExists(repo, "bindings.log")).toBe(true);
    });

    it("the exception before the rule loses: the last matching line decides", async () => {
      const { repo } = await draftRepo();
      await repo.commit(
        { ".gitignore": "!specs/*/bindings.log\n*.log\n" },
        "ignore",
      );
      const result = proposeSpecDir(repo.spec, gitOf(repo));
      expect(result.kind).toBe("refused");
      expect((result as { message: string }).message).toContain(".gitignore:2");
      expect(specExists(repo, "bindings.log")).toBe(false);
    });

    it("a nested specs/.gitignore refuses and names that file", async () => {
      const { repo } = await draftRepo();
      await repo.commit({ "specs/.gitignore": "*.log\n" }, "ignore");
      const result = proposeSpecDir(repo.spec, gitOf(repo));
      expect(result.kind).toBe("refused");
      const message = (result as { message: string }).message;
      expect(message).toContain("specs/.gitignore:1");
      expect(message).not.toContain(" .gitignore:1");
      expect(specExists(repo, "bindings.log")).toBe(false);
    });

    it("a rule in .git/info/exclude refuses and names that source", async () => {
      const { repo } = await draftRepo();
      fs.mkdirSync(path.join(repo.dir, ".git", "info"), { recursive: true });
      fs.writeFileSync(
        path.join(repo.dir, ".git", "info", "exclude"),
        "# local\nbindings.log\n",
      );
      const result = proposeSpecDir(repo.spec, gitOf(repo));
      expect(result.kind).toBe("refused");
      const message = (result as { message: string }).message;
      expect(message).toContain(".git/info/exclude:2");
      expect(message).toContain("pattern bindings.log");
      expect(specExists(repo, "bindings.log")).toBe(false);
    });

    it("a global ignore file of the user refuses and names it", async () => {
      const { repo } = await draftRepo();
      fs.writeFileSync(globalIgnore(), "*.log\n");
      const result = proposeSpecDir(repo.spec, gitOf(repo));
      expect(result.kind).toBe("refused");
      expect((result as { message: string }).message).toContain(
        path.join("config", "git", "ignore:1"),
      );
    });

    it("without a global ignore file the same repository proposes: the tests do not read the machine's", async () => {
      const { repo } = await draftRepo();
      expect(fs.existsSync(globalIgnore())).toBe(false);
      expect(proposeSpecDir(repo.spec, gitOf(repo)).kind).toBe("written");
    });

    it("an ignore rule that does not match the log does not refuse", async () => {
      const { repo } = await draftRepo();
      await repo.commit({ ".gitignore": "*.tmp\nbuild/\n" }, "ignore");
      expect(proposeSpecDir(repo.spec, gitOf(repo)).kind).toBe("written");
    });

    it("a log that is already tracked under a matching rule is refused as existing, before the ignore check", async () => {
      const { repo } = await draftRepo();
      await repo.commit({ ".gitignore": "*.log\n" }, "ignore");
      fs.writeFileSync(path.join(repo.spec, "bindings.log"), "x\n");
      await repo.sh("add", "-f", LOG_PATH);
      await repo.commit({}, "track the log");
      const result = proposeSpecDir(repo.spec, gitOf(repo));
      expect(result.kind).toBe("refused");
      const message = (result as { message: string }).message;
      expect(message).toContain("already exists");
      expect(message).not.toContain("ignored");
    });

    it("control characters of a pattern become ? and a long pattern is cut", async () => {
      const { repo } = await draftRepo();
      await repo.commit({ ".gitignore": "bindings.lo[g\u0001]\n" }, "ignore");
      const control = proposeSpecDir(repo.spec, gitOf(repo));
      expect(control.kind).toBe("refused");
      const message = (control as { message: string }).message;
      expect(message).toContain("pattern bindings.lo[g?]");
      // eslint-disable-next-line no-control-regex
      expect(message).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);

      await repo.commit(
        { ".gitignore": `bindings.lo[g${"g".repeat(400)}]\n` },
        "long",
      );
      const long = proposeSpecDir(repo.spec, gitOf(repo));
      expect(long.kind).toBe("refused");
      const cut = (long as { message: string }).message;
      expect(cut).toContain(`pattern ${"bindings.lo[g" + "g".repeat(187)}...`);
      expect(cut).not.toContain("g".repeat(250));
    });

    it("a git that cannot answer refuses with its code and writes nothing", async () => {
      const { repo } = await draftRepo();
      const before = workTree(repo.dir);
      forced.failure = true;
      try {
        const result = proposeSpecDir(repo.spec, gitOf(repo));
        expect(result).toEqual({
          kind: "refused",
          message:
            "propose: whether bindings.log is ignored by git could not be checked (git-failed)",
        });
      } finally {
        forced.failure = false;
      }
      expect(workTree(repo.dir)).toEqual(before);
    });

    it("the work tree committed after a refusal and an exception proposes as before", async () => {
      const { repo } = await draftRepo();
      await repo.commit({ ".gitignore": "*.log\n" }, "ignore");
      expect(proposeSpecDir(repo.spec, gitOf(repo)).kind).toBe("refused");
      fs.appendFileSync(
        path.join(repo.dir, ".gitignore"),
        "!specs/*/bindings.log\n",
      );
      await commitSpec(repo, "exception");
      expect(proposeSpecDir(repo.spec, gitOf(repo)).kind).toBe("written");
      await repo.sh("add", "-A");
      expect(await repo.sh("ls-files", LOG_PATH)).toBe(LOG_PATH);
    });
  },
);

describe("checkIgnore", { timeout: 60_000 }, () => {
  isolateGitHome();

  it("is not ignored for a path no rule matches, and not for a tracked path", async () => {
    const { repo } = await draftRepo();
    expect(checkIgnore(repo.dir, LOG_PATH)).toEqual({ ignored: false });
    await repo.commit({ ".gitignore": "*.log\n" }, "ignore");
    fs.writeFileSync(path.join(repo.spec, "bindings.log"), "x\n");
    await repo.sh("add", "-f", LOG_PATH);
    expect(checkIgnore(repo.dir, LOG_PATH)).toEqual({ ignored: false });
  });

  it("names source, line and pattern of an ignored path", async () => {
    const { repo } = await draftRepo();
    await repo.commit({ ".gitignore": "a\n*.log\n" }, "ignore");
    const verdict = checkIgnore(repo.dir, LOG_PATH);
    expect(verdict).toEqual({
      ignored: true,
      source: ".gitignore",
      line: 2,
      pattern: "*.log",
    });
    if (!verdict.ignored) throw new Error("expected ignored");
    expect(describeIgnore(verdict)).toBe(".gitignore:2 (pattern *.log)");
    expect(
      describeIgnore({
        ignored: true,
        source: null,
        line: null,
        pattern: null,
      }),
    ).toBe("an ignore rule");
  });

  it.each([
    ["a TAB, only the last TAB ending the rule", "\t", "?"],
    [
      "a C1 control, a bidi override and a line separator",
      "\u009b\u202e\u2028",
      "???",
    ],
  ])("masks in the pattern %s", async (_n, inside, shown) => {
    const { repo } = await draftRepo();
    await repo.commit({ ".gitignore": `bindings.lo[g${inside}]\n` }, "ignore");
    expect(checkIgnore(repo.dir, LOG_PATH)).toEqual({
      ignored: true,
      source: ".gitignore",
      line: 1,
      pattern: `bindings.lo[g${shown}]`,
    });
  });

  it("describes the rule as far as git named it", () => {
    const named = (
      source: string | null,
      line: number | null,
      pattern: string | null,
    ) => describeIgnore({ ignored: true, source, line, pattern });
    expect(named(".gitignore", 3, "*.log")).toBe(
      ".gitignore:3 (pattern *.log)",
    );
    expect(named(".gitignore", null, "*.log")).toBe(
      ".gitignore (pattern *.log)",
    );
    expect(named(".gitignore", 3, null)).toBe(".gitignore:3");
    expect(named(null, null, "*.log")).toBe("an ignore rule (pattern *.log)");
  });

  it("refuses a path git could read as an option, pathspec magic or a glob, before it asks", async () => {
    const { repo } = await draftRepo();
    for (const bad of [
      "-x",
      ":(top)specs",
      "specs/*/bindings.log",
      "specs/../bindings.log",
      "./bindings.log",
      "specs//bindings.log",
      "",
    ]) {
      expect(() => checkIgnore(repo.dir, bad), bad).toThrow(
        expect.objectContaining({ code: "path-invalid" }),
      );
    }
  });

  it("a repository git cannot read is a LintGitError, not a verdict", () => {
    expect(() =>
      checkIgnore(path.join(path.sep, "nonexistent-spec-gate-dir"), LOG_PATH),
    ).toThrow(LintGitError);
  });
});
