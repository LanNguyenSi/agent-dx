/**
 * `intake file` under `specs_root`: the source is written below the spec
 * root of the settings at the commit the intake fetches, never below the
 * root of the local checkout's own settings.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it, vi } from "vitest";
import { intakeFile, type FileIntakeOptions } from "../../src/adapters/file.js";
import { IntakeError } from "../../src/intake/index.js";

const execFileAsync = promisify(execFile);

vi.setConfig({ testTimeout: 60_000 });

const TICKET = "Goal: make the login page faster\n\n- run the tests\n";
const CONFIG = ".spec-gate/config.yaml";

const created: string[] = [];

afterAll(() => {
  for (const dir of created.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  return stdout.trim();
}

interface Fixture {
  root: string;
  repo: string;
  remote: string;
}

/**
 * A repository with a bare origin; the first commit is pushed to `main`.
 * `files` are committed with it and pushed too.
 */
async function fixture(files: Record<string, string> = {}): Promise<Fixture> {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-root-intake-")),
  );
  created.push(root);
  const repo = path.join(root, "repo");
  const remote = path.join(root, "remote.git");
  fs.mkdirSync(repo);
  fs.mkdirSync(remote);
  await git(repo, "-c", "init.defaultBranch=main", "init", "-q");
  await git(repo, "config", "user.email", "t@example.com");
  await git(repo, "config", "user.name", "t");
  await git(remote, "-c", "init.defaultBranch=main", "init", "-q", "--bare");
  await git(repo, "remote", "add", "origin", remote);
  await commit(repo, { "base.txt": "base\n", ...files }, "base");
  await git(repo, "push", "-q", "origin", "HEAD:main");
  return { root, repo, remote };
}

async function commit(
  repo: string,
  files: Record<string, string>,
  message: string,
): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(repo, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", message);
}

function options(
  fx: Fixture,
  id: string,
  extra: Partial<FileIntakeOptions> = {},
): FileIntakeOptions {
  const ticket = path.join(fx.root, "ticket.txt");
  fs.writeFileSync(ticket, TICKET);
  return {
    sourcePath: ticket,
    id,
    repo: fx.repo,
    remote: "origin",
    attach: [],
    raw: true,
    check: false,
    ...extra,
  };
}

/** The error code an intake refuses with. */
async function refusedWith(run: Promise<unknown>): Promise<IntakeError> {
  try {
    await run;
  } catch (err) {
    if (err instanceof IntakeError) return err;
    throw err;
  }
  throw new Error("the intake was expected to be refused");
}

const meta = (repo: string, dir: string, id: string): string =>
  path.join(repo, ...dir.split("/"), id, "source", "meta.json");

const rootIs = (root: string): string => `specs_root: ${root}\n`;

describe("intake file under the spec root", () => {
  it("no config on the remote: specs/<id>/source", async () => {
    const fx = await fixture();
    await intakeFile(options(fx, "sg-a"));
    expect(fs.existsSync(meta(fx.repo, "specs", "sg-a"))).toBe(true);
  });

  it("specs_root: specs on the remote: specs/<id>/source", async () => {
    const fx = await fixture({ [CONFIG]: rootIs("specs") });
    await intakeFile(options(fx, "sg-b"));
    expect(fs.existsSync(meta(fx.repo, "specs", "sg-b"))).toBe(true);
  });

  it("specs_root: docs/specs on the remote: docs/specs/<id>/source and no specs/", async () => {
    const fx = await fixture({ [CONFIG]: rootIs("docs/specs") });
    await intakeFile(options(fx, "sg-c"));
    expect(fs.existsSync(meta(fx.repo, "docs/specs", "sg-c"))).toBe(true);
    expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
    const recorded = JSON.parse(
      fs.readFileSync(meta(fx.repo, "docs/specs", "sg-c"), "utf8"),
    ) as { base_commit: string };
    expect(recorded.base_commit).toBe(await git(fx.repo, "rev-parse", "HEAD"));
  });

  it("a settings file the remote has and the local checkout lacks: the remote's root decides", async () => {
    const fx = await fixture({ [CONFIG]: rootIs("docs/specs") });
    await git(fx.repo, "rm", "-q", CONFIG);
    await git(fx.repo, "commit", "-qm", "drop the settings locally");
    await intakeFile(options(fx, "sg-d"));
    expect(fs.existsSync(meta(fx.repo, "docs/specs", "sg-d"))).toBe(true);
  });

  it("a root the local checkout names and the remote does not: the remote's root decides", async () => {
    const fx = await fixture();
    await commit(fx.repo, { [CONFIG]: rootIs("docs/specs") }, "local only");
    await intakeFile(options(fx, "sg-e"));
    expect(fs.existsSync(meta(fx.repo, "specs", "sg-e"))).toBe(true);
    expect(fs.existsSync(path.join(fx.repo, "docs"))).toBe(false);
  });

  it("--branch reads the settings at the head of that branch", async () => {
    const fx = await fixture();
    await git(fx.repo, "checkout", "-q", "-b", "release");
    await commit(fx.repo, { [CONFIG]: rootIs("docs/specs") }, "release root");
    await git(fx.repo, "push", "-q", "origin", "release");
    await git(fx.repo, "checkout", "-q", "main");
    await intakeFile(options(fx, "sg-f", { branch: "release" }));
    expect(fs.existsSync(meta(fx.repo, "docs/specs", "sg-f"))).toBe(true);
    expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
  });

  it("an invalid specs_root on the remote falls back to specs/ (the approval check reports the file)", async () => {
    const fx = await fixture({ [CONFIG]: rootIs("../elsewhere") });
    await intakeFile(options(fx, "sg-g"));
    expect(fs.existsSync(meta(fx.repo, "specs", "sg-g"))).toBe(true);
    expect(fs.existsSync(path.join(fx.root, "elsewhere"))).toBe(false);
  });

  describe("an existing source directory", () => {
    it("under the configured root is refused and left alone", async () => {
      const fx = await fixture({ [CONFIG]: rootIs("docs/specs") });
      const dir = path.join(fx.repo, "docs", "specs", "sg-h", "source");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "keep.txt"), "mine\n");
      const err = await refusedWith(intakeFile(options(fx, "sg-h")));
      expect(err.code).toBe("source-exists");
      expect(err.message).toContain("docs/specs/sg-h/source");
      expect(fs.readdirSync(dir)).toEqual(["keep.txt"]);
    });

    it("under specs/ does not block a repository whose root is docs/specs", async () => {
      const fx = await fixture({ [CONFIG]: rootIs("docs/specs") });
      const old = path.join(fx.repo, "specs", "sg-i", "source");
      fs.mkdirSync(old, { recursive: true });
      await intakeFile(options(fx, "sg-i"));
      expect(fs.existsSync(meta(fx.repo, "docs/specs", "sg-i"))).toBe(true);
      expect(fs.readdirSync(old)).toEqual([]);
    });

    it("under specs/ is refused with the refusal, not the remote's error, when the remote is unreachable", async () => {
      const fx = await fixture();
      fs.mkdirSync(path.join(fx.repo, "specs", "sg-j", "source"), {
        recursive: true,
      });
      fs.rmSync(fx.remote, { recursive: true, force: true });
      const err = await refusedWith(intakeFile(options(fx, "sg-j")));
      expect(err.code).toBe("source-exists");
    });
  });

  describe("which refusals contact the remote", () => {
    /** Pushes one more commit to the remote's `main` from a second clone; returns its id. */
    async function pushNewCommit(fx: Fixture): Promise<string> {
      const other = path.join(fx.root, "other");
      await git(fx.root, "clone", "-q", fx.remote, other);
      await git(other, "config", "user.email", "t@example.com");
      await git(other, "config", "user.name", "t");
      await commit(other, { "more.txt": "more\n" }, "more");
      await git(other, "push", "-q", "origin", "HEAD:main");
      return git(other, "rev-parse", "HEAD");
    }

    /** Whether the object `sha` is in the local object store of the fixture's repository. */
    async function hasObject(fx: Fixture, sha: string): Promise<boolean> {
      try {
        await git(fx.repo, "cat-file", "-e", `${sha}^{commit}`);
        return true;
      } catch {
        return false;
      }
    }

    it("a --carry-from value that is no spec ID is refused before the fetch", async () => {
      const fx = await fixture();
      const sha = await pushNewCommit(fx);
      const err = await refusedWith(
        intakeFile(options(fx, "sg-o", { carryFrom: "../x" })),
      );
      expect(err.code).toBe("carry-source-invalid");
      expect(await hasObject(fx, sha)).toBe(false);
    });

    it("an attachment that cannot be used is refused before the fetch", async () => {
      const fx = await fixture();
      const sha = await pushNewCommit(fx);
      await expect(
        intakeFile(
          options(fx, "sg-p", {
            attach: [path.join(fx.root, "no-such-attachment.txt")],
          }),
        ),
      ).rejects.toBeInstanceOf(IntakeError);
      expect(await hasObject(fx, sha)).toBe(false);
    });

    it("an existing source directory is root-dependent: the remote is fetched before the refusal", async () => {
      const fx = await fixture();
      fs.mkdirSync(path.join(fx.repo, "specs", "sg-q", "source"), {
        recursive: true,
      });
      const sha = await pushNewCommit(fx);
      const err = await refusedWith(intakeFile(options(fx, "sg-q")));
      expect(err.code).toBe("source-exists");
      expect(await hasObject(fx, sha)).toBe(true);
    });
  });

  describe("writing below a multi-segment root", () => {
    it("a symlinked first directory of the root is refused and the target stays empty", async () => {
      const fx = await fixture({ [CONFIG]: rootIs("docs/specs") });
      const outside = path.join(fx.root, "outside");
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, path.join(fx.repo, "docs"));
      const err = await refusedWith(intakeFile(options(fx, "sg-k")));
      expect(err.code).toBe("source-not-in-repo");
      expect(err.message).toContain("docs is a symlink");
      expect(fs.readdirSync(outside)).toEqual([]);
    });

    it("a symlinked last directory of the root is refused and the target stays empty", async () => {
      const fx = await fixture({ [CONFIG]: rootIs("docs/specs") });
      const outside = path.join(fx.root, "outside");
      fs.mkdirSync(outside);
      fs.mkdirSync(path.join(fx.repo, "docs"));
      fs.symlinkSync(outside, path.join(fx.repo, "docs", "specs"));
      const err = await refusedWith(intakeFile(options(fx, "sg-l")));
      expect(err.code).toBe("source-not-in-repo");
      expect(err.message).toContain("docs/specs is a symlink");
      expect(fs.readdirSync(outside)).toEqual([]);
    });

    it("a failed write removes the directories it created below the root", async () => {
      const fx = await fixture({ [CONFIG]: rootIs("docs/specs") });
      await expect(
        intakeFile(
          options(fx, "sg-m", {
            writeHooks: {
              beforeWrite: (file) => {
                if (file.endsWith("meta.json")) throw new Error("boom");
              },
            },
          }),
        ),
      ).rejects.toThrow();
      expect(fs.existsSync(path.join(fx.repo, "docs"))).toBe(false);
    });
  });

  describe("--carry-from reads the old spec under the configured root", () => {
    it("an old spec that is not under docs/specs is named with the configured root", async () => {
      const fx = await fixture({ [CONFIG]: rootIs("docs/specs") });
      fs.mkdirSync(path.join(fx.repo, "specs", "old-spec"), {
        recursive: true,
      });
      fs.mkdirSync(path.join(fx.repo, "docs", "specs"), { recursive: true });
      const err = await refusedWith(
        intakeFile(options(fx, "sg-n", { carryFrom: "old-spec" })),
      );
      expect(err.code).toBe("carry-source-invalid");
      expect(err.message).toContain("docs/specs/old-spec");
      expect(fs.existsSync(path.join(fx.repo, "docs", "specs", "sg-n"))).toBe(
        false,
      );
    });

    it("an old spec at specs/ is found in a repository whose root is the default", async () => {
      const fx = await fixture();
      fs.mkdirSync(path.join(fx.repo, "specs", "old-spec"), {
        recursive: true,
      });
      const err = await refusedWith(
        intakeFile(options(fx, "sg-o", { carryFrom: "old-spec" })),
      );
      // The directory is found; the refusal is about the files it lacks.
      expect(err.code).toBe("carry-file-invalid");
      expect(err.message).toContain("specs/old-spec/spec.md");
    });
  });

  describe("--check looks under the spec root of the working tree and neither writes nor fetches", () => {
    /** A repository whose settings name `root`, with the source of `id` taken under it. */
    async function taken(root: string, id: string): Promise<Fixture> {
      const fx = await fixture({ [CONFIG]: rootIs(root) });
      await intakeFile(options(fx, id));
      expect(fs.existsSync(meta(fx.repo, root, id))).toBe(true);
      return fx;
    }

    it("no settings: specs/<id>/source", async () => {
      const fx = await fixture();
      await intakeFile(options(fx, "sg-r"));
      const done = await intakeFile(options(fx, "sg-r", { check: true }));
      expect(done.exitCode).toBe(0);
    });

    it("specs_root: specs: specs/<id>/source", async () => {
      const fx = await taken("specs", "sg-s");
      const done = await intakeFile(options(fx, "sg-s", { check: true }));
      expect(done.exitCode).toBe(0);
    });

    it("a root of two segments: unchanged is exit 0", async () => {
      const fx = await taken("docs/specs", "sg-p");
      const done = await intakeFile(options(fx, "sg-p", { check: true }));
      expect(done.exitCode).toBe(0);
      expect(done.stdout).toContain('"status":"ok"');
    });

    it("a root of three segments: unchanged is exit 0, a changed file is drift with exit 1", async () => {
      const fx = await taken("a/b/c", "sg-q");
      const unchanged = await intakeFile(options(fx, "sg-q", { check: true }));
      expect(unchanged.exitCode).toBe(0);
      const changed = options(fx, "sg-q", { check: true });
      fs.writeFileSync(changed.sourcePath, `${TICKET}- more\n`);
      const drifted = await intakeFile(changed);
      expect(drifted.exitCode).toBe(1);
    });

    it("a source under another root than the working tree names is not found, and the message names no limit", async () => {
      const fx = await taken("docs/specs", "sg-t");
      await git(fx.repo, "rm", "-q", CONFIG);
      await git(fx.repo, "commit", "-qm", "drop the settings locally");
      const err = await refusedWith(
        intakeFile(options(fx, "sg-t", { check: true })),
      );
      expect(err.code).toBe("meta-missing");
      expect(err.message).toContain("specs/sg-t/source/meta.json");
      expect(err.message).not.toContain("not supported");
      expect(err.message).not.toContain("default spec root");
    });

    it("the working tree's root decides, not the one the source was written under", async () => {
      const fx = await taken("docs/specs", "sg-u");
      fs.writeFileSync(path.join(fx.repo, CONFIG), rootIs("elsewhere"));
      const err = await refusedWith(
        intakeFile(options(fx, "sg-u", { check: true })),
      );
      expect(err.code).toBe("meta-missing");
      expect(err.message).toContain("elsewhere/sg-u/source/meta.json");
    });

    it("an invalid specs_root in the working tree is refused, not read as the default", async () => {
      const fx = await taken("docs/specs", "sg-v");
      fs.writeFileSync(path.join(fx.repo, CONFIG), rootIs("../elsewhere"));
      const err = await refusedWith(
        intakeFile(options(fx, "sg-v", { check: true })),
      );
      expect(err.code).toBe("specs-root-unusable");
      expect(err.message).toContain("specs_root");
    });
  });
});
