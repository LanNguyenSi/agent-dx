import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runGit, runGitRaw } from "../src/git.js";
import { createTmpGitRepo, docContent } from "./git-helpers.js";
import type { TmpGitRepo } from "./git-helpers.js";
import { runCli } from "./helpers.js";

// git runs with `-C <repo>` from a directory that is not the repository; the
// results the rest of the tool depends on must not change.
describe("git with -C, real git", () => {
  let repo: TmpGitRepo;
  let elsewhere: string;

  beforeEach(() => {
    repo = createTmpGitRepo();
    elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-elsewhere-"));
    repo.commitFiles(
      [
        { relPath: "src/a.ts", content: "export const a = 1;\n" },
        {
          relPath: "docs/okf/doc.md",
          content: docContent({
            type: "reference",
            timestamp: "2026-01-02T00:00:00Z",
            sources: ["src/a.ts"],
          }),
        },
      ],
      "2026-01-01T00:00:00Z",
    );
  });

  afterEach(() => {
    repo.cleanup();
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });

  it("finds the repository from its own directory and from a subdirectory", () => {
    const top = fs.realpathSync(repo.dir);
    expect(runGit(["rev-parse", "--show-toplevel"], repo.dir)).toBe(top);
    expect(
      runGit(["rev-parse", "--show-toplevel"], path.join(repo.dir, "docs")),
    ).toBe(top);
  });

  it("keeps a relative pathspec relative to the repository, not to the process", () => {
    expect(runGit(["ls-files", "--", "src/a.ts"], repo.dir)).toBe("src/a.ts");
    // Inside a subdirectory the same pathspec is relative to that directory.
    expect(
      runGit(["ls-files", "--", "okf/doc.md"], path.join(repo.dir, "docs")),
    ).toBe("okf/doc.md");
    expect(runGit(["ls-files", "--", "a.ts"], repo.dir)).toBe("");
  });

  it("resolves a relative repository path against the process directory", () => {
    const relative = path.relative(process.cwd(), repo.dir);
    expect(path.isAbsolute(relative)).toBe(false);
    expect(runGit(["ls-files", "--", "src/a.ts"], relative)).toBe("src/a.ts");
  });

  it("returns untrimmed output for the raw variant", () => {
    expect(runGitRaw(["show", "HEAD:src/a.ts"], repo.dir)).toBe(
      "export const a = 1;\n",
    );
  });

  it("reports a directory that is not a repository as null", () => {
    expect(runGit(["rev-parse", "HEAD"], elsewhere)).toBeNull();
  });

  it("runs `check --base` the same from a different process directory", () => {
    const base = repo.git(["rev-parse", "HEAD"]);
    const bundle = path.join(repo.dir, "docs", "okf");
    const args = ["check", bundle, "--base", base, "--repo-root", repo.dir];
    const fromElsewhere = runCli(args, elsewhere);
    const fromRepo = runCli(args, repo.dir);
    expect(fromElsewhere.stderr).toBe("");
    expect(fromElsewhere).toEqual(fromRepo);
    expect(fromElsewhere.stdout).toContain("findings");
  });

  it("detects the repository from the bundle when --repo-root is omitted, from a different process directory", () => {
    const bundle = path.join(repo.dir, "docs", "okf");
    const result = runCli(["docs-for", bundle, "src/a.ts"], elsewhere);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("doc.md: src/a.ts\n");
  });
});
