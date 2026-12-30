import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
const RLO = "\u202e";

/** Code points that must never reach a terminal line raw. */
const RAW_CONTROL_IN_LINE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/** No line of CLI output may read like one of our own status messages. */
function expectNoSpoofedStatusLine(...texts: string[]): void {
  for (const text of texts) {
    for (const line of text.split("\n")) {
      expect(line.startsWith("friction-log: ok")).toBe(false);
    }
  }
}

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

function cli(
  args: string[],
  extra: { env?: NodeJS.ProcessEnv; input?: string } = {},
) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", join(PKG, "src", "cli.ts"), ...args],
    {
      cwd: PKG,
      env: { ...env, ...extra.env },
      input: extra.input,
      encoding: "utf8",
      timeout: CHILD_KILL_MS,
    },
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
    "init escapes the config path in every line",
    () => {
      const configPath = join(dir, `con${ESC}[31mfig.yml`);
      const r = cli([
        "init",
        "--yes",
        "--sink",
        "linear",
        "--config",
        configPath,
      ]);
      expect(r.status).toBe(0);
      expectNoRawControl(r.stdout);
      expect(r.stdout).toContain("init: wrote ");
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

describe("CLI one-line error messages (real process)", () => {
  function writePeerConfig(name: string, peerPaths: string[]): string {
    const configPath = join(dir, `${name}-config.yml`);
    writeFileSync(
      configPath,
      `sync_export:\n  path: ${JSON.stringify(join(dir, `${name}-out.json`))}\n  origin: me\n  peer_paths:\n` +
        peerPaths.map((p) => `    - ${JSON.stringify(p)}\n`).join(""),
    );
    return configPath;
  }

  function insertFriction(db: string, title: string): number {
    const handle = new FrictionDb(db);
    try {
      return handle.insertFriction({
        title,
        toolSurface: "mcp:ok",
        source: "manual",
      }).id;
    } finally {
      handle.close();
    }
  }

  it(
    "list prints a U+202E title as an escape, not as a reordered row",
    () => {
      const bidiDb = join(dir, "bidi.db");
      insertFriction(bidiDb, `evil${RLO}tt${LF}friction-log: ok`);
      const r = cli(["list", "--db", bidiDb]);
      expect(r.status).toBe(0);
      expectNoRawControl(r.stdout);
      expectNoSpoofedStatusLine(r.stdout, r.stderr);
      expect(r.stdout).toContain("evil\\u202ett\\x0afriction-log: ok");
      expect(r.stdout).not.toContain(`evil${RLO}tt`);
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "digest --include-peers keeps a peer parse error that quotes LF-bearing content on one line",
    () => {
      // The peer file's own content is two lines, and the JSON parse error
      // quotes an excerpt of it: an unescaped LF would print the second line at
      // column 0 as if the CLI itself claimed it.
      const peerPath = join(dir, "spoof-peer.json");
      writeFileSync(peerPath, `x\nfriction-log: ok`);
      const r = cli([
        "digest",
        "--group-by",
        "tool",
        "--include-peers",
        "--config",
        writePeerConfig("spoof", [peerPath]),
        "--db",
        join(dir, "spoof.db"),
      ]);
      expect(r.status).toBe(0);
      const outLines = expectNoRawControl(r.stdout);
      const errLines = expectNoRawControl(r.stderr);
      expectNoSpoofedStatusLine(r.stdout, r.stderr);
      expect(outLines.filter((l) => l.startsWith("  WARNING:"))).toHaveLength(
        1,
      );
      expect(
        errLines.filter((l) => l.includes("warning: peer digest source")),
      ).toHaveLength(1);
      expect(r.stdout).toContain("\\x0afriction-log: ok");
      expect(r.stderr).toContain("\\x0afriction-log: ok");
      expect(r.stdout).not.toContain(`\nfriction-log: ok`);
      expect(r.stderr).not.toContain(`\nfriction-log: ok`);
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "digest --include-peers escapes an LF in the peer path of the skipped-records warning",
    () => {
      const peerPath = join(dir, `skipped${LF}friction-log: ok.json`);
      writeFileSync(
        peerPath,
        JSON.stringify({
          origin: "peer",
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
      const r = cli([
        "digest",
        "--group-by",
        "tool",
        "--include-peers",
        "--config",
        writePeerConfig("skipped", [peerPath]),
        "--db",
        join(dir, "skipped.db"),
      ]);
      expect(r.status).toBe(0);
      const errLines = expectNoRawControl(r.stderr);
      expectNoSpoofedStatusLine(r.stdout, r.stderr);
      expect(
        errLines.filter((l) => l.includes("skipped 1 malformed record(s)")),
      ).toHaveLength(1);
      expect(r.stderr).toContain("skipped\\x0afriction-log: ok.json");
      expect(r.stderr).not.toContain(`skipped${LF}friction-log: ok.json`);
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "import keeps a frontmatter parse error that quotes the offending line on one line",
    () => {
      const src = join(dir, "import-nested");
      mkdirSync(src, { recursive: true });
      // A mapping inside a mapping: the YAML error prints the offending line,
      // which here is a spoofed status line, with real line breaks around it.
      writeFileSync(
        join(src, "nested.md"),
        `---\ntitle: t\nfriction-log: ok: imported 99 frictions\n---\nbody\n`,
      );
      const r = cli(["import", src, "--db", join(dir, "import-nested.db")]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("import: scanned=1 imported=0");
      expectNoRawControl(r.stdout);
      const errLines = expectNoRawControl(r.stderr);
      expectNoSpoofedStatusLine(r.stdout, r.stderr);
      expect(
        errLines.filter((l) => l.includes("Nested mappings")),
      ).toHaveLength(1);
      expect(r.stderr).toContain("\\x0a\\x0afriction-log: ok");
      expect(r.stderr).not.toContain(`\nfriction-log: ok`);
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "file keeps a sink failure that quotes an LF-bearing path on one line",
    () => {
      const id = insertFriction(join(dir, "file-lf.db"), "plain title");
      // The target's parent is a regular file, so the sink's mkdir fails and
      // the error it prints quotes the target path, LF and all.
      const blocker = join(dir, "blocker-lf");
      writeFileSync(blocker, "not a directory");
      const r = cli([
        "file",
        String(id),
        "--sink",
        "markdown-file",
        "--sink-target",
        join(blocker, `sub${LF}friction-log: ok`),
        "--db",
        join(dir, "file-lf.db"),
      ]);
      expect(r.status).toBe(1);
      expectNoRawControl(r.stderr);
      expectNoSpoofedStatusLine(r.stdout, r.stderr);
      expect(r.stderr.split("\n").filter((l) => l !== "")).toHaveLength(1);
      expect(r.stderr).toContain("sub\\x0afriction-log: ok");
      expect(r.stderr).not.toContain(`sub${LF}friction-log: ok`);
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "scan keeps a failure that quotes an LF-bearing transcript path on one line, loud and silent",
    () => {
      const missing = join(dir, `miss${LF}friction-log: ok.jsonl`);
      const loud = cli([
        "scan",
        "--transcript",
        missing,
        "--db",
        join(dir, "scan-lf.db"),
      ]);
      expect(loud.status).toBe(1);
      expectNoRawControl(loud.stderr);
      expectNoSpoofedStatusLine(loud.stdout, loud.stderr);
      expect(loud.stderr).toContain("miss\\x0afriction-log: ok.jsonl");
      expect(loud.stderr).not.toContain(`miss${LF}friction-log: ok.jsonl`);

      const silent = cli([
        "scan",
        "--silent",
        "--transcript",
        missing,
        "--db",
        join(dir, "scan-lf.db"),
      ]);
      expect(silent.status).toBe(0);
      expectNoRawControl(silent.stderr);
      expectNoSpoofedStatusLine(silent.stdout, silent.stderr);
      expect(silent.stderr).toContain("friction-log scan (silent):");
      expect(silent.stderr).toContain("miss\\x0afriction-log: ok.jsonl");
      expect(silent.stderr).not.toContain(`miss${LF}friction-log: ok.jsonl`);
    },
    REAL_PROCESS_TEST_MS,
  );
});

describe("CLI messages quote no config text (real process)", () => {
  const MARK = "SECRETVALUE";
  const UNCLOSED = `a: "${MARK}\n`;
  const ALIAS = `a: *${MARK}\n`;
  // The tag makes the YAML library raise a warning that quotes the line.
  const TAG = `t: !${MARK} v\n`;

  const COMMANDS = {
    "sync-export": ["sync-export"],
    digest: ["digest", "--group-by", "tool", "--include-peers"],
    log: ["log", "--title", "t"],
  };

  it.each([
    ["sync-export", "an unclosed quote", UNCLOSED, "MISSING_CHAR at line 2"],
    ["sync-export", "an alias without an anchor", ALIAS, "ALIAS_ERROR"],
    ["digest", "an unclosed quote", UNCLOSED, "MISSING_CHAR at line 2"],
    ["log", "a tag and an unclosed quote", TAG + UNCLOSED, "MISSING_CHAR at"],
    ["log", "a tag in a file that parses", TAG, ""],
  ] as Array<[keyof typeof COMMANDS, string, string, string]>)(
    "%s with %s prints the path and the code only",
    (command, _name, content, code) => {
      const configPath = join(dir, `yaml${ESC}.yml`);
      writeFileSync(configPath, content);
      const r = cli([
        ...COMMANDS[command],
        "--config",
        configPath,
        "--db",
        join(dir, "yaml.db"),
      ]);
      expect(r.status).toBe(command === "log" ? 0 : 1);
      expect(r.stdout + r.stderr).not.toContain(MARK);
      const lines = expectNoRawControl(r.stderr).filter((l) => l !== "");
      if (code === "") {
        expect(lines).toEqual([]);
        return;
      }
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("yaml\\x1b.yml");
      expect(lines[0]).toContain(code);
    },
    REAL_PROCESS_TEST_MS,
  );

  // fetch itself quotes a header value it refuses. The URL is a loopback port
  // that nothing is expected to listen on.
  it.each([
    ["agent-tasks", "config"],
    ["agent-tasks", "environment"],
    ["linear", "config"],
    ["linear", "environment"],
  ])(
    "file --sink %s never prints a credential with a line break (from %s)",
    (sink, source) => {
      const db = join(dir, "credential.db");
      const handle = new FrictionDb(db);
      let id = 0;
      try {
        id = handle.insertFriction({ title: "t", source: "manual" }).id;
      } finally {
        handle.close();
      }
      const credential = `first${LF}${MARK}`;
      const [option, variable, url] =
        sink === "linear"
          ? ["apiKey", "LINEAR_API_KEY", "endpoint"]
          : ["token", "AGENT_TASKS_TOKEN", "apiBase"];
      const configPath = join(dir, "credential.yml");
      const section: Record<string, string> = {
        [url]: "http://127.0.0.1:9",
        teamId: "t",
        projectId: "p",
      };
      if (source === "config") section[option] = credential;
      writeFileSync(configPath, JSON.stringify({ sinks: { [sink]: section } }));
      const r = cli(
        [
          "file",
          String(id),
          "--sink",
          sink,
          "--config",
          configPath,
          "--db",
          db,
        ],
        { env: source === "config" ? {} : { [variable]: credential } },
      );
      expect(r.status).toBe(1);
      expect(r.stdout + r.stderr).not.toContain(MARK);
      expect(r.stderr).toContain(`${sink} "${option}" holds a line break`);
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "init refuses an alias without an anchor without naming it",
    () => {
      const configPath = join(dir, "init-alias.yml");
      writeFileSync(configPath, ALIAS);
      const r = cli([
        "init",
        "--yes",
        "--sink",
        "linear",
        "--config",
        configPath,
      ]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("not valid YAML (ALIAS_ERROR)");
      expect(r.stdout + r.stderr).not.toContain(MARK);
      // A refusal keeps its line breaks, so the snippet stays copyable.
      expect(r.stderr).toContain("\nsinks:\n");
      expect(readFileSync(configPath, "utf8")).toBe(ALIAS);
    },
    REAL_PROCESS_TEST_MS,
  );
});

describe("CLI values from files and options are escaped (real process)", () => {
  const HOSTILE = `x${ESC}[2J${LF}friction-log: ok`;
  const ESCAPED = "x\\x1b[2J\\x0afriction-log: ok";

  // "@blocked" stands for a path below a regular file, whose error quotes it.
  it.each([
    ["a friction id argument", ["rm", HOSTILE], 2],
    ["a failed search", ["search", `"${HOSTILE}`], 1],
    ["a failed list", ["list", "--age", HOSTILE], 1],
    [
      "an unreadable window",
      ["digest", "--group-by", "tool", "--last", HOSTILE],
      1,
    ],
    ["a failed log", ["log", "--title", "t", "--db", "@blocked"], 1],
    ["a failed bilanz", ["bilanz", "--session", HOSTILE], 1],
    ["a failed rm", ["rm", "1", "--db", "@blocked"], 1],
    [
      "a failed update",
      ["update", "1", "--status", "open", "--db", "@blocked"],
      1,
    ],
    ["a failed export", ["export", "--db", "@blocked"], 1],
    [
      "a failed init",
      ["init", "--yes", "--sink", "linear", "--config", "@blocked"],
      1,
    ],
    ["a failed import", ["import", "@blocked"], 1],
  ] as Array<[string, string[], number]>)(
    "%s is printed on one escaped line",
    (_name, args, status) => {
      const blocker = join(dir, "blocker");
      writeFileSync(blocker, "not a directory");
      const full = args.map((a) =>
        a === "@blocked" ? join(blocker, HOSTILE, "f") : a,
      );
      const db = full.includes("--db") ? [] : ["--db", join(dir, "esc.db")];
      // init takes no --db.
      const r = cli(full[0] === "init" ? full : [...full, ...db]);
      expect(r.status).toBe(status);
      const lines = expectNoRawControl(r.stderr).filter((l) => l !== "");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(ESCAPED);
      expectNoSpoofedStatusLine(r.stderr);
    },
    REAL_PROCESS_TEST_MS,
  );

  it.each([
    ["digest", ["digest", "--group-by", "tool", "--last", "soon"], "--last"],
    ["list", ["list", "--age", "soon"], "--age"],
  ] as Array<[string, string[], string]>)(
    "%s names its own flag for an invalid span",
    (_name, args, flag) => {
      const r = cli([...args, "--db", join(dir, "span.db")]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`invalid ${flag} "soon"`);
      // The command prints its own error, so the message's `friction-log:`
      // prefix appears once: an uncaught error reached the top-level handler,
      // which added a prefix of its own.
      expect((r.stderr.match(/friction-log:/g) ?? []).length).toBe(1);
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "sync-export and export print their paths escaped",
    () => {
      const out = join(dir, `sync${ESC}.json`);
      const configPath = join(dir, "sync-success.yml");
      writeFileSync(
        configPath,
        `sync_export:\n  path: ${JSON.stringify(out)}\n  origin: ${JSON.stringify(`me${ESC}`)}\n`,
      );
      const db = join(dir, "sync.db");
      const sync = cli(["sync-export", "--config", configPath, "--db", db]);
      expect(sync.status).toBe(0);
      expectNoRawControl(sync.stderr);
      expect(sync.stderr).toContain("origin=me\\x1b)");
      expect(sync.stderr).toContain("sync\\x1b.json");

      const exported = cli([
        "export",
        "--out",
        join(dir, `exp${ESC}.json`),
        "--db",
        db,
      ]);
      expect(exported.status).toBe(0);
      expectNoRawControl(exported.stderr);
      expect(exported.stderr).toContain("exp\\x1b.json");
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "init prints the Stop-hook path and its next steps escaped",
    () => {
      const claudeHome = join(dir, `claude${ESC}home`);
      mkdirSync(claudeHome, { recursive: true });
      writeFileSync(join(claudeHome, "settings.json"), "{}");
      const r = cli(
        [
          "init",
          "--yes",
          "--sink",
          "markdown-file",
          "--install-stop-hook",
          "--config",
          join(dir, "hook-config.yml"),
          "--sync-export-path",
          join(dir, `peer${ESC}out.json`),
          "--sync-export-origin",
          `or${ESC}igin`,
        ],
        { env: { CLAUDE_HOME: claudeHome } },
      );
      expect(r.status).toBe(0);
      expectNoRawControl(r.stdout);
      expect(r.stdout).toContain("init: Stop-hook installed at ");
      expect(r.stdout.split("claude\\x1bhome")).toHaveLength(3);
      expect(r.stdout).toContain("origin=or\\x1bigin");
      expect(r.stdout).toContain("peer\\x1bout.json");
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "init prints a rejected prompt answer escaped",
    () => {
      const r = cli(["init", "--config", join(dir, "prompt-config.yml")], {
        input: `no${ESC}pe\n`,
        env: { CLAUDE_HOME: join(dir, "no-claude") },
      });
      expect(r.status).toBe(0);
      expectNoRawControl(r.stderr);
      expect(r.stderr).toContain('(invalid choice "no\\x1bpe"');
    },
    REAL_PROCESS_TEST_MS,
  );
});
