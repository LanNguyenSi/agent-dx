import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  isSpecLayoutPath,
  readBlobBytes,
  regularBlobBytes,
  specDirsAt,
  specPathIn,
} from "../../src/state/git.js";
import { createFile, replaceFile } from "../../src/state/write.js";
import { LintGitError } from "../../src/lint/git/exec.js";
import { Repo } from "../lint/git-helpers.js";
import { scratch } from "../lint/helpers.js";

describe("specPathIn", () => {
  it("names a directory below the root, the root itself, and nothing outside", () => {
    const root = scratch();
    for (const name of ["a/b", "..x", "..x/y"]) {
      fs.mkdirSync(path.join(root, name), { recursive: true });
      expect(specPathIn(root, path.join(root, name)), name).toBe(name);
    }
    expect(specPathIn(root, root)).toBe("");
    expect(specPathIn(path.join(root, "a"), root)).toBeNull();
    expect(
      specPathIn(path.join(root, "a", "b"), path.join(root, "..x")),
    ).toBeNull();
    expect(specPathIn(root, path.join(root, "missing"))).toBeNull();
  });

  it("folds a spelling in another case back to the case on disk on a case-insensitive volume", (ctx) => {
    const root = scratch();
    fs.mkdirSync(path.join(root, "specs/s1"), { recursive: true });
    fs.mkdirSync(path.join(root, "CaseProbe"));
    if (!fs.existsSync(path.join(root, "caseprobe"))) {
      // a spelling in another case cannot be produced on a case-sensitive volume
      ctx.skip();
    }
    const foldedRoot = path.join(root, "SPECS");
    const foldedSpec = path.join(root, "Specs", "S1");
    expect(foldedRoot).not.toBe(path.join(root, "specs"));
    expect(foldedSpec).not.toBe(path.join(root, "specs", "s1"));
    // each side alone: the root is folded, then the spec directory is
    expect(specPathIn(foldedRoot, path.join(root, "specs", "s1"))).toBe("s1");
    expect(specPathIn(root, foldedSpec)).toBe("specs/s1");
    // and both together
    expect(specPathIn(foldedRoot, foldedSpec)).toBe("s1");
  });
});

describe("isSpecLayoutPath", () => {
  it("takes specs/<name> and nothing else", () => {
    for (const p of ["specs/s1", "specs/a.b_c-d", "specs/s 1"]) {
      expect(isSpecLayoutPath(p, "specs"), p).toBe(true);
    }
    for (const p of [
      "",
      "specs",
      "specs/",
      "s1",
      "other/s1",
      "Specs/s1",
      "specs/group/s1",
      "other/specs/s1",
    ]) {
      expect(isSpecLayoutPath(p, "specs"), JSON.stringify(p)).toBe(false);
    }
  });
});

/** The code of the git error `read` throws, or `undefined`. */
function gitErrorOf(read: () => unknown): string | undefined {
  try {
    read();
  } catch (err) {
    if (err instanceof LintGitError) return err.code;
    throw err;
  }
  return undefined;
}

describe("specDirsAt and regularBlobBytes", { timeout: 60_000 }, () => {
  it("lists the directories directly inside specs/, not a file, a link, a submodule, an odd name or anything deeper", async () => {
    const repo = await Repo.create();
    const none = await repo.commit({ "README.md": "one\n" }, "init");
    expect(specDirsAt(repo.dir, none, "specs")).toEqual([]);
    await repo.commit(
      {
        "specs/b/spec.md": "b\n",
        "specs/a/evidence/deep/spec.md": "deep\n",
        "specs/s 1/spec.md": "odd\n",
        "specs/file.txt": "x\n",
        "specs/link": { linkTo: "a" },
        "other/c/spec.md": "c\n",
      },
      "specs",
    );
    await repo.sh(
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${none},specs/sub`,
    );
    await repo.sh("commit", "-q", "-m", "a submodule entry");
    const commit = await repo.head();
    expect(specDirsAt(repo.dir, commit, "specs")).toEqual([
      "specs/a",
      "specs/b",
    ]);
    expect(gitErrorOf(() => specDirsAt(repo.dir, "HEAD", "specs"))).toBe(
      "not-a-commit",
    );
    expect(
      gitErrorOf(() => specDirsAt(repo.dir, "f".repeat(40), "specs")),
    ).toBe("object-unreadable");
  });

  it("regularBlobBytes reads a regular file and gives null for a link, a submodule entry and a missing path", async () => {
    const repo = await Repo.create();
    const first = await repo.commit(
      { "a.txt": "bytes\n", link: { linkTo: "a.txt" } },
      "files",
    );
    await repo.sh(
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${first},sub`,
    );
    await repo.sh("commit", "-q", "-m", "a submodule entry");
    const commit = await repo.head();
    expect(regularBlobBytes(repo.dir, commit, "a.txt")).toEqual(
      Buffer.from("bytes\n"),
    );
    expect(regularBlobBytes(repo.dir, commit, "link")).toBeNull();
    expect(regularBlobBytes(repo.dir, commit, "sub")).toBeNull();
    expect(regularBlobBytes(repo.dir, commit, "nope.txt")).toBeNull();
    expect(gitErrorOf(() => readBlobBytes(repo.dir, commit, "sub"))).toBe(
      "path-not-regular",
    );
  });
});

describe("readBlobBytes", { timeout: 60_000 }, () => {
  it("reads raw bytes, gives null for a missing path and refuses a link", async () => {
    const repo = await Repo.create();
    const commit = await repo.commit(
      { "a.txt": "\uFEFFbytes\n", link: { linkTo: "a.txt" } },
      "files",
    );
    expect(readBlobBytes(repo.dir, commit, "a.txt")).toEqual(
      Buffer.from("\uFEFFbytes\n"),
    );
    expect(readBlobBytes(repo.dir, commit, "nope.txt")).toBeNull();
    let code: string | undefined;
    try {
      readBlobBytes(repo.dir, commit, "link");
    } catch (err) {
      if (err instanceof LintGitError) code = err.code;
    }
    expect(code).toBe("path-not-regular");
  });
});

describe("replaceFile and createFile", () => {
  it("replaceFile keeps the permission bits of the file it replaces", () => {
    const dir = scratch();
    const file = path.join(dir, "f.txt");
    fs.writeFileSync(file, "old\n");
    fs.chmodSync(file, 0o640);
    expect(replaceFile(dir, "f.txt", "new\n")).toEqual({ ok: true });
    expect(fs.readFileSync(file, "utf8")).toBe("new\n");
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    expect(fs.readdirSync(dir)).toEqual(["f.txt"]);
  });

  it("replaceFile refuses a target that is not a regular file", () => {
    const dir = scratch();
    fs.mkdirSync(path.join(dir, "d"));
    fs.writeFileSync(path.join(dir, "real"), "x");
    fs.symlinkSync("real", path.join(dir, "l"));
    for (const name of ["d", "l"]) {
      const result = replaceFile(dir, name, "x");
      expect(result, name).toEqual({
        ok: false,
        message: `${name} is not a regular file`,
      });
    }
    expect(fs.readFileSync(path.join(dir, "real"), "utf8")).toBe("x");
  });

  it("createFile never overwrites an existing name", () => {
    const dir = scratch();
    expect(createFile(dir, "n", "one")).toEqual({ ok: true });
    expect(createFile(dir, "n", "two")).toEqual({
      ok: false,
      code: "EEXIST",
      message: "n already exists",
    });
    expect(fs.readFileSync(path.join(dir, "n"), "utf8")).toBe("one");
    expect(fs.readdirSync(dir)).toEqual(["n"]);
  });
});
