import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";

import { runDigest, formatDigest } from "../src/commands/digest.js";
import { runExport } from "../src/commands/export.js";
import { runLog } from "../src/commands/log.js";
import { runSearch } from "../src/commands/search.js";
import { FrictionDb } from "../src/db.js";

const PKG = join(import.meta.dirname, "..");

let workDir: string;
let dbPath: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "friction-log-m3-"));
  dbPath = join(workDir, "db.sqlite");
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

const V1_SCHEMA = `
      CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        project_paths TEXT,
        transcript_path TEXT,
        adapter TEXT NOT NULL
      );
      CREATE TABLE frictions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT REFERENCES sessions(id),
        tool_surface TEXT,
        title TEXT NOT NULL,
        description TEXT,
        captured_at TEXT NOT NULL,
        severity TEXT,
        category TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        recurrence_of_id INTEGER REFERENCES frictions(id),
        source TEXT NOT NULL CHECK(source IN ('scan','manual','import'))
      );
      CREATE VIRTUAL TABLE frictions_fts USING fts5(title, description, content='frictions', content_rowid='id');
      CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, friction_id INTEGER NOT NULL REFERENCES frictions(id), sink_name TEXT NOT NULL, sink_target TEXT, external_ref TEXT, created_at TEXT NOT NULL, pr_url TEXT, resolution_status TEXT);
      CREATE TABLE tags (friction_id INTEGER NOT NULL REFERENCES frictions(id), tag TEXT NOT NULL, PRIMARY KEY(friction_id, tag));
`;

describe("schema v2 migration", () => {
  it("enforces the severity CHECK constraint via the new table", () => {
    const db = new FrictionDb(dbPath);
    try {
      expect(() =>
        db.insertFriction({
          title: "bad severity",
          source: "manual",
          // bypass the type system to simulate a caller skipping commander validation
          severity: "super-critical" as unknown as "critical",
        }),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it("migrates an existing v1 db with a rogue severity to v2 without losing rows", () => {
    // Build a v1-shaped db manually, seed a rogue severity, then open it with
    // FrictionDb so the v2 migration runs.
    const raw = new Database(dbPath);
    raw.exec(`${V1_SCHEMA}
      INSERT INTO schema_version (version, applied_at) VALUES (1, '2026-01-01T00:00:00Z');
      INSERT INTO frictions (title, captured_at, severity, source) VALUES ('ok row', '2026-05-01T00:00:00Z', 'high', 'manual');
      INSERT INTO frictions (title, captured_at, severity, source) VALUES ('rogue row', '2026-05-02T00:00:00Z', 'super-critical', 'manual');
      -- Seed incoming FK rows. The v2 migration drops the frictions table;
      -- without an explicit foreign_keys = OFF the DROP would fail with
      -- "FOREIGN KEY constraint failed" because tasks/tags reference it.
      INSERT INTO tasks (friction_id, sink_name, created_at) VALUES (1, 'markdown-file', '2026-05-01T01:00:00Z');
      INSERT INTO tags (friction_id, tag) VALUES (1, 'urgent');
    `);
    raw.close();

    const db = new FrictionDb(dbPath);
    try {
      expect(db.schemaVersion()).toBe(3);
      const rows = db.listFrictions();
      expect(rows).toHaveLength(2);
      const rogue = rows.find((r) => r.title === "rogue row");
      expect(rogue?.severity).toBeNull();
      // FTS rebuild must have picked up both rows.
      expect(db.searchFrictions("rogue").map((f) => f.id)).toEqual([rogue!.id]);
      // Incoming FK rows must have survived the table swap.
      const ok = rows.find((r) => r.title === "ok row")!;
      expect(db.listTasksForFriction(ok.id)).toHaveLength(1);
      expect(db.tagsFor(ok.id)).toEqual(["urgent"]);
    } finally {
      db.close();
    }
  });

  it("re-enables foreign_keys after migration and rejects orphan task inserts", () => {
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        project_paths TEXT,
        transcript_path TEXT,
        adapter TEXT NOT NULL
      );
      CREATE TABLE frictions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT REFERENCES sessions(id),
        tool_surface TEXT,
        title TEXT NOT NULL,
        description TEXT,
        captured_at TEXT NOT NULL,
        severity TEXT,
        category TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        recurrence_of_id INTEGER REFERENCES frictions(id),
        source TEXT NOT NULL CHECK(source IN ('scan','manual','import'))
      );
      CREATE VIRTUAL TABLE frictions_fts USING fts5(title, description, content='frictions', content_rowid='id');
      CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, friction_id INTEGER NOT NULL REFERENCES frictions(id), sink_name TEXT NOT NULL, sink_target TEXT, external_ref TEXT, created_at TEXT NOT NULL, pr_url TEXT, resolution_status TEXT);
      CREATE TABLE tags (friction_id INTEGER NOT NULL REFERENCES frictions(id), tag TEXT NOT NULL, PRIMARY KEY(friction_id, tag));
      INSERT INTO schema_version (version, applied_at) VALUES (1, '2026-01-01T00:00:00Z');
      INSERT INTO frictions (title, captured_at, source) VALUES ('seed', '2026-05-01T00:00:00Z', 'manual');
    `);
    raw.close();
    const db = new FrictionDb(dbPath);
    try {
      expect(() =>
        db.insertTask({ frictionId: 99999, sinkName: "markdown-file" }),
      ).toThrow(/FOREIGN KEY/i);
    } finally {
      db.close();
    }
  });
});

describe("schema v3: the recurrence lookup index", () => {
  // Opens the store from a process of its own, the way two commands started at
  // the same time do, and says when it is about to.
  function openInChild(): { ready: Promise<void>; done: Promise<string> } {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        "const { FrictionDb } = await import(process.argv[1]); process.stdout.write('ready\\n'); new FrictionDb(process.argv[2]).close();",
        pathToFileURL(join(PKG, "src", "db.ts")).href,
        dbPath,
      ],
      { cwd: PKG, timeout: 20_000 },
    );
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += String(d)));
    return {
      ready: new Promise((resolve) => {
        child.stdout.once("data", () => resolve());
        child.once("close", () => resolve());
      }),
      done: new Promise((resolve) => {
        child.once("close", (code) => resolve(`exit ${code} ${stderr}`.trim()));
      }),
    };
  }

  /** The statement the lookup of `insertFriction` really prepares. */
  function lookupSql(db: FrictionDb): string {
    const prepare = vi.spyOn(Database.prototype, "prepare");
    try {
      db.insertFriction({ title: "seed", source: "manual" });
      const sql = prepare.mock.calls
        .map(([text]) => String(text))
        .find((text) => text.includes("recurrence_of_id IS NULL"));
      expect(sql).toBeDefined();
      return sql!;
    } finally {
      prepare.mockRestore();
    }
  }

  it("opens an up-to-date store while another connection holds the write lock", () => {
    new FrictionDb(dbPath).close();
    const holder = new Database(dbPath);
    try {
      holder.exec("BEGIN IMMEDIATE");
      const db = new FrictionDb(dbPath);
      try {
        expect(db.listFrictions()).toEqual([]);
      } finally {
        db.close();
      }
    } finally {
      holder.close();
    }
  }, 20_000);

  it.each([
    {
      from: 1,
      makeOld: () => {
        const raw = new Database(dbPath);
        raw.exec(`${V1_SCHEMA}
          INSERT INTO schema_version (version, applied_at) VALUES (1, '2026-01-01T00:00:00Z');
        `);
        raw.close();
      },
    },
    {
      from: 2,
      makeOld: () => {
        new FrictionDb(dbPath).close();
        const raw = new Database(dbPath);
        raw.exec(`
          DROP INDEX idx_frictions_recurrence_root;
          DELETE FROM schema_version WHERE version = 3;
        `);
        raw.close();
      },
    },
  ])(
    "two processes opening a version $from database both succeed and the lookup uses the index",
    async ({ makeOld }) => {
      makeOld();
      const holder = new Database(dbPath);
      try {
        holder.pragma("journal_mode = WAL");
        // With the write lock held, both processes read the old version before
        // either of them can migrate.
        holder.exec("BEGIN IMMEDIATE");
        const children = [openInChild(), openInChild()];
        await Promise.all(children.map((c) => c.ready));
        await new Promise((resolve) => setTimeout(resolve, 500));
        holder.exec("COMMIT");
        expect(await Promise.all(children.map((c) => c.done))).toEqual([
          "exit 0",
          "exit 0",
        ]);

        const db = new FrictionDb(dbPath);
        // A new connection: the holder read the schema before the migration.
        const reader = new Database(dbPath);
        try {
          expect(db.schemaVersion()).toBe(3);
          const plan = reader
            .prepare(`EXPLAIN QUERY PLAN ${lookupSql(db)}`)
            .all({ title: "seed", toolSurface: null }) as Array<{
            detail: string;
          }>;
          expect(plan.map((row) => row.detail)).toEqual([
            expect.stringContaining(
              "idx_frictions_recurrence_root (title=? AND <expr>=?)",
            ),
          ]);
        } finally {
          reader.close();
          db.close();
        }
      } finally {
        holder.close();
      }
    },
    40_000,
  );
});

describe("recurrence_of_id auto-link", () => {
  it("auto-links a second insert with same tool+title to the first", () => {
    const db = new FrictionDb(dbPath);
    try {
      const first = db.insertFriction({
        title: "tasks_list overflow",
        toolSurface: "mcp:agent-tasks/tasks_list",
        source: "manual",
      });
      const second = db.insertFriction({
        title: "tasks_list overflow",
        toolSurface: "mcp:agent-tasks/tasks_list",
        source: "manual",
      });
      expect(first.recurrenceOfId).toBeNull();
      expect(second.recurrenceOfId).toBe(first.id);
    } finally {
      db.close();
    }
  });

  it("does not link when tool differs or title differs", () => {
    const db = new FrictionDb(dbPath);
    try {
      const a = db.insertFriction({
        title: "t",
        toolSurface: "x",
        source: "manual",
      });
      const b = db.insertFriction({
        title: "t",
        toolSurface: "y",
        source: "manual",
      });
      const c = db.insertFriction({
        title: "u",
        toolSurface: "x",
        source: "manual",
      });
      expect(b.recurrenceOfId).toBeNull();
      expect(c.recurrenceOfId).toBeNull();
      expect(a.recurrenceOfId).toBeNull();
    } finally {
      db.close();
    }
  });

  it("always links new recurrences to the root, not to intermediate children", () => {
    const db = new FrictionDb(dbPath);
    try {
      const root = db.insertFriction({
        title: "x",
        toolSurface: "t",
        source: "manual",
      });
      const child1 = db.insertFriction({
        title: "x",
        toolSurface: "t",
        source: "manual",
      });
      const child2 = db.insertFriction({
        title: "x",
        toolSurface: "t",
        source: "manual",
      });
      expect(child1.recurrenceOfId).toBe(root.id);
      expect(child2.recurrenceOfId).toBe(root.id);
    } finally {
      db.close();
    }
  });

  it("does not auto-link to a resolved root (only open roots count)", () => {
    const db = new FrictionDb(dbPath);
    try {
      const root = db.insertFriction({
        title: "fixed-once",
        toolSurface: "t",
        source: "manual",
      });
      db.updateFrictionStatus(root.id, "resolved");
      const fresh = db.insertFriction({
        title: "fixed-once",
        toolSurface: "t",
        source: "manual",
      });
      expect(fresh.recurrenceOfId).toBeNull();
    } finally {
      db.close();
    }
  });

  it("honors an explicit --recurrence-of override even when none would auto-match", () => {
    const db = new FrictionDb(dbPath);
    try {
      const root = db.insertFriction({ title: "root", source: "manual" });
      const child = db.insertFriction({
        title: "completely unrelated",
        source: "manual",
        recurrenceOfId: root.id,
      });
      expect(child.recurrenceOfId).toBe(root.id);
    } finally {
      db.close();
    }
  });
});

describe("log --recurrence-of validation", () => {
  it("rejects --recurrence-of pointing at a nonexistent friction", () => {
    expect(() =>
      runLog({
        title: "x",
        recurrenceOfId: 9999,
        dbPath,
      }),
    ).toThrow(/does not match any friction/);
  });
});

describe("search command", () => {
  function seed(): void {
    const db = new FrictionDb(dbPath);
    try {
      db.insertFriction({
        title: "tasks_list overflow",
        description: "149kB blob from agent-tasks",
        toolSurface: "mcp:agent-tasks/tasks_list",
        category: "output-overflow",
        source: "manual",
      });
      db.insertFriction({
        title: "JWT 401 from gh-token",
        description: "short window, skew kills it",
        toolSurface: "gh-token.sh",
        category: "tool-error",
        source: "manual",
      });
      db.insertFriction({
        title: "opencode TUI blank",
        description: "dlopen of ld-linux fails on alpine",
        toolSurface: "docker/opencode",
        category: "tool-error",
        source: "scan",
      });
    } finally {
      db.close();
    }
  }

  it("finds frictions by FTS5 MATCH on title", () => {
    seed();
    const out = runSearch({ query: "tasks_list", dbPath });
    expect(out.frictions).toHaveLength(1);
    expect(out.frictions[0].title).toContain("tasks_list");
  });

  it("finds frictions by FTS5 MATCH on description", () => {
    seed();
    const out = runSearch({ query: "dlopen", dbPath });
    expect(out.frictions).toHaveLength(1);
    expect(out.frictions[0].title).toContain("opencode TUI");
  });

  it("combines FTS match with structured filters", () => {
    seed();
    // "overflow OR JWT" matches f1 (title "...overflow") and f2 (title "JWT ...").
    // source=manual is true for both, so both come back; the scan-sourced
    // "opencode TUI blank" never enters the result even though it lexically
    // wouldn't match the query anyway.
    const out = runSearch({
      query: "overflow OR JWT",
      dbPath,
      source: "manual",
    });
    const titles = out.frictions.map((f) => f.title).sort();
    expect(titles).toEqual(["JWT 401 from gh-token", "tasks_list overflow"]);
  });

  it("rejects an empty query", () => {
    expect(() => runSearch({ query: "   ", dbPath })).toThrow(/empty/);
  });

  it("wraps FTS5 syntax errors in a friendlier message", () => {
    seed();
    // Unbalanced quote in an FTS5 phrase surfaces as a SQLite parser error;
    // the search command should hide the raw SQLite message behind a hint.
    expect(() => runSearch({ query: '"unterminated', dbPath })).toThrow(
      /invalid FTS5 query/,
    );
  });
});

describe("digest command", () => {
  function seedForDigest(): void {
    const db = new FrictionDb(dbPath);
    try {
      const a = db.insertFriction({
        title: "a",
        toolSurface: "tool-x",
        category: "cat1",
        severity: "high",
        source: "manual",
      });
      db.insertFriction({
        title: "a",
        toolSurface: "tool-x",
        category: "cat1",
        severity: "high",
        source: "manual",
      });
      db.insertFriction({
        title: "b",
        toolSurface: "tool-x",
        category: "cat2",
        severity: "medium",
        source: "scan",
      });
      db.insertFriction({
        title: "c",
        toolSurface: "tool-y",
        category: "cat2",
        severity: "low",
        source: "manual",
      });
      // Mark one filed to make open-vs-filed ratio non-trivial.
      db.updateFrictionStatus(a.id, "filed");
      db.insertTask({
        frictionId: a.id,
        sinkName: "markdown-file",
        sinkTarget: "/tmp/x.md",
      });
    } finally {
      db.close();
    }
  }

  it("groups by tool, sorted by count desc", () => {
    seedForDigest();
    const out = runDigest({ groupBy: "tool", dbPath });
    expect(out.rows.map((r) => r.group)).toEqual(["tool-x", "tool-y"]);
    expect(out.rows[0].total).toBe(3);
    expect(out.rows[1].total).toBe(1);
  });

  it("groups by category and surfaces open vs filed counts", () => {
    seedForDigest();
    const out = runDigest({ groupBy: "category", dbPath });
    const cat1 = out.rows.find((r) => r.group === "cat1")!;
    expect(cat1.total).toBe(2);
    expect(cat1.filed).toBe(1);
    expect(cat1.open).toBe(1);
    expect(cat1.recurrences).toBe(1);
  });

  it("groups by severity and source", () => {
    seedForDigest();
    const bySev = runDigest({ groupBy: "severity", dbPath });
    expect(bySev.rows.map((r) => r.group).sort()).toEqual([
      "high",
      "low",
      "medium",
    ]);
    const bySrc = runDigest({ groupBy: "source", dbPath });
    expect(bySrc.rows.map((r) => r.group).sort()).toEqual(["manual", "scan"]);
  });

  it("renders a non-empty digest as a table when there are rows", () => {
    seedForDigest();
    const out = runDigest({ groupBy: "tool", dbPath });
    const rendered = formatDigest(out);
    expect(rendered).toContain("digest by tool");
    expect(rendered).toContain("tool-x");
    expect(rendered).toContain("open%");
  });

  it("reports a no-rows message when nothing matches the window", () => {
    const db = new FrictionDb(dbPath);
    try {
      // Backdate the only friction so a fresh `--last 1h` window excludes it.
      db.insertFriction({
        title: "ancient",
        toolSurface: "t",
        source: "manual",
        capturedAt: "2020-01-01T00:00:00.000Z",
      });
    } finally {
      db.close();
    }
    const out = runDigest({ groupBy: "tool", last: "1h", dbPath });
    expect(formatDigest(out)).toContain("no frictions match");
  });
});

describe("export command", () => {
  function seedForExport(): void {
    const db = new FrictionDb(dbPath);
    try {
      const f = db.insertFriction({
        title: 'has, comma "and" quotes',
        description: "line one\nline two",
        toolSurface: "tool",
        category: "cat",
        severity: "medium",
        source: "manual",
      });
      db.addTag(f.id, "urgent");
      db.addTag(f.id, "audit");
    } finally {
      db.close();
    }
  }

  it("exports json with all fields and tags", () => {
    seedForExport();
    const out = runExport({ format: "json", dbPath });
    const parsed = JSON.parse(out.rendered) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0].title).toBe('has, comma "and" quotes');
    expect(parsed[0].tags).toEqual(["audit", "urgent"]);
    expect(parsed[0].source).toBe("manual");
  });

  it("exports csv with quoted cells and pipe-joined tags", () => {
    seedForExport();
    const out = runExport({ format: "csv", dbPath });
    // Avoid splitting on \n: the description cell legitimately contains a
    // newline that the CSV quoting preserves inside a single record.
    expect(out.rendered.startsWith("id,sessionId,toolSurface,title")).toBe(
      true,
    );
    expect(out.rendered).toContain('"has, comma ""and"" quotes"');
    expect(out.rendered).toContain('"line one\nline two"');
    expect(out.rendered).toContain("audit|urgent");
  });

  // CSV formula-injection guard: a cell that begins with a formula trigger gets
  // a leading apostrophe so a spreadsheet that opens the export evaluates it as
  // text, not a formula. One row per trigger, plus `-` (not a trigger, so not
  // prefixed) and the pipe-joined tags column (prefixed by its first tag, and
  // left alone when it is safe). The same rule applies to every piece after an
  // inner `;`, because a reader whose list separator is `;` evaluates what
  // follows the split; a piece led by a space is no more a trigger than a cell
  // led by a space is, so `a; =x` stays as it is.
  interface CsvPrefixRow {
    label: string;
    title: string;
    tags: string[];
    contains: string;
    notContains?: string;
  }
  it.each([
    {
      label: "= is prefixed",
      title: "=SUM",
      tags: [],
      contains: "'=SUM",
    },
    {
      label: "+ is prefixed",
      title: "+A1",
      tags: [],
      contains: "'+A1",
    },
    {
      label: "@ is prefixed",
      title: "@cmd",
      tags: [],
      contains: "'@cmd",
    },
    {
      label: "TAB is prefixed",
      title: "\tTabbed",
      tags: [],
      contains: "'\tTabbed",
    },
    {
      label: "CR is prefixed",
      title: "\rCarriage",
      tags: [],
      contains: "'\rCarriage",
    },
    {
      label: "- is not prefixed",
      title: "-keep",
      tags: [],
      contains: "-keep",
      notContains: "'-keep",
    },
    {
      label: "a negative number is not prefixed",
      title: "-1",
      tags: [],
      contains: "-1",
      notContains: "'-1",
    },
    {
      label: "= after an inner ; is prefixed",
      title: "a;=cmd",
      tags: [],
      contains: "a;'=cmd",
    },
    {
      label: "+ after an inner ; is prefixed",
      title: "a;+1",
      tags: [],
      contains: "a;'+1",
    },
    {
      label: "@ after an inner ; is prefixed",
      title: "a;@x",
      tags: [],
      contains: "a;'@x",
    },
    {
      label: "TAB after an inner ; is prefixed",
      title: "a;\tb",
      tags: [],
      contains: "a;'\tb",
    },
    {
      label: "; alone changes nothing",
      title: "a;;b",
      tags: [],
      contains: "a;;b",
      notContains: "';",
    },
    {
      label: "a piece led by a space is not prefixed",
      title: "a; =x",
      tags: [],
      contains: "a; =x",
      notContains: "a;'",
    },
    {
      label: "- after an inner ; is not prefixed",
      title: "a;-1",
      tags: [],
      contains: "a;-1",
      notContains: "a;'",
    },
    {
      label: "a leading trigger and an inner trigger are both prefixed",
      title: "=a;+b",
      tags: [],
      contains: "'=a;'+b",
    },
    {
      label: "an inner trigger plus a comma and a quote is quoted",
      title: 'a;=b,"c',
      tags: [],
      contains: '"a;\'=b,""c"',
    },
    {
      label: "a leading trigger, an inner trigger and a comma are quoted once",
      title: "=x;+y,z",
      tags: [],
      contains: "\"'=x;'+y,z\"",
    },
    {
      label: "a pipe-joined tags cell is prefixed",
      title: "note",
      tags: ["+a", "b"],
      contains: "'+a|b",
    },
    {
      label: "a pipe-joined tags cell is prefixed after an inner ;",
      title: "note",
      tags: ["a;@b"],
      contains: "a;'@b",
    },
    {
      label: "a safe pipe-joined tags cell is not prefixed",
      title: "note",
      tags: ["audit", "urgent"],
      contains: "audit|urgent",
      notContains: "'audit",
    },
  ] satisfies CsvPrefixRow[])(
    "csv guards the formula prefix: $label",
    (row) => {
      const db = new FrictionDb(dbPath);
      try {
        const f = db.insertFriction({ title: row.title, source: "manual" });
        for (const t of row.tags) db.addTag(f.id, t);
      } finally {
        db.close();
      }
      const csv = runExport({ format: "csv", dbPath }).rendered;
      expect(csv).toContain(row.contains);
      if (row.notContains !== undefined) {
        expect(csv).not.toContain(row.notContains);
      }
    },
  );

  it("exports markdown with id-prefixed section headings", () => {
    seedForExport();
    const out = runExport({ format: "md", dbPath });
    expect(out.rendered).toMatch(/^# friction-log export \(1 records\)/);
    expect(out.rendered).toContain("## #1: has, comma");
  });

  it("writes to --out file when provided and reports record count via stderr-style return", () => {
    seedForExport();
    const outPath = join(workDir, "frictions.json");
    const out = runExport({ format: "json", out: outPath, dbPath });
    expect(out.out).toBe(outPath);
    expect(out.count).toBe(1);
    const onDisk = readFileSync(outPath, "utf8");
    expect(onDisk).toContain('"title": "has, comma');
  });

  it("honors filter combinators and --query FTS", () => {
    const db = new FrictionDb(dbPath);
    try {
      db.insertFriction({
        title: "alpha",
        toolSurface: "tool-a",
        source: "manual",
      });
      db.insertFriction({
        title: "bravo",
        toolSurface: "tool-b",
        source: "scan",
      });
    } finally {
      db.close();
    }
    const onlyAlpha = runExport({ format: "json", query: "alpha", dbPath });
    expect((JSON.parse(onlyAlpha.rendered) as unknown[]).length).toBe(1);
    const onlyManual = runExport({ format: "json", source: "manual", dbPath });
    expect((JSON.parse(onlyManual.rendered) as unknown[]).length).toBe(1);
  });
});
