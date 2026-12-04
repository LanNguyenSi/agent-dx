import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// A switch to make the temp-file name predictable for one test; every
// other test gets the real `randomBytes`.
const fixed = vi.hoisted(() => ({ hex: undefined as string | undefined }));
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    randomBytes: (size: number): Buffer =>
      fixed.hex === undefined
        ? actual.randomBytes(size)
        : Buffer.from(fixed.hex, "hex"),
  };
});

import {
  acquireLock,
  listMarkers,
  markerFilePathFor,
  readMarkerFor,
  writeMarker,
  type MarkerData,
} from "../src/lock.js";

const posix = process.platform !== "win32";
const maybe = posix ? describe : describe.skip;

const roots: string[] = [];
function temp(): string {
  const d = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "marker-private-")),
  );
  roots.push(d);
  return d;
}

const savedLockDir = process.env.AGENT_PRIMITIVES_LOCK_DIR;
afterEach(() => {
  fixed.hex = undefined;
  if (savedLockDir === undefined) delete process.env.AGENT_PRIMITIVES_LOCK_DIR;
  else process.env.AGENT_PRIMITIVES_LOCK_DIR = savedLockDir;
  for (const dir of roots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function useLockDir(): string {
  const dir = path.join(temp(), "locks");
  fs.mkdirSync(dir, { mode: 0o700 });
  process.env.AGENT_PRIMITIVES_LOCK_DIR = dir;
  return dir;
}

function sample(
  targetPath: string,
  extra: Partial<MarkerData> = {},
): MarkerData {
  return {
    targetPath,
    backupPath: `${targetPath}.backup`,
    preHash: "a".repeat(64),
    mutatedHash: "b".repeat(64),
    pid: process.pid,
    timestamp: "2000-01-01T00:00:00.000Z",
    ...extra,
  };
}

function mode(p: string): number {
  return fs.lstatSync(p).mode & 0o777;
}

maybe("writeMarker: private file", () => {
  for (const umask of [0o022, 0o000, 0o077, 0o277]) {
    it(`writes mode 0600 under umask ${umask.toString(8).padStart(3, "0")}`, () => {
      const dir = useLockDir();
      const target = path.join(temp(), "t.js");
      const before = process.umask(umask);
      try {
        writeMarker(target, sample(target));
      } finally {
        process.umask(before);
      }
      const markerPath = markerFilePathFor(target);
      expect(path.dirname(markerPath)).toBe(dir);
      expect(mode(markerPath)).toBe(0o600);
      expect(readMarkerFor(target)?.targetPath).toBe(target);
    });
  }

  it("creates the temp file private from the first system call, not only after a chmod", () => {
    useLockDir();
    const target = path.join(temp(), "t.js");
    const spy = vi.spyOn(fs, "openSync");
    try {
      writeMarker(target, sample(target));
      const opened = spy.mock.calls.filter(([p]) => String(p).endsWith(".tmp"));
      expect(opened).toHaveLength(1);
      expect(opened[0]?.[2]).toBe(0o600);
    } finally {
      spy.mockRestore();
    }
  });

  it("replaces a pre-existing marker that is world-readable with a 0600 one", () => {
    useLockDir();
    const target = path.join(temp(), "t.js");
    const markerPath = markerFilePathFor(target);
    fs.writeFileSync(markerPath, "{}", { mode: 0o644 });
    fs.chmodSync(markerPath, 0o644);
    writeMarker(target, sample(target));
    expect(mode(markerPath)).toBe(0o600);
  });

  it("does not follow a symbolic link planted at the marker path", () => {
    useLockDir();
    const target = path.join(temp(), "t.js");
    const victim = path.join(temp(), "victim.txt");
    fs.writeFileSync(victim, "untouched\n");
    const markerPath = markerFilePathFor(target);
    fs.symlinkSync(victim, markerPath);
    writeMarker(target, sample(target));
    expect(fs.readFileSync(victim, "utf8")).toBe("untouched\n");
    expect(fs.lstatSync(markerPath).isSymbolicLink()).toBe(false);
    expect(readMarkerFor(target)?.targetPath).toBe(target);
  });

  it("does not follow a symbolic link planted at the temp file name", () => {
    const dir = useLockDir();
    const target = path.join(temp(), "t.js");
    const victim = path.join(temp(), "victim.txt");
    fs.writeFileSync(victim, "untouched\n");
    fixed.hex = "0a0b0c0d0e0f";
    const tmpPath = `${markerFilePathFor(target)}.${process.pid}.${fixed.hex}.tmp`;
    fs.symlinkSync(victim, tmpPath);
    expect(() => writeMarker(target, sample(target))).toThrow(/EEXIST/);
    expect(fs.readFileSync(victim, "utf8")).toBe("untouched\n");
    expect(fs.existsSync(markerFilePathFor(target))).toBe(false);
    // The planted link is not ours to remove.
    expect(fs.lstatSync(tmpPath).isSymbolicLink()).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([path.basename(tmpPath)]);
  });

  it("keeps working for repeated writes of one key: the last content wins", () => {
    useLockDir();
    const target = path.join(temp(), "t.js");
    writeMarker(target, sample(target, { pid: 1 }));
    writeMarker(target, sample(target, { pid: 2 }));
    writeMarker(target, sample(target, { pid: 3, targetMode: 0o755 }));
    expect(readMarkerFor(target)?.pid).toBe(3);
    expect(readMarkerFor(target)?.targetMode).toBe(0o755);
    expect(listMarkers()).toHaveLength(1);
  });

  it("leaves no temp file behind on success", () => {
    const dir = useLockDir();
    const target = path.join(temp(), "t.js");
    writeMarker(target, sample(target));
    writeMarker(target, sample(target));
    expect(fs.readdirSync(dir)).toEqual([
      path.basename(markerFilePathFor(target)),
    ]);
  });

  it("leaves no temp file behind when the rename fails, and reports the failure", () => {
    const dir = useLockDir();
    const target = path.join(temp(), "t.js");
    const markerPath = markerFilePathFor(target);
    fs.mkdirSync(markerPath);
    expect(() => writeMarker(target, sample(target))).toThrow();
    expect(fs.readdirSync(dir)).toEqual([path.basename(markerPath)]);
    expect(fs.lstatSync(markerPath).isDirectory()).toBe(true);
  });
});

maybe("writeMarker: the lock directory is validated", () => {
  it("refuses a lock directory that is a symbolic link, and writes nothing through it", () => {
    const real = temp();
    fs.chmodSync(real, 0o700);
    const link = path.join(temp(), "locks");
    fs.symlinkSync(real, link);
    process.env.AGENT_PRIMITIVES_LOCK_DIR = link;
    const target = path.join(temp(), "t.js");
    expect(() => writeMarker(target, sample(target))).toThrow(/symbolic link/);
    expect(fs.readdirSync(real)).toEqual([]);
  });

  it("refuses a group-writable lock directory", () => {
    const dir = useLockDir();
    fs.chmodSync(dir, 0o770);
    const target = path.join(temp(), "t.js");
    expect(() => writeMarker(target, sample(target))).toThrow(
      /group- or world-writable/,
    );
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("refuses a lock directory level made by someone else during the create (mkdir seam)", () => {
    const base = temp();
    const mid = path.join(base, "agent-primitives-test");
    const fresh = path.join(mid, "locks");
    process.env.AGENT_PRIMITIVES_LOCK_DIR = fresh;
    const elsewhere = temp();
    const target = path.join(temp(), "t.js");
    const mkdir = (p: string, m: number): void => {
      if (p === mid) fs.symlinkSync(elsewhere, p);
      fs.mkdirSync(p, { mode: m });
    };
    expect(() => writeMarker(target, sample(target), { mkdir })).toThrow(
      /agent-primitives-test is a symbolic link/,
    );
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it("acquireLock reports the same planted level as lock_unavailable", () => {
    const base = temp();
    const mid = path.join(base, "agent-primitives-test");
    process.env.AGENT_PRIMITIVES_LOCK_DIR = path.join(mid, "locks");
    const mkdir = (p: string, m: number): void => {
      if (p === mid) {
        fs.mkdirSync(p);
        fs.chmodSync(p, 0o777);
      }
      fs.mkdirSync(p, { mode: m });
    };
    const result = acquireLock(path.join(temp(), "t.js"), { mkdir });
    expect(result.ok).toBe(false);
    if (result.ok || result.reason !== "lock_unavailable") return;
    expect(result.detail).toContain(mid);
    expect(result.detail).toContain("group- or world-writable");
  });

  it("refuses a lock directory level swapped for a link after the whole path exists", () => {
    const base = temp();
    const mid = path.join(base, "agent-primitives-test");
    const fresh = path.join(mid, "locks");
    process.env.AGENT_PRIMITIVES_LOCK_DIR = fresh;
    const mkdir = (p: string, m: number): void => {
      fs.mkdirSync(p, { mode: m });
      if (p === fresh) {
        fs.renameSync(mid, `${mid}.moved`);
        fs.symlinkSync(`${mid}.moved`, mid);
      }
    };
    const result = acquireLock(path.join(temp(), "t.js"), { mkdir });
    expect(result.ok).toBe(false);
    if (result.ok || result.reason !== "lock_unavailable") return;
    expect(result.detail).toContain("agent-primitives-test is a symbolic link");
  });
});

maybe(
  "the default lock location: an existing per-user level is checked",
  () => {
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;

    /** TMPDIR points at a fresh directory and the lock directory is the
     * default one under it, with the per-user level created as `levelMode`. */
    function defaultLocation(levelMode?: number): {
      level: string;
      locks: string;
    } {
      const t = temp();
      process.env.TMPDIR = t;
      delete process.env.AGENT_PRIMITIVES_LOCK_DIR;
      const level = path.join(t, `agent-primitives-${uid}`);
      if (levelMode !== undefined) {
        fs.mkdirSync(level);
        fs.chmodSync(level, levelMode);
      }
      return { level, locks: path.join(level, "locks") };
    }

    const savedTmp = process.env.TMPDIR;
    afterEach(() => {
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
    });

    it("refuses an existing 0777 per-user level as lock_unavailable and creates nothing inside it", () => {
      const { level, locks } = defaultLocation(0o777);
      const result = acquireLock(path.join(temp(), "t.js"));
      expect(result.ok).toBe(false);
      if (result.ok || result.reason !== "lock_unavailable") return;
      expect(result.detail).toContain(level);
      expect(result.detail).toContain("group- or world-writable");
      expect(fs.existsSync(locks)).toBe(false);
      expect(mode(level)).toBe(0o777);
    });

    it("writeMarker refuses the same level and writes nothing", () => {
      const { level, locks } = defaultLocation(0o777);
      const target = path.join(temp(), "t.js");
      expect(() => writeMarker(target, sample(target))).toThrow(
        /group- or world-writable/,
      );
      expect(fs.existsSync(locks)).toBe(false);
      expect(fs.readdirSync(level)).toEqual([]);
    });

    it("refuses a per-user level that is a symbolic link to a directory of the user", () => {
      const { level, locks } = defaultLocation();
      const mine = temp();
      fs.chmodSync(mine, 0o700);
      fs.symlinkSync(mine, level);
      const result = acquireLock(path.join(temp(), "t.js"));
      expect(result.ok).toBe(false);
      if (result.ok || result.reason !== "lock_unavailable") return;
      expect(result.detail).toContain("symbolic link");
      expect(fs.existsSync(locks)).toBe(false);
      expect(fs.readdirSync(mine)).toEqual([]);
    });

    it("accepts an existing private per-user level, and leaves its mode alone", () => {
      const { level, locks } = defaultLocation(0o750);
      const result = acquireLock(path.join(temp(), "t.js"));
      expect(result.ok).toBe(true);
      if (result.ok) result.release();
      expect(mode(locks)).toBe(0o700);
      expect(mode(level)).toBe(0o750);
    });

    it("creates the whole default location private when nothing exists", () => {
      const { level, locks } = defaultLocation();
      const result = acquireLock(path.join(temp(), "t.js"));
      expect(result.ok).toBe(true);
      if (result.ok) result.release();
      expect(mode(level)).toBe(0o700);
      expect(mode(locks)).toBe(0o700);
    });

    it("looks at the existing per-user level once more at the end", () => {
      const { level, locks } = defaultLocation(0o700);
      const mkdir = (p: string, m: number): void => {
        fs.mkdirSync(p, { mode: m });
        if (p === locks) fs.chmodSync(level, 0o777);
      };
      const result = acquireLock(path.join(temp(), "t.js"), { mkdir });
      expect(result.ok).toBe(false);
      if (result.ok || result.reason !== "lock_unavailable") return;
      expect(result.detail).toContain(`${level} is group- or world-writable`);
    });

    it("checks the same level for an AGENT_PRIMITIVES_LOCK_DIR below it", () => {
      const { level, locks } = defaultLocation(0o777);
      process.env.AGENT_PRIMITIVES_LOCK_DIR = locks;
      const result = acquireLock(path.join(temp(), "t.js"));
      expect(result.ok).toBe(false);
      if (result.ok || result.reason !== "lock_unavailable") return;
      expect(result.detail).toContain(level);
    });

    it("checks the same level for an AGENT_PRIMITIVES_LOCK_DIR deeper below it, and creates nothing", () => {
      const { level } = defaultLocation(0o777);
      process.env.AGENT_PRIMITIVES_LOCK_DIR = path.join(level, "sub", "locks");
      const result = acquireLock(path.join(temp(), "t.js"));
      expect(result.ok).toBe(false);
      if (result.ok || result.reason !== "lock_unavailable") return;
      expect(result.detail).toContain(level);
      expect(fs.existsSync(path.join(level, "sub"))).toBe(false);
    });

    it("uses the existing ancestors of an AGENT_PRIMITIVES_LOCK_DIR elsewhere as given", () => {
      const base = temp();
      fs.chmodSync(base, 0o777);
      defaultLocation();
      const locks = path.join(base, "own", "locks");
      process.env.AGENT_PRIMITIVES_LOCK_DIR = locks;
      const result = acquireLock(path.join(temp(), "t.js"));
      expect(result.ok).toBe(true);
      if (result.ok) result.release();
      expect(mode(locks)).toBe(0o700);
    });
  },
);
