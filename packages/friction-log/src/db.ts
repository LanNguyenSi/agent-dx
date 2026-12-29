import Database from "better-sqlite3";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
} from "node:fs";
import { dirname } from "node:path";
import type {
  Friction,
  FrictionSource,
  FrictionStatus,
  Severity,
  Session,
  Task,
} from "./types.js";

const MIGRATIONS: Array<{ version: number; sql: string }> = [
  {
    version: 3,
    sql: `
      -- The index for findRecurrenceRoot. The lookup compares
      -- coalesce(tool_surface, ''), so the index has to carry that expression:
      -- a plain (title, tool_surface) index is not used for it. A migration
      -- that recreates the frictions table has to create this index again.
      CREATE INDEX idx_frictions_recurrence_root
        ON frictions(title, coalesce(tool_surface, ''), captured_at)
        WHERE status = 'open' AND recurrence_of_id IS NULL;
    `,
  },
  {
    version: 2,
    sql: `
      -- Add a CHECK constraint on severity so the programmatic API matches
      -- the CLI's commander-choices validation. SQLite can't ALTER ADD
      -- CONSTRAINT, so we recreate the table. Pre-migration we normalize any
      -- rogue values to NULL so the copy doesn't fail.
      UPDATE frictions
         SET severity = NULL
       WHERE severity IS NOT NULL
         AND severity NOT IN ('low', 'medium', 'high', 'critical');

      CREATE TABLE frictions_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT REFERENCES sessions(id),
        tool_surface TEXT,
        title TEXT NOT NULL,
        description TEXT,
        captured_at TEXT NOT NULL,
        severity TEXT CHECK(severity IS NULL OR severity IN ('low', 'medium', 'high', 'critical')),
        category TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        recurrence_of_id INTEGER REFERENCES frictions(id),
        source TEXT NOT NULL CHECK(source IN ('scan', 'manual', 'import'))
      );

      INSERT INTO frictions_new
        (id, session_id, tool_surface, title, description, captured_at, severity, category, status, recurrence_of_id, source)
      SELECT id, session_id, tool_surface, title, description, captured_at, severity, category, status, recurrence_of_id, source
        FROM frictions;

      DROP TABLE frictions;
      ALTER TABLE frictions_new RENAME TO frictions;

      -- Indexes and FTS triggers were dropped with the old table; recreate them.
      CREATE INDEX idx_frictions_status ON frictions(status);
      CREATE INDEX idx_frictions_tool ON frictions(tool_surface);
      CREATE INDEX idx_frictions_category ON frictions(category);
      CREATE INDEX idx_frictions_captured ON frictions(captured_at);

      -- Rebuild the FTS5 shadow rows; the virtual table itself survives the
      -- DROP because it lives in a separate sqlite_master row, but its
      -- content reference is now stale, so refresh it.
      INSERT INTO frictions_fts(frictions_fts) VALUES ('rebuild');

      CREATE TRIGGER frictions_ai AFTER INSERT ON frictions BEGIN
        INSERT INTO frictions_fts(rowid, title, description)
        VALUES (new.id, new.title, coalesce(new.description, ''));
      END;

      CREATE TRIGGER frictions_ad AFTER DELETE ON frictions BEGIN
        INSERT INTO frictions_fts(frictions_fts, rowid, title, description)
        VALUES ('delete', old.id, old.title, coalesce(old.description, ''));
      END;

      CREATE TRIGGER frictions_au AFTER UPDATE ON frictions BEGIN
        INSERT INTO frictions_fts(frictions_fts, rowid, title, description)
        VALUES ('delete', old.id, old.title, coalesce(old.description, ''));
        INSERT INTO frictions_fts(rowid, title, description)
        VALUES (new.id, new.title, coalesce(new.description, ''));
      END;
    `,
  },
  {
    version: 1,
    sql: `
      CREATE TABLE schema_version (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );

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
        source TEXT NOT NULL CHECK(source IN ('scan', 'manual', 'import'))
      );

      CREATE INDEX idx_frictions_status ON frictions(status);
      CREATE INDEX idx_frictions_tool ON frictions(tool_surface);
      CREATE INDEX idx_frictions_category ON frictions(category);
      CREATE INDEX idx_frictions_captured ON frictions(captured_at);

      CREATE VIRTUAL TABLE frictions_fts USING fts5(
        title,
        description,
        content='frictions',
        content_rowid='id'
      );

      CREATE TRIGGER frictions_ai AFTER INSERT ON frictions BEGIN
        INSERT INTO frictions_fts(rowid, title, description)
        VALUES (new.id, new.title, coalesce(new.description, ''));
      END;

      CREATE TRIGGER frictions_ad AFTER DELETE ON frictions BEGIN
        INSERT INTO frictions_fts(frictions_fts, rowid, title, description)
        VALUES ('delete', old.id, old.title, coalesce(old.description, ''));
      END;

      CREATE TRIGGER frictions_au AFTER UPDATE ON frictions BEGIN
        INSERT INTO frictions_fts(frictions_fts, rowid, title, description)
        VALUES ('delete', old.id, old.title, coalesce(old.description, ''));
        INSERT INTO frictions_fts(rowid, title, description)
        VALUES (new.id, new.title, coalesce(new.description, ''));
      END;

      CREATE TABLE tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        friction_id INTEGER NOT NULL REFERENCES frictions(id),
        sink_name TEXT NOT NULL,
        sink_target TEXT,
        external_ref TEXT,
        created_at TEXT NOT NULL,
        pr_url TEXT,
        resolution_status TEXT
      );

      CREATE INDEX idx_tasks_friction ON tasks(friction_id);

      CREATE TABLE tags (
        friction_id INTEGER NOT NULL REFERENCES frictions(id),
        tag TEXT NOT NULL,
        PRIMARY KEY(friction_id, tag)
      );
    `,
  },
];

interface FrictionRow {
  id: number;
  session_id: string | null;
  tool_surface: string | null;
  title: string;
  description: string | null;
  captured_at: string;
  severity: string | null;
  category: string | null;
  status: string;
  recurrence_of_id: number | null;
  source: string;
}

interface TaskRow {
  id: number;
  friction_id: number;
  sink_name: string;
  sink_target: string | null;
  external_ref: string | null;
  created_at: string;
  pr_url: string | null;
  resolution_status: string | null;
}

interface SessionRow {
  id: string;
  started_at: string;
  ended_at: string | null;
  project_paths: string | null;
  transcript_path: string | null;
  adapter: string;
}

function rowToFriction(r: FrictionRow): Friction {
  return {
    id: r.id,
    sessionId: r.session_id,
    toolSurface: r.tool_surface,
    title: r.title,
    description: r.description,
    capturedAt: r.captured_at,
    severity: (r.severity as Severity | null) ?? null,
    category: r.category,
    status: r.status as FrictionStatus,
    recurrenceOfId: r.recurrence_of_id,
    source: r.source as FrictionSource,
  };
}

function rowToTask(r: TaskRow): Task {
  return {
    id: r.id,
    frictionId: r.friction_id,
    sinkName: r.sink_name,
    sinkTarget: r.sink_target,
    externalRef: r.external_ref,
    createdAt: r.created_at,
    prUrl: r.pr_url,
    resolutionStatus: r.resolution_status,
  };
}

function rowToSession(r: SessionRow): Session {
  return {
    id: r.id,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    projectPaths: r.project_paths
      ? (JSON.parse(r.project_paths) as string[])
      : null,
    transcriptPath: r.transcript_path,
    adapter: r.adapter,
  };
}

export interface InsertFrictionInput {
  sessionId?: string | null;
  toolSurface?: string | null;
  title: string;
  description?: string | null;
  capturedAt?: string;
  severity?: Severity | null;
  category?: string | null;
  source: FrictionSource;
  recurrenceOfId?: number | null;
  /** Insert without looking for an open root to link to. */
  skipRecurrenceLookup?: boolean;
}

export interface ListFrictionsFilter {
  status?: FrictionStatus;
  tool?: string;
  category?: string;
  source?: FrictionSource;
  sinceIso?: string;
  limit?: number;
}

/**
 * Hard upper bound on the rows any single capped read returns. `list`,
 * `search` and `export` clamp `--limit` to this; `sync-export` is the
 * uncapped dump. The CLI prints a stderr note when a requested `--limit`
 * exceeds it so a capped result is never silent.
 */
export const MAX_LIST_LIMIT = 10_000;

export type DigestGroupBy = "tool" | "category" | "severity" | "source";

export interface DigestRow {
  group: string;
  total: number;
  open: number;
  filed: number;
  resolved: number;
  wontfix: number;
  recurrences: number;
  avgHoursToTriage: number | null;
}

export interface InsertTaskInput {
  frictionId: number;
  sinkName: string;
  sinkTarget?: string | null;
  externalRef?: string | null;
  prUrl?: string | null;
  resolutionStatus?: string | null;
}

function isSymbolicLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    // The path disappeared between the refused open and this check, which is
    // the race every exclusive create has. SQLite then creates the file, the
    // same as any other process winning that race.
    return false;
  }
}

/**
 * Create the database file before SQLite is asked to open it, so a new store
 * is private from its first byte.
 *
 * Left to itself SQLite creates the file with the process umask (usually
 * `0644`) and its `-wal` and `-shm` companions copy the mode of the database
 * file, so a group-readable store is group-readable forever. An empty `0600`
 * file created here means SQLite opens an existing file instead of creating
 * one, and the companions come out `0600` too. A file that already exists
 * keeps the mode its owner gave it (nothing is widened, nothing is narrowed).
 *
 * The open is exclusive. `O_CREAT | O_EXCL` on a path whose final component is
 * a symlink already fails with `EEXIST` on both platforms whatever the link
 * points at, so the link is never opened here to create a file through it; the
 * `O_NOFOLLOW` flag is defence in depth for that same case, not what makes it
 * hold. The `EEXIST` is then examined by hand. A link whose target exists is
 * left exactly as a pre-existing file would be (SQLite opens the store through
 * the link, no mode change), because refusing it would break a db a user keeps
 * as a link into a synced directory. A link whose target does not exist is
 * refused by name, since that is the one case where following it would let a
 * new file be created wherever the link points. `EEXIST` for a real file means
 * somebody else created it first, which is fine: the bytes are SQLite's to
 * fill.
 */
function createDbFile(path: string): void {
  let fd: number;
  try {
    fd = openSync(
      path,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      if (isSymbolicLink(path)) {
        // A link whose target exists is a db the user already chose, so it is
        // left exactly as a pre-existing file would be: SQLite opens the store
        // through the link and the target keeps its mode. Only a link that
        // points to nothing is refused, since that is the one case where
        // following it would let SQLite create a new file at the target.
        if (existsSync(path)) return;
        throw new Error(
          `friction-log: cannot open the database file at ${path}: the path is a symbolic link that points to nothing (create the target first, or name the real file with --db or FRICTION_LOG_DB)`,
        );
      }
      return;
    }
    throw new Error(
      `friction-log: cannot create the database file at ${path}: ${(err as Error).message}`,
    );
  }
  closeSync(fd);
}

export class FrictionDb {
  private readonly db: Database.Database;

  constructor(path: string) {
    // An explicit empty or whitespace-only path is a mistake, never a
    // fallback: SQLite opens `""` as an anonymous temporary database, so the
    // writes would land somewhere the user did not choose.
    if (path !== ":memory:" && (path ?? "").trim() === "") {
      throw new Error(
        "friction-log: database path is empty (an explicit --db or dbPath must name a path; an empty FRICTION_LOG_DB counts as unset)",
      );
    }
    if (path !== ":memory:") {
      // Directories this creates are private too: a `0755` data directory
      // makes even a `0600` store listable by everyone who can read the home.
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      createDbFile(path);
    }
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.migrate();
  }

  /** The version on disk now, 0 for a database without the version table. */
  private appliedVersion(): number {
    const hasVersionTable = this.db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'`,
      )
      .get();
    return hasVersionTable ? this.schemaVersion() : 0;
  }

  private migrate(): void {
    const ordered = [...MIGRATIONS].sort((a, b) => a.version - b.version);
    for (const m of ordered) {
      if (m.version <= this.appliedVersion()) continue;
      // foreign_keys can only be toggled outside a transaction. Some
      // migrations (notably v2's DROP+RENAME on `frictions`) trip incoming
      // FKs from `tasks` and `tags`, so we drop enforcement, run the
      // migration, then re-enable and re-check before moving on.
      this.db.pragma("foreign_keys = OFF");
      try {
        // IMMEDIATE takes the write lock first, and the version is read again
        // under it: another process opening the same database can have applied
        // this migration since the check above.
        this.db
          .transaction(() => {
            if (m.version <= this.appliedVersion()) return;
            this.db.exec(m.sql);
            this.db
              .prepare(
                `INSERT INTO schema_version (version, applied_at) VALUES (?, ?)`,
              )
              .run(m.version, new Date().toISOString());
          })
          .immediate();
        const violations = this.db.pragma("foreign_key_check") as unknown[];
        if (violations.length > 0) {
          throw new Error(
            `friction-log: migration v${m.version} left orphan foreign keys: ${JSON.stringify(violations)}`,
          );
        }
      } finally {
        this.db.pragma("foreign_keys = ON");
      }
    }
  }

  schemaVersion(): number {
    const row = this.db
      .prepare(`SELECT MAX(version) AS v FROM schema_version`)
      .get() as { v: number | null } | undefined;
    return row?.v ?? 0;
  }

  upsertSession(s: Session): void {
    this.db
      .prepare(
        `INSERT INTO sessions (id, started_at, ended_at, project_paths, transcript_path, adapter)
         VALUES (@id, @startedAt, @endedAt, @projectPaths, @transcriptPath, @adapter)
         ON CONFLICT(id) DO UPDATE SET
           started_at = CASE WHEN sessions.adapter = 'import'
             THEN excluded.started_at ELSE sessions.started_at END,
           ended_at = excluded.ended_at,
           project_paths = excluded.project_paths,
           transcript_path = excluded.transcript_path,
           adapter = excluded.adapter`,
      )
      .run({
        id: s.id,
        startedAt: s.startedAt,
        endedAt: s.endedAt,
        projectPaths: s.projectPaths ? JSON.stringify(s.projectPaths) : null,
        transcriptPath: s.transcriptPath,
        adapter: s.adapter,
      });
  }

  /**
   * Create a minimal sessions row for `id` if none exists yet, so a friction
   * can reference a session that was never scanned: `log --session <id>` for a
   * live runtime session, `import` for the session a note names. `startedAt`
   * defaults to now, `adapter` to 'manual' (mirrors `frictions.source`).
   * A row that is not an `import` placeholder is left as it is. On a
   * placeholder, a `manual` call makes it a `manual` row that starts at the
   * time of the call, as if the import had not created it (see
   * getMostRecentSession); an `import` call keeps the earlier of the stored
   * start time and `startedAt`, and changes nothing without a `startedAt`.
   * A later `upsertSession` from `scan` does the same as the `manual` call,
   * with the metadata and the start time of the transcript.
   */
  ensureSession(
    id: string,
    opts: { startedAt?: string; adapter?: "manual" | "import" } = {},
  ): void {
    this.db
      .prepare(
        `INSERT INTO sessions (id, started_at, adapter)
         VALUES (@id, coalesce(@startedAt, @now), @adapter)
         ON CONFLICT(id) DO UPDATE SET
           adapter = excluded.adapter,
           started_at = CASE WHEN excluded.adapter = 'manual'
             THEN excluded.started_at
             ELSE min(sessions.started_at, coalesce(@startedAt, sessions.started_at)) END
           WHERE sessions.adapter = 'import'`,
      )
      .run({
        id,
        startedAt: opts.startedAt ?? null,
        now: new Date().toISOString(),
        adapter: opts.adapter ?? "manual",
      });
  }

  getSession(id: string): Session | null {
    const row = this.db
      .prepare(`SELECT * FROM sessions WHERE id = ?`)
      .get(id) as SessionRow | undefined;
    return row ? rowToSession(row) : null;
  }

  insertFriction(input: InsertFrictionInput): Friction {
    const capturedAt = input.capturedAt ?? new Date().toISOString();
    // recurrence_of_id semantics (M3 cheap rule): explicit value wins, else
    // auto-link to the oldest open root friction with the same tool_surface
    // and title. The chain always points to a root, so callers reading
    // recurrence_of_id see a stable parent.
    const recurrenceOfId =
      input.recurrenceOfId ??
      (input.skipRecurrenceLookup
        ? null
        : this.findRecurrenceRoot(input.toolSurface ?? null, input.title));
    const result = this.db
      .prepare(
        `INSERT INTO frictions
           (session_id, tool_surface, title, description, captured_at, severity, category, source, recurrence_of_id)
         VALUES (@sessionId, @toolSurface, @title, @description, @capturedAt, @severity, @category, @source, @recurrenceOfId)`,
      )
      .run({
        sessionId: input.sessionId ?? null,
        toolSurface: input.toolSurface ?? null,
        title: input.title,
        description: input.description ?? null,
        capturedAt,
        severity: input.severity ?? null,
        category: input.category ?? null,
        source: input.source,
        recurrenceOfId,
      });
    return this.getFriction(Number(result.lastInsertRowid))!;
  }

  findRecurrenceRoot(toolSurface: string | null, title: string): number | null {
    if (!title) return null;
    const row = this.db
      .prepare(
        `SELECT id FROM frictions
         WHERE status = 'open'
           AND recurrence_of_id IS NULL
           AND title = @title
           AND coalesce(tool_surface, '') = coalesce(@toolSurface, '')
         ORDER BY captured_at ASC
         LIMIT 1`,
      )
      .get({ title, toolSurface: toolSurface ?? null }) as
      { id: number } | undefined;
    return row?.id ?? null;
  }

  getFriction(id: number): Friction | null {
    const row = this.db
      .prepare(`SELECT * FROM frictions WHERE id = ?`)
      .get(id) as FrictionRow | undefined;
    return row ? rowToFriction(row) : null;
  }

  updateFrictionStatus(id: number, status: FrictionStatus): void {
    this.db
      .prepare(`UPDATE frictions SET status = ? WHERE id = ?`)
      .run(status, id);
  }

  deleteFriction(id: number): boolean {
    const tx = this.db.transaction((fid: number) => {
      this.db.prepare(`DELETE FROM tasks WHERE friction_id = ?`).run(fid);
      this.db.prepare(`DELETE FROM tags WHERE friction_id = ?`).run(fid);
      // Rows recorded as recurrences of this friction keep existing; only the
      // reference is cleared so the foreign key does not block the delete.
      this.db
        .prepare(
          `UPDATE frictions SET recurrence_of_id = NULL WHERE recurrence_of_id = ?`,
        )
        .run(fid);
      return (
        this.db.prepare(`DELETE FROM frictions WHERE id = ?`).run(fid).changes >
        0
      );
    });
    return tx(id);
  }

  findFrictionByTriple(
    sessionId: string | null,
    toolSurface: string | null,
    title: string,
  ): Friction | null {
    const row = this.db
      .prepare(
        `SELECT * FROM frictions
         WHERE coalesce(session_id, '') = coalesce(@sessionId, '')
           AND coalesce(tool_surface, '') = coalesce(@toolSurface, '')
           AND title = @title
         LIMIT 1`,
      )
      .get({
        sessionId: sessionId ?? null,
        toolSurface: toolSurface ?? null,
        title,
      }) as FrictionRow | undefined;
    return row ? rowToFriction(row) : null;
  }

  listFrictionsForSession(sessionId: string): Friction[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM frictions WHERE session_id = ? ORDER BY captured_at ASC`,
      )
      .all(sessionId) as FrictionRow[];
    return rows.map(rowToFriction);
  }

  /**
   * The latest session. A placeholder `import` created ranks behind every
   * other session whatever its date, so an import never moves `bilanz` off a
   * session `scan` or `log` stored; it is returned only when there is no other
   * kind.
   */
  getMostRecentSession(): Session | null {
    const row = this.db
      .prepare(
        `SELECT * FROM sessions
         ORDER BY adapter = 'import', coalesce(ended_at, started_at) DESC
         LIMIT 1`,
      )
      .get() as SessionRow | undefined;
    return row ? rowToSession(row) : null;
  }

  listFrictions(filter: ListFrictionsFilter = {}): Friction[] {
    const where: string[] = [];
    const params: Record<string, unknown> = {};
    if (filter.status) {
      where.push(`status = @status`);
      params.status = filter.status;
    }
    if (filter.tool) {
      where.push(`tool_surface = @tool`);
      params.tool = filter.tool;
    }
    if (filter.category) {
      where.push(`category = @category`);
      params.category = filter.category;
    }
    if (filter.source) {
      where.push(`source = @source`);
      params.source = filter.source;
    }
    if (filter.sinceIso) {
      where.push(`captured_at >= @sinceIso`);
      params.sinceIso = filter.sinceIso;
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const rawLimit = filter.limit ?? 100;
    const limit = Math.max(
      1,
      Math.min(
        MAX_LIST_LIMIT,
        Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 100,
      ),
    );
    params.limit = limit;
    // Tiebreaker on `id` makes ordering deterministic when two frictions
    // share a captured_at timestamp (e.g. a bulk import landing in the same
    // millisecond). Backward-compatible: for the overwhelmingly common case
    // of distinct timestamps this changes nothing, and SQLite gave no
    // ordering guarantee on ties before this either.
    const rows = this.db
      .prepare(
        `SELECT * FROM frictions ${whereSql} ORDER BY captured_at DESC, id DESC LIMIT @limit`,
      )
      .all(params) as FrictionRow[];
    return rows.map(rowToFriction);
  }

  /**
   * Every friction, no limit, sorted oldest-first with an `id` tiebreaker.
   * Dedicated to sync-export: `listFrictions` caps at 10_000 and sorts
   * newest-first for interactive use, neither of which is right for a full,
   * deterministic machine-readable dump.
   */
  listAllFrictionsForSyncExport(): Friction[] {
    const rows = this.db
      .prepare(`SELECT * FROM frictions ORDER BY captured_at ASC, id ASC`)
      .all() as FrictionRow[];
    return rows.map(rowToFriction);
  }

  /**
   * Every `import-hash:` tag carried by an `import`-sourced friction, with
   * no row cap. `import` builds its dedup set from this in a single query.
   * Reading it through `listFrictions` instead would clamp to
   * `MAX_LIST_LIMIT` rows newest-first, silently dropping the oldest notes'
   * hashes past the cap and letting a re-import duplicate them. The
   * `source = 'import'` filter is deliberate: an `import-hash:` tag on a
   * non-import row is ignored, matching how dedup always behaved. The prefix
   * is matched with `substr` and `=`, not `LIKE`: `LIKE` is case-insensitive
   * in SQLite, so it would also return a hand-written `Import-Hash:x` tag,
   * and `import` slices a fixed-length prefix off every row it gets here and
   * would treat that `x` as a hash it wrote itself.
   */
  importHashes(): string[] {
    const rows = this.db
      .prepare(
        `SELECT t.tag FROM tags t JOIN frictions f ON f.id = t.friction_id
         WHERE f.source = 'import' AND substr(t.tag, 1, 12) = 'import-hash:'`,
      )
      .all() as Array<{ tag: string }>;
    return rows.map((r) => r.tag);
  }

  insertTask(input: InsertTaskInput): Task {
    const createdAt = new Date().toISOString();
    const result = this.db
      .prepare(
        `INSERT INTO tasks (friction_id, sink_name, sink_target, external_ref, pr_url, resolution_status, created_at)
         VALUES (@frictionId, @sinkName, @sinkTarget, @externalRef, @prUrl, @resolutionStatus, @createdAt)`,
      )
      .run({
        frictionId: input.frictionId,
        sinkName: input.sinkName,
        sinkTarget: input.sinkTarget ?? null,
        externalRef: input.externalRef ?? null,
        prUrl: input.prUrl ?? null,
        resolutionStatus: input.resolutionStatus ?? null,
        createdAt,
      });
    return this.getTask(Number(result.lastInsertRowid))!;
  }

  getTask(id: number): Task | null {
    const row = this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as
      TaskRow | undefined;
    return row ? rowToTask(row) : null;
  }

  listTasksForFriction(frictionId: number): Task[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks WHERE friction_id = ? ORDER BY created_at ASC`,
      )
      .all(frictionId) as TaskRow[];
    return rows.map(rowToTask);
  }

  addTag(frictionId: number, tag: string): void {
    this.db
      .prepare(`INSERT OR IGNORE INTO tags (friction_id, tag) VALUES (?, ?)`)
      .run(frictionId, tag);
  }

  tagsFor(frictionId: number): string[] {
    const rows = this.db
      .prepare(`SELECT tag FROM tags WHERE friction_id = ? ORDER BY tag`)
      .all(frictionId) as Array<{ tag: string }>;
    return rows.map((r) => r.tag);
  }

  searchFrictions(query: string, filter: ListFrictionsFilter = {}): Friction[] {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const where: string[] = [`frictions_fts MATCH @query`];
    const params: Record<string, unknown> = { query: trimmed };
    if (filter.status) {
      where.push(`f.status = @status`);
      params.status = filter.status;
    }
    if (filter.tool) {
      where.push(`f.tool_surface = @tool`);
      params.tool = filter.tool;
    }
    if (filter.category) {
      where.push(`f.category = @category`);
      params.category = filter.category;
    }
    if (filter.source) {
      where.push(`f.source = @source`);
      params.source = filter.source;
    }
    if (filter.sinceIso) {
      where.push(`f.captured_at >= @sinceIso`);
      params.sinceIso = filter.sinceIso;
    }
    const rawLimit = filter.limit ?? 100;
    const limit = Math.max(
      1,
      Math.min(
        MAX_LIST_LIMIT,
        Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 100,
      ),
    );
    params.limit = limit;
    const sql = `
      SELECT f.* FROM frictions f
      JOIN frictions_fts fts ON fts.rowid = f.id
      WHERE ${where.join(" AND ")}
      ORDER BY rank
      LIMIT @limit
    `;
    const rows = this.db.prepare(sql).all(params) as FrictionRow[];
    return rows.map(rowToFriction);
  }

  digest(groupBy: DigestGroupBy, sinceIso?: string): DigestRow[] {
    const columnByGroup: Record<DigestGroupBy, string> = {
      tool: "tool_surface",
      category: "category",
      severity: "severity",
      source: "source",
    };
    const column = columnByGroup[groupBy];
    const where: string[] = [];
    const params: Record<string, unknown> = {};
    if (sinceIso) {
      where.push(`f.captured_at >= @sinceIso`);
      params.sinceIso = sinceIso;
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    // Subquery picks each friction's earliest task creation, then we compute
    // hours from captured_at to that first sink-file event ("time to triage").
    // Frictions never filed contribute NULL and are excluded from the average.
    const sql = `
      SELECT
        coalesce(f.${column}, '(unset)') AS grp,
        count(*) AS total,
        sum(CASE WHEN f.status = 'open'     THEN 1 ELSE 0 END) AS open_count,
        sum(CASE WHEN f.status = 'filed'    THEN 1 ELSE 0 END) AS filed_count,
        sum(CASE WHEN f.status = 'resolved' THEN 1 ELSE 0 END) AS resolved_count,
        sum(CASE WHEN f.status = 'wontfix'  THEN 1 ELSE 0 END) AS wontfix_count,
        sum(CASE WHEN f.recurrence_of_id IS NOT NULL THEN 1 ELSE 0 END) AS recurrences,
        avg(
          CASE
            WHEN t.first_created IS NOT NULL
            THEN (julianday(t.first_created) - julianday(f.captured_at)) * 24.0
          END
        ) AS avg_hours_to_triage
      FROM frictions f
      LEFT JOIN (
        SELECT friction_id, min(created_at) AS first_created
        FROM tasks
        GROUP BY friction_id
      ) t ON t.friction_id = f.id
      ${whereSql}
      GROUP BY grp
      ORDER BY total DESC, grp ASC
    `;
    const rows = this.db.prepare(sql).all(params) as Array<{
      grp: string;
      total: number;
      open_count: number;
      filed_count: number;
      resolved_count: number;
      wontfix_count: number;
      recurrences: number;
      avg_hours_to_triage: number | null;
    }>;
    return rows.map((r) => ({
      group: r.grp,
      total: r.total,
      open: r.open_count,
      filed: r.filed_count,
      resolved: r.resolved_count,
      wontfix: r.wontfix_count,
      recurrences: r.recurrences,
      avgHoursToTriage: r.avg_hours_to_triage,
    }));
  }

  close(): void {
    this.db.close();
  }
}
