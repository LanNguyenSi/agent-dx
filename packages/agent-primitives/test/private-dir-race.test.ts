import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defaultLogParent,
  ensurePrivateDir,
  PrivateDirError,
} from "../src/private-dir.js";

const posix = process.platform !== "win32";
const maybe = posix ? describe : describe.skip;

const roots: string[] = [];
function temp(): string {
  const d = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "private-dir-race-")),
  );
  roots.push(d);
  return d;
}

const savedTmpdir = process.env.TMPDIR;
afterEach(() => {
  vi.restoreAllMocks();
  if (savedTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmpdir;
  for (const dir of roots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function mode(p: string): number {
  return fs.lstatSync(p).mode & 0o777;
}

function useTmpdir(): string {
  const t = temp();
  process.env.TMPDIR = t;
  return t;
}

/** A `mkdir` that first runs `plant(level)` for the named level, as if
 * another process had won the race to create it, then makes the real
 * single-level directory (which fails with `EEXIST` when it was planted). */
function racing(
  target: string,
  plant: (level: string) => void,
): { mkdir: (p: string, m: number) => void; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    mkdir: (p, m) => {
      calls.push(p);
      if (p === target) plant(p);
      fs.mkdirSync(p, { mode: m });
    },
  };
}

maybe(
  "ensurePrivateDir: a level made by someone else during the create",
  () => {
    it("refuses a group-writable directory planted at the default parent, names the level and -l, and creates nothing inside it", () => {
      const t = useTmpdir();
      const parent = path.join(t, "agent-primitives");
      const leaf = path.join(parent, "run-1");
      const hook = racing(parent, (p) => {
        fs.mkdirSync(p);
        fs.chmodSync(p, 0o775);
      });
      let error: unknown;
      try {
        ensurePrivateDir(leaf, { mkdir: hook.mkdir });
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(PrivateDirError);
      expect((error as Error).message).toContain(parent);
      expect((error as Error).message).toMatch(/group- or world-writable/);
      expect((error as Error).message).toMatch(/-l/);
      expect(fs.existsSync(leaf)).toBe(false);
      expect(hook.calls).toEqual([parent]);
      expect(mode(parent)).toBe(0o775);
    });

    it("refuses a symbolic link planted at the default parent and writes nothing through it", () => {
      const t = useTmpdir();
      const elsewhere = temp();
      const parent = path.join(t, "agent-primitives");
      const leaf = path.join(parent, "run-1");
      const hook = racing(parent, (p) => fs.symlinkSync(elsewhere, p));
      expect(() => ensurePrivateDir(leaf, { mkdir: hook.mkdir })).toThrow(
        PrivateDirError,
      );
      expect(() => ensurePrivateDir(leaf, { mkdir: hook.mkdir })).toThrow(
        /symbolic link/,
      );
      expect(fs.readdirSync(elsewhere)).toEqual([]);
    });

    it("refuses a group-writable leaf planted under an existing trusted default parent", () => {
      const t = useTmpdir();
      const parent = path.join(t, "agent-primitives");
      fs.mkdirSync(parent, { mode: 0o700 });
      const leaf = path.join(parent, "run-1");
      const hook = racing(leaf, (p) => {
        fs.mkdirSync(p);
        fs.chmodSync(p, 0o777);
      });
      expect(() => ensurePrivateDir(leaf, { mkdir: hook.mkdir })).toThrow(
        /run-1 is group- or world-writable/,
      );
    });

    it("refuses a planted symbolic link to a directory of the current user", () => {
      const t = useTmpdir();
      const mine = temp();
      fs.chmodSync(mine, 0o700);
      const leaf = path.join(t, "agent-primitives", "run-1");
      const hook = racing(leaf, (p) => fs.symlinkSync(mine, p));
      expect(() => ensurePrivateDir(leaf, { mkdir: hook.mkdir })).toThrow(
        /run-1 is a symbolic link/,
      );
      expect(fs.readdirSync(mine)).toEqual([]);
    });

    it("refuses the same plant under a user-supplied directory", () => {
      const t = temp();
      const mine = path.join(t, "mine");
      const leaf = path.join(mine, "logs");
      const hook = racing(mine, (p) => {
        fs.mkdirSync(p);
        fs.chmodSync(p, 0o775);
      });
      expect(() => ensurePrivateDir(leaf, { mkdir: hook.mkdir })).toThrow(
        PrivateDirError,
      );
      expect(fs.existsSync(leaf)).toBe(false);
    });

    it("accepts a level that someone else made but that is a private directory of the current user", () => {
      const t = useTmpdir();
      const parent = path.join(t, "agent-primitives");
      const leaf = path.join(parent, "run-1");
      const hook = racing(parent, (p) => fs.mkdirSync(p, { mode: 0o700 }));
      expect(ensurePrivateDir(leaf, { mkdir: hook.mkdir })).toBe(leaf);
      expect(mode(leaf)).toBe(0o700);
    });

    it("refuses a level that is swapped for a symbolic link after it was checked, once the whole path exists", () => {
      const t = useTmpdir();
      const parent = path.join(t, "agent-primitives");
      const leaf = path.join(parent, "run-1");
      const mkdir = (p: string, m: number): void => {
        fs.mkdirSync(p, { mode: m });
        if (p === leaf) {
          fs.renameSync(parent, `${parent}.moved`);
          fs.symlinkSync(`${parent}.moved`, parent);
        }
      };
      expect(() => ensurePrivateDir(leaf, { mkdir })).toThrow(
        /agent-primitives is a symbolic link/,
      );
    });

    it("looks at a level that already existed once more at the end (default location)", () => {
      const t = useTmpdir();
      const parent = path.join(t, "agent-primitives");
      fs.mkdirSync(parent, { mode: 0o700 });
      const leaf = path.join(parent, "run-1");
      const mkdir = (p: string, m: number): void => {
        fs.mkdirSync(p, { mode: m });
        fs.chmodSync(parent, 0o777);
      };
      expect(() => ensurePrivateDir(leaf, { mkdir })).toThrow(
        /agent-primitives is group- or world-writable/,
      );
    });

    /** Makes `plant(level)` run right after the first look at `level`
     * that found nothing there: the other user wins the race after the
     * caller's look and before its create. */
    function plantAfterFirstLook(
      level: string,
      plant: (level: string) => void,
    ): { looks: () => number } {
      const real = fs.lstatSync;
      let looks = 0;
      vi.spyOn(fs, "lstatSync").mockImplementation(((
        p: fs.PathLike,
        o?: unknown,
      ) => {
        try {
          return (real as (p: fs.PathLike, o?: unknown) => fs.Stats)(p, o);
        } finally {
          if (String(p) === level && ++looks === 1) plant(level);
        }
      }) as typeof fs.lstatSync);
      return { looks: () => looks };
    }

    it("refuses a group-writable default parent planted right after the first look at it, and creates nothing inside", () => {
      const t = useTmpdir();
      const parent = path.join(t, "agent-primitives");
      const leaf = path.join(parent, "run-1");
      const spy = plantAfterFirstLook(parent, (p) => {
        fs.mkdirSync(p);
        fs.chmodSync(p, 0o777);
      });
      let error: unknown;
      try {
        ensurePrivateDir(leaf);
      } catch (err) {
        error = err;
      }
      vi.restoreAllMocks();
      expect(spy.looks()).toBeGreaterThan(0);
      expect(error).toBeInstanceOf(PrivateDirError);
      expect((error as Error).message).toContain(
        `${parent} is group- or world-writable`,
      );
      expect(fs.existsSync(leaf)).toBe(false);
    });

    it("refuses a group-writable intermediate level planted right after the first look at it, under a trusted default parent", () => {
      const t = useTmpdir();
      const parent = path.join(t, "agent-primitives");
      fs.mkdirSync(parent, { mode: 0o700 });
      const mid = path.join(parent, "a");
      const leaf = path.join(mid, "b");
      plantAfterFirstLook(mid, (p) => {
        fs.mkdirSync(p);
        fs.chmodSync(p, 0o777);
      });
      let error: unknown;
      try {
        ensurePrivateDir(leaf);
      } catch (err) {
        error = err;
      }
      vi.restoreAllMocks();
      expect(error).toBeInstanceOf(PrivateDirError);
      expect((error as Error).message).toContain(
        `${mid} is group- or world-writable`,
      );
      expect(fs.existsSync(leaf)).toBe(false);
    });

    it("refuses a planted intermediate level under a user-supplied directory too", () => {
      const t = temp();
      const mine = path.join(t, "mine");
      fs.mkdirSync(mine, { mode: 0o700 });
      const mid = path.join(mine, "a");
      const leaf = path.join(mid, "b");
      plantAfterFirstLook(mid, (p) => {
        fs.mkdirSync(p);
        fs.chmodSync(p, 0o777);
      });
      let error: unknown;
      try {
        ensurePrivateDir(leaf);
      } catch (err) {
        error = err;
      }
      vi.restoreAllMocks();
      expect(error).toBeInstanceOf(PrivateDirError);
      expect((error as Error).message).toContain(mid);
      expect(fs.existsSync(leaf)).toBe(false);
    });

    it("passes any other mkdir error through unchanged", () => {
      const t = temp();
      const mkdir = (): void => {
        throw Object.assign(new Error("no space"), { code: "ENOSPC" });
      };
      expect(() => ensurePrivateDir(path.join(t, "a", "b"), { mkdir })).toThrow(
        /no space/,
      );
    });
  },
);

maybe("ensurePrivateDir: links and the happy path", () => {
  it("creates each level with mode 0700 whatever the umask", () => {
    const t = useTmpdir();
    const before = process.umask(0o000);
    try {
      const leaf = path.join(t, "agent-primitives", "run-1", "deep");
      ensurePrivateDir(leaf);
      for (const level of [
        "agent-primitives",
        "agent-primitives/run-1",
        "agent-primitives/run-1/deep",
      ]) {
        expect(mode(path.join(t, level))).toBe(0o700);
      }
    } finally {
      process.umask(before);
    }
  });

  it("passes an existing trusted default location and leaves its modes alone", () => {
    const t = useTmpdir();
    const parent = path.join(t, "agent-primitives");
    const leaf = path.join(parent, "run-1");
    fs.mkdirSync(leaf, { recursive: true, mode: 0o700 });
    fs.chmodSync(parent, 0o755);
    expect(ensurePrivateDir(leaf)).toBe(leaf);
    expect(mode(parent)).toBe(0o755);
    expect(mode(leaf)).toBe(0o700);
  });

  it("refuses an existing default parent that is a symbolic link to a private directory", () => {
    const t = useTmpdir();
    const target = temp();
    fs.chmodSync(target, 0o700);
    fs.symlinkSync(target, path.join(t, "agent-primitives"));
    expect(() =>
      ensurePrivateDir(path.join(t, "agent-primitives", "run-1")),
    ).toThrow(/agent-primitives is a symbolic link/);
    expect(fs.readdirSync(target)).toEqual([]);
  });

  it("refuses a dangling symbolic link at the default parent", () => {
    const t = useTmpdir();
    fs.symlinkSync(path.join(t, "nowhere"), path.join(t, "agent-primitives"));
    expect(() =>
      ensurePrivateDir(path.join(t, "agent-primitives", "run-1")),
    ).toThrow(/symbolic link/);
    expect(fs.existsSync(path.join(t, "nowhere"))).toBe(false);
  });

  it("keeps using an existing user-supplied directory that is a link to a directory, as given", () => {
    const t = temp();
    const real = path.join(t, "real");
    fs.mkdirSync(real, { mode: 0o755 });
    const link = path.join(t, "link");
    fs.symlinkSync(real, link);
    expect(ensurePrivateDir(link)).toBe(link);
    expect(mode(real)).toBe(0o755);
  });

  it("still throws for a user-supplied path that exists and is not a directory", () => {
    const t = temp();
    const file = path.join(t, "a-file");
    fs.writeFileSync(file, "x");
    expect(() => ensurePrivateDir(file)).toThrow(/EEXIST/);
    expect(fs.readFileSync(file, "utf8")).toBe("x");
  });

  it("the default parent is still <tmpdir>/agent-primitives", () => {
    const t = useTmpdir();
    expect(defaultLogParent()).toBe(path.join(t, "agent-primitives"));
  });
});
