/**
 * The spec root as the working tree names it, for the verbs without a
 * trusted reference commit. One case per combination of the settings file
 * and the place the directory lies in.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { specsRootInWorkTree } from "../../src/lint/work-tree-root.js";

const created: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(() => {
  for (const dir of created.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function scratchDir(): string {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-wt-root-")),
  );
  created.push(dir);
  return dir;
}

/** A git work tree, its settings file text (`null`: no file) written when given. */
function workTree(config: string | null): string {
  const dir = scratchDir();
  execFileSync("git", ["init", "-q"], { cwd: dir, timeout: 30_000 });
  if (config !== null) {
    fs.mkdirSync(path.join(dir, ".spec-gate"));
    fs.writeFileSync(path.join(dir, ".spec-gate", "config.yaml"), config);
  }
  return dir;
}

const rootIs = (root: string): string => `specs_root: ${root}\n`;

describe("specsRootInWorkTree: a valid or absent setting", () => {
  it("no settings file in a git work tree: the default root", () => {
    expect(specsRootInWorkTree(workTree(null))).toMatchObject({
      ok: true,
      root: "specs",
    });
  });

  it("a settings file without specs_root: the default root", () => {
    const dir = workTree("approval: none\n");
    expect(specsRootInWorkTree(dir)).toMatchObject({ ok: true, root: "specs" });
  });

  it("specs_root: specs", () => {
    expect(specsRootInWorkTree(workTree(rootIs("specs")))).toMatchObject({
      ok: true,
      root: "specs",
    });
  });

  it("a root of one segment other than specs", () => {
    expect(specsRootInWorkTree(workTree(rootIs("rfcs")))).toMatchObject({
      ok: true,
      root: "rfcs",
    });
  });

  it("a nested root a/b/c", () => {
    expect(specsRootInWorkTree(workTree(rootIs("a/b/c")))).toMatchObject({
      ok: true,
      root: "a/b/c",
    });
  });

  it("a directory below the toplevel reads the settings of the toplevel", () => {
    const dir = workTree(rootIs("docs/specs"));
    const below = path.join(dir, "docs", "specs", "s1");
    fs.mkdirSync(below, { recursive: true });
    expect(specsRootInWorkTree(below)).toMatchObject({
      ok: true,
      root: "docs/specs",
    });
  });

  it("a settings file below the toplevel is not the settings of the repository", () => {
    const dir = workTree(rootIs("docs/specs"));
    const below = path.join(dir, "sub");
    fs.mkdirSync(path.join(below, ".spec-gate"), { recursive: true });
    fs.writeFileSync(
      path.join(below, ".spec-gate", "config.yaml"),
      rootIs("other"),
    );
    expect(specsRootInWorkTree(below)).toMatchObject({
      ok: true,
      root: "docs/specs",
    });
  });

  it("carries the git toplevel, whatever depth the directory has", () => {
    const dir = workTree(rootIs("a/b/c"));
    const below = path.join(dir, "a", "b", "c", "s1");
    fs.mkdirSync(below, { recursive: true });
    expect(specsRootInWorkTree(dir)).toEqual({
      ok: true,
      root: "a/b/c",
      top: dir,
    });
    expect(specsRootInWorkTree(below)).toEqual({
      ok: true,
      root: "a/b/c",
      top: dir,
    });
  });
});

describe("specsRootInWorkTree: outside a git work tree", () => {
  it("the default root, whatever a settings file there says", () => {
    const dir = scratchDir();
    fs.mkdirSync(path.join(dir, ".spec-gate"));
    fs.writeFileSync(
      path.join(dir, ".spec-gate", "config.yaml"),
      rootIs("docs/specs"),
    );
    expect(specsRootInWorkTree(dir)).toEqual({ ok: true, root: "specs" });
  });

  it("a directory without any settings file: the default root", () => {
    expect(specsRootInWorkTree(scratchDir())).toEqual({
      ok: true,
      root: "specs",
    });
  });

  it("the default root even when the process runs inside a work tree that names another root", () => {
    const repo = workTree(rootIs("a/b/c"));
    const outside = scratchDir();
    const before = process.cwd();
    process.chdir(repo);
    try {
      expect(specsRootInWorkTree(outside)).toEqual({
        ok: true,
        root: "specs",
      });
    } finally {
      process.chdir(before);
    }
  });
});

describe("specsRootInWorkTree: a settings file that is not valid is refused", () => {
  // Each form `specsRootProblem` rejects, and the shapes of the value the
  // format layer rejects before it.
  const forms: [string, string][] = [
    ["a number", "specs_root: 5\n"],
    ["a list", "specs_root: [a, b]\n"],
    ["an empty string", 'specs_root: ""\n'],
    ["an absolute path", "specs_root: /etc\n"],
    ["a backslash", "specs_root: 'a\\b'\n"],
    ["a doubled slash", "specs_root: a//b\n"],
    ["a trailing slash", "specs_root: a/b/\n"],
    ["a dot segment", "specs_root: ./a\n"],
    ["a dot-dot segment", "specs_root: ../a\n"],
    ["a character outside the set", "specs_root: 'a b'\n"],
    ["a segment starting with a hyphen", "specs_root: -a\n"],
    ["the git directory", "specs_root: .git\n"],
    ["below the settings directory", "specs_root: .spec-gate/x\n"],
    ["the git directory in other case", "specs_root: .GIT\n"],
  ];

  for (const [label, config] of forms) {
    it(`${label}`, () => {
      const result = specsRootInWorkTree(workTree(config));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("config-invalid");
        expect(result.message).toContain("specs_root");
      }
    });
  }

  it("a setting other than specs_root that is not valid", () => {
    const result = specsRootInWorkTree(
      workTree("approval: nonsense\nspecs_root: a/b\n"),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("config-invalid");
  });

  it("an empty settings file", () => {
    const result = specsRootInWorkTree(workTree(""));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("config-invalid");
  });

  it("text that is no YAML mapping", () => {
    const result = specsRootInWorkTree(workTree("- just\n- a list\n"));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("config-invalid");
  });

  it("never carries an absolute path in the message", () => {
    const dir = workTree("specs_root: /etc\n");
    const result = specsRootInWorkTree(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).not.toContain(dir);
  });
});

describe("specsRootInWorkTree: a settings file that cannot be read is refused", () => {
  it("a directory where the file belongs", () => {
    const dir = workTree(null);
    fs.mkdirSync(path.join(dir, ".spec-gate", "config.yaml"), {
      recursive: true,
    });
    const result = specsRootInWorkTree(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("config-unreadable");
  });

  it("a link where the file belongs, whatever it points at", () => {
    const dir = workTree(null);
    const target = path.join(dir, "elsewhere.yaml");
    fs.writeFileSync(target, rootIs("docs/specs"));
    fs.mkdirSync(path.join(dir, ".spec-gate"));
    fs.symlinkSync(target, path.join(dir, ".spec-gate", "config.yaml"));
    const result = specsRootInWorkTree(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("config-unreadable");
  });

  it("a link where the settings directory belongs", () => {
    const dir = workTree(null);
    const real = path.join(dir, "real-settings");
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, "config.yaml"), rootIs("docs/specs"));
    fs.symlinkSync(real, path.join(dir, ".spec-gate"));
    const result = specsRootInWorkTree(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("config-unreadable");
  });

  it("bytes that are not UTF-8", () => {
    const dir = workTree(null);
    fs.mkdirSync(path.join(dir, ".spec-gate"));
    fs.writeFileSync(
      path.join(dir, ".spec-gate", "config.yaml"),
      Buffer.from([0x73, 0x3a, 0x20, 0xff, 0xfe, 0x0a]),
    );
    const result = specsRootInWorkTree(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("config-unreadable");
  });

  it.skipIf(process.getuid?.() === 0)("a file the user may not read", () => {
    const dir = workTree(rootIs("docs/specs"));
    const file = path.join(dir, ".spec-gate", "config.yaml");
    fs.chmodSync(file, 0o000);
    try {
      const result = specsRootInWorkTree(dir);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("config-unreadable");
    } finally {
      fs.chmodSync(file, 0o600);
    }
  });
});

describe("specsRootInWorkTree: git that cannot be run", () => {
  it("is refused, not read as the default root", () => {
    const dir = workTree(rootIs("docs/specs"));
    vi.stubEnv("PATH", scratchDir());
    const result = specsRootInWorkTree(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("git-unavailable");
  });
});
