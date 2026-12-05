import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runLog } from "../src/commands/log.js";
import { FrictionDb } from "../src/db.js";

const PKG = join(import.meta.dirname, "..");
// Absolute so the child can run with any cwd (the loader is looked up from the
// child's cwd when it is named as a bare `tsx`).
const TSX = join(PKG, "node_modules", ".bin", "tsx");
const CLI = join(PKG, "src", "cli.ts");
const REAL_PROCESS_TEST_MS = 40_000;
const CHILD_KILL_MS = 15_000;

const ENV_KEYS = [
  "FRICTION_LOG_DB",
  "FRICTION_LOG_CONFIG",
  "FRICTION_LOG_SYNC_EXPORT_PATH",
  "FRICTION_LOG_SYNC_EXPORT_ORIGIN",
] as const;

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

let tmp: string;
let savedEnv: Record<string, string | undefined>;
let savedUmask: number;

// Every assertion here is about the modes friction-log itself asks for, so the
// umask of the machine running the suite must not explain (or hide) a
// group/world bit: pin 0o022, which would leave 0644 / 0755 on a plain default
// create, and restore it afterwards.
beforeEach(() => {
  savedUmask = process.umask(0o022);
  tmp = mkdtempSync(join(tmpdir(), "friction-log-db-modes-"));
  savedEnv = {};
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  process.umask(savedUmask);
});

function cliArgs(args: string[], cwd: string) {
  return spawnSync(process.execPath, [TSX, CLI, ...args], {
    cwd,
    encoding: "utf8",
    timeout: CHILD_KILL_MS,
    env: {
      ...process.env,
      HOME: tmp,
      XDG_CONFIG_HOME: join(tmp, "cfg"),
      XDG_DATA_HOME: join(tmp, "data"),
      FRICTION_LOG_CONFIG: join(tmp, "none.yml"),
    },
  });
}

describe("new database file and directory modes", () => {
  it("creates a new database in a new directory as 0600 inside 0700 directories", () => {
    const dbPath = join(tmp, "a", "b", "c", "db.sqlite");
    const rootMode = modeOf(tmp);

    new FrictionDb(dbPath).close();

    expect(modeOf(dbPath)).toBe(0o600);
    expect(modeOf(dbPath) & 0o077).toBe(0);
    // Every directory this create had to make, not just the leaf.
    for (const dir of ["a", "a/b", "a/b/c"]) {
      expect(modeOf(join(tmp, dir))).toBe(0o700);
      expect(modeOf(join(tmp, dir)) & 0o077).toBe(0);
    }
    // The scratch root already existed, so it is not ours to re-model.
    expect(modeOf(tmp)).toBe(rootMode);
  });

  it("creates the same way through runLog, and leaves the -wal and -shm it writes 0600", () => {
    const dbPath = join(tmp, "logged", "db.sqlite");
    // A second open connection keeps the write-ahead log alive after the
    // writing connection closes (the last close checkpoints and unlinks it),
    // so this is the companion files a live store actually has.
    const keeper = new FrictionDb(dbPath);
    try {
      const out = runLog({
        title: "a",
        dbPath,
        configPath: join(tmp, "none.yml"),
      });

      expect(out.id).toBe(1);
      expect(existsSync(`${dbPath}-wal`)).toBe(true);
      expect(existsSync(`${dbPath}-shm`)).toBe(true);
      expect(modeOf(dbPath)).toBe(0o600);
      expect(modeOf(`${dbPath}-wal`)).toBe(0o600);
      expect(modeOf(`${dbPath}-shm`)).toBe(0o600);
    } finally {
      keeper.close();
    }
  });

  it("leaves an existing 0755 directory unchanged and still writes the new database 0600", () => {
    const dir = join(tmp, "already-there");
    mkdirSync(dir, { mode: 0o755 });
    const dbPath = join(dir, "db.sqlite");

    new FrictionDb(dbPath).close();

    expect(modeOf(dir)).toBe(0o755);
    expect(modeOf(dbPath)).toBe(0o600);
    expect(modeOf(dbPath) & 0o077).toBe(0);
  });

  it("leaves an existing 0644 database at 0644 and does not widen or narrow it", () => {
    const dbPath = join(tmp, "legacy", "db.sqlite");
    mkdirSync(join(tmp, "legacy"), { mode: 0o755 });
    writeFileSync(dbPath, "");
    chmodSync(dbPath, 0o644);

    const keeper = new FrictionDb(dbPath);
    try {
      runLog({ title: "a", dbPath, configPath: join(tmp, "none.yml") });

      // An existing file keeps the mode its owner gave it, companions
      // included, so `chmod 600 db.sqlite*` stays a one-time manual step.
      expect(modeOf(dbPath)).toBe(0o644);
      expect(modeOf(`${dbPath}-wal`)).toBe(0o644);
      expect(modeOf(`${dbPath}-shm`)).toBe(0o644);
    } finally {
      keeper.close();
    }
  });
});

describe("a symbolic link at the database path", () => {
  it("is refused when its target does not exist, and nothing is created at the target", () => {
    const linkPath = join(tmp, "db.sqlite");
    const target = join(tmp, "elsewhere.sqlite");
    symlinkSync(target, linkPath);

    let message = "";
    try {
      new FrictionDb(linkPath).close();
    } catch (err) {
      message = (err as Error).message;
    }

    expect(message).toContain(linkPath);
    // The new behaviour (before this change SQLite followed the link and
    // created the target 0644): the link is never followed.
    expect(message).toContain("is a symbolic link");
    expect(message).toContain("points to nothing");
    expect(existsSync(target)).toBe(false);
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
  });

  it("opens through a link whose target exists, reads and writes the target, and leaves its mode unchanged", () => {
    // A db kept as a link into a synced directory: an existing regular target
    // is opened through the link exactly as SQLite did before this change.
    const target = join(tmp, "real.sqlite");
    new FrictionDb(target).close();
    // A deliberately open mode, so a change here is visible.
    chmodSync(target, 0o644);
    const modeBefore = modeOf(target);
    const linkPath = join(tmp, "db.sqlite");
    symlinkSync(target, linkPath);

    const writer = new FrictionDb(linkPath);
    try {
      expect(
        writer.insertFriction({ title: "through-link", source: "manual" })
          .title,
      ).toBe("through-link");
    } finally {
      writer.close();
    }

    // The write landed on the target, and a fresh open through the link reads
    // it back.
    const reader = new FrictionDb(linkPath);
    try {
      expect(reader.listFrictions()).toHaveLength(1);
      expect(reader.listFrictions()[0]?.title).toBe("through-link");
    } finally {
      reader.close();
    }

    // Nothing widened or narrowed the target's mode.
    expect(modeOf(target)).toBe(modeBefore);
    expect(modeOf(target)).toBe(0o644);
  });
});

describe(":memory:", () => {
  it("opens and writes without creating a file or a directory", () => {
    const db = new FrictionDb(":memory:");
    try {
      expect(
        db.insertFriction({ title: "in-memory", source: "manual" }).title,
      ).toBe("in-memory");
    } finally {
      db.close();
    }
    expect(existsSync(":memory:")).toBe(false);
    expect(existsSync(join(tmp, ":memory:"))).toBe(false);
    // A spawned process whose cwd is an empty directory proves the same for
    // the code path that would otherwise create the file next to it.
    const dir = mkdtempSync(join(tmp, "cwd-"));
    try {
      const res = cliArgs(
        ["log", "--title", "in-memory", "--db", ":memory:"],
        dir,
      );
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the database a later command opens", () => {
  it(
    "has no group or world bits when the CLI created it",
    () => {
      const dbPath = join(tmp, "new", "db.sqlite");

      const logged = cliArgs(
        ["log", "--title", "later-reader", "--db", dbPath],
        PKG,
      );
      expect(logged.status).toBe(0);
      expect(logged.stdout).toContain("friction id=1");

      // The consumer's own view: the next `list` opens this file, and that is
      // the file whose mode matters.
      const listed = cliArgs(["list", "--db", dbPath], PKG);
      expect(listed.status).toBe(0);
      expect(listed.stdout).toContain("later-reader");
      expect(statSync(dbPath).mode & 0o077).toBe(0);
      expect(statSync(join(tmp, "new")).mode & 0o077).toBe(0);
    },
    REAL_PROCESS_TEST_MS,
  );
});
