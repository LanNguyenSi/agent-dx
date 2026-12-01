import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { runBounded } from "../canonical/helpers.js";
import { planFiles, loadAssets, runInit } from "../../src/init/index.js";
import { installFiles, readRegular } from "../../src/init/install.js";
import {
  ASSETS,
  assetRoles,
  expectedPaths,
  HARNESSES,
  PKG_DIR,
  scratch,
  tree,
  type Harness,
} from "./helpers.js";

const assets = loadAssets(ASSETS);
const wanted = (harness: Harness): Map<string, string> =>
  new Map(
    planFiles(assets, [harness]).map((f) => [f.segments.join("/"), f.content]),
  );

function ok(result: ReturnType<typeof runInit>) {
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  return result.report;
}

function refused(result: ReturnType<typeof runInit>) {
  if (result.ok) throw new Error("expected a refusal");
  return result;
}

const isRoot = process.getuid?.() === 0;

describe.each(HARNESSES)("%s: the truth table, one row each", (harness) => {
  const paths = expectedPaths(harness);
  const first = paths[0]!;

  it("absent: every file is written, with the planned bytes", () => {
    const dir = scratch();
    const report = ok(runInit({ harness, targetDir: dir }));
    expect(report).toMatchObject({
      schema: "spec-gate-init/1",
      ok: true,
      status: "written",
    });
    expect(report.targets.map((t) => t.path)).toEqual(paths);
    expect(report.targets.every((t) => t.status === "written")).toBe(true);
    expect(report.targets.every((t) => t.harness === harness)).toBe(true);
    for (const [rel, content] of wanted(harness)) {
      expect(fs.readFileSync(path.join(dir, rel), "utf8")).toBe(content);
    }
    expect(tree(dir).filter((e) => e.startsWith("file ")).length).toBe(
      paths.length,
    );
  });

  it("identical: unchanged, and the file is not touched", () => {
    const dir = scratch();
    ok(runInit({ harness, targetDir: dir }));
    const before = fs.statSync(path.join(dir, first));
    const report = ok(runInit({ harness, targetDir: dir }));
    expect(report.status).toBe("unchanged");
    expect(report.targets.every((t) => t.status === "unchanged")).toBe(true);
    expect(fs.statSync(path.join(dir, first)).ino).toBe(before.ino);
  });

  it("identical with --force: still unchanged and not rewritten", () => {
    const dir = scratch();
    ok(runInit({ harness, targetDir: dir }));
    const before = fs.statSync(path.join(dir, first));
    const report = ok(runInit({ harness, targetDir: dir, force: true }));
    expect(report.status).toBe("unchanged");
    expect(fs.statSync(path.join(dir, first)).ino).toBe(before.ino);
  });

  it.each([
    ["another size", (text: string) => `${text}\nedited`],
    ["the same size", (text: string) => `${text.slice(0, -1)}!`],
    ["empty", () => ""],
  ])(
    "differing (%s): conflicted and untouched, the others are written",
    (_n, edit) => {
      const dir = scratch();
      const file = path.join(dir, first);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const content = edit(wanted(harness).get(first)!);
      fs.writeFileSync(file, content);
      const report = ok(runInit({ harness, targetDir: dir }));
      expect(report.ok).toBe(false);
      expect(report.status).toBe("conflicted");
      expect(report.targets.find((t) => t.path === first)?.status).toBe(
        "conflicted",
      );
      expect(
        report.targets.filter((t) => t.path !== first).map((t) => t.status),
      ).toEqual(paths.slice(1).map(() => "written"));
      expect(fs.readFileSync(file, "utf8")).toBe(content);
    },
  );

  it("differing with --force: written, and the mode is kept", () => {
    const dir = scratch();
    const file = path.join(dir, first);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "my own text\n", { mode: 0o640 });
    fs.chmodSync(file, 0o640);
    const report = ok(runInit({ harness, targetDir: dir, force: true }));
    expect(report.ok).toBe(true);
    expect(report.targets.find((t) => t.path === first)?.status).toBe(
      "written",
    );
    expect(fs.readFileSync(file, "utf8")).toBe(wanted(harness).get(first));
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
  });

  it("a role file that differs is conflicted the same way", () => {
    const dir = scratch();
    ok(runInit({ harness, targetDir: dir }));
    const role = paths[1]!;
    fs.writeFileSync(path.join(dir, role), "edited");
    const report = ok(runInit({ harness, targetDir: dir }));
    expect(report.status).toBe("conflicted");
    expect(report.targets.filter((t) => t.status === "conflicted")).toEqual([
      { path: role, harness, status: "conflicted" },
    ]);
    expect(fs.readFileSync(path.join(dir, role), "utf8")).toBe("edited");
  });

  it("writes nothing but its own files and leaves no temporary file", () => {
    const dir = scratch();
    ok(runInit({ harness, targetDir: dir }));
    const files = tree(dir)
      .filter((e) => e.startsWith("file "))
      .map((e) => e.slice(5));
    expect(files.sort()).toEqual([...paths].sort());
  });
});

describe("--harness", () => {
  it("the default is claude", () => {
    const dir = scratch();
    ok(runInit({ targetDir: dir }));
    expect(tree(dir).every((e) => e.includes(".claude"))).toBe(true);
  });

  it("all writes every harness, three skills and nine role files", () => {
    const dir = scratch();
    const report = ok(runInit({ harness: "all", targetDir: dir }));
    expect(report.targets.map((t) => t.path)).toEqual(
      HARNESSES.flatMap((h) => expectedPaths(h)),
    );
    expect(report.targets.length).toBe(3 * (1 + assetRoles().length));
  });

  it("a comma list is the same as naming each, whatever its order, and a repeat counts once", () => {
    const a = ok(
      runInit({ harness: "opencode,claude,claude", targetDir: scratch() }),
    );
    const b = ok(runInit({ harness: "claude,opencode", targetDir: scratch() }));
    expect(a).toEqual(b);
    expect(new Set(a.targets.map((t) => t.harness))).toEqual(
      new Set(["claude", "opencode"]),
    );
  });

  it.each([
    ["an unknown name", "claude,marker-x"],
    ["only an unknown name", "marker-x"],
    ["an empty value", ""],
    ["an empty item", "claude,,marker-x"],
    ["all inside a list", "all,claude"],
    ["all with an unknown name", "all,marker-x"],
    ["another case", "Claude,marker-x"],
    ["a space", "claude, marker-x"],
  ])(
    "%s: a usage error, nothing written, and the value is not echoed",
    (_n, value) => {
      const dir = scratch();
      const result = refused(runInit({ harness: value, targetDir: dir }));
      expect(result.code).toBe("unknown_harness");
      expect(result.message).not.toContain("marker-x");
      expect(tree(dir)).toEqual([]);
    },
  );
});

describe("the target directory", () => {
  it("a missing directory is refused, and not created", () => {
    const dir = scratch();
    const target = path.join(dir, "not-there");
    const result = refused(runInit({ targetDir: target }));
    expect(result.code).toBe("target_not_found");
    expect(result.message).not.toContain("not-there");
    expect(fs.existsSync(target)).toBe(false);
  });

  it("a file is refused", () => {
    const dir = scratch();
    const target = path.join(dir, "a-file");
    fs.writeFileSync(target, "x");
    expect(refused(runInit({ targetDir: target })).code).toBe(
      "target_not_a_directory",
    );
  });

  it("an empty name is refused", () => {
    expect(refused(runInit({ targetDir: "" })).code).toBe("empty_target_dir");
  });

  it("a link to a directory is resolved once and then written into", () => {
    const dir = scratch();
    const real = path.join(dir, "real");
    fs.mkdirSync(real);
    fs.symlinkSync(real, path.join(dir, "via-link"));
    ok(runInit({ targetDir: path.join(dir, "via-link") }));
    expect(
      fs.existsSync(path.join(real, ".claude/skills/spec-gate/SKILL.md")),
    ).toBe(true);
  });

  it("a link to the parent of the target leaves the target: an escape, not a link", () => {
    const dir = scratch();
    const target = path.join(dir, "sub");
    fs.mkdirSync(target);
    fs.symlinkSync(dir, path.join(target, ".claude"));
    const result = refused(runInit({ targetDir: target }));
    expect(result.code).toBe("path_escapes_target");
    expect(tree(dir)).toEqual(["dir sub", "link sub/.claude"]);
  });

  it("a working directory that no longer exists is a refusal, not an exception", () => {
    const spy = vi.spyOn(process, "cwd").mockImplementation(() => {
      throw Object.assign(new Error("uv_cwd"), { code: "ENOENT" });
    });
    try {
      const result = refused(runInit({}));
      expect(result.code).toBe("target_not_found");
      expect(result.message).not.toContain("uv_cwd");
    } finally {
      spy.mockRestore();
    }
  });

  it("the working directory is the default", () => {
    const dir = scratch();
    const before = process.cwd();
    process.chdir(dir);
    try {
      ok(runInit({ harness: "opencode" }));
    } finally {
      process.chdir(before);
    }
    expect(
      fs.existsSync(path.join(dir, ".opencode/skills/spec-gate/SKILL.md")),
    ).toBe(true);
  });
});

/** The ways a path of the plan can be unusable, for the first path of a harness. */
describe.each(HARNESSES)("%s: refusals, with nothing written", (harness) => {
  const paths = expectedPaths(harness);
  const file = paths[0]!;
  const roleFile = paths[paths.length - 1]!;
  const dirs = [path.dirname(file).split("/")[0]!, path.dirname(roleFile)];

  /** Runs init for `all` (so a refusal must also keep the other harnesses unwritten). */
  function attempt(
    // The base no-unused-vars rule reads the names in a signature as variables.
    // eslint-disable-next-line no-unused-vars
    prepare: (dir: string, outside: string) => void,
    force = false,
  ) {
    const dir = scratch();
    const outside = scratch();
    prepare(dir, outside);
    const before = tree(dir);
    const outsideBefore = tree(outside);
    const result = runInit({ harness: "all", targetDir: dir, force });
    expect(tree(dir)).toEqual(before);
    expect(tree(outside)).toEqual(outsideBefore);
    return refused(result);
  }

  const parent = (rel: string): string => path.dirname(rel);
  const make = (dir: string, rel: string): void => {
    fs.mkdirSync(path.join(dir, parent(rel)), { recursive: true });
  };

  it("a link at the file, to a file inside: a link", () => {
    const r = attempt((dir) => {
      make(dir, file);
      fs.writeFileSync(path.join(dir, "real.txt"), "x");
      fs.symlinkSync("../../../real.txt", path.join(dir, file));
    });
    expect(r.code).toBe("path_is_a_symlink");
  });

  it("a link at the file, to a file outside: an escape, and the file outside is not written", () => {
    const outsideFile = { p: "" };
    const r = attempt((dir, outside) => {
      make(dir, file);
      outsideFile.p = path.join(outside, "victim.txt");
      fs.writeFileSync(outsideFile.p, "keep");
      fs.symlinkSync(outsideFile.p, path.join(dir, file));
    }, true);
    expect(r.code).toBe("path_escapes_target");
    expect(fs.readFileSync(outsideFile.p, "utf8")).toBe("keep");
  });

  it("a dangling link at the file: a link", () => {
    const r = attempt((dir) => {
      make(dir, file);
      fs.symlinkSync("does-not-exist", path.join(dir, file));
    });
    expect(r.code).toBe("path_is_a_symlink");
  });

  it("a dangling link at the file, with --force: still a link", () => {
    const r = attempt((dir) => {
      make(dir, file);
      fs.symlinkSync("does-not-exist", path.join(dir, file));
    }, true);
    expect(r.code).toBe("path_is_a_symlink");
  });

  it("a link at the top directory, to a directory inside: a link", () => {
    const r = attempt((dir) => {
      fs.mkdirSync(path.join(dir, "elsewhere"));
      fs.symlinkSync("elsewhere", path.join(dir, dirs[0]!));
    });
    expect(r.code).toBe("path_is_a_symlink");
  });

  it("a link at the top directory, to a directory outside: an escape", () => {
    const r = attempt((dir, outside) => {
      fs.symlinkSync(outside, path.join(dir, dirs[0]!));
    });
    expect(r.code).toBe("path_escapes_target");
  });

  it("a link at the agents directory, to a directory outside: an escape", () => {
    const r = attempt((dir, outside) => {
      fs.mkdirSync(path.join(dir, parent(parent(roleFile))), {
        recursive: true,
      });
      fs.symlinkSync(outside, path.join(dir, parent(roleFile)));
    });
    expect(r.code).toBe("path_escapes_target");
  });

  it("a link at the agents directory, to a directory inside: a link", () => {
    const r = attempt((dir) => {
      fs.mkdirSync(path.join(dir, parent(parent(roleFile))), {
        recursive: true,
      });
      fs.mkdirSync(path.join(dir, "inside"));
      fs.symlinkSync("../../inside", path.join(dir, parent(roleFile)));
    });
    expect(r.code).toBe("path_is_a_symlink");
  });

  it("a link at the skill directory, dangling: a link", () => {
    const r = attempt((dir) => {
      fs.mkdirSync(path.join(dir, parent(parent(file))), { recursive: true });
      fs.symlinkSync("nowhere", path.join(dir, parent(file)));
    });
    expect(r.code).toBe("path_is_a_symlink");
  });

  it("a FIFO at the file: refused by its type, not read", () => {
    const r = attempt((dir) => {
      make(dir, file);
      execFileSync("mkfifo", [path.join(dir, file)]);
    });
    expect(r.code).toBe("path_not_a_regular_file");
  });

  it("a directory at the file", () => {
    const r = attempt((dir) => {
      void fs.mkdirSync(path.join(dir, file), { recursive: true });
    });
    expect(r.code).toBe("path_not_a_regular_file");
  });

  it("a plain file where a directory belongs", () => {
    const r = attempt((dir) => {
      fs.writeFileSync(path.join(dir, dirs[0]!), "x");
    });
    expect(r.code).toBe("path_not_a_directory");
  });

  it("a refusal at the last file leaves the first ones unwritten too", () => {
    const r = attempt((dir) => {
      make(dir, "x/y");
      fs.mkdirSync(path.join(dir, ".opencode/agents"), { recursive: true });
      execFileSync("mkfifo", [
        path.join(
          dir,
          ".opencode/agents",
          `spec-gate-${assetRoles().at(-1)!}.md`,
        ),
      ]);
    });
    expect(r.code).toBe("path_not_a_regular_file");
  });

  it("the message names a path below the target and never the target itself", () => {
    const dir = scratch();
    const outside = scratch();
    fs.symlinkSync(outside, path.join(dir, dirs[0]!));
    const r = refused(runInit({ harness: "all", targetDir: dir }));
    expect(r.message).toContain(dirs[0]!);
    expect(r.message).not.toContain(dir);
    expect(r.message).not.toContain(outside);
  });
});

describe.skipIf(isRoot)("permissions", () => {
  it("a directory that cannot be written into is refused before any write", () => {
    const dir = scratch();
    fs.mkdirSync(path.join(dir, ".opencode"));
    fs.chmodSync(path.join(dir, ".opencode"), 0o555);
    const result = refused(runInit({ harness: "all", targetDir: dir }));
    expect(result.code).toBe("path_not_writable");
    expect(tree(dir)).toEqual(["dir .opencode"]);
  });

  it("an existing leaf directory that cannot be written into, the file absent, is refused before any write", () => {
    const dir = scratch();
    const leaf = path.join(dir, ".opencode/skills/spec-gate");
    fs.mkdirSync(leaf, { recursive: true });
    fs.chmodSync(leaf, 0o555);
    const result = refused(runInit({ harness: "all", targetDir: dir }));
    expect(result.code).toBe("path_not_writable");
    expect(tree(dir)).toEqual([
      "dir .opencode",
      "dir .opencode/skills",
      "dir .opencode/skills/spec-gate",
    ]);
  });

  it("a differing file in a directory that cannot be written into is refused under --force, before any write", () => {
    const dir = scratch();
    const leaf = path.join(dir, ".opencode/skills/spec-gate");
    fs.mkdirSync(leaf, { recursive: true });
    fs.writeFileSync(path.join(leaf, "SKILL.md"), "mine");
    fs.chmodSync(leaf, 0o555);
    const result = refused(
      runInit({ harness: "all", targetDir: dir, force: true }),
    );
    expect(result.code).toBe("path_not_writable");
    expect(tree(dir)).toEqual([
      "dir .opencode",
      "dir .opencode/skills",
      "dir .opencode/skills/spec-gate",
      "file .opencode/skills/spec-gate/SKILL.md",
    ]);
    expect(fs.readFileSync(path.join(leaf, "SKILL.md"), "utf8")).toBe("mine");
  });

  it("a differing file that cannot be written is refused under --force, before any write", () => {
    const dir = scratch();
    const file = path.join(dir, ".opencode/skills/spec-gate/SKILL.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "mine");
    fs.chmodSync(file, 0o444);
    const result = refused(
      runInit({ harness: "all", targetDir: dir, force: true }),
    );
    expect(result.code).toBe("path_not_writable");
    expect(tree(dir).filter((e) => e.startsWith("file "))).toEqual([
      "file .opencode/skills/spec-gate/SKILL.md",
    ]);
  });

  it("an unreadable file of another size is conflicted without being read", () => {
    const dir = scratch();
    const file = path.join(dir, ".claude/skills/spec-gate/SKILL.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "short");
    fs.chmodSync(file, 0o000);
    const report = ok(runInit({ targetDir: dir }));
    expect(report.status).toBe("conflicted");
    expect(report.targets[0]).toMatchObject({ status: "conflicted" });
  });

  it("an unreadable file that might be identical (the same size) is refused", () => {
    const dir = scratch();
    const file = path.join(dir, ".claude/skills/spec-gate/SKILL.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      wanted("claude")
        .get(".claude/skills/spec-gate/SKILL.md")!
        .replace(/^./, "X"),
    );
    fs.chmodSync(file, 0o000);
    const result = refused(runInit({ targetDir: dir }));
    expect(result.code).toBe("path_not_readable");
    expect(tree(dir).filter((e) => e.startsWith("file "))).toEqual([
      "file .claude/skills/spec-gate/SKILL.md",
    ]);
  });

  it("a read-only file that already holds the text is unchanged under --force", () => {
    const dir = scratch();
    ok(runInit({ targetDir: dir }));
    const file = path.join(dir, ".claude/skills/spec-gate/SKILL.md");
    fs.chmodSync(file, 0o444);
    expect(ok(runInit({ targetDir: dir, force: true })).status).toBe(
      "unchanged",
    );
  });
});

describe("the assets", () => {
  function copy(): string {
    const dir = scratch();
    fs.cpSync(ASSETS, path.join(dir, "assets"), { recursive: true });
    return path.join(dir, "assets");
  }

  it("a copy of the packaged assets installs the same files", () => {
    const a = scratch();
    const b = scratch();
    ok(runInit({ harness: "all", targetDir: a }));
    ok(runInit({ harness: "all", targetDir: b, assetsDir: copy() }));
    expect(tree(a)).toEqual(tree(b));
  });

  it.each([
    [
      "a role the installer does not know",
      (d: string) => {
        fs.copyFileSync(
          path.join(d, "agents/translator.md"),
          path.join(d, "agents/extra.md"),
        );
        fs.writeFileSync(
          path.join(d, "agents/extra.md"),
          "---\nname: extra\ndescription: x\n---\n\nbody\n",
        );
      },
    ],
    [
      "a role file that is missing",
      (d: string) => fs.rmSync(path.join(d, "agents/translator.md")),
    ],
    [
      "a file that is not <role>.md",
      (d: string) => fs.writeFileSync(path.join(d, "agents/notes.txt"), "x"),
    ],
    [
      "a skill that is missing",
      (d: string) => fs.rmSync(path.join(d, "skill/SKILL.md")),
    ],
    [
      "a skill that is a link",
      (d: string) => {
        fs.rmSync(path.join(d, "skill/SKILL.md"));
        fs.symlinkSync(
          path.join(d, "agents/translator.md"),
          path.join(d, "skill/SKILL.md"),
        );
      },
    ],
    [
      "a name that differs from the file name",
      (d: string) =>
        fs.writeFileSync(
          path.join(d, "agents/translator.md"),
          "---\nname: other\ndescription: x\n---\n\nbody\n",
        ),
    ],
    [
      "an extra frontmatter key",
      (d: string) =>
        fs.writeFileSync(
          path.join(d, "agents/translator.md"),
          "---\nname: translator\ndescription: x\nmodel: y\n---\n\nbody\n",
        ),
    ],
    [
      "a description with a line break",
      (d: string) =>
        fs.writeFileSync(
          path.join(d, "agents/translator.md"),
          '---\nname: translator\ndescription: "a\\nb"\n---\n\nbody\n',
        ),
    ],
    [
      "an empty description",
      (d: string) =>
        fs.writeFileSync(
          path.join(d, "agents/translator.md"),
          '---\nname: translator\ndescription: ""\n---\n\nbody\n',
        ),
    ],
    [
      "no frontmatter",
      (d: string) =>
        fs.writeFileSync(path.join(d, "agents/translator.md"), "body only\n"),
    ],
  ])("%s: refused as an invalid asset, nothing written", (_n, damage) => {
    const assetsDir = copy();
    damage(assetsDir);
    const dir = scratch();
    const result = refused(
      runInit({ harness: "all", targetDir: dir, assetsDir }),
    );
    expect(result.code).toBe("asset_invalid");
    expect(tree(dir)).toEqual([]);
  });

  it.each([
    ["a tab", "\\t"],
    ["a unit separator (U+001F)", "\\x1f"],
    ["DEL (U+007F)", "\\x7f"],
    ["NEL (U+0085)", "\\u0085"],
    ["the last C1 control (U+009F)", "\\u009f"],
    ["a line separator (U+2028)", "\\u2028"],
    ["a paragraph separator (U+2029)", "\\u2029"],
  ])("a description with %s: refused as an invalid asset", (_what, escape) => {
    const assetsDir = copy();
    fs.writeFileSync(
      path.join(assetsDir, "agents/translator.md"),
      `---\nname: translator\ndescription: "a${escape}b"\n---\n\nbody\n`,
    );
    const dir = scratch();
    const result = refused(
      runInit({ harness: "all", targetDir: dir, assetsDir }),
    );
    expect(result.code).toBe("asset_invalid");
    expect(tree(dir)).toEqual([]);
  });
});

describe("a path that changes between the inspection and the write", () => {
  const files = planFiles(assets, ["claude", "opencode"]);

  /** Runs the install with `plant` called before the write of the first opencode file. */
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  function raced(plant: (dir: string, outside: string) => void) {
    const dir = scratch();
    const outside = scratch();
    let thrown: unknown;
    try {
      installFiles(dir, files, false, {
        afterInspect: (file) => {
          if (file.segments[0] === ".opencode") plant(dir, outside);
        },
      });
    } catch (err) {
      thrown = err;
    }
    return { dir, outside, thrown: thrown as Error & { code?: string } };
  }

  it("a link to the outside planted at a directory still to be created is refused", () => {
    const { dir, outside, thrown } = raced((d, o) => {
      fs.symlinkSync(o, path.join(d, ".opencode"));
    });
    expect(thrown.code).toBe("path_escapes_target");
    expect(tree(outside)).toEqual([]);
    expect(fs.lstatSync(path.join(dir, ".opencode")).isSymbolicLink()).toBe(
      true,
    );
  });

  it("a link to the inside is refused too", () => {
    const { thrown } = raced((d) => {
      fs.mkdirSync(path.join(d, "inside"));
      fs.symlinkSync("inside", path.join(d, ".opencode"));
    });
    expect(thrown.code).toBe("path_is_a_symlink");
  });

  it("a file planted where a directory is to be created is refused", () => {
    const { thrown } = raced((d) => {
      fs.writeFileSync(path.join(d, ".opencode"), "x");
    });
    expect(thrown.code).toBe("path_not_a_directory");
  });

  it("the refusal names the files already written", () => {
    const { dir, thrown } = raced((d) => {
      fs.writeFileSync(path.join(d, ".opencode"), "x");
    });
    expect(thrown.message).toContain(".claude/skills/spec-gate/SKILL.md");
    expect(
      fs.existsSync(path.join(dir, ".claude/skills/spec-gate/SKILL.md")),
    ).toBe(true);
  });
});

describe("a path that changes between the first pass and the re-inspection", () => {
  const files = planFiles(assets, ["claude", "opencode"]);
  const skill = ".opencode/skills/spec-gate/SKILL.md";

  /** Runs the install with `plant` called before the re-inspection of the opencode skill. */
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  function raced(plant: (target: string, outside: string) => void) {
    const dir = scratch();
    const outside = scratch();
    let thrown: unknown;
    let results: ReturnType<typeof installFiles> | undefined;
    try {
      results = installFiles(dir, files, false, {
        beforeReinspect: (file) => {
          if (file.segments.join("/") !== skill) return;
          const target = path.join(dir, skill);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          plant(target, outside);
        },
      });
    } catch (err) {
      thrown = err;
    }
    return {
      dir,
      outside,
      results,
      thrown: thrown as Error & { code?: string },
    };
  }

  it("a file with other bytes planted there is conflicted, and left as it is", () => {
    const { dir, results, thrown } = raced((target) => {
      fs.writeFileSync(target, "mine");
    });
    expect(thrown).toBeUndefined();
    expect(results?.find((r) => r.path === skill)?.status).toBe("conflicted");
    expect(fs.readFileSync(path.join(dir, skill), "utf8")).toBe("mine");
  });

  it("a file with the planned bytes planted there is unchanged", () => {
    const { results, thrown } = raced((target) => {
      fs.writeFileSync(target, wanted("opencode").get(skill)!);
    });
    expect(thrown).toBeUndefined();
    expect(results?.find((r) => r.path === skill)?.status).toBe("unchanged");
  });

  it("a link to a file inside planted there is refused as a link, not as a failed write", () => {
    const { thrown } = raced((target) => {
      fs.writeFileSync(`${target}.other`, "x");
      fs.symlinkSync(`${target}.other`, target);
    });
    expect(thrown.code).toBe("path_is_a_symlink");
  });

  it("a link to a file outside planted there is refused as an escape", () => {
    const { outside, thrown } = raced((target, o) => {
      fs.writeFileSync(path.join(o, "victim"), "outside");
      fs.symlinkSync(path.join(o, "victim"), target);
    });
    expect(thrown.code).toBe("path_escapes_target");
    expect(fs.readFileSync(path.join(outside, "victim"), "utf8")).toBe(
      "outside",
    );
  });
});

describe("a directory swapped for a link after the last check", () => {
  const agents = ".claude/agents";
  const role = `${agents}/spec-gate-discoverer.md`;

  /** Replaces `.claude/agents` by a link to `outside` once its directories exist. */
  function swapper(dir: string, outside: string) {
    let done = false;
    return {
      afterEnsureDirs: (file: { segments: string[] }) => {
        if (done || file.segments.join("/") !== role) return;
        done = true;
        fs.rmSync(path.join(dir, agents), { recursive: true });
        fs.symlinkSync(outside, path.join(dir, agents));
      },
    };
  }

  it("is followed, and the run says write_failed for that file, never written", () => {
    const dir = scratch();
    const outside = scratch();
    const result = refused(
      runInit({ targetDir: dir, hooks: swapper(dir, outside) }),
    );
    expect(result.code).toBe("write_failed");
    expect(result.message).toContain(role);
    expect(result.message).toContain(
      "already written: .claude/skills/spec-gate/SKILL.md",
    );
    expect(result.message).not.toContain(dir);
    expect(result.message).not.toContain(outside);
    // the file outside the target exists by then: the check comes after the write
    expect(fs.existsSync(path.join(outside, "spec-gate-discoverer.md"))).toBe(
      true,
    );
  });

  it("is reported the same under --force, where a file outside is replaced", () => {
    const dir = scratch();
    const outside = scratch();
    fs.mkdirSync(path.join(dir, agents), { recursive: true });
    fs.writeFileSync(path.join(dir, role), "mine");
    fs.writeFileSync(path.join(outside, "spec-gate-discoverer.md"), "theirs");
    const result = refused(
      runInit({
        targetDir: dir,
        force: true,
        hooks: swapper(dir, outside),
      }),
    );
    expect(result.code).toBe("write_failed");
    expect(result.message).toContain(role);
    expect(result.message).not.toContain(dir);
    expect(result.message).not.toContain(outside);
    expect(
      fs.readFileSync(path.join(outside, "spec-gate-discoverer.md"), "utf8"),
    ).not.toBe("theirs");
  });

  it("a written file whose location cannot be resolved afterwards ends the run with write_failed, never written", () => {
    const dir = scratch();
    const realNative = fs.realpathSync.native;
    const spy = vi.spyOn(fs.realpathSync, "native").mockImplementation(((
      p: fs.PathLike,
      ...rest: unknown[]
    ) => {
      const s = String(p);
      if (s.endsWith("spec-gate-discoverer.md") && fs.existsSync(s)) {
        const err = new Error("gone") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      return Reflect.apply(realNative, fs.realpathSync, [p, ...rest]) as string;
    }) as typeof fs.realpathSync.native);
    let result: ReturnType<typeof refused>;
    try {
      result = refused(runInit({ targetDir: dir }));
    } finally {
      spy.mockRestore();
    }
    expect(result.code).toBe("write_failed");
    expect(result.message).toContain(role);
    expect(result.message).toContain("cannot be checked after the write");
    expect(result.message).not.toContain(dir);
  });
});

describe("the file is read back after the write", () => {
  const agents = ".claude/agents";
  const role = `${agents}/spec-gate-discoverer.md`;
  const roleName = "spec-gate-discoverer.md";

  /** Runs `act` once, right after the role file is written. */
  // eslint-disable-next-line no-unused-vars
  function afterWriteOf(act: (planned: string) => void) {
    let done = false;
    return {
      afterWrite: (file: { segments: string[]; content: string }) => {
        if (done || file.segments.join("/") !== role) return;
        done = true;
        act(file.content);
      },
    };
  }

  /**
   * Swaps `.claude/agents` for a link to `outside` once its directories exist
   * (the original directory is set `aside`), and returns the way back.
   */
  function linkedForTheWrite(dir: string, outside: string, aside: string) {
    let done = false;
    return {
      hooks: {
        afterEnsureDirs: (file: { segments: string[] }) => {
          if (done || file.segments.join("/") !== role) return;
          done = true;
          fs.renameSync(path.join(dir, agents), aside);
          fs.symlinkSync(outside, path.join(dir, agents));
        },
      },
      /** The original directory is back in place. */
      restore: () => {
        fs.rmSync(path.join(dir, agents));
        fs.renameSync(aside, path.join(dir, agents));
      },
      /** A new plain directory takes the place of the link. */
      fresh: () => {
        fs.rmSync(path.join(dir, agents));
        fs.mkdirSync(path.join(dir, agents));
      },
    };
  }

  function expectRelativeOnly(message: string, ...absolute: string[]): void {
    expect(message).toContain(role);
    for (const a of absolute) expect(message).not.toContain(a);
  }

  it("create: a directory that is a link for the write and a new directory again with other bytes at the path ends write_failed, not written", () => {
    const dir = scratch();
    const outside = scratch();
    const aside = path.join(scratch(), "aside");
    const swap = linkedForTheWrite(dir, outside, aside);
    const hooks = {
      ...swap.hooks,
      ...afterWriteOf(() => {
        swap.fresh();
        fs.writeFileSync(path.join(dir, role), "planted");
      }),
    };
    const result = refused(runInit({ targetDir: dir, hooks }));
    expect(result.code).toBe("write_failed");
    expectRelativeOnly(result.message, dir, outside, aside);
    expect(result.message).toContain(
      "already written: .claude/skills/spec-gate/SKILL.md",
    );
    expect(result.message).toContain("not the planned content");
    // the write went outside: the location check alone passes after the swap back
    expect(fs.existsSync(path.join(outside, roleName))).toBe(true);
    expect(fs.readFileSync(path.join(dir, role), "utf8")).toBe("planted");
  });

  it("create: the same swap with nothing at the path afterwards is write_failed too", () => {
    const dir = scratch();
    const outside = scratch();
    const aside = path.join(scratch(), "aside");
    const swap = linkedForTheWrite(dir, outside, aside);
    const hooks = {
      ...swap.hooks,
      ...afterWriteOf(() => swap.fresh()),
    };
    const result = refused(runInit({ targetDir: dir, hooks }));
    expect(result.code).toBe("write_failed");
    expectRelativeOnly(result.message, dir, outside, aside);
    expect(result.message).toContain("already written");
  });

  it("--force: a directory that is a link for the write and the original again over a different file inside ends write_failed, because the inside bytes are not the planned ones", () => {
    const dir = scratch();
    const outside = scratch();
    const aside = path.join(scratch(), "aside");
    fs.mkdirSync(path.join(dir, agents), { recursive: true });
    fs.writeFileSync(path.join(dir, role), "mine");
    fs.writeFileSync(path.join(outside, roleName), "theirs");
    const swap = linkedForTheWrite(dir, outside, aside);
    const hooks = {
      ...swap.hooks,
      ...afterWriteOf(() => swap.restore()),
    };
    const result = refused(runInit({ targetDir: dir, force: true, hooks }));
    expect(result.code).toBe("write_failed");
    expectRelativeOnly(result.message, dir, outside, aside);
    expect(result.message).toContain("not the planned content");
    expect(fs.readFileSync(path.join(dir, role), "utf8")).toBe("mine");
    expect(fs.readFileSync(path.join(outside, roleName), "utf8")).not.toBe(
      "theirs",
    );
  });

  it("a link planted at the file is write_failed for that file, not path_is_a_symlink", () => {
    const dir = scratch();
    let planned = "";
    const hooks = afterWriteOf((content) => {
      planned = content;
      // a link to a file inside, holding the planned bytes: the location check passes
      const twin = path.join(dir, "twin.md");
      fs.writeFileSync(twin, content);
      fs.rmSync(path.join(dir, role));
      fs.symlinkSync(twin, path.join(dir, role));
    });
    const result = refused(runInit({ targetDir: dir, hooks }));
    expect(planned).not.toBe("");
    expect(result.code).toBe("write_failed");
    expectRelativeOnly(result.message, dir);
    expect(result.message).toContain("cannot be read back");
    expect(result.message).toContain("path_is_a_symlink");
    expect(result.message).toContain("already written");
  });

  it("a directory put in place of the file is write_failed", () => {
    const dir = scratch();
    const hooks = afterWriteOf(() => {
      fs.rmSync(path.join(dir, role));
      fs.mkdirSync(path.join(dir, role));
    });
    const result = refused(runInit({ targetDir: dir, hooks }));
    expect(result.code).toBe("write_failed");
    expectRelativeOnly(result.message, dir);
    expect(result.message).toContain("path_not_a_regular_file");
  });

  it("a file that is gone at the read-back is write_failed", () => {
    const dir = scratch();
    const hooks = afterWriteOf(() => fs.rmSync(path.join(dir, role)));
    const result = refused(runInit({ targetDir: dir, hooks }));
    expect(result.code).toBe("write_failed");
    expectRelativeOnly(result.message, dir);
  });

  it("other bytes of another length are write_failed", () => {
    const dir = scratch();
    const hooks = afterWriteOf((content) =>
      fs.writeFileSync(path.join(dir, role), `${content}more`),
    );
    const result = refused(runInit({ targetDir: dir, hooks }));
    expect(result.code).toBe("write_failed");
    expectRelativeOnly(result.message, dir);
    expect(result.message).toContain("not the planned content");
    expect(result.message).toContain("already written");
  });

  it("other bytes of the same length are write_failed", () => {
    const dir = scratch();
    const hooks = afterWriteOf((content) => {
      const bytes = Buffer.from(content, "utf8");
      bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
      fs.writeFileSync(path.join(dir, role), bytes);
    });
    const result = refused(runInit({ targetDir: dir, hooks }));
    expect(result.code).toBe("write_failed");
    expectRelativeOnly(result.message, dir);
    expect(result.message).toContain("not the planned content");
  });

  it("a read that fails (spy on the open) is write_failed with the relative path only", () => {
    const dir = scratch();
    let armed = false;
    const realOpen = fs.openSync;
    const spy = vi.spyOn(fs, "openSync").mockImplementation(((
      p: fs.PathLike,
      ...rest: unknown[]
    ) => {
      if (armed && String(p).endsWith(roleName)) {
        const err = new Error(`denied ${String(p)}`) as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
      return Reflect.apply(realOpen, fs, [p, ...rest]) as number;
    }) as typeof fs.openSync);
    let result: ReturnType<typeof refused>;
    try {
      result = refused(
        runInit({
          targetDir: dir,
          hooks: afterWriteOf(() => {
            armed = true;
          }),
        }),
      );
    } finally {
      spy.mockRestore();
    }
    expect(result.code).toBe("write_failed");
    expectRelativeOnly(result.message, dir);
    expect(result.message).toContain("path_not_readable");
    expect(result.message).not.toContain("denied");
  });

  /**
   * Runs `act` once, right after the location check has looked at the role
   * file (its `lstat`), before the read-back opens it. `arm` starts it.
   */
  function afterLocationCheck(act: () => void) {
    let armed = false;
    const realLstat = fs.lstatSync;
    const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((
      p: fs.PathLike,
      ...rest: unknown[]
    ) => {
      const result = Reflect.apply(realLstat, fs, [p, ...rest]) as fs.Stats;
      if (armed && String(p).endsWith(roleName)) {
        armed = false;
        act();
      }
      return result;
    }) as typeof fs.lstatSync);
    return {
      arm: () => {
        armed = true;
      },
      restore: () => spy.mockRestore(),
    };
  }

  it("a link again after the identity is taken (link for the write, plain directory with other bytes at the check) ends write_failed", () => {
    const dir = scratch();
    const outside = scratch();
    const aside = path.join(scratch(), "aside");
    const plain = path.join(scratch(), "plain");
    const swap = linkedForTheWrite(dir, outside, aside);
    const gap = afterLocationCheck(() => {
      fs.renameSync(path.join(dir, agents), plain);
      fs.symlinkSync(outside, path.join(dir, agents));
    });
    let result: ReturnType<typeof refused>;
    try {
      result = refused(
        runInit({
          targetDir: dir,
          hooks: {
            ...swap.hooks,
            ...afterWriteOf(() => {
              swap.fresh();
              fs.writeFileSync(path.join(dir, role), "not the planned bytes");
              gap.arm();
            }),
          },
        }),
      );
    } finally {
      gap.restore();
    }
    expect(result.code).toBe("write_failed");
    expectRelativeOnly(result.message, dir, outside, aside, plain);
    expect(result.message).toContain("not_the_checked_file");
    expect(result.message).toContain("already written");
    expect(fs.existsSync(path.join(outside, roleName))).toBe(true);
  });

  it("a file replaced by another file with the planned bytes after the identity is taken is write_failed", () => {
    const dir = scratch();
    const gap = afterLocationCheck(() => {
      const copy = path.join(dir, "copy.md");
      fs.copyFileSync(path.join(dir, role), copy);
      fs.renameSync(copy, path.join(dir, role));
    });
    let result: ReturnType<typeof refused>;
    try {
      result = refused(
        runInit({
          targetDir: dir,
          hooks: afterWriteOf(() => gap.arm()),
        }),
      );
    } finally {
      gap.restore();
    }
    expect(result.code).toBe("write_failed");
    expectRelativeOnly(result.message, dir);
    expect(result.message).toContain("not_the_checked_file");
  });

  it("the documented limit: a link again between the resolution and the identity (any bytes inside) is reported written", () => {
    const dir = scratch();
    const outside = scratch();
    const aside = path.join(scratch(), "aside");
    const plain = path.join(scratch(), "plain");
    const swap = linkedForTheWrite(dir, outside, aside);
    let armed = false;
    const realNative = fs.realpathSync.native;
    const spy = vi.spyOn(fs.realpathSync, "native").mockImplementation(((
      p: fs.PathLike,
      ...rest: unknown[]
    ) => {
      const resolved = Reflect.apply(realNative, fs.realpathSync, [
        p,
        ...rest,
      ]) as string;
      if (armed && String(p).endsWith(roleName)) {
        armed = false;
        // the path was resolved through the plain directory; now it is a link
        fs.renameSync(path.join(dir, agents), plain);
        fs.symlinkSync(outside, path.join(dir, agents));
        backAfterOpen = true;
      }
      return resolved;
    }) as typeof fs.realpathSync.native);
    // the plain directory is back right after the read-back has opened the file
    let backAfterOpen = false;
    const realOpen = fs.openSync;
    const openSpy = vi.spyOn(fs, "openSync").mockImplementation(((
      p: fs.PathLike,
      ...rest: unknown[]
    ) => {
      const fd = Reflect.apply(realOpen, fs, [p, ...rest]) as number;
      if (backAfterOpen && String(p).endsWith(roleName)) {
        backAfterOpen = false;
        fs.rmSync(path.join(dir, agents));
        fs.renameSync(plain, path.join(dir, agents));
      }
      return fd;
    }) as typeof fs.openSync);
    let result: ReturnType<typeof runInit>;
    try {
      result = runInit({
        targetDir: dir,
        hooks: {
          ...swap.hooks,
          ...afterWriteOf(() => {
            swap.fresh();
            fs.writeFileSync(path.join(dir, role), "not the planned bytes");
            armed = true;
          }),
        },
      });
    } finally {
      openSpy.mockRestore();
      spy.mockRestore();
    }
    if (!result.ok) throw new Error(`expected written, got ${result.message}`);
    expect(result.report.targets.find((t) => t.path === role)?.status).toBe(
      "written",
    );
    // the bytes at the path inside are not the planned ones, the planned file is outside
    expect(fs.readFileSync(path.join(dir, role), "utf8")).toBe(
      "not the planned bytes",
    );
    expect(fs.existsSync(path.join(outside, roleName))).toBe(true);
  });

  it("the documented limit: the planned bytes put at the checked path by the same party are reported written", () => {
    const dir = scratch();
    const outside = scratch();
    const aside = path.join(scratch(), "aside");
    const swap = linkedForTheWrite(dir, outside, aside);
    const result = runInit({
      targetDir: dir,
      hooks: {
        ...swap.hooks,
        ...afterWriteOf((planned) => {
          swap.fresh();
          fs.writeFileSync(path.join(dir, role), planned);
        }),
      },
    });
    if (!result.ok) throw new Error(`expected written, got ${result.message}`);
    expect(result.report.targets.find((t) => t.path === role)?.status).toBe(
      "written",
    );
    // the file also landed outside, which is what the checks cannot see
    expect(fs.existsSync(path.join(outside, roleName))).toBe(true);
  });

  it("a longer file is refused on its size, before a byte is read", () => {
    const dir = scratch();
    let armed = false;
    let reads = 0;
    const realRead = fs.readFileSync;
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation(((
      f: fs.PathOrFileDescriptor,
      ...rest: unknown[]
    ) => {
      if (armed && typeof f === "number") reads += 1;
      return Reflect.apply(realRead, fs, [f, ...rest]) as Buffer;
    }) as typeof fs.readFileSync);
    let result: ReturnType<typeof refused>;
    try {
      result = refused(
        runInit({
          targetDir: dir,
          hooks: afterWriteOf((planned) => {
            fs.writeFileSync(path.join(dir, role), `${planned}${planned}`);
            armed = true;
          }),
        }),
      );
    } finally {
      spy.mockRestore();
    }
    expect(result.code).toBe("write_failed");
    expectRelativeOnly(result.message, dir);
    expect(result.message).toContain("not the planned content");
    expect(reads).toBe(0);
  });

  it("a shorter file is refused on its size, before a byte is read", () => {
    const dir = scratch();
    let armed = false;
    let reads = 0;
    const realRead = fs.readFileSync;
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation(((
      f: fs.PathOrFileDescriptor,
      ...rest: unknown[]
    ) => {
      if (armed && typeof f === "number") reads += 1;
      return Reflect.apply(realRead, fs, [f, ...rest]) as Buffer;
    }) as typeof fs.readFileSync);
    let result: ReturnType<typeof refused>;
    try {
      result = refused(
        runInit({
          targetDir: dir,
          hooks: afterWriteOf((planned) => {
            fs.writeFileSync(path.join(dir, role), planned.slice(0, -1));
            armed = true;
          }),
        }),
      );
    } finally {
      spy.mockRestore();
    }
    expect(result.code).toBe("write_failed");
    expectRelativeOnly(result.message, dir);
    expect(result.message).toContain("not the planned content");
    expect(reads).toBe(0);
  });

  describe.each([
    ["EIO", "EIO"],
    [undefined, "unknown error"],
  ])("a failing close after the read (code %s)", (code, shownCode) => {
    it(`is write_failed and shows ${shownCode}, never the original message`, () => {
      const dir = scratch();
      let armed = false;
      const realClose = fs.closeSync;
      const original = `close failed for ${dir}/secret-place`;
      const spy = vi.spyOn(fs, "closeSync").mockImplementation(((
        fd: number,
      ) => {
        realClose(fd);
        if (!armed) return;
        armed = false;
        const err = new Error(original) as NodeJS.ErrnoException;
        if (code !== undefined) err.code = code;
        throw err;
      }) as typeof fs.closeSync);
      let result: ReturnType<typeof refused>;
      try {
        result = refused(
          runInit({
            targetDir: dir,
            hooks: afterWriteOf(() => {
              armed = true;
            }),
          }),
        );
      } finally {
        spy.mockRestore();
      }
      expect(result.code).toBe("write_failed");
      expectRelativeOnly(result.message, dir);
      expect(result.message).toContain(`(${shownCode})`);
      expect(result.message).not.toContain("secret-place");
      expect(result.message).not.toContain("close failed");
    });
  });

  it("a normal run, an unchanged run and a --force replace still report written and unchanged", () => {
    const dir = scratch();
    const first = runInit({ targetDir: dir });
    if (!first.ok) throw new Error("expected success");
    expect(first.report.targets.every((t) => t.status === "written")).toBe(
      true,
    );
    const again = runInit({ targetDir: dir });
    if (!again.ok) throw new Error("expected success");
    expect(again.report.targets.every((t) => t.status === "unchanged")).toBe(
      true,
    );
    fs.writeFileSync(path.join(dir, role), "mine");
    const forced = runInit({ targetDir: dir, force: true });
    if (!forced.ok) throw new Error("expected success");
    expect(forced.report.targets.find((t) => t.path === role)?.status).toBe(
      "written",
    );
    expect(
      forced.report.targets.filter((t) => t.status === "written"),
    ).toHaveLength(1);
  });
});

describe("a directory or entry that changes while it is looked at", () => {
  it("a directory that appears between the check and the mkdir is tolerated", () => {
    const dir = scratch();
    const realMkdir = fs.mkdirSync.bind(fs);
    const spy = vi.spyOn(fs, "mkdirSync").mockImplementation(((
      p: fs.PathLike,
    ) => {
      realMkdir(p);
      // the second call is the loser of the race: EEXIST
      return realMkdir(p);
    }) as typeof fs.mkdirSync);
    try {
      ok(runInit({ targetDir: dir }));
    } finally {
      spy.mockRestore();
    }
    expect(tree(dir).filter((e) => e.startsWith("file "))).toEqual(
      expectedPaths("claude")
        .map((p) => `file ${p}`)
        .sort(),
    );
  });

  it("a parent swapped for a link during the creation of a directory is refused, and the directory outside stays", () => {
    const dir = scratch();
    const outside = scratch();
    const realMkdir = fs.mkdirSync.bind(fs);
    const spy = vi.spyOn(fs, "mkdirSync").mockImplementation(((
      p: fs.PathLike,
    ) => {
      if (String(p) === path.join(dir, ".claude", "skills")) {
        fs.rmSync(path.join(dir, ".claude"), { recursive: true });
        fs.symlinkSync(outside, path.join(dir, ".claude"));
      }
      return realMkdir(p);
    }) as typeof fs.mkdirSync);
    try {
      const result = refused(runInit({ targetDir: dir }));
      expect(result.code).toBe("path_escapes_target");
      expect(result.message).not.toContain(outside);
    } finally {
      spy.mockRestore();
    }
    expect(tree(outside)).toEqual(["dir skills"]);
  });

  it("an entry that cannot be resolved although it is not a link is refused", () => {
    const dir = scratch();
    ok(runInit({ targetDir: dir }));
    const realNative = fs.realpathSync.native;
    const spy = vi.spyOn(fs.realpathSync, "native").mockImplementation(((
      p: fs.PathLike,
      o?: unknown,
    ) => {
      if (String(p).endsWith("SKILL.md")) {
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      }
      return realNative(p, o as never);
    }) as typeof fs.realpathSync.native);
    try {
      expect(refused(runInit({ targetDir: dir })).code).toBe(
        "path_not_readable",
      );
    } finally {
      spy.mockRestore();
    }
  });
});

describe("a hard link at a target file", () => {
  const skill = ".claude/skills/spec-gate/SKILL.md";

  function linked() {
    const dir = scratch();
    const outside = scratch();
    const victim = path.join(outside, "victim");
    fs.writeFileSync(victim, "outside");
    fs.mkdirSync(path.join(dir, ".claude/skills/spec-gate"), {
      recursive: true,
    });
    fs.linkSync(victim, path.join(dir, skill));
    return { dir, victim };
  }

  it("is not detected: without --force the file is conflicted and the other name untouched", () => {
    const { dir, victim } = linked();
    const report = ok(runInit({ targetDir: dir }));
    expect(report.targets.find((t) => t.path === skill)?.status).toBe(
      "conflicted",
    );
    expect(fs.readFileSync(victim, "utf8")).toBe("outside");
  });

  it("is not detected: with --force the name is replaced and the other name keeps the old content", () => {
    const { dir, victim } = linked();
    ok(runInit({ targetDir: dir, force: true }));
    expect(fs.readFileSync(path.join(dir, skill), "utf8")).toBe(
      wanted("claude").get(skill),
    );
    expect(fs.readFileSync(victim, "utf8")).toBe("outside");
  });
});

describe("reading an existing file", () => {
  const noFollow = fs.constants.O_NOFOLLOW;
  const code = (fn: () => unknown): string | undefined => {
    try {
      fn();
    } catch (err) {
      return (err as { code?: string }).code;
    }
    return undefined;
  };

  it("a regular file is read", () => {
    const dir = scratch();
    fs.writeFileSync(path.join(dir, "f"), "abc");
    expect(readRegular(path.join(dir, "f"), "f", noFollow)?.toString()).toBe(
      "abc",
    );
  });

  // A blocking open of a FIFO would hang this process, so the read runs in a
  // child that is killed after a timeout, and the test fails instead of hanging.
  it(
    "a FIFO is refused without waiting for a writer",
    { timeout: 30_000 },
    async () => {
      const dir = scratch();
      const fifo = path.join(dir, "f");
      execFileSync("mkfifo", [fifo]);
      const script = [
        "const { readRegular } = await import(process.argv[1]);",
        "try {",
        '  readRegular(process.argv[2], "f", Number(process.argv[3]));',
        '  console.log("read");',
        "} catch (err) {",
        "  console.log(err.code);",
        "}",
      ].join("\n");
      const run = await runBounded(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          script,
          pathToFileURL(path.join(PKG_DIR, "dist/init/install.js")).href,
          fifo,
          String(noFollow),
        ],
        { timeoutMs: 10_000 },
      );
      expect(run.timedOut).toBe(false);
      expect(run.stdout.trim()).toBe("path_not_a_regular_file");
    },
  );

  it("a directory is refused", () => {
    const dir = scratch();
    fs.mkdirSync(path.join(dir, "d"));
    expect(code(() => readRegular(path.join(dir, "d"), "d", noFollow))).toBe(
      "path_not_a_regular_file",
    );
  });

  it("a link is refused, whatever it points to", () => {
    const dir = scratch();
    fs.writeFileSync(path.join(dir, "f"), "abc");
    fs.symlinkSync("f", path.join(dir, "l"));
    expect(code(() => readRegular(path.join(dir, "l"), "l", noFollow))).toBe(
      "path_is_a_symlink",
    );
  });
});
