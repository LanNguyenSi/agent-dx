/**
 * `intake github` under `specs_root`: the source is written below the spec
 * root of the settings at the commit the intake fetches, as `intake file`
 * does, never below the default root of a repository that names another.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  intakeGithub,
  type GitHubIntakeOptions,
} from "../../src/adapters/github.js";
import { IntakeError } from "../../src/intake/index.js";

const execFileAsync = promisify(execFile);

vi.setConfig({ testTimeout: 60_000 });

const CONFIG = ".spec-gate/config.yaml";
const TOKEN = "unit-test-token-SENTINEL-2f6c81";
const ISSUE_PATH = "/repos/acme/widgets/issues/5";

const created: string[] = [];

afterAll(() => {
  for (const dir of created.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const fixtureJson = (name: string): unknown =>
  JSON.parse(
    fs.readFileSync(
      new URL(`../fixtures/intake-github/${name}`, import.meta.url),
      "utf8",
    ),
  );

/** A `fetch` that answers the one issue and its (empty) comment list, and records every path. */
function fakeFetch(): { fetch: typeof globalThis.fetch; paths: string[] } {
  const paths: string[] = [];
  const send = async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(String(input));
    paths.push(url.pathname);
    const json = url.pathname === ISSUE_PATH ? fixtureJson("issue.json") : [];
    return new Response(JSON.stringify(json), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch: send as typeof globalThis.fetch, paths };
}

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
}

/** A repository with a bare origin; `files` are committed with the first commit and pushed to `main`. */
async function fixture(files: Record<string, string> = {}): Promise<Fixture> {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-root-github-")),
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
  for (const [rel, text] of Object.entries({
    "base.txt": "base\n",
    ...files,
  })) {
    const file = path.join(repo, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "base");
  await git(repo, "push", "-q", "origin", "HEAD:main");
  return { root, repo };
}

function run(
  fx: Fixture,
  id: string,
  seam: ReturnType<typeof fakeFetch>,
  extra: Partial<GitHubIntakeOptions> = {},
): Promise<{ stdout: string; exitCode: number }> {
  return intakeGithub({
    issue: "acme/widgets#5",
    id,
    repo: fx.repo,
    remote: "origin",
    raw: true,
    env: { GITHUB_TOKEN: TOKEN },
    fetch: seam.fetch,
    ...extra,
  });
}

async function refusedWith(call: Promise<unknown>): Promise<IntakeError> {
  try {
    await call;
  } catch (err) {
    if (err instanceof IntakeError) return err;
    throw err;
  }
  throw new Error("the intake was expected to be refused");
}

const rootIs = (root: string): string => `specs_root: ${root}\n`;

const meta = (repo: string, dir: string, id: string): string =>
  path.join(repo, ...dir.split("/"), id, "source", "meta.json");

describe("intake github under the spec root", () => {
  it("no config on the remote: specs/<id>/source", async () => {
    const fx = await fixture();
    await run(fx, "sg-a", fakeFetch());
    expect(fs.existsSync(meta(fx.repo, "specs", "sg-a"))).toBe(true);
  });

  it("specs_root: specs on the remote: specs/<id>/source", async () => {
    const fx = await fixture({ [CONFIG]: rootIs("specs") });
    await run(fx, "sg-b", fakeFetch());
    expect(fs.existsSync(meta(fx.repo, "specs", "sg-b"))).toBe(true);
  });

  it("specs_root: docs/specs on the remote: docs/specs/<id>/source and no specs/", async () => {
    const fx = await fixture({ [CONFIG]: rootIs("docs/specs") });
    await run(fx, "sg-c", fakeFetch());
    expect(fs.existsSync(meta(fx.repo, "docs/specs", "sg-c"))).toBe(true);
    expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
    const recorded = JSON.parse(
      fs.readFileSync(meta(fx.repo, "docs/specs", "sg-c"), "utf8"),
    ) as { base_commit: string; adapter: string };
    expect(recorded.adapter).toBe("github");
    expect(recorded.base_commit).toBe(await git(fx.repo, "rev-parse", "HEAD"));
  });

  it("a nested root a/b/c on the remote: a/b/c/<id>/source and no specs/", async () => {
    const fx = await fixture({ [CONFIG]: rootIs("a/b/c") });
    await run(fx, "sg-d", fakeFetch());
    expect(fs.existsSync(meta(fx.repo, "a/b/c", "sg-d"))).toBe(true);
    expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
  });

  it("a settings file the remote has and the local checkout lacks: the remote's root decides", async () => {
    const fx = await fixture({ [CONFIG]: rootIs("docs/specs") });
    await git(fx.repo, "rm", "-q", CONFIG);
    await git(fx.repo, "commit", "-qm", "drop the settings locally");
    await run(fx, "sg-e", fakeFetch());
    expect(fs.existsSync(meta(fx.repo, "docs/specs", "sg-e"))).toBe(true);
  });

  it("a root the local checkout names and the remote does not: the remote's root decides", async () => {
    const fx = await fixture();
    fs.mkdirSync(path.join(fx.repo, ".spec-gate"));
    fs.writeFileSync(path.join(fx.repo, CONFIG), rootIs("docs/specs"));
    await git(fx.repo, "add", "-A");
    await git(fx.repo, "commit", "-qm", "local only");
    await run(fx, "sg-f", fakeFetch());
    expect(fs.existsSync(meta(fx.repo, "specs", "sg-f"))).toBe(true);
    expect(fs.existsSync(path.join(fx.repo, "docs"))).toBe(false);
  });

  it("--branch reads the settings at the head of that branch", async () => {
    const fx = await fixture();
    await git(fx.repo, "checkout", "-q", "-b", "release");
    fs.mkdirSync(path.join(fx.repo, ".spec-gate"));
    fs.writeFileSync(path.join(fx.repo, CONFIG), rootIs("docs/specs"));
    await git(fx.repo, "add", "-A");
    await git(fx.repo, "commit", "-qm", "release root");
    await git(fx.repo, "push", "-q", "origin", "release");
    await git(fx.repo, "checkout", "-q", "main");
    await run(fx, "sg-g", fakeFetch(), { branch: "release" });
    expect(fs.existsSync(meta(fx.repo, "docs/specs", "sg-g"))).toBe(true);
    expect(fs.existsSync(path.join(fx.repo, "specs"))).toBe(false);
  });

  it("an invalid specs_root on the remote falls back to specs/ (the approval check reports the file)", async () => {
    const fx = await fixture({ [CONFIG]: rootIs("../elsewhere") });
    await run(fx, "sg-h", fakeFetch());
    expect(fs.existsSync(meta(fx.repo, "specs", "sg-h"))).toBe(true);
    expect(fs.existsSync(path.join(fx.root, "elsewhere"))).toBe(false);
  });

  describe("an existing source directory", () => {
    it("under the configured root is refused, nothing is asked of the host and the directory is left alone", async () => {
      const fx = await fixture({ [CONFIG]: rootIs("a/b/c") });
      const dir = path.join(fx.repo, "a", "b", "c", "sg-i", "source");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "keep.txt"), "mine\n");
      const seam = fakeFetch();
      const err = await refusedWith(run(fx, "sg-i", seam));
      expect(err.code).toBe("source-exists");
      expect(err.message).toContain("a/b/c/sg-i/source");
      expect(fs.readdirSync(dir)).toEqual(["keep.txt"]);
      expect(seam.paths).toEqual([]);
    });

    it("under specs/ does not block a repository whose root is a/b/c", async () => {
      const fx = await fixture({ [CONFIG]: rootIs("a/b/c") });
      const old = path.join(fx.repo, "specs", "sg-j", "source");
      fs.mkdirSync(old, { recursive: true });
      await run(fx, "sg-j", fakeFetch());
      expect(fs.existsSync(meta(fx.repo, "a/b/c", "sg-j"))).toBe(true);
      expect(fs.readdirSync(old)).toEqual([]);
    });

    it("under specs/ is refused when the remote names no other root, and the host is not asked", async () => {
      const fx = await fixture();
      fs.mkdirSync(path.join(fx.repo, "specs", "sg-k", "source"), {
        recursive: true,
      });
      const seam = fakeFetch();
      const err = await refusedWith(run(fx, "sg-k", seam));
      expect(err.code).toBe("source-exists");
      expect(err.message).toContain("specs/sg-k/source");
      expect(seam.paths).toEqual([]);
    });

    it("under specs/ is refused with the refusal, not the remote's error, when the remote is unreachable", async () => {
      const fx = await fixture();
      fs.mkdirSync(path.join(fx.repo, "specs", "sg-l", "source"), {
        recursive: true,
      });
      fs.rmSync(path.join(fx.root, "remote.git"), {
        recursive: true,
        force: true,
      });
      const err = await refusedWith(run(fx, "sg-l", fakeFetch()));
      expect(err.code).toBe("source-exists");
    });

    it("under specs/ together with a bad --api-url is refused as bad-github-input, the reader is made before the refusal is thrown", async () => {
      const fx = await fixture();
      fs.mkdirSync(path.join(fx.repo, "specs", "sg-n", "source"), {
        recursive: true,
      });
      const seam = fakeFetch();
      const err = await refusedWith(
        run(fx, "sg-n", seam, { apiUrl: "http://example.com/api" }),
      );
      expect(err.code).toBe("bad-github-input");
      expect(seam.paths).toEqual([]);
    });

    it("under specs/ is refused after the remote was fetched, before the host is asked", async () => {
      const fx = await fixture();
      fs.mkdirSync(path.join(fx.repo, "specs", "sg-o", "source"), {
        recursive: true,
      });
      const other = path.join(fx.root, "other");
      await git(
        fx.root,
        "clone",
        "-q",
        path.join(fx.root, "remote.git"),
        other,
      );
      await git(other, "config", "user.email", "t@example.com");
      await git(other, "config", "user.name", "t");
      fs.writeFileSync(path.join(other, "more.txt"), "more\n");
      await git(other, "add", "-A");
      await git(other, "commit", "-qm", "more");
      await git(other, "push", "-q", "origin", "HEAD:main");
      const sha = await git(other, "rev-parse", "HEAD");
      const seam = fakeFetch();
      const err = await refusedWith(run(fx, "sg-o", seam));
      expect(err.code).toBe("source-exists");
      expect(seam.paths).toEqual([]);
      expect(await git(fx.repo, "cat-file", "-t", `${sha}^{commit}`)).toBe(
        "commit",
      );
    });
  });

  it("a symlinked first directory of the root is refused and the target stays empty", async () => {
    const fx = await fixture({ [CONFIG]: rootIs("docs/specs") });
    const outside = path.join(fx.root, "outside");
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(fx.repo, "docs"));
    const err = await refusedWith(run(fx, "sg-m", fakeFetch()));
    expect(err.code).toBe("source-not-in-repo");
    expect(fs.readdirSync(outside)).toEqual([]);
  });
});
