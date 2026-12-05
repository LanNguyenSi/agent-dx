import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FrictionDb } from "../src/db.js";

const PKG = join(import.meta.dirname, "..");
// These tests spawn tsx on src/cli.ts; keep each case well above vitest's
// 5 s default and below the per-child kill timer.
const REAL_PROCESS_TEST_MS = 40_000;
const CHILD_KILL_MS = 15_000;

const NOTE = /--limit \d+ is above the maximum of 10000/;

let dir: string;
let dbPath: string;
let env: NodeJS.ProcessEnv;

function cli(args: string[]) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", join(PKG, "src", "cli.ts"), ...args],
    { cwd: PKG, env, encoding: "utf8", timeout: CHILD_KILL_MS },
  );
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "fl-limit-note-"));
  dbPath = join(dir, "f.db");
  env = {
    ...process.env,
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "cfg"),
    XDG_DATA_HOME: join(dir, "data"),
    FRICTION_LOG_CONFIG: join(dir, "none.yml"),
    FRICTION_LOG_SYNC_EXPORT_PATH: "",
    FRICTION_LOG_SYNC_EXPORT_ORIGIN: "",
  };
  const db = new FrictionDb(dbPath);
  try {
    for (const [title, source] of [
      ["alpha note", "manual"],
      ["beta note", "manual"],
      ["gamma note", "import"],
    ] as const) {
      db.insertFriction({ title, toolSurface: "mcp:test", source });
    }
  } finally {
    db.close();
  }
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("list --limit cap note (real process)", () => {
  it(
    "no --limit prints no note",
    () => {
      const r = cli(["list", "--db", dbPath]);
      expect(r.status).toBe(0);
      expect(r.stderr).not.toMatch(NOTE);
      expect(r.stdout).toContain("id");
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "--limit 10000 prints no note",
    () => {
      const r = cli(["list", "--db", dbPath, "--limit", "10000"]);
      expect(r.status).toBe(0);
      expect(r.stderr).not.toMatch(NOTE);
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "--limit 10001 notes on stderr and keeps the table on stdout",
    () => {
      const r = cli(["list", "--db", dbPath, "--limit", "10001"]);
      expect(r.status).toBe(0);
      expect(r.stderr).toContain(
        "friction-log: --limit 10001 is above the maximum of 10000; " +
          "showing at most 10000 rows. Use sync-export for a full dump.",
      );
      expect(r.stdout).toContain("id");
      expect(r.stdout).not.toMatch(NOTE);
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "--json --limit 10001 keeps stdout pure JSON and notes on stderr",
    () => {
      const r = cli(["list", "--db", dbPath, "--limit", "10001", "--json"]);
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout)).toHaveLength(3);
      expect(r.stdout).not.toMatch(NOTE);
      expect(r.stderr).toMatch(NOTE);
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "non-numeric --limit is today's behavior: no note, exit 0",
    () => {
      const r = cli(["list", "--db", dbPath, "--limit", "abc"]);
      expect(r.status).toBe(0);
      expect(r.stderr).not.toMatch(NOTE);
    },
    REAL_PROCESS_TEST_MS,
  );
});

describe("search --limit cap note (real process)", () => {
  it(
    "--limit 10000 prints no note",
    () => {
      const r = cli(["search", "note", "--db", dbPath, "--limit", "10000"]);
      expect(r.status).toBe(0);
      expect(r.stderr).not.toMatch(NOTE);
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "--limit 10001 notes on stderr and keeps the table on stdout",
    () => {
      const r = cli(["search", "note", "--db", dbPath, "--limit", "10001"]);
      expect(r.status).toBe(0);
      expect(r.stderr).toContain(
        "friction-log: --limit 10001 is above the maximum of 10000; " +
          "showing at most 10000 rows. Use sync-export for a full dump.",
      );
      expect(r.stdout).toContain("id");
      expect(r.stdout).not.toMatch(NOTE);
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "--json --limit 10001 keeps stdout pure JSON and notes on stderr",
    () => {
      const r = cli([
        "search",
        "note",
        "--db",
        dbPath,
        "--limit",
        "10001",
        "--json",
      ]);
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout)).toHaveLength(3);
      expect(r.stdout).not.toMatch(NOTE);
      expect(r.stderr).toMatch(NOTE);
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "non-numeric --limit is today's behavior: no note, exit 0",
    () => {
      const r = cli(["search", "note", "--db", dbPath, "--limit", "abc"]);
      expect(r.status).toBe(0);
      expect(r.stderr).not.toMatch(NOTE);
    },
    REAL_PROCESS_TEST_MS,
  );
});

describe("export --limit cap note (real process)", () => {
  it(
    "no --limit prints no note",
    () => {
      const r = cli(["export", "--db", dbPath]);
      expect(r.status).toBe(0);
      expect(r.stderr).not.toMatch(NOTE);
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "--limit 10000 prints no note",
    () => {
      const r = cli(["export", "--db", dbPath, "--limit", "10000"]);
      expect(r.status).toBe(0);
      expect(r.stderr).not.toMatch(NOTE);
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "--format json --limit 10001 notes on stderr and keeps stdout JSON",
    () => {
      const r = cli([
        "export",
        "--db",
        dbPath,
        "--limit",
        "10001",
        "--format",
        "json",
      ]);
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout)).toHaveLength(3);
      expect(r.stdout).not.toMatch(NOTE);
      expect(r.stderr).toContain(
        "friction-log: --limit 10001 is above the maximum of 10000; " +
          "showing at most 10000 rows. Use sync-export for a full dump.",
      );
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "--format csv --limit 10001 notes on stderr and keeps stdout CSV",
    () => {
      const r = cli([
        "export",
        "--db",
        dbPath,
        "--limit",
        "10001",
        "--format",
        "csv",
      ]);
      expect(r.status).toBe(0);
      expect(r.stdout.startsWith("id,sessionId")).toBe(true);
      expect(r.stdout).not.toMatch(NOTE);
      expect(r.stderr).toMatch(NOTE);
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "non-numeric --limit is today's behavior: no note, exit 0",
    () => {
      const r = cli(["export", "--db", dbPath, "--limit", "abc"]);
      expect(r.status).toBe(0);
      expect(r.stderr).not.toMatch(NOTE);
    },
    REAL_PROCESS_TEST_MS,
  );
});
