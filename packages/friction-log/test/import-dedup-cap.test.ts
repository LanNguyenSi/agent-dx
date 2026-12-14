import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runImport } from "../src/commands/import.js";
import { FrictionDb, MAX_LIST_LIMIT } from "../src/db.js";

let workDir: string;
let dbPath: string;
// Point runImport's write-through at a config that does not exist so it
// cannot pick up a host config.yml with sync_export configured and try to
// write outside the scratch directory.
let noConfig: string;

// Belt and suspenders next to the missing configPath: neutralize the
// FRICTION_LOG_SYNC_EXPORT_* env overrides too.
const SYNC_EXPORT_ENV_KEYS = [
  "FRICTION_LOG_SYNC_EXPORT_PATH",
  "FRICTION_LOG_SYNC_EXPORT_ORIGIN",
] as const;
let savedSyncExportEnv: Record<string, string | undefined>;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "fl-dedup-cap-"));
  dbPath = join(workDir, "db.sqlite");
  noConfig = join(workDir, "no-config.yml");
  savedSyncExportEnv = {};
  for (const k of SYNC_EXPORT_ENV_KEYS) {
    savedSyncExportEnv[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
  for (const k of SYNC_EXPORT_ENV_KEYS) {
    if (savedSyncExportEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedSyncExportEnv[k];
  }
});

function writeNote(
  dir: string,
  name: string,
  title: string,
  capturedAt: string,
): void {
  writeFileSync(
    join(dir, name),
    `---\ntitle: ${title}\ntool_surface: mcp:test\ncaptured_at: ${capturedAt}\n---\nbody for ${title}\n`,
  );
}

describe("FrictionDb.importHashes", () => {
  it("is empty when there are no frictions", () => {
    const db = new FrictionDb(":memory:");
    try {
      expect(db.importHashes()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("returns only import-hash tags carried by import-sourced frictions", () => {
    const db = new FrictionDb(":memory:");
    try {
      const imp = db.insertFriction({ title: "imp", source: "import" });
      db.addTag(imp.id, "import-hash:aaa");
      db.addTag(imp.id, "imported-from:a.md");
      // The prefix is matched exactly, not with LIKE: SQLite's LIKE ignores
      // case, so a hand-written `Import-Hash:` tag on an import row would
      // otherwise be sliced and added to the dedup set as if import had
      // written it.
      db.addTag(imp.id, "Import-Hash:aaa");
      db.addTag(imp.id, "IMPORT-HASH:");
      db.addTag(imp.id, "import-hash");
      // A non-import row that happens to carry an import-hash tag is not
      // counted, exactly as the old capped read (which filtered on
      // source='import') behaved.
      const man = db.insertFriction({ title: "man", source: "manual" });
      db.addTag(man.id, "import-hash:zzz");
      const scan = db.insertFriction({ title: "scan", source: "scan" });
      db.addTag(scan.id, "import-hash:yyy");
      // An import row with no hash tag contributes nothing.
      db.insertFriction({ title: "no-tags", source: "import" });

      expect(db.importHashes().sort()).toEqual(["import-hash:aaa"]);
    } finally {
      db.close();
    }
  });
});

describe("runImport dedup past the row cap", () => {
  it("skips an old note even after 10000 newer import rows, and still imports a new one", () => {
    const importDir = join(workDir, "memory");
    mkdirSync(importDir, { recursive: true });
    writeNote(importDir, "old.md", "the old note", "2000-01-01T00:00:00.000Z");

    const first = runImport({
      format: "markdown-frontmatter",
      path: importDir,
      dbPath,
      configPath: noConfig,
    });
    expect(first.imported).toBe(1);
    expect(first.skipped).toBe(0);

    // Bulk-insert 10000 NEWER import frictions, each with a distinct
    // import-hash tag, in one transaction through a raw handle. The old
    // note's captured_at is far older, so a capped (newest-first,
    // MAX_LIST_LIMIT rows) dedup read would never see its hash and a
    // re-import would duplicate it. The uncapped importHashes() read does.
    const raw = new Database(dbPath);
    try {
      const insFriction = raw.prepare(
        `INSERT INTO frictions (title, captured_at, source) VALUES (?, ?, 'import')`,
      );
      const insTag = raw.prepare(
        `INSERT INTO tags (friction_id, tag) VALUES (?, ?)`,
      );
      const baseMs = Date.UTC(2020, 0, 1);
      const bulk = raw.transaction((count: number) => {
        for (let i = 0; i < count; i++) {
          const capturedAt = new Date(baseMs + i * 1000).toISOString();
          const res = insFriction.run(`bulk ${i}`, capturedAt);
          insTag.run(Number(res.lastInsertRowid), `import-hash:bulk${i}`);
        }
      });
      bulk(10_000);
    } finally {
      raw.close();
    }

    const db = new FrictionDb(dbPath);
    try {
      // The old note plus the 10000 bulk rows: well past MAX_LIST_LIMIT.
      expect(db.importHashes()).toHaveLength(MAX_LIST_LIMIT + 1);
    } finally {
      db.close();
    }

    // Re-import the SAME note: deduped via the uncapped read.
    const again = runImport({
      format: "markdown-frontmatter",
      path: importDir,
      dbPath,
      configPath: noConfig,
    });
    expect(again.imported).toBe(0);
    expect(again.skipped).toBe(1);

    // Control: a genuinely new note still imports despite the cap.
    writeNote(
      importDir,
      "new.md",
      "a genuinely new note",
      "2000-01-02T00:00:00.000Z",
    );
    const withNew = runImport({
      format: "markdown-frontmatter",
      path: importDir,
      dbPath,
      configPath: noConfig,
    });
    expect(withNew.imported).toBe(1);
    expect(withNew.skipped).toBe(1);
  }, 15_000);
});
