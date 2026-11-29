import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { planFiles, loadAssets, runInit } from "../../src/init/index.js";
import { installFiles, readRegular } from "../../src/init/install.js";
import {
  ASSETS,
  assetRoles,
  expectedPaths,
  HARNESSES,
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

  it("a FIFO is refused without waiting for a writer", () => {
    const dir = scratch();
    execFileSync("mkfifo", [path.join(dir, "f")]);
    expect(code(() => readRegular(path.join(dir, "f"), "f", noFollow))).toBe(
      "path_not_a_regular_file",
    );
  });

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
