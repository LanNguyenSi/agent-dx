// A separate file because it needs its own harness: a `git` on PATH that hangs
// on one chosen subcommand and passes every other call to the real git.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTmpGitRepo, writeDoc, type TmpGitRepo } from "./git-helpers.js";
import { runCli } from "./helpers.js";

/** The limit the runs below set: long enough for a real git call to finish. */
const LIMIT_MS = 2000;
/** How long the fake git hangs: far past the limit, short enough to end alone. */
const HANG_SECONDS = 20;

describe.skipIf(process.platform === "win32")("git time limit", () => {
  let repo: TmpGitRepo;
  let fakeBin: string;
  let bundle: string;

  beforeAll(() => {
    const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).trim();
    fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-fake-git-"));
    // TERM is ignored (and stays ignored across `exec`), so only SIGKILL ends
    // the hanging call before HANG_SECONDS.
    fs.writeFileSync(
      path.join(fakeBin, "git"),
      `#!/bin/sh
case " $* " in
  *" $FAKE_GIT_HANG "*) trap '' TERM; exec sleep ${HANG_SECONDS} ;;
esac
exec "${realGit}" "$@"
`,
      { mode: 0o755 },
    );

    repo = createTmpGitRepo();
    repo.commitFile("src.ts", "export const a = 1;\n", "2026-01-01T00:00:00Z");
    writeDoc(repo.dir, "bundle/doc.md", {
      type: "concept",
      timestamp: "2025-12-01T00:00:00Z",
      sources: ["src.ts"],
    });
    // A line citation, so `--base` has a file to compare.
    fs.appendFileSync(
      path.join(repo.dir, "bundle", "doc.md"),
      "See `src.ts:1`.\n",
    );
    repo.git(["add", "bundle"]);
    repo.git(["commit", "--quiet", "-m", "bundle"]);
    bundle = path.join(repo.dir, "bundle");
  });

  afterAll(() => {
    repo.cleanup();
    fs.rmSync(fakeBin, { recursive: true, force: true });
  });

  // `hang` is the git argument run the fake git stops on.
  const rows: Array<{
    name: string;
    hang: string;
    subcommand: string;
    args: (bundleDir: string, repoDir: string) => string[];
  }> = [
    {
      name: "check, repo root detection",
      hang: "--show-toplevel",
      subcommand: "rev-parse",
      args: (b) => ["check", b],
    },
    {
      name: "check --base, resolving the ref",
      hang: "--verify",
      subcommand: "rev-parse",
      args: (b, r) => ["check", b, "--repo-root", r, "--base", "HEAD"],
    },
    {
      name: "check, last commit of a source",
      hang: "log",
      subcommand: "log",
      args: (b, r) => ["check", b, "--repo-root", r],
    },
    {
      name: "check --dirty-as-now, git status",
      hang: "status",
      subcommand: "status",
      args: (b, r) => ["check", b, "--repo-root", r, "--dirty-as-now"],
    },
    {
      name: "check --base, reading a blob",
      hang: "cat-file",
      subcommand: "cat-file",
      args: (b, r) => ["check", b, "--repo-root", r, "--base", "HEAD"],
    },
    {
      name: "repoint, diff against the ref",
      hang: "diff",
      subcommand: "diff",
      args: (b, r) => ["repoint", b, "--repo-root", r, "--base", "HEAD"],
    },
    {
      name: "restamp, last commit of a source",
      hang: "log",
      subcommand: "log",
      args: (b, r) => ["restamp", b, "--repo-root", r],
    },
    {
      name: "docs-for, repo root detection",
      hang: "--show-toplevel",
      subcommand: "rev-parse",
      args: (b) => ["docs-for", b, "src.ts"],
    },
  ];

  it.each(rows)(
    "$name: exit 2 naming the subcommand and the limit, no report",
    ({ hang, subcommand, args }) => {
      const started = Date.now();
      const result = runCli(args(bundle, repo.dir), undefined, {
        ...process.env,
        PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
        FAKE_GIT_HANG: hang,
        OKF_KIT_GIT_TIMEOUT_MS: String(LIMIT_MS),
      });
      expect(result.stderr).toBe(
        `okf-kit: git ${subcommand} did not finish within ${LIMIT_MS} ms and was stopped (set OKF_KIT_GIT_TIMEOUT_MS to change the limit)\n`,
      );
      expect(result.status).toBe(2);
      expect(result.stdout).toBe("");
      expect(Date.now() - started).toBeLessThan((HANG_SECONDS * 1000) / 2);
    },
    HANG_SECONDS * 2000,
  );
});
