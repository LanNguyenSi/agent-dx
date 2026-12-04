import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_LINK_SOURCE_HOPS,
  placeLinkSource,
  resolveDeepestExisting,
  resolveLinkSourceTarget,
  UnresolvablePathError,
} from "../src/probe/containment.js";

/**
 * Two properties of the containment resolvers:
 *
 * - a path that cannot be placed is refused with a cause in the refusal
 *   text: the errno of the failed lookup when there is one, else one of a
 *   fixed set of reasons;
 * - a link source that runs through a procfs is refused, whatever the
 *   text `readlink` returns for a link in it says.
 *
 * Every row here runs on any platform. A procfs is either named by its
 * conventional spelling (`/proc/...`, which need not exist) or stood in
 * for by a temporary directory that `statfs` is made to report as one.
 * The rows against a mounted `/proc` are in
 * `containment-unplaced-paths.test.ts`.
 */

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "agent-primitives-causes-test-")),
  );
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** The filesystem type `statfs` reports for a procfs on Linux. */
const PROC_SUPER_MAGIC = 0x9fa0;

/**
 * Makes `statfs` report `dir`, and everything in it, as a procfs, the
 * way `statfs` answers: about the filesystem the path LEADS to. A path
 * is followed first, so asking about a link inside `dir` whose target
 * is elsewhere reports the target's filesystem, not a procfs. Asking
 * about the link itself therefore misses it; asking about the directory
 * that holds it does not.
 */
function reportAsProcfs(dir: string): void {
  const realStatfs = fs.statfsSync as (p: fs.PathLike) => fs.StatsFs;
  vi.spyOn(fs, "statfsSync").mockImplementation(((p: fs.PathLike) => {
    const stats = realStatfs(p);
    const reached = fs.realpathSync.native(String(p));
    if (reached === dir || reached.startsWith(`${dir}${path.sep}`)) {
      stats.type = PROC_SUPER_MAGIC;
    }
    return stats;
  }) as typeof fs.statfsSync);
}

/** What `resolveDeepestExisting(p)` throws. */
function refusal(p: string): unknown {
  try {
    resolveDeepestExisting(p);
  } catch (err) {
    return err;
  }
  return undefined;
}

/**
 * A stand-in for a procfs with the two magic-link shapes: `<fake>/fd/3`
 * is a link the far end of a chain sits on, `<fake>/cwd` a link a chain
 * walks through as a directory. Both name a directory inside `root`, the
 * way the text of a `/proc` link can while the kernel follows the link
 * somewhere else.
 */
function fakeProcfs(): {
  root: string;
  fake: string;
  inside: string;
  /** `<root>/at-fd -> <fake>/fd/3 -> <root>/inside`. */
  atFd: string;
  /** `<root>/through-cwd -> <fake>/cwd/inside`, `<fake>/cwd -> <root>`. */
  throughCwd: string;
} {
  const base = makeTmpDir();
  const root = path.join(base, "root");
  const fake = path.join(base, "fake");
  const inside = path.join(root, "inside");
  fs.mkdirSync(inside, { recursive: true });
  fs.mkdirSync(path.join(fake, "fd"), { recursive: true });
  fs.symlinkSync(inside, path.join(fake, "fd", "3"));
  fs.symlinkSync(root, path.join(fake, "cwd"));
  const atFd = path.join(root, "at-fd");
  fs.symlinkSync(path.join(fake, "fd", "3"), atFd);
  const throughCwd = path.join(root, "through-cwd");
  fs.symlinkSync(path.join(fake, "cwd", "inside"), throughCwd);
  return { root, fake, inside, atFd, throughCwd };
}

describe("a link source that runs through a procfs is refused", () => {
  it.each([
    ["an entry below /proc", "/proc/agent-primitives-no-such-entry/fd/3"],
    ["/proc itself", "/proc"],
    ["doubled separators", "//proc//agent-primitives-no-such-entry//fd//3"],
    ["a . component", "/proc/./agent-primitives-no-such-entry/fd/3"],
    [
      "a relative target that climbs to the filesystem root first",
      `${"../".repeat(64)}proc/agent-primitives-no-such-entry/fd/3`,
    ],
  ])(
    "a link whose target is spelled under /proc (%s) is refused as a proc magic link, whether or not anything is there",
    (_label, target) => {
      const root = makeTmpDir();
      const link = path.join(root, "oracle");
      fs.symlinkSync(target, link);
      expect(placeLinkSource(link)).toEqual({ refused: "proc magic link" });
      expect(resolveLinkSourceTarget(link)).toBeUndefined();
    },
  );

  it("a link that reaches /proc through another symlink is refused: the walk places every hop physically, so the alias does not hide it", () => {
    const root = makeTmpDir();
    const alias = path.join(makeTmpDir(), "alias");
    fs.symlinkSync("/proc", alias);
    const link = path.join(root, "oracle");
    fs.symlinkSync(
      path.join(alias, "agent-primitives-no-such-entry", "fd", "3"),
      link,
    );
    expect(placeLinkSource(link)).toEqual({ refused: "proc magic link" });
    expect(resolveLinkSourceTarget(link)).toBeUndefined();
  });

  it.each([["/procession/x"], ["/proc-other/x"], ["/procfs"]])(
    "control: a target whose name merely starts with proc (%s) is not under /proc and is placed where it points",
    (target) => {
      const root = makeTmpDir();
      const link = path.join(root, "oracle");
      fs.symlinkSync(target, link);
      expect(placeLinkSource(link)).toEqual({ target });
      expect(resolveLinkSourceTarget(link)).toBe(target);
    },
  );

  it("control: without a procfs in the way, both chains of the stand-in are placed at the in-root directory they name", () => {
    const fx = fakeProcfs();
    expect(placeLinkSource(fx.atFd)).toEqual({ target: fx.inside });
    expect(placeLinkSource(fx.throughCwd)).toEqual({ target: fx.inside });
  });

  it("a chain whose hop sits in a filesystem statfs reports as procfs is refused, wherever that procfs is mounted and although the link's text names a directory inside the root", () => {
    const fx = fakeProcfs();
    reportAsProcfs(fx.fake);
    expect(placeLinkSource(fx.atFd)).toEqual({ refused: "proc magic link" });
    expect(resolveLinkSourceTarget(fx.atFd)).toBeUndefined();
  });

  it("a chain that walks THROUGH a link of a procfs as a directory component (the /proc/<pid>/cwd and /proc/<pid>/root shape) is refused too", () => {
    const fx = fakeProcfs();
    reportAsProcfs(fx.fake);
    expect(placeLinkSource(fx.throughCwd)).toEqual({
      refused: "proc magic link",
    });
    expect(resolveLinkSourceTarget(fx.throughCwd)).toBeUndefined();
  });

  it("a filesystem statfs cannot be asked about is not taken for a procfs: the chain is placed as before", () => {
    const fx = fakeProcfs();
    vi.spyOn(fs, "statfsSync").mockImplementation((() => {
      const err: NodeJS.ErrnoException = new Error("statfs is not available");
      err.code = "ENOSYS";
      throw err;
    }) as typeof fs.statfsSync);
    expect(placeLinkSource(fx.atFd)).toEqual({ target: fx.inside });
    expect(placeLinkSource(fx.throughCwd)).toEqual({ target: fx.inside });
  });
});

describe("placeLinkSource names why a chain cannot be placed", () => {
  it("an ordinary chain is placed at its far end, and resolveLinkSourceTarget answers the same path", () => {
    const root = makeTmpDir();
    fs.mkdirSync(path.join(root, "real"));
    fs.symlinkSync("real", path.join(root, "second"));
    fs.symlinkSync("second", path.join(root, "first"));
    const first = path.join(root, "first");
    expect(placeLinkSource(first)).toEqual({ target: path.join(root, "real") });
    expect(resolveLinkSourceTarget(first)).toBe(path.join(root, "real"));
  });

  it("link loop: one link more than the walk follows", () => {
    const root = makeTmpDir();
    fs.mkdirSync(path.join(root, "real"));
    let previous = "real";
    for (let i = MAX_LINK_SOURCE_HOPS + 1; i >= 1; i--) {
      const name = `hop${String(i)}`;
      fs.symlinkSync(previous, path.join(root, name));
      previous = name;
    }
    // Control: one link fewer is placed at the far end.
    expect(placeLinkSource(path.join(root, "hop2"))).toEqual({
      target: path.join(root, "real"),
    });
    expect(placeLinkSource(path.join(root, "hop1"))).toEqual({
      refused: "link loop",
    });
    expect(resolveLinkSourceTarget(path.join(root, "hop1"))).toBeUndefined();
  });

  it("link loop: a cycle among the hops themselves", () => {
    const root = makeTmpDir();
    fs.symlinkSync("b", path.join(root, "a"));
    fs.symlinkSync("a", path.join(root, "b"));
    expect(placeLinkSource(path.join(root, "a"))).toEqual({
      refused: "link loop",
    });
  });

  it("link loop: a cycle among the directory components of a hop", () => {
    const root = makeTmpDir();
    fs.symlinkSync("cyc2", path.join(root, "cyc"));
    fs.symlinkSync("cyc", path.join(root, "cyc2"));
    fs.symlinkSync(path.join("cyc", "x"), path.join(root, "docs"));
    expect(placeLinkSource(path.join(root, "docs"))).toEqual({
      refused: "link loop",
    });
  });

  it(".. after an unplaced component: a target that climbs from a dangling link", () => {
    const root = makeTmpDir();
    fs.symlinkSync(path.join(makeTmpDir(), "gone"), path.join(root, "dang"));
    fs.symlinkSync(["dang", "..", "x"].join(path.sep), path.join(root, "o"));
    expect(placeLinkSource(path.join(root, "o"))).toEqual({
      refused: ".. after an unplaced component",
    });
    expect(resolveLinkSourceTarget(path.join(root, "o"))).toBeUndefined();
  });
});

describe("UnresolvablePathError always names a cause", () => {
  const errno = (code: string): NodeJS.ErrnoException => {
    const err: NodeJS.ErrnoException = new Error(`${code}: lookup`);
    err.code = code;
    return err;
  };

  it("an errno alone: the errno is the cause", () => {
    const err = new UnresolvablePathError("/p", errno("EACCES"));
    expect(err.code).toBe("EACCES");
    expect(err.reason).toBe("EACCES");
    expect(err.message).toBe(
      "cannot resolve /p to a physical location (EACCES)",
    );
  });

  it("an errno and a fixed reason together: the errno wins", () => {
    const err = new UnresolvablePathError(
      "/p",
      errno("ELOOP"),
      "kernel disagrees",
    );
    expect(err.code).toBe("ELOOP");
    expect(err.reason).toBe("ELOOP");
    expect(err.message).toBe(
      "cannot resolve /p to a physical location (ELOOP)",
    );
  });

  it("a fixed reason alone: the reason is the cause and code stays undefined", () => {
    const err = new UnresolvablePathError(
      "/p",
      new Error("detail"),
      "proc magic link",
    );
    expect(err.code).toBeUndefined();
    expect(err.reason).toBe("proc magic link");
    expect(err.message).toBe(
      "cannot resolve /p to a physical location (proc magic link)",
    );
  });

  it.each([
    ["undefined", undefined],
    ["an empty string", ""],
    ["a number", 5],
  ])(
    "a cause whose code property is %s, with a fixed reason: the fixed reason wins, and code stays undefined",
    (_label, codeValue) => {
      const cause = Object.assign(new Error("detail"), { code: codeValue });
      const err = new UnresolvablePathError("/p", cause, "kernel disagrees");
      expect(err.code).toBeUndefined();
      expect(err.reason).toBe("kernel disagrees");
      expect(err.message).toBe(
        "cannot resolve /p to a physical location (kernel disagrees)",
      );
    },
  );

  it("neither an errno nor a fixed reason: the cause is 'lookup failed', never an empty text", () => {
    const err = new UnresolvablePathError("/p", new Error("detail"));
    expect(err.code).toBeUndefined();
    expect(err.reason).toBe("lookup failed");
    expect(err.message).toBe(
      "cannot resolve /p to a physical location (lookup failed)",
    );
  });

  it("errno (ELOOP): a symlink cycle", () => {
    const root = makeTmpDir();
    fs.symlinkSync("b", path.join(root, "a"));
    fs.symlinkSync("a", path.join(root, "b"));
    const thrown = refusal(path.join(root, "a"));
    expect(thrown).toBeInstanceOf(UnresolvablePathError);
    expect((thrown as UnresolvablePathError).reason).toBe("ELOOP");
    expect((thrown as UnresolvablePathError).message).toBe(
      `cannot resolve ${path.join(root, "a")} to a physical location (ELOOP)`,
    );
  });

  it("errno (ENOTDIR): <file>/. , which the kernel refuses to walk", () => {
    const root = makeTmpDir();
    fs.writeFileSync(path.join(root, "file.js"), "x\n");
    const spelling = `${path.join(root, "file.js")}${path.sep}.`;
    const thrown = refusal(spelling);
    expect(thrown).toBeInstanceOf(UnresolvablePathError);
    expect((thrown as UnresolvablePathError).reason).toBe("ENOTDIR");
    expect((thrown as UnresolvablePathError).message).toBe(
      `cannot resolve ${spelling} to a physical location (ENOTDIR)`,
    );
  });

  it(".. after an unplaced component: a .. that would climb from a name that is not there", () => {
    const root = makeTmpDir();
    const spelling = [root, "missing", "..", "x.js"].join(path.sep);
    const thrown = refusal(spelling);
    expect(thrown).toBeInstanceOf(UnresolvablePathError);
    expect((thrown as UnresolvablePathError).code).toBeUndefined();
    expect((thrown as UnresolvablePathError).reason).toBe(
      ".. after an unplaced component",
    );
    expect((thrown as UnresolvablePathError).message).toBe(
      `cannot resolve ${spelling} to a physical location (.. after an unplaced component)`,
    );
  });

  it("kernel disagrees: the kernel reaches a path the walk found missing", () => {
    const root = makeTmpDir();
    const spelling = path.join(root, "missing.js");
    const realStat = fs.statSync;
    vi.spyOn(fs, "statSync").mockImplementation(((
      p: fs.PathLike,
      ...rest: unknown[]
    ) =>
      (realStat as (...args: unknown[]) => unknown)(
        String(p) === spelling ? root : p,
        ...rest,
      )) as typeof fs.statSync);
    const thrown = refusal(spelling);
    expect(thrown).toBeInstanceOf(UnresolvablePathError);
    expect((thrown as UnresolvablePathError).code).toBeUndefined();
    expect((thrown as UnresolvablePathError).reason).toBe("kernel disagrees");
    expect((thrown as UnresolvablePathError).message).toBe(
      `cannot resolve ${spelling} to a physical location (kernel disagrees)`,
    );
  });

  /**
   * `<root>/lnk -> <via>`, `<via> -> <root>/inner`, re-pointed at an
   * outside directory once the walk has placed `<root>/lnk/two.js`: the
   * kernel then reaches another file than the one placed.
   */
  function repointedAfterTheWalk(via: (base: string) => string): {
    spelling: string;
    thrown: () => unknown;
  } {
    const base = makeTmpDir();
    const root = path.join(base, "root");
    const outside = path.join(base, "outside");
    fs.mkdirSync(path.join(root, "inner"), { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(root, "inner", "two.js"), "inside\n");
    fs.writeFileSync(path.join(outside, "two.js"), "outside\n");
    const hop = via(base);
    fs.mkdirSync(path.dirname(hop), { recursive: true });
    fs.symlinkSync(path.join(root, "inner"), hop);
    fs.symlinkSync(hop, path.join(root, "lnk"));
    const spelling = path.join(root, "lnk", "two.js");
    expect(resolveDeepestExisting(spelling)).toBe(
      path.join(root, "inner", "two.js"),
    );
    return {
      spelling,
      thrown: () => {
        const realStat = fs.statSync;
        let repointed = false;
        vi.spyOn(fs, "statSync").mockImplementation(((
          ...args: Parameters<typeof fs.statSync>
        ) => {
          if (!repointed) {
            repointed = true;
            fs.unlinkSync(hop);
            fs.symlinkSync(outside, hop);
          }
          return realStat(...args);
        }) as typeof fs.statSync);
        return refusal(spelling);
      },
    };
  }

  it("kernel disagrees: the kernel reaches another file than the one the walk placed", () => {
    const raced = repointedAfterTheWalk((base) => path.join(base, "via"));
    const thrown = raced.thrown();
    expect(thrown).toBeInstanceOf(UnresolvablePathError);
    expect((thrown as UnresolvablePathError).code).toBeUndefined();
    expect((thrown as UnresolvablePathError).reason).toBe("kernel disagrees");
    expect((thrown as UnresolvablePathError).message).toBe(
      `cannot resolve ${raced.spelling} to a physical location (kernel disagrees)`,
    );
  });

  it("proc magic link: the same disagreement when the link the walk followed sits in a procfs", () => {
    let fake = "";
    const raced = repointedAfterTheWalk((base) => {
      fake = path.join(base, "fake");
      return path.join(fake, "fd", "3");
    });
    reportAsProcfs(fake);
    const thrown = raced.thrown();
    expect(thrown).toBeInstanceOf(UnresolvablePathError);
    expect((thrown as UnresolvablePathError).code).toBeUndefined();
    expect((thrown as UnresolvablePathError).reason).toBe("proc magic link");
    expect((thrown as UnresolvablePathError).message).toBe(
      `cannot resolve ${raced.spelling} to a physical location (proc magic link)`,
    );
  });

  it.each([
    ["the path as given", "lnk"],
    ["the placed path", "inner"],
  ])(
    "kernel disagrees: the kernel's own answer for %s fails without an errno",
    (_which, failingDir) => {
      const root = makeTmpDir();
      fs.mkdirSync(path.join(root, "inner"));
      fs.writeFileSync(path.join(root, "inner", "two.js"), "inside\n");
      fs.symlinkSync(path.join(root, "inner"), path.join(root, "lnk"));
      const spelling = path.join(root, "lnk", "two.js");
      const failing = path.join(root, failingDir, "two.js");
      const realStat = fs.statSync;
      vi.spyOn(fs, "statSync").mockImplementation(((
        p: fs.PathLike,
        ...rest: unknown[]
      ) => {
        if (String(p) === failing) throw new Error("no errno on this one");
        return (realStat as (...args: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.statSync);
      const thrown = refusal(spelling);
      expect(thrown).toBeInstanceOf(UnresolvablePathError);
      expect((thrown as UnresolvablePathError).code).toBeUndefined();
      expect((thrown as UnresolvablePathError).reason).toBe("kernel disagrees");
      expect((thrown as UnresolvablePathError).message).toBe(
        `cannot resolve ${spelling} to a physical location (kernel disagrees)`,
      );
    },
  );

  it("lookup failed: a lookup that fails without an errno", () => {
    const root = makeTmpDir();
    const spelling = path.join(root, "x.js");
    const realLstat = fs.lstatSync;
    vi.spyOn(fs, "lstatSync").mockImplementation(((
      p: fs.PathLike,
      ...rest: unknown[]
    ) => {
      if (String(p) === spelling) throw new Error("no errno on this one");
      return (realLstat as (...args: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.lstatSync);
    const thrown = refusal(spelling);
    expect(thrown).toBeInstanceOf(UnresolvablePathError);
    expect((thrown as UnresolvablePathError).code).toBeUndefined();
    expect((thrown as UnresolvablePathError).reason).toBe("lookup failed");
    expect((thrown as UnresolvablePathError).message).toBe(
      `cannot resolve ${spelling} to a physical location (lookup failed)`,
    );
  });
});
