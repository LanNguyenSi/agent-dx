import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isFullyQualifiedWin32,
  isUsableFile,
  resolveGitExecutable,
} from "../../src/git/resolve-git.js";

/** A fake file system: only the listed absolute paths can be started. */
// eslint-disable-next-line no-unused-vars
function filesOf(...files: string[]): (file: string) => boolean {
  const set = new Set(files);
  return (file) => set.has(file);
}

describe("resolveGitExecutable on POSIX", () => {
  const base = { platform: "linux" } as const;

  it("returns the absolute path of the first entry that holds a git", () => {
    expect(
      resolveGitExecutable({
        ...base,
        pathEnv: "/usr/local/bin:/usr/bin:/bin",
        isUsableFile: filesOf("/usr/bin/git", "/bin/git"),
      }),
    ).toBe("/usr/bin/git");
  });

  it("keeps the order of PATH: an earlier entry wins over a later one", () => {
    expect(
      resolveGitExecutable({
        ...base,
        pathEnv: "/first:/second",
        isUsableFile: filesOf("/second/git", "/first/git"),
      }),
    ).toBe("/first/git");
  });

  it("skips relative, dot and empty entries, whatever the file system holds", () => {
    const planted = ["git", "./git", "/git", "bin/git", "../git", "/work/git"];
    for (const pathEnv of [
      ".",
      "",
      ":",
      "::",
      "bin",
      "./bin",
      "../bin",
      ".:bin:",
      " ",
    ]) {
      expect(
        resolveGitExecutable({
          ...base,
          pathEnv,
          isUsableFile: filesOf(...planted),
        }),
        JSON.stringify(pathEnv),
      ).toBeNull();
    }
  });

  it("skips relative and empty entries and still finds the absolute one behind them", () => {
    expect(
      resolveGitExecutable({
        ...base,
        pathEnv: ".::bin:/opt/tools:",
        isUsableFile: filesOf("git", "bin/git", "/opt/tools/git"),
      }),
    ).toBe("/opt/tools/git");
  });

  it("an entry with a trailing slash gives a path without a doubled slash", () => {
    expect(
      resolveGitExecutable({
        ...base,
        pathEnv: "/opt/tools/",
        isUsableFile: filesOf("/opt/tools/git"),
      }),
    ).toBe("/opt/tools/git");
  });

  it("gives null when PATH is unset or nothing is found", () => {
    expect(
      resolveGitExecutable({
        ...base,
        pathEnv: undefined,
        isUsableFile: filesOf("/usr/bin/git"),
      }),
    ).toBeNull();
    expect(
      resolveGitExecutable({
        ...base,
        pathEnv: "/usr/bin:/bin",
        isUsableFile: filesOf(),
      }),
    ).toBeNull();
  });

  it("does not apply the win32 rules: a backslash entry or a drive letter is not absolute", () => {
    expect(
      resolveGitExecutable({
        ...base,
        pathEnv: "C:\\tools",
        isUsableFile: () => true,
      }),
    ).toBeNull();
  });
});

describe("isUsableFile on the real file system", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const dir of roots.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const scratch = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-resolve-"));
    roots.push(dir);
    return dir;
  };

  it.skipIf(process.platform === "win32")(
    "an executable regular file is usable; a directory, a file without the execute bit and a missing path are not",
    () => {
      const dir = scratch();
      const exe = path.join(dir, "exe");
      const plain = path.join(dir, "plain");
      const sub = path.join(dir, "sub");
      fs.writeFileSync(exe, "#!/bin/sh\n", { mode: 0o755 });
      fs.writeFileSync(plain, "#!/bin/sh\n", { mode: 0o644 });
      fs.mkdirSync(sub, { mode: 0o755 });
      expect(isUsableFile(exe, "linux")).toBe(true);
      expect(isUsableFile(plain, "linux")).toBe(false);
      expect(isUsableFile(sub, "linux")).toBe(false);
      expect(isUsableFile(path.join(dir, "missing"), "linux")).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "a directory or a non-executable file named git is skipped and the next entry wins",
    () => {
      const dir = scratch();
      const asDir = path.join(dir, "a");
      const noExec = path.join(dir, "b");
      const good = path.join(dir, "c");
      fs.mkdirSync(path.join(asDir, "git"), { recursive: true });
      fs.mkdirSync(noExec);
      fs.writeFileSync(path.join(noExec, "git"), "x", { mode: 0o644 });
      fs.mkdirSync(good);
      fs.writeFileSync(path.join(good, "git"), "#!/bin/sh\n", { mode: 0o755 });
      expect(
        resolveGitExecutable({
          platform: process.platform,
          pathEnv: [asDir, noExec, good].join(":"),
        }),
      ).toBe(path.join(good, "git"));
      expect(
        resolveGitExecutable({
          platform: process.platform,
          pathEnv: [asDir, noExec].join(":"),
        }),
      ).toBeNull();
    },
  );
});

describe("isFullyQualifiedWin32", () => {
  it("accepts drive-absolute and UNC paths", () => {
    expect(isFullyQualifiedWin32("C:\\tools")).toBe(true);
    expect(isFullyQualifiedWin32("d:/tools")).toBe(true);
    expect(isFullyQualifiedWin32("\\\\server\\share\\bin")).toBe(true);
  });

  it("rejects relative, empty, current-drive and drive-relative paths", () => {
    for (const entry of [
      "",
      ".",
      "..\\bin",
      "bin",
      "\\foo",
      "C:foo",
      "C:",
      "\\\\server",
      "\\\\server\\",
    ]) {
      expect(isFullyQualifiedWin32(entry), entry).toBe(false);
    }
  });
});

describe("resolveGitExecutable on win32", () => {
  const base = { platform: "win32" } as const;

  it("finds git.exe in a fully qualified entry", () => {
    expect(
      resolveGitExecutable({
        ...base,
        pathEnv: "C:\\Windows;C:\\Program Files\\Git\\cmd",
        pathExt: ".EXE;.CMD",
        isUsableFile: filesOf("C:\\Program Files\\Git\\cmd\\git.exe"),
      }),
    ).toBe("C:\\Program Files\\Git\\cmd\\git.exe");
  });

  it("skips relative, current-drive and drive-relative entries, whatever the file system holds", () => {
    const planted = [
      "git.exe",
      "git.com",
      ".\\git.exe",
      "bin\\git.exe",
      "\\git.exe",
      "C:git.exe",
      "C:bin\\git.exe",
    ];
    for (const pathEnv of [
      ".",
      ";;",
      "",
      "bin",
      ".;bin;..\\x",
      "\\",
      "\\foo",
      "C:",
      "C:foo",
      "C:bin",
    ]) {
      expect(
        resolveGitExecutable({
          ...base,
          pathEnv,
          isUsableFile: filesOf(...planted),
        }),
        pathEnv,
      ).toBeNull();
    }
  });

  it("strips the quotes of an entry", () => {
    expect(
      resolveGitExecutable({
        ...base,
        pathEnv: '"C:\\Program Files\\Git\\cmd"',
        isUsableFile: filesOf("C:\\Program Files\\Git\\cmd\\git.exe"),
      }),
    ).toBe("C:\\Program Files\\Git\\cmd\\git.exe");
  });

  it("tries the extensions in PATHEXT order", () => {
    const both = filesOf("C:\\g\\git.exe", "C:\\g\\git.com");
    expect(
      resolveGitExecutable({
        ...base,
        pathEnv: "C:\\g",
        pathExt: ".COM;.EXE",
        isUsableFile: both,
      }),
    ).toBe("C:\\g\\git.com");
    expect(
      resolveGitExecutable({
        ...base,
        pathEnv: "C:\\g",
        pathExt: ".EXE;.COM",
        isUsableFile: both,
      }),
    ).toBe("C:\\g\\git.exe");
  });

  it("falls back to .exe then .com when PATHEXT is unset or names neither", () => {
    const both = filesOf("C:\\g\\git.exe", "C:\\g\\git.com");
    for (const pathExt of [undefined, "", ".CMD;.BAT"]) {
      expect(
        resolveGitExecutable({
          ...base,
          pathEnv: "C:\\g",
          pathExt,
          isUsableFile: both,
        }),
        String(pathExt),
      ).toBe("C:\\g\\git.exe");
    }
  });

  it("ignores .cmd and .bat: they need a shell", () => {
    expect(
      resolveGitExecutable({
        ...base,
        pathEnv: "C:\\g",
        pathExt: ".CMD;.BAT",
        isUsableFile: filesOf("C:\\g\\git.cmd", "C:\\g\\git.bat"),
      }),
    ).toBeNull();
  });

  it("accepts a UNC entry and a trailing separator", () => {
    expect(
      resolveGitExecutable({
        ...base,
        pathEnv: "\\\\server\\share\\bin\\",
        isUsableFile: filesOf("\\\\server\\share\\bin\\git.exe"),
      }),
    ).toBe("\\\\server\\share\\bin\\git.exe");
  });
});
