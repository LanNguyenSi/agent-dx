import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FrictionDb } from "../src/db.js";

const PKG = join(import.meta.dirname, "..");
// Real-process tests spawn tsx; keep them well above vitest's 5 s default and
// below the child kill timer.
const REAL_PROCESS_TEST_MS = 40_000;
const CHILD_KILL_MS = 15_000;

// Control code points are written as escapes only, never as raw bytes.
const ESC = "\u001b";
const BEL = "\u0007";
const LF = "\u000a";
const CR = "\u000d";
const NEL = "\u0085";
const LS = "\u2028";

/** Code points that must never reach a terminal line raw. */
const RAW_CONTROL_IN_LINE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function expectNoRawControl(text: string): string[] {
  const lines = text.split("\n");
  for (const line of lines) {
    expect(RAW_CONTROL_IN_LINE.test(line)).toBe(false);
  }
  return lines;
}

let dir: string;
let env: NodeJS.ProcessEnv;
let dbPath: string;

function cli(args: string[]) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", join(PKG, "src", "cli.ts"), ...args],
    { cwd: PKG, env, encoding: "utf8", timeout: CHILD_KILL_MS },
  );
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "fl-term-cli-"));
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
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("CLI terminal escaping (real process)", () => {
  it(
    "list prints a hostile row escaped and keeps one line per friction",
    () => {
      const db = new FrictionDb(dbPath);
      try {
        db.insertFriction({
          title: `blob ${ESC}[2Jdone${BEL}${LF}spoofed row${CR}${NEL}${LS}`,
          toolSurface: `mcp:x${ESC}[31m${LF}y`,
          category: `out${CR}put`,
          source: "import",
        });
      } finally {
        db.close();
      }
      const r = cli(["list", "--db", dbPath]);
      expect(r.status).toBe(0);
      const lines = expectNoRawControl(r.stdout);
      // Header, separator, one row.
      expect(lines.filter((l) => l.trim() !== "")).toHaveLength(3);
      expect(r.stdout).toContain("\\x1b[2J");
      expect(r.stdout).toContain("\\x07");
      expect(r.stdout).toContain("\\x0a");
      expect(r.stdout).toContain("\\x0d");
      expect(r.stdout).toContain("\\u0085");
      expect(r.stdout).toContain("\\u2028");
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "file prints the sink's target and message escaped on two lines",
    () => {
      const db = new FrictionDb(dbPath);
      let id = 0;
      try {
        id = db.insertFriction({
          title: "plain title",
          toolSurface: "mcp:ok",
          source: "manual",
        }).id;
      } finally {
        db.close();
      }
      // The sink echoes the target directory back in its message, so an
      // unusual directory name (here from the operator's config or flag) must
      // not smuggle a control character into the status lines.
      const target = join(dir, `sink${ESC}[2Jdir`);
      mkdirSync(target, { recursive: true });
      const r = cli([
        "file",
        String(id),
        "--sink",
        "markdown-file",
        "--sink-target",
        target,
        "--db",
        dbPath,
      ]);
      expect(r.status).toBe(0);
      const lines = expectNoRawControl(r.stdout);
      expect(lines.filter((l) => l.trim() !== "")).toHaveLength(2);
      expect(r.stdout).toContain(`sink\\x1b[2Jdir`);
      expect(r.stdout).toContain("filed friction id=");
      expect(r.stdout).toContain("wrote ");
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "digest --include-peers escapes the peer origin, path and error",
    () => {
      const configPath = join(dir, "digest-config.yml");
      const peerPath = join(dir, "peer.json");
      writeFileSync(
        peerPath,
        JSON.stringify({
          origin: `peer${ESC}[2Jmachine${BEL}`,
          records: [
            {
              title: "valid",
              toolSurface: "t",
              capturedAt: "2026-01-01T00:00:00.000Z",
              status: "open",
            },
            { title: 12345, status: "open", capturedAt: "x" },
          ],
        }),
      );
      const missing = join(dir, `miss${ESC}ing.json`);
      writeFileSync(
        configPath,
        `sync_export:\n  path: ${JSON.stringify(join(dir, "out.json"))}\n  origin: me\n  peer_paths:\n    - ${JSON.stringify(peerPath)}\n    - ${JSON.stringify(missing)}\n`,
      );
      const r = cli([
        "digest",
        "--group-by",
        "tool",
        "--include-peers",
        "--config",
        configPath,
        "--db",
        dbPath,
      ]);
      expect(r.status).toBe(0);
      const outLines = expectNoRawControl(r.stdout);
      expect(outLines.filter((l) => l.startsWith("peer origin="))).toHaveLength(
        2,
      );
      expect(r.stdout).toContain("peer origin=peer\\x1b[2Jmachine\\x07");
      const errLines = expectNoRawControl(r.stderr);
      expect(
        errLines.filter((l) => l.includes("warning: peer digest source")),
      ).toHaveLength(2);
      expect(r.stderr).toContain("miss\\x1bing.json");
      expect(r.stderr).toContain("(origin=peer\\x1b[2Jmachine\\x07)");
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "scan prints the session id derived from the transcript file name escaped",
    () => {
      const transcript = join(dir, `sess${ESC}[2J.jsonl`);
      writeFileSync(
        transcript,
        [
          {
            type: "assistant",
            message: {
              role: "assistant",
              content: [
                { type: "tool_use", id: "tu1", name: "Bash", input: {} },
              ],
            },
          },
          {
            type: "user",
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tu1",
                  content: "Exit code 1",
                  is_error: true,
                },
              ],
            },
          },
        ]
          .map((l) => JSON.stringify(l))
          .join("\n") + "\n",
      );
      const r = cli([
        "scan",
        "--transcript",
        transcript,
        "--db",
        join(dir, "scan.db"),
      ]);
      expect(r.status).toBe(0);
      expectNoRawControl(r.stdout);
      expect(r.stdout).toContain("scanned session=sess\\x1b[2J");
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "scan prints a failure that quotes the transcript path escaped, loud or silent",
    () => {
      const missing = join(dir, `miss${ESC}ing.jsonl`);
      const loud = cli([
        "scan",
        "--transcript",
        missing,
        "--db",
        join(dir, "scan-err.db"),
      ]);
      expect(loud.status).toBe(1);
      expectNoRawControl(loud.stderr);
      expect(loud.stderr).toContain("miss\\x1bing.jsonl");

      const silent = cli([
        "scan",
        "--silent",
        "--transcript",
        missing,
        "--db",
        join(dir, "scan-err.db"),
      ]);
      expect(silent.status).toBe(0);
      expectNoRawControl(silent.stderr);
      expect(silent.stderr).toContain("friction-log scan (silent):");
      expect(silent.stderr).toContain("miss\\x1bing.jsonl");
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "file prints a sink failure that quotes the target path escaped",
    () => {
      const db = new FrictionDb(dbPath);
      let id = 0;
      try {
        id = db.insertFriction({
          title: "plain title two",
          toolSurface: "mcp:ok",
          source: "manual",
        }).id;
      } finally {
        db.close();
      }
      // The path's parent is a regular file, so the sink's mkdir fails and the
      // error it reports quotes that path.
      const blocker = join(dir, `blocker${ESC}`);
      writeFileSync(blocker, "not a directory");
      const r = cli([
        "file",
        String(id),
        "--sink",
        "markdown-file",
        "--sink-target",
        join(blocker, "sub"),
        "--db",
        dbPath,
      ]);
      expect(r.status).toBe(1);
      expectNoRawControl(r.stderr);
      expect(r.stderr).toContain("blocker\\x1b");
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "import prints a hostile file name and parse error escaped",
    () => {
      const src = join(dir, "import-src");
      mkdirSync(src, { recursive: true });
      // An unterminated double-quoted scalar: the YAML error message quotes
      // the offending text, control characters included.
      writeFileSync(
        join(src, `${ESC}evil.md`),
        `---\ntitle: t\ntool_surface: "x${ESC}[2J\n---\nbody\n`,
      );
      const r = cli(["import", src, "--db", join(dir, "import.db")]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("import: scanned=1 imported=0");
      expect(r.stderr).toContain("import: 1 errors:");
      const lines = expectNoRawControl(r.stderr);
      expect(lines.some((l) => l.includes("\\x1bevil.md"))).toBe(true);
      // The parse error's own raw ESC is escaped too.
      expect(r.stderr).toContain("Missing closing");
      expect(r.stderr).toContain("[2J");
    },
    REAL_PROCESS_TEST_MS,
  );
});
