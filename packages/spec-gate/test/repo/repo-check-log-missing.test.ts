import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  MAX_SPEC_FILES,
  repoCheck,
  type RepoCheckReport,
} from "../../src/repo/index.js";
import { REMOTE_MAIN, Repo } from "../lint/git-helpers.js";
import { validFiles } from "../lint/helpers.js";

const LOG = "a forged or merged log line\n";

/** A `spec.md` that parses, with the given id and status. */
function spec(id: string, status: string): string {
  const text = validFiles()["spec.md"]!;
  return text
    .replace(/^id: .*$/m, `id: ${id}`)
    .replace(
      /^status: .*$/m,
      status === "superseded"
        ? "status: superseded\nsuperseded_by: next"
        : `status: ${status}`,
    );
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

describe("spec-gate repo-check log-missing", { timeout: 60_000 }, () => {
  it("a proposed spec the head adds without a log is log-missing, with the ignore hint", async () => {
    const repo = await merged({ "README.md": "x\n" });
    await repo.commit({ "specs/a/spec.md": spec("a", "proposed") }, "propose");
    const report = check(repo);
    expect(report.findings.map((f) => `${f.path} ${f.code}`)).toEqual([
      "specs/a/spec.md log-missing",
    ]);
    expect(report.findings[0]!.message).toContain("ignore rule");
    expect(report.findings[0]!.message).toContain("git check-ignore -v");
  });

  it("the log left out of the commit by a .gitignore rule is log-missing end to end", async () => {
    const repo = await merged({ "README.md": "x\n" });
    // `Repo.commit` runs `git add -A`, which skips the ignored log.
    await repo.commit(
      {
        ".gitignore": "*.log\n",
        "specs/a/spec.md": spec("a", "proposed"),
        "specs/a/bindings.log": LOG,
      },
      "propose",
    );
    expect(found(repo)).toEqual(["specs/a/spec.md log-missing"]);
  });

  it("a proposed spec with its log is clean", async () => {
    const repo = await merged({ "README.md": "x\n" });
    await repo.commit(
      {
        "specs/a/spec.md": spec("a", "proposed"),
        "specs/a/bindings.log": LOG,
      },
      "propose",
    );
    expect(found(repo)).toEqual([]);
  });

  it("a log in another case counts, a link in its place does not", async () => {
    const repo = await merged({ "README.md": "x\n" });
    await repo.commit(
      {
        "specs/a/spec.md": spec("a", "proposed"),
        "specs/a/Bindings.LOG": LOG,
        "specs/b/spec.md": spec("b", "proposed"),
        "specs/b/bindings.log": { linkTo: "../a/Bindings.LOG" },
      },
      "propose",
    );
    expect(found(repo)).toEqual(["specs/b/spec.md log-missing"]);
  });

  it("a draft or a superseded spec without a log is not asked for one", async () => {
    const repo = await merged({ "README.md": "x\n" });
    await repo.commit(
      {
        "specs/d/spec.md": spec("d", "draft"),
        "specs/s/spec.md": spec("s", "superseded"),
      },
      "specs",
    );
    expect(found(repo)).toEqual([]);
  });

  it("a proposed spec that HEAD does not change is not judged by HEAD alone", async () => {
    const repo = await merged({
      "specs/a/spec.md": spec("a", "proposed"),
    });
    await repo.commit({ "README.md": "two\n" }, "code");
    expect(found(repo)).toEqual([]);
  });

  it("a spec outside specs/<name>/ is not asked for a log here", async () => {
    const repo = await merged({ "README.md": "x\n" });
    await repo.commit(
      {
        "docs/a/spec.md": spec("a", "proposed"),
        "specs/b/c/spec.md": spec("b", "proposed"),
        "specs/spec.md": spec("c", "proposed"),
      },
      "elsewhere",
    );
    expect(found(repo)).toEqual([]);
  });

  it("a log that the diff base held and HEAD removed is log-removed alone, not log-missing too", async () => {
    const repo = await merged({
      "specs/a/spec.md": spec("a", "proposed"),
      "specs/a/bindings.log": LOG,
    });
    await repo.commit(
      {
        "specs/a/spec.md": `${spec("a", "proposed")}\n`,
        "specs/a/bindings.log": null,
      },
      "drop the log",
    );
    expect(found(repo)).toEqual(["specs/a/bindings.log log-removed"]);
  });

  it("a proposed spec that does not parse is left to the other checks", async () => {
    const repo = await merged({ "README.md": "x\n" });
    await repo.commit({ "specs/a/spec.md": "status: proposed\n" }, "broken");
    expect(found(repo)).toEqual([]);
  });

  it(`more than ${MAX_SPEC_FILES} changed specs under specs/ at HEAD is tree-too-large, exactly ${MAX_SPEC_FILES} is read`, async () => {
    const repo = await merged({ "README.md": "x\n" });
    const plumbEnv: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (!key.startsWith("GIT_")) plumbEnv[key] = value;
    }
    const plumb = (args: string[], input?: string): string =>
      execFileSync("git", args, {
        cwd: repo.dir,
        env: {
          ...plumbEnv,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
        input,
        maxBuffer: 1 << 28,
        timeout: 20_000,
      })
        .toString()
        .trim();
    const readme = plumb(["rev-parse", "HEAD:README.md"]);
    const withSpecs = (count: number): void => {
      const blob = plumb(
        ["hash-object", "-w", "--stdin"],
        spec("s", "proposed"),
      );
      const dir = plumb(["mktree"], `100644 blob ${blob}\tspec.md\n`);
      const entries = Array.from(
        { length: count },
        (_, i) => `040000 tree ${dir}\td${String(i).padStart(6, "0")}\n`,
      ).join("");
      const specs = plumb(["mktree"], entries);
      const tree = plumb(
        ["mktree"],
        `100644 blob ${readme}\tREADME.md\n040000 tree ${specs}\tspecs\n`,
      );
      const head = plumb(["commit-tree", tree, "-p", "HEAD", "-m", "many"]);
      plumb(["update-ref", "HEAD", head]);
    };
    withSpecs(MAX_SPEC_FILES + 1);
    expect(check(repo).findings.map((f) => `${f.path} ${f.code}`)).toEqual([
      ". tree-too-large",
    ]);
    withSpecs(MAX_SPEC_FILES);
    const report = check(repo);
    expect(report.findings).toHaveLength(MAX_SPEC_FILES);
    expect(new Set(report.findings.map((f) => f.code))).toEqual(
      new Set(["log-missing"]),
    );
  });
});
