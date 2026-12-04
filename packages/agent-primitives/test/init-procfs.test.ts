import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDirLevels,
  init,
  InitFsUsageError,
  runsThroughProcfs,
} from "../src/init/index.js";
import { CLI_PATH } from "./helpers/spawn-cli.js";

/**
 * `init` and a target directory it cannot create below.
 *
 * Two independent guards. A `--target-dir` whose directories run
 * through a procfs is refused by name before anything is created: a
 * link of a procfs is followed by handle, so `/proc/<pid>/fd/<n>` of a
 * removed directory is a directory that exists and takes no new
 * entries, the one shape a recursive `mkdir` never returns from. And
 * the directories are created one level per `mkdir` call, each checked
 * before the next is made inside it, so no answer of the filesystem is
 * ever retried, whatever shape produced it.
 */

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "agent-primitives-init-procfs-")),
  );
  tmpDirs.push(dir);
  return dir;
}

const openFds: number[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const fd of openFds.splice(0)) {
    try {
      fs.closeSync(fd);
    } catch {
      // Already closed.
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const CONTENT = "# skill\n";
const SKILL_REL = path.join(".claude", "skills", "agent-primitives");

/** A path below `/proc` that names nothing on any platform: the
 * predicate decides it by its spelling. */
const PROC_PATH = "/proc/agent-primitives-no-such-entry/fd/3";

function usageError(run: () => unknown): InitFsUsageError {
  try {
    run();
  } catch (err) {
    if (err instanceof InitFsUsageError) return err;
    throw err;
  }
  throw new Error("expected an InitFsUsageError, nothing was thrown");
}

/** Every path `fs.mkdirSync` was asked to create, with the options it
 * was handed, while the real call still runs. */
function recordMkdir(before?: (p: string) => void): {
  calls: { path: string; options: unknown }[];
} {
  const calls: { path: string; options: unknown }[] = [];
  const realMkdir = fs.mkdirSync.bind(fs);
  vi.spyOn(fs, "mkdirSync").mockImplementation(((
    p: fs.PathLike,
    options?: fs.MakeDirectoryOptions | fs.Mode | null,
  ) => {
    calls.push({ path: String(p), options });
    before?.(String(p));
    return realMkdir(p, options);
  }) as typeof fs.mkdirSync);
  return { calls };
}

describe("runsThroughProcfs", () => {
  it.each([
    ["the procfs root itself", "/proc"],
    ["a path below /proc that names nothing", PROC_PATH],
    ["a path below /proc with further levels", `${PROC_PATH}/.claude/skills`],
  ])("true for %s", (_label, p) => {
    expect(runsThroughProcfs(p)).toBe(true);
  });

  it("true for a symlink that points into /proc, and for a path below such a symlink", () => {
    const dir = makeTmpDir();
    const link = path.join(dir, "to-proc");
    fs.symlinkSync(PROC_PATH, link);
    expect(runsThroughProcfs(link)).toBe(true);
    expect(runsThroughProcfs(path.join(link, "skills", "x"))).toBe(true);
  });

  it("true when a symlink reaches /proc through a second symlink", () => {
    const dir = makeTmpDir();
    const inner = path.join(dir, "inner");
    const outer = path.join(dir, "outer");
    fs.symlinkSync(PROC_PATH, inner);
    fs.symlinkSync(inner, outer);
    expect(runsThroughProcfs(path.join(outer, "a"))).toBe(true);
  });

  it("false for an existing directory, for a path whose levels are still missing, and for a symlink to a plain directory", () => {
    const dir = makeTmpDir();
    const link = path.join(dir, "to-dir");
    fs.symlinkSync(makeTmpDir(), link);
    expect(runsThroughProcfs(dir)).toBe(false);
    expect(runsThroughProcfs(path.join(dir, "a", "b", "c"))).toBe(false);
    expect(runsThroughProcfs(path.join(link, "a"))).toBe(false);
  });

  it("false for a name that only starts like /proc, and for a directory named proc elsewhere", () => {
    const dir = makeTmpDir();
    fs.mkdirSync(path.join(dir, "proc"));
    expect(runsThroughProcfs("/process/1/fd/3")).toBe(false);
    expect(runsThroughProcfs("/proc-backup/1/fd/3")).toBe(false);
    expect(runsThroughProcfs(path.join(dir, "proc", "1", "fd", "3"))).toBe(
      false,
    );
  });
});

describe("a path that cannot be placed is not a procfs", () => {
  it("a two-link loop is not a procfs, with or without levels below it, and init refuses it under another name", () => {
    const dir = makeTmpDir();
    const a = path.join(dir, "a");
    const b = path.join(dir, "b");
    fs.symlinkSync(b, a);
    fs.symlinkSync(a, b);
    const { calls } = recordMkdir();

    expect(runsThroughProcfs(a)).toBe(false);
    expect(runsThroughProcfs(path.join(a, "x", "y"))).toBe(false);

    const err = usageError(() => init({ targetDir: a, content: CONTENT }));

    expect(err.reason).not.toBe("target_in_procfs");
    expect(err.message).not.toContain("run through a procfs");
    expect(calls).toEqual([]);
  });
});

describe("init refuses a target directory that runs through a procfs", () => {
  it("names the refusal and creates nothing: no mkdir is attempted", () => {
    const { calls } = recordMkdir();

    const err = usageError(() =>
      init({ targetDir: PROC_PATH, content: CONTENT }),
    );

    expect(err.reason).toBe("target_in_procfs");
    expect(err.message).toContain("run through a procfs");
    expect(err.message).toContain(`--target-dir ${PROC_PATH}`);
    expect(calls).toEqual([]);
  });

  it("refuses a target directory that is a symlink into /proc, with nothing created beside the link", () => {
    const dir = makeTmpDir();
    const link = path.join(dir, "to-proc");
    fs.symlinkSync(PROC_PATH, link);
    const { calls } = recordMkdir();

    const err = usageError(() => init({ targetDir: link, content: CONTENT }));

    expect(err.reason).toBe("target_in_procfs");
    expect(calls).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual(["to-proc"]);
  });

  it("refuses when a level of the harness's own skill path is a symlink into /proc", () => {
    const dir = makeTmpDir();
    fs.symlinkSync(PROC_PATH, path.join(dir, ".claude"));
    const { calls } = recordMkdir();

    const err = usageError(() => init({ targetDir: dir, content: CONTENT }));

    expect(err.reason).toBe("target_in_procfs");
    expect(calls).toEqual([]);
  });

  it("refuses the whole request before any harness is written when a later harness's path runs through /proc", () => {
    const dir = makeTmpDir();
    fs.symlinkSync(PROC_PATH, path.join(dir, ".agents"));

    const err = usageError(() =>
      init({
        targetDir: dir,
        harnesses: ["claude", "codex"],
        content: CONTENT,
      }),
    );

    expect(err.reason).toBe("target_in_procfs");
    expect(err.message).toContain('harness "codex"');
    expect(fs.readdirSync(dir)).toEqual([".agents"]);
  });

  it("still installs into a directory that merely carries proc in its name", () => {
    const dir = path.join(makeTmpDir(), "proc");

    const result = init({ targetDir: dir, content: CONTENT });

    expect(result.status).toBe("written");
    expect(fs.readFileSync(path.join(dir, SKILL_REL, "SKILL.md"), "utf8")).toBe(
      CONTENT,
    );
  });
});

describe("init creates the target's directories one level at a time", () => {
  it("calls mkdir once per missing level, outermost first, never with recursive", () => {
    const base = makeTmpDir();
    const dir = path.join(base, "new", "target");
    const { calls } = recordMkdir();

    const result = init({ targetDir: dir, content: CONTENT });

    expect(result.status).toBe("written");
    expect(calls).toEqual([
      { path: path.join(base, "new"), options: undefined },
      { path: dir, options: undefined },
      { path: path.join(dir, ".claude"), options: undefined },
      { path: path.join(dir, ".claude", "skills"), options: undefined },
      { path: path.join(dir, SKILL_REL), options: undefined },
    ]);
  });

  it("creates only the levels that are missing, and none when the directory is already there", () => {
    const dir = makeTmpDir();
    fs.mkdirSync(path.join(dir, ".claude"));
    const { calls } = recordMkdir();

    expect(init({ targetDir: dir, content: CONTENT }).status).toBe("written");
    expect(calls.map((c) => c.path)).toEqual([
      path.join(dir, ".claude", "skills"),
      path.join(dir, SKILL_REL),
    ]);

    calls.length = 0;
    expect(init({ targetDir: dir, content: CONTENT }).status).toBe("unchanged");
    expect(calls).toEqual([]);
  });

  it("a level whose parent answers ENOENT ends the call with a named refusal after that one mkdir, with nothing retried", () => {
    const dir = makeTmpDir();
    const skills = path.join(dir, ".claude", "skills");
    const realMkdir = fs.mkdirSync.bind(fs);
    const calls: string[] = [];
    // What a directory that exists and takes no new entries answers.
    vi.spyOn(fs, "mkdirSync").mockImplementation(((
      p: fs.PathLike,
      options?: fs.MakeDirectoryOptions | fs.Mode | null,
    ) => {
      calls.push(String(p));
      if (String(p) === skills) {
        throw Object.assign(new Error("ENOENT: no such file or directory"), {
          code: "ENOENT",
        });
      }
      return realMkdir(p, options);
    }) as typeof fs.mkdirSync);

    const err = usageError(() => init({ targetDir: dir, content: CONTENT }));

    expect(err.reason).toBe("target_directory_not_creatable");
    expect(err.message).toContain(`could not be created (${skills})`);
    expect(calls).toEqual([path.join(dir, ".claude"), skills]);
    expect(fs.readdirSync(path.join(dir, ".claude"))).toEqual([]);
  });

  it("a level removed again between its mkdir and the next one is the same named refusal", () => {
    const dir = makeTmpDir();
    const claude = path.join(dir, ".claude");
    recordMkdir((p) => {
      if (p === path.join(claude, "skills", "agent-primitives")) {
        fs.rmdirSync(path.join(claude, "skills"));
      }
    });

    const err = usageError(() => init({ targetDir: dir, content: CONTENT }));

    expect(err.reason).toBe("target_directory_not_creatable");
  });

  it("a symlink planted at a level right before its mkdir is refused and not followed: nothing is created through it", () => {
    const dir = makeTmpDir();
    const outside = makeTmpDir();
    const claude = path.join(dir, ".claude");
    const { calls } = recordMkdir((p) => {
      if (p === claude) fs.symlinkSync(outside, claude);
    });

    const err = usageError(() => init({ targetDir: dir, content: CONTENT }));

    expect(err.reason).toBe("target_is_a_symlink");
    expect(err.message).toContain(`a symbolic link appeared at ${claude}`);
    // The call ended at that level.
    expect(calls.map((c) => c.path)).toEqual([claude]);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it("a file planted at a level right before its mkdir is a named refusal", () => {
    const dir = makeTmpDir();
    const claude = path.join(dir, ".claude");
    const { calls } = recordMkdir((p) => {
      if (p === claude) fs.writeFileSync(claude, "in the way\n");
    });

    const err = usageError(() => init({ targetDir: dir, content: CONTENT }));

    expect(err.reason).toBe("target_not_a_directory");
    expect(calls.map((c) => c.path)).toEqual([claude]);
  });

  it("a directory that appears at a level right before its mkdir is used as it is", () => {
    const dir = makeTmpDir();
    const claude = path.join(dir, ".claude");
    const realMkdir = fs.mkdirSync.bind(fs);
    recordMkdir((p) => {
      if (p === claude) realMkdir(claude);
    });

    expect(init({ targetDir: dir, content: CONTENT }).status).toBe("written");
    expect(fs.readFileSync(path.join(dir, SKILL_REL, "SKILL.md"), "utf8")).toBe(
      CONTENT,
    );
  });

  it("an mkdir error other than ENOENT and EEXIST keeps its own named reason", () => {
    const dir = makeTmpDir();
    vi.spyOn(fs, "mkdirSync").mockImplementation((() => {
      throw Object.assign(new Error("EACCES: permission denied"), {
        code: "EACCES",
      });
    }) as typeof fs.mkdirSync);

    const err = usageError(() => init({ targetDir: dir, content: CONTENT }));

    expect(err.reason).toBe("target_not_writable");
  });
});

describe("createDirLevels on a directory that needs no level created", () => {
  it("accepts an existing directory and a symlink to one, creating nothing", () => {
    const dir = makeTmpDir();
    const link = path.join(makeTmpDir(), "to-dir");
    fs.symlinkSync(dir, link);
    const { calls } = recordMkdir();

    createDirLevels(dir, "claude", path.join(dir, "SKILL.md"));
    createDirLevels(link, "claude", path.join(link, "SKILL.md"));

    expect(calls).toEqual([]);
  });

  it("a dangling symlink there is not creatable, and nothing is created at what it names", () => {
    const base = makeTmpDir();
    const nowhere = path.join(base, "gone");
    const link = path.join(base, "to-nowhere");
    fs.symlinkSync(nowhere, link);
    const { calls } = recordMkdir();

    const err = usageError(() =>
      createDirLevels(link, "claude", path.join(link, "SKILL.md")),
    );

    expect(err.reason).toBe("target_directory_not_creatable");
    expect(calls).toEqual([]);
    expect(fs.existsSync(nowhere)).toBe(false);
  });

  it("a file there is not a directory", () => {
    const file = path.join(makeTmpDir(), "a-file");
    fs.writeFileSync(file, "x\n");

    const err = usageError(() =>
      createDirLevels(file, "claude", path.join(file, "SKILL.md")),
    );

    expect(err.reason).toBe("target_not_a_directory");
  });
});

const onLinux = process.platform === "linux";
/** How long a child may run before it counts as hanging. The calls
 * under test return in well under a second. */
const PROMPT_MS = 20_000;

// Linux only: `/proc/<pid>/fd/<n>` needs a mounted procfs, and only
// Linux follows such a link to a directory that was removed.
describe("below /proc/<pid>/fd/<n> of a removed directory", () => {
  /** `/proc/<pid>/fd/<n>` of a directory that is removed once it is
   * open. The descriptor stays open in this process until the test
   * ends, so a child process can name it. */
  function removedDirectory(): string {
    const dir = path.join(makeTmpDir(), "removed");
    fs.mkdirSync(dir);
    const fd = fs.openSync(
      dir,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY,
    );
    openFds.push(fd);
    fs.rmdirSync(dir);
    return `/proc/${String(process.pid)}/fd/${String(fd)}`;
  }

  it.skipIf(!onLinux)(
    "init --target-dir returns promptly with the named refusal instead of hanging (needs a Linux procfs)",
    () => {
      const target = removedDirectory();
      // The shape itself: the directory is there, and takes no entry.
      expect(fs.statSync(target).isDirectory()).toBe(true);

      const run = spawnSync(
        process.execPath,
        [CLI_PATH, "init", "--target-dir", target],
        { encoding: "utf8", timeout: PROMPT_MS, killSignal: "SIGKILL" },
      );

      expect(run.signal).toBeNull();
      expect(run.status).toBe(2);
      const envelope = JSON.parse(run.stdout) as {
        status: string;
        reason: string;
        targets: unknown[];
      };
      expect(envelope.status).toBe("usage_error");
      expect(envelope.reason).toBe("target_in_procfs");
      expect(envelope.targets).toEqual([]);
    },
    PROMPT_MS + 10_000,
  );

  it.skipIf(!onLinux)(
    "creating the levels there, with the procfs refusal out of the way, ends with the named refusal instead of retrying forever (needs a Linux procfs)",
    () => {
      const target = removedDirectory();
      const dir = path.join(target, ".claude", "skills");
      const moduleUrl = pathToFileURL(
        path.join(path.dirname(CLI_PATH), "init", "index.js"),
      ).href;
      const script = [
        `const { createDirLevels } = await import(${JSON.stringify(moduleUrl)});`,
        "try {",
        `  createDirLevels(${JSON.stringify(dir)}, "claude", ${JSON.stringify(path.join(dir, "SKILL.md"))});`,
        '  console.log("created");',
        "} catch (err) {",
        "  console.log(String(err.reason));",
        "}",
      ].join("\n");

      const run = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", script],
        { encoding: "utf8", timeout: PROMPT_MS, killSignal: "SIGKILL" },
      );

      expect(run.signal).toBeNull();
      expect(run.status).toBe(0);
      expect(run.stdout.trim()).toBe("target_directory_not_creatable");
    },
    PROMPT_MS + 10_000,
  );
});
