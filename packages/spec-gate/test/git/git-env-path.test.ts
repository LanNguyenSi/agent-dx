/**
 * The `PATH` a git child is given: only the entries `resolveGitExecutable`
 * would accept (absolute on POSIX, fully qualified on win32), so a helper git
 * starts (such as `ssh` during an intake fetch, which runs inside the scanned
 * repository because of the runner's `-C`) can no longer be reached through an
 * empty or relative `PATH` entry.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  pathListSeparator,
  usablePathEntries,
} from "../../src/git/resolve-git.js";
import { gitEnv } from "../../src/git/runner.js";
import { remoteHeadCommit } from "../../src/intake/git.js";
import { IntakeError } from "../../src/intake/errors.js";

const execFileAsync = promisify(execFile);

/** A git fetch can be slow under load; the default 5 s is below that. */
vi.setConfig({ testTimeout: 60_000 });

const realGit = fs.realpathSync(
  ["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"].find((p) =>
    fs.existsSync(p),
  )!,
);

/** Run a plain git command (used only while `PATH` is still the caller's). */
function git(cwd: string, ...args: string[]): Promise<unknown> {
  return execFileAsync(realGit, args, {
    cwd,
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
}

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-gitenv-"));
  created.push(dir);
  return dir;
}

/** A `git` that is the real one under a shim, in `dir` (nothing else there). */
function gitShim(dir: string): void {
  fs.writeFileSync(
    path.join(dir, "git"),
    `#!/bin/sh\nexec "${realGit}" "$@"\n`,
    {
      mode: 0o755,
    },
  );
}

/** A helper named `name` in `dir` that records that it ran and fails. */
function planting(dir: string, name: string, marker: string): void {
  // Only shell builtins: the helper runs under the child's own `PATH`, which
  // holds no coreutils.
  fs.writeFileSync(
    path.join(dir, name),
    `#!/bin/sh\n: > "${marker}"\nexit 128\n`,
    { mode: 0o755 },
  );
}

describe("usablePathEntries (the PATH rule the git child shares with the lookup)", () => {
  it("POSIX keeps a non-empty absolute entry", () => {
    expect(usablePathEntries("/a", "linux")).toEqual(["/a"]);
  });

  it("POSIX drops the empty entry but keeps the others", () => {
    expect(usablePathEntries("", "linux")).toEqual([]);
    expect(usablePathEntries("/a::/b", "linux")).toEqual(["/a", "/b"]);
  });

  it("POSIX drops a dot entry", () => {
    expect(usablePathEntries(".", "linux")).toEqual([]);
  });

  it("POSIX drops a bare relative entry", () => {
    expect(usablePathEntries("bin", "linux")).toEqual([]);
  });

  it("POSIX drops a ./x entry and keeps only the absolute one behind them", () => {
    expect(usablePathEntries("./x", "linux")).toEqual([]);
    expect(usablePathEntries(".:bin:./x:/a", "linux")).toEqual(["/a"]);
  });

  it("win32 keeps a drive-absolute entry", () => {
    expect(usablePathEntries("C:\\x", "win32")).toEqual(["C:\\x"]);
  });

  it("win32 keeps a UNC entry", () => {
    expect(usablePathEntries("\\\\server\\share\\x", "win32")).toEqual([
      "\\\\server\\share\\x",
    ]);
  });

  it("win32 keeps a quoted entry, with the quotes stripped", () => {
    expect(usablePathEntries('"C:\\y"', "win32")).toEqual(["C:\\y"]);
  });

  it("win32 drops a current-drive entry", () => {
    expect(usablePathEntries("\\x", "win32")).toEqual([]);
  });

  it("win32 drops a drive-relative entry", () => {
    expect(usablePathEntries("C:x", "win32")).toEqual([]);
  });

  it("win32 drops a dot entry", () => {
    expect(usablePathEntries(".", "win32")).toEqual([]);
  });

  it("win32 drops the empty entry", () => {
    expect(usablePathEntries("", "win32")).toEqual([]);
  });

  it("win32 keeps the qualified entries, in order, dropping the rest", () => {
    expect(
      usablePathEntries(
        'C:\\x;\\\\server\\share\\x;"C:\\y";\\x;C:x;.;;',
        "win32",
      ),
    ).toEqual(["C:\\x", "\\\\server\\share\\x", "C:\\y"]);
  });

  it("win32 trims whitespace around an entry", () => {
    expect(usablePathEntries(" C:\\x ;D:\\y", "win32")).toEqual([
      "C:\\x",
      "D:\\y",
    ]);
  });

  it("pathListSeparator is ';' on win32 and ':' elsewhere", () => {
    expect(pathListSeparator("win32")).toBe(";");
    expect(pathListSeparator("linux")).toBe(":");
    expect(pathListSeparator("darwin")).toBe(":");
  });
});

describe("gitEnv filters the PATH it gives git", () => {
  it("POSIX keeps an absolute entry unchanged", () => {
    expect(gitEnv({ platform: "linux", base: { PATH: "/bin" } })["PATH"]).toBe(
      "/bin",
    );
  });

  it("POSIX drops the dot, the relative and the empty entry", () => {
    expect(
      gitEnv({ platform: "linux", base: { PATH: ".:/bin:bin:" } })["PATH"],
    ).toBe("/bin");
  });

  it("POSIX removes the PATH key when no usable entry is left", () => {
    const env = gitEnv({ platform: "linux", base: { PATH: ".:bin:" } });
    expect("PATH" in env).toBe(false);
  });

  it("win32 removes every PATH spelling when no usable entry is left", () => {
    const env = gitEnv({
      platform: "win32",
      base: { Path: ".;bin", PATH: "" },
    });
    expect("Path" in env).toBe(false);
    expect("PATH" in env).toBe(false);
  });

  it("win32 keeps two entries, joined with ';'", () => {
    expect(
      gitEnv({ platform: "win32", base: { Path: "C:\\a;.;D:\\b" } })["Path"],
    ).toBe("C:\\a;D:\\b");
  });

  it("leaves an unset PATH unset", () => {
    const env = gitEnv({ platform: "linux", base: { HOME: "/root" } });
    expect("PATH" in env).toBe(false);
  });

  it("POSIX filters PATH but leaves the Path spelling untouched", () => {
    expect(
      gitEnv({ platform: "linux", base: { Path: ".:/bin" } })["Path"],
    ).toBe(".:/bin");
  });

  it("win32 filters every spelling of the variable, joined with ';'", () => {
    const env = gitEnv({
      platform: "win32",
      base: { Path: "C:\\x;.\\bin", PATH: "D:\\y;.\\z" },
    });
    expect(env["Path"]).toBe("C:\\x");
    expect(env["PATH"]).toBe("D:\\y");
  });
});

describe("gitEnv leaves the token of the host API out", () => {
  it.each([
    ["linux", "GITHUB_TOKEN", false],
    ["linux", "github_token", true],
    ["win32", "GITHUB_TOKEN", false],
    ["win32", "Github_Token", false],
    ["win32", "GITHUB_TOKEN_OTHER", true],
  ])("%s: %s is kept: %s", (platform, key, kept) => {
    const env = gitEnv({
      platform,
      base: { [key]: "made-up-token-value", KEEP: "1" },
    });
    expect(Object.keys(env).includes(key)).toBe(kept);
    expect(env["KEEP"]).toBe("1");
  });
});

describe("an intake fetch resolves ssh only from the kept PATH entries", () => {
  interface Creds {
    repo: string;
    bin: string;
    marker: string;
  }

  /** A repository whose origin is an ssh:// URL nothing can resolve. */
  async function fixture(): Promise<Creds> {
    const root = scratch();
    const repo = path.join(root, "repo");
    const bin = path.join(root, "bin");
    fs.mkdirSync(repo);
    fs.mkdirSync(bin);
    await git(repo, "-c", "init.defaultBranch=main", "init", "-q");
    await git(repo, "remote", "add", "origin", "ssh://nohost.invalid/repo");
    gitShim(bin);
    return { repo, bin, marker: path.join(root, "ssh-ran") };
  }

  const savedPath = process.env["PATH"];
  afterEach(() => {
    if (savedPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = savedPath;
  });

  for (const relative of ["", "."]) {
    it.skipIf(process.platform === "win32")(
      `a ${JSON.stringify(relative)} entry before the absolute git dir does not run an ssh planted in the repository`,
      async () => {
        const { repo, bin, marker } = await fixture();
        // The only ssh lives in the repository root: reachable only through a
        // relative entry, because git (and so the ssh it starts) runs there.
        planting(repo, "ssh", marker);
        process.env["PATH"] = [relative, bin].join(path.delimiter);
        let failure: unknown;
        try {
          await remoteHeadCommit(repo, "origin", "main", 15_000);
        } catch (err) {
          failure = err;
        }
        expect(failure).toBeInstanceOf(IntakeError);
        expect((failure as IntakeError).code).toBe("fetch-failed");
        expect(fs.existsSync(marker)).toBe(false);
      },
    );
  }

  it.skipIf(process.platform === "win32")(
    "a PATH with only relative entries does not run an ssh planted in the repository",
    async () => {
      const { repo, marker } = await fixture();
      planting(repo, "ssh", marker);
      const env = gitEnv({ base: { PATH: ".:bin:" }, fetching: true });
      await execFileAsync(realGit, ["-C", repo, "fetch", "origin", "main"], {
        cwd: repo,
        env,
        timeout: 30_000,
        killSignal: "SIGKILL",
      }).catch(() => undefined);
      expect(fs.existsSync(marker)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "an absolute PATH entry that holds an ssh still resolves that helper",
    async () => {
      const { repo, bin, marker } = await fixture();
      // The ssh helper now sits in the absolute entry, where it is allowed.
      planting(bin, "ssh", marker);
      process.env["PATH"] = bin;
      let failure: unknown;
      try {
        await remoteHeadCommit(repo, "origin", "main", 15_000);
      } catch (err) {
        failure = err;
      }
      expect(failure).toBeInstanceOf(IntakeError);
      expect((failure as IntakeError).code).toBe("fetch-failed");
      expect(fs.existsSync(marker)).toBe(true);
    },
  );
});
