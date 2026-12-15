import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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

// A --limit below 1 used to be clamped up to one row and shown silently. It is
// now refused: the flag and the value are named on stderr, stdout stays empty,
// and the command exits 2. One row per command and per below-1 shape (zero,
// negative, fraction); a separate row pins that exactly 1 is still accepted, so
// the guard is `< 1` and not `<= 1`. The non-numeric rows above already pin that
// `abc` keeps its exit-0 behaviour. dbPath is read inside each case so the table
// is built before beforeAll has assigned it.
const BELOW_ONE: Array<[string, string, string[], string]> = [
  ["list 0", "list", [], "0"],
  ["list -5", "list", [], "-5"],
  ["list 0.5", "list", [], "0.5"],
  ["search 0", "search", ["note"], "0"],
  ["search -5", "search", ["note"], "-5"],
  ["search 0.5", "search", ["note"], "0.5"],
  ["export 0", "export", [], "0"],
  ["export -5", "export", [], "-5"],
  ["export 0.5", "export", [], "0.5"],
];

describe("--limit below 1 is refused (real process)", () => {
  it.each(BELOW_ONE)(
    "%s exits 2, names --limit and the value on stderr, empty stdout, no file",
    (_label, cmd, positional, value) => {
      // fresh paths: a refused run must not have opened the database or
      // written the export file before it looked at the limit
      const db = `${dbPath}.refused`;
      const out = `${dbPath}.refused.out`;
      const outArgs = cmd === "export" ? ["--out", out] : [];
      const r = cli([
        cmd,
        ...positional,
        "--db",
        db,
        "--limit",
        value,
        ...outArgs,
      ]);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain(`--limit must be at least 1, got ${value}`);
      expect(r.stdout).toBe("");
      expect(existsSync(db)).toBe(false);
      expect(existsSync(out)).toBe(false);
    },
    REAL_PROCESS_TEST_MS,
  );

  it.each([
    ["list", "list", []],
    ["search", "search", ["note"]],
    ["export", "export", []],
  ] as Array<[string, string, string[]]>)(
    "%s --limit 1 is accepted: exit 0, not refused",
    (_label, cmd, positional) => {
      const r = cli([cmd, ...positional, "--db", dbPath, "--limit", "1"]);
      expect(r.status).toBe(0);
      expect(r.stderr).not.toContain("must be at least 1");
    },
    REAL_PROCESS_TEST_MS,
  );
});
