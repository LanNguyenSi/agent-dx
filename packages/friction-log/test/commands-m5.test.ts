import { spawnSync } from "node:child_process";
import {
  closeSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runBilanz } from "../src/commands/bilanz.js";
import { runFile } from "../src/commands/file.js";
import { runLog } from "../src/commands/log.js";
import { runScan } from "../src/commands/scan.js";
import { loadConfig } from "../src/config.js";
import { runImport, parseMarkdownContent } from "../src/commands/import.js";
import {
  mergeConfigYaml,
  mergeStopHook,
  runInit,
} from "../src/commands/init.js";
import { FrictionDb } from "../src/db.js";
import {
  listTemplates,
  loadTemplate,
  pickTemplateForCategory,
} from "../src/templates.js";

const PKG = join(import.meta.dirname, "..");

let workDir: string;
let dbPath: string;

// Guard against ambient FRICTION_LOG_SYNC_EXPORT_* env vars (which
// loadConfig honors as overrides) leaking into the sync_export roundtrip
// tests below and making them depend on the host environment.
const SYNC_EXPORT_ENV_KEYS = [
  "FRICTION_LOG_SYNC_EXPORT_PATH",
  "FRICTION_LOG_SYNC_EXPORT_ORIGIN",
] as const;
let savedSyncExportEnv: Record<string, string | undefined>;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "friction-log-m5-"));
  dbPath = join(workDir, "db.sqlite");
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

describe("m5 templates", () => {
  it("loads all four new templates plus the three from M1", () => {
    const names = listTemplates();
    for (const n of [
      "tool-error",
      "output-overflow",
      "workflow-friction",
      "tool-missing-capability",
      "auth-expiry",
      "schema-drift",
      "doc-gap",
    ]) {
      expect(names).toContain(n);
      const tpl = loadTemplate(n);
      expect(tpl.title.length).toBeGreaterThan(0);
      expect(tpl.body.length).toBeGreaterThan(0);
    }
  });

  it("auto-picks the new templates by category match", () => {
    expect(pickTemplateForCategory("auth-expiry")).toBe("auth-expiry");
    expect(pickTemplateForCategory("schema-drift")).toBe("schema-drift");
    expect(pickTemplateForCategory("doc-gap")).toBe("doc-gap");
    expect(pickTemplateForCategory("tool-missing-capability")).toBe(
      "tool-missing-capability",
    );
  });
});

describe("import markdown-frontmatter", () => {
  function seedDir(files: Record<string, string>): string {
    const root = join(workDir, "memory");
    for (const [name, content] of Object.entries(files)) {
      const path = join(root, name);
      writeFileSync(makeDir(path), content);
    }
    return root;
  }

  function makeDir(filepath: string): string {
    const { dirname } = require("node:path") as typeof import("node:path");
    const { mkdirSync } = require("node:fs") as typeof import("node:fs");
    mkdirSync(dirname(filepath), { recursive: true });
    return filepath;
  }

  it("parses YAML frontmatter and falls back to H1 + body when keys are absent", () => {
    const parsed = parseMarkdownContent(
      "---\ntitle: a friction\ntool_surface: mcp:foo\nseverity: high\ncategory: tool-error\n---\nbody line\n",
    );
    expect(parsed?.title).toBe("a friction");
    expect(parsed?.toolSurface).toBe("mcp:foo");
    expect(parsed?.severity).toBe("high");
    expect(parsed?.description).toBe("body line");

    const fromH1 = parseMarkdownContent("# headline title\n\ndetailed body\n");
    expect(fromH1?.title).toBe("headline title");
    expect(fromH1?.description).toBe("detailed body");
  });

  it("imports a directory, preserves unknown frontmatter as tags, and is idempotent on rerun", () => {
    const root = seedDir({
      "a.md":
        "---\ntitle: tasks_list overflow\ntool_surface: mcp:agent-tasks/tasks_list\ncategory: output-overflow\nseverity: high\npriority: HIGH\n---\nbody\n",
      "subdir/b.md":
        "---\ntitle: gh JWT 401\ntool_surface: gh-token.sh\ncategory: auth-expiry\nseverity: medium\n---\nshort body\n",
      "notes.md": "# untitled-from-h1\n\nsome content\n",
      "ignore.txt": "not markdown\n",
    });
    const first = runImport({
      format: "markdown-frontmatter",
      path: root,
      dbPath,
    });
    expect(first.scanned).toBe(3);
    expect(first.imported).toBe(3);
    expect(first.skipped).toBe(0);

    const db = new FrictionDb(dbPath);
    try {
      const all = db.listFrictions({ source: "import" });
      expect(all).toHaveLength(3);
      const overflowTags = db.tagsFor(
        all.find((f) => f.title === "tasks_list overflow")!.id,
      );
      expect(overflowTags.some((t) => t.startsWith("imported-from:a.md"))).toBe(
        true,
      );
      expect(overflowTags.some((t) => t.startsWith("import-hash:"))).toBe(true);
      expect(overflowTags).toContain("priority:HIGH");
    } finally {
      db.close();
    }

    const second = runImport({
      format: "markdown-frontmatter",
      path: root,
      dbPath,
    });
    expect(second.imported).toBe(0);
    expect(second.skipped).toBe(3);
  });

  // Symlinks inside the tree are never followed: a link to a file or to a
  // directory outside the root is counted in `skipped` and not imported, so a
  // stray or hostile link cannot pull files in from outside (or recurse out of
  // the root). The root itself is different: the user named it, so a symlinked
  // root is resolved and read.
  interface SymlinkRow {
    label: string;
    setup: (root: string) => void;
    scanned: number;
    imported: number;
    skipped: number;
    titles: string[];
  }
  it.each([
    {
      label: "a file symlink to a file outside the tree is skipped",
      setup: (root) => {
        mkdirSync(root, { recursive: true });
        writeFileSync(
          join(root, "real.md"),
          "---\ntitle: real note\n---\nbody\n",
        );
        const outside = join(workDir, "outside-target.md");
        writeFileSync(outside, "---\ntitle: outside secret\n---\nbody\n");
        symlinkSync(outside, join(root, "link.md"));
      },
      scanned: 2,
      imported: 1,
      skipped: 1,
      titles: ["real note"],
    },
    {
      label: "a directory symlink to a directory outside the tree is skipped",
      setup: (root) => {
        mkdirSync(root, { recursive: true });
        writeFileSync(
          join(root, "real.md"),
          "---\ntitle: real note\n---\nbody\n",
        );
        const outsideDir = join(workDir, "outside-dir");
        mkdirSync(outsideDir, { recursive: true });
        writeFileSync(
          join(outsideDir, "deep.md"),
          "---\ntitle: deep outside\n---\nbody\n",
        );
        symlinkSync(outsideDir, join(root, "linkdir"));
      },
      scanned: 2,
      imported: 1,
      skipped: 1,
      titles: ["real note"],
    },
    {
      label: "a symlinked root path is resolved and read",
      setup: (root) => {
        const realDir = join(workDir, "real-tree");
        mkdirSync(realDir, { recursive: true });
        writeFileSync(
          join(realDir, "a.md"),
          "---\ntitle: from real tree\n---\nbody\n",
        );
        symlinkSync(realDir, root);
      },
      scanned: 1,
      imported: 1,
      skipped: 0,
      titles: ["from real tree"],
    },
    {
      label:
        "a symlinked root path to a single markdown file is resolved and read",
      setup: (root) => {
        const realFile = join(workDir, "single.md");
        writeFileSync(realFile, "---\ntitle: single file root\n---\nbody\n");
        symlinkSync(realFile, root);
      },
      scanned: 1,
      imported: 1,
      skipped: 0,
      titles: ["single file root"],
    },
  ] satisfies SymlinkRow[])(
    "import walks the tree without following symlinks: $label",
    (row) => {
      const root = join(workDir, "memory");
      row.setup(root);
      const res = runImport({
        format: "markdown-frontmatter",
        path: root,
        dbPath,
      });
      expect(res.scanned).toBe(row.scanned);
      expect(res.imported).toBe(row.imported);
      expect(res.skipped).toBe(row.skipped);
      const db = new FrictionDb(dbPath);
      try {
        const titles = db
          .listFrictions({ source: "import" })
          .map((f) => f.title)
          .sort();
        expect(titles).toEqual([...row.titles].sort());
      } finally {
        db.close();
      }
    },
  );

  function sparseFile(path: string, size: number): void {
    const fd = openSync(path, "w");
    try {
      ftruncateSync(fd, size);
    } finally {
      closeSync(fd);
    }
  }

  it("lists an over-limit markdown file as an error naming its size and the 5 MiB limit, and imports the rest", () => {
    const root = join(workDir, "over-memory");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "small.md"),
      "---\ntitle: small note\n---\nbody\n",
    );
    const bigPath = join(root, "huge.md");
    const bigSize = 5 * 1024 * 1024 + 1;
    sparseFile(bigPath, bigSize);
    const res = runImport({
      format: "markdown-frontmatter",
      path: root,
      dbPath,
    });
    expect(res.imported).toBe(1);
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0].file).toBe(bigPath);
    expect(res.errors[0].reason).toContain(String(bigSize));
    expect(res.errors[0].reason).toContain("5 MiB");
    expect(res.errors[0].reason).toContain("5242880");
  });

  it("leaves no file descriptor open after importing several files, one of them over the limit", () => {
    const root = join(workDir, "fd-memory");
    mkdirSync(root, { recursive: true });
    for (let i = 0; i < 20; i++) {
      writeFileSync(
        join(root, `note-${i}.md`),
        `---\ntitle: note ${i}\n---\nbody\n`,
      );
    }
    sparseFile(join(root, "huge.md"), 5 * 1024 * 1024 + 1);
    // The entries of /dev/fd are the descriptors this process holds open.
    const openDescriptors = () => readdirSync("/dev/fd").length;
    const before = openDescriptors();
    const res = runImport({
      format: "markdown-frontmatter",
      path: root,
      dbPath,
    });
    const after = openDescriptors();
    expect(res.imported).toBe(20);
    expect(res.errors).toHaveLength(1);
    expect(after).toBeLessThanOrEqual(before);
  });

  it("reads a markdown file of exactly the 5 MiB limit without refusing it", () => {
    const root = join(workDir, "exact-memory");
    mkdirSync(root, { recursive: true });
    sparseFile(join(root, "exact.md"), 5 * 1024 * 1024);
    const res = runImport({
      format: "markdown-frontmatter",
      path: root,
      dbPath,
    });
    // Exactly at the limit is read, not refused. Its content is NUL bytes, so
    // there is no title to import: it is skipped, never recorded as an error.
    expect(res.errors).toHaveLength(0);
    expect(res.imported).toBe(0);
    expect(res.skipped).toBe(1);
  });

  it("rejects unknown formats", () => {
    expect(() =>
      runImport({ format: "csv" as never, path: workDir, dbPath }),
    ).toThrow(/not supported/);
  });
});

describe("import of notes that name a session", () => {
  const CAPTURED = "2026-02-03T04:05:06.000Z";
  const EXISTING = "2026-03-01T00:00:00.000Z";

  function importNotes(notes: Record<string, string>) {
    const root = mkdtempSync(join(workDir, "notes-"));
    for (const [name, content] of Object.entries(notes)) {
      writeFileSync(join(root, name), content);
    }
    return runImport({
      format: "markdown-frontmatter",
      path: root,
      dbPath,
    });
  }

  function note(title: string, frontmatter: string[]): string {
    return ["---", `title: ${title}`, ...frontmatter, "---", "body", ""].join(
      "\n",
    );
  }

  function withDb<T>(read: (db: FrictionDb) => T): T {
    const db = new FrictionDb(dbPath);
    try {
      return read(db);
    } finally {
      db.close();
    }
  }

  it("reads a note the markdown sink wrote back into a fresh database", async () => {
    const sourceDb = join(workDir, "source.sqlite");
    const notes = join(workDir, "sink-notes");
    const logged = runLog({
      title: "tool broke",
      tool: "mcp:foo",
      sessionId: "s-live",
      dbPath: sourceDb,
    });
    await runFile({
      frictionId: logged.id,
      sinkTarget: notes,
      dbPath: sourceDb,
    });

    const res = runImport({
      format: "markdown-frontmatter",
      path: notes,
      dbPath,
    });

    expect(res.errors).toEqual([]);
    expect(res.imported).toBe(1);
    withDb((db) => {
      const [friction] = db.listFrictions();
      expect(friction.sessionId).toBe("s-live");
      expect(db.getSession("s-live")?.startedAt).toBe(logged.capturedAt);
      expect(db.tagsFor(friction.id)).toEqual(
        expect.arrayContaining([
          `friction_id:${logged.id}`,
          "priority:MEDIUM",
          "source:manual",
        ]),
      );
    });
  });

  it.each(["session_id", "sessionId", "session"])(
    "creates a missing session named by %s with the note's time",
    (key) => {
      const res = importNotes({
        "a.md": note("a", [`${key}: s-1`, `captured_at: "${CAPTURED}"`]),
      });
      expect(res.errors).toEqual([]);
      expect(res.imported).toBe(1);
      withDb((db) => {
        expect(db.listFrictions()[0].sessionId).toBe("s-1");
        expect(db.getSession("s-1")?.startedAt).toBe(CAPTURED);
      });
    },
  );

  it.each([
    { when: "older than it", frontmatter: [`captured_at: "${CAPTURED}"`] },
    {
      when: "newer than it",
      frontmatter: ['captured_at: "2026-04-01T00:00:00.000Z"'],
    },
    { when: "undated", frontmatter: [] },
  ])(
    "leaves bilanz on the session it took before, for a note $when",
    async ({ frontmatter }) => {
      withDb((db) =>
        db.upsertSession({
          id: "s-scanned",
          startedAt: EXISTING,
          endedAt: null,
          projectPaths: null,
          transcriptPath: null,
          adapter: "claude-code",
        }),
      );
      const res = importNotes({
        "a.md": note("a", ["session_id: s-imported", ...frontmatter]),
      });
      expect(res.imported).toBe(1);
      expect((await runBilanz({ dbPath })).session.id).toBe("s-scanned");
    },
  );

  it("takes the latest imported session when there is no other, and a logged one over it", async () => {
    importNotes({
      "a.md": note("a", ["session_id: s-old", `captured_at: "${CAPTURED}"`]),
      "b.md": note("b", ["session_id: s-new", `captured_at: "${EXISTING}"`]),
    });
    expect((await runBilanz({ dbPath })).session.id).toBe("s-new");

    runLog({ title: "live", sessionId: "s-old", dbPath });
    expect((await runBilanz({ dbPath })).session.id).toBe("s-old");
  });

  it.each([
    { when: "older than it", capturedAt: CAPTURED },
    { when: "in the future", capturedAt: "2099-02-01T00:00:00.000Z" },
  ])(
    "takes a logged import session by the time of the log, for a note $when",
    async ({ capturedAt }) => {
      const scanned = (id: string, startedAt: string) =>
        withDb((db) =>
          db.upsertSession({
            id,
            startedAt,
            endedAt: null,
            projectPaths: null,
            transcriptPath: null,
            adapter: "claude-code",
          }),
        );
      scanned("s-other", EXISTING);
      importNotes({
        "a.md": note("a", [
          "session_id: s-live",
          `captured_at: "${capturedAt}"`,
        ]),
      });
      const before = new Date().toISOString();
      runLog({ title: "live", sessionId: "s-live", dbPath });
      const after = new Date().toISOString();

      const { session } = await runBilanz({ dbPath });
      expect(session.id).toBe("s-live");
      expect(session.startedAt >= before).toBe(true);
      expect(session.startedAt <= after).toBe(true);

      // A session that starts later takes over, as without the import.
      scanned("s-newest", new Date(Date.now() + 60_000).toISOString());
      expect((await runBilanz({ dbPath })).session.id).toBe("s-newest");
    },
  );

  const EARLIER = "2026-01-05T00:00:00.000Z";
  const FUTURE = "2099-02-01T00:00:00.000Z";
  it.each([
    {
      order: "the later note first",
      first: CAPTURED,
      second: EARLIER,
      start: EARLIER,
    },
    {
      order: "the earlier note first",
      first: EARLIER,
      second: CAPTURED,
      start: EARLIER,
    },
    {
      order: "an undated note after a dated one",
      first: FUTURE,
      second: undefined,
      start: FUTURE,
    },
    {
      order: "a dated note after an undated one",
      first: undefined,
      second: CAPTURED,
      start: CAPTURED,
    },
  ])(
    "starts an import session at its earliest note: $order",
    ({ first, second, start }) => {
      for (const [name, capturedAt] of [
        ["a", first],
        ["b", second],
      ] as const) {
        importNotes({
          [`${name}.md`]: note(name, [
            "session_id: s-1",
            ...(capturedAt ? [`captured_at: "${capturedAt}"`] : []),
          ]),
        });
      }
      expect(withDb((db) => db.getSession("s-1")?.startedAt)).toBe(start);
    },
  );

  it.each([
    { row: "an import", byImport: true },
    { row: "a log", byImport: false },
  ])(
    "gives $row session the start of a scanned transcript only if import made it",
    async ({ byImport }) => {
      if (byImport) {
        importNotes({
          "a.md": note("a", ["session_id: s-1", `captured_at: "${CAPTURED}"`]),
        });
      } else {
        runLog({ title: "live", sessionId: "s-1", dbPath });
      }
      const before = withDb((db) => db.getSession("s-1")!.startedAt);
      const transcript = join(workDir, "s-1.jsonl");
      writeFileSync(
        transcript,
        JSON.stringify({
          type: "user",
          timestamp: EXISTING,
          message: { role: "user", content: "hello" },
        }) + "\n",
      );

      await runScan({ sessionId: "s-1", transcriptPath: transcript, dbPath });

      expect(withDb((db) => db.getSession("s-1")?.startedAt)).toBe(
        byImport ? EXISTING : before,
      );
    },
  );

  it("keeps an existing session as it is when a note names it", () => {
    runLog({ title: "live", sessionId: "s-1", dbPath });
    const before = withDb((db) => db.getSession("s-1"));
    importNotes({
      "a.md": note("a", ["session_id: s-1", `captured_at: "${CAPTURED}"`]),
    });
    expect(withDb((db) => db.getSession("s-1"))).toEqual(before);
  });

  it.each(
    ["import-hash:", "imported-from:"].flatMap((prefix) => [
      {
        via: "tags",
        prefix,
        line: (v: string) => `tags: ["${prefix}${v}", "kept"]`,
      },
      {
        via: "labels",
        prefix,
        line: (v: string) => `labels: ["${prefix}${v}", "kept"]`,
      },
      {
        via: "an unknown key",
        prefix,
        line: (v: string) => `"${prefix.slice(0, -1)}": "${v}"\ntags: ["kept"]`,
      },
    ]),
  )("does not store a $prefix tag from $via", ({ line }) => {
    // The hash a later, genuine note gets, taken from a throwaway database.
    const victim = note("victim", []);
    const probeDb = join(workDir, "probe.sqlite");
    const probeRoot = join(workDir, "probe");
    mkdirSync(probeRoot, { recursive: true });
    writeFileSync(join(probeRoot, "v.md"), victim);
    runImport({
      format: "markdown-frontmatter",
      path: probeRoot,
      dbPath: probeDb,
    });
    const probe = new FrictionDb(probeDb);
    const hash = probe.importHashes()[0].slice("import-hash:".length);
    probe.close();

    importNotes({ "forger.md": note("forger", [line(hash)]) });
    withDb((db) => {
      const tags = db.tagsFor(db.listFrictions()[0].id);
      expect(tags.map((t) => t.replace(/^(import-hash):.*/, "$1"))).toEqual([
        "import-hash",
        "imported-from:forger.md",
        "kept",
      ]);
      expect(tags).not.toContain(`import-hash:${hash}`);
    });
    expect(importNotes({ "v.md": victim }).imported).toBe(1);
  });

  it("prints no process warning that quotes a broken note", () => {
    const root = join(workDir, "broken");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "tag.md"),
      note("unresolved tag", ["k: !custom quoted-secret"]),
    );
    writeFileSync(
      join(root, "key.md"),
      note("collection key", ["? [quoted-secret]", ": v"]),
    );
    const res = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        join(PKG, "src", "cli.ts"),
        "import",
        root,
        "--db",
        dbPath,
      ],
      { cwd: PKG, encoding: "utf8", timeout: 20_000 },
    );
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("imported=2");
  }, 40_000);
});

describe("init", () => {
  it("writes a fresh config.yml with the chosen sink and returns next-steps", async () => {
    const configPath = join(workDir, "config.yml");
    const out = await runInit({
      configPath,
      sink: "markdown-file",
      yes: true,
      installStopHook: false,
      detect: () => ({
        claudeCodeSettingsPath: null,
        ghAvailable: false,
        linearKeyPresent: false,
        agentTasksTokenPresent: false,
      }),
    });
    expect(out.configWritten).toBe(true);
    expect(out.configExistedBefore).toBe(false);
    expect(out.defaultSink).toBe("markdown-file");
    expect(out.stopHookWrittenTo).toBeNull();
    const written = readFileSync(configPath, "utf8");
    expect(written).not.toMatch(/default_sink/);
    expect(written).toContain("sinks:");
    expect(out.nextSteps.join("\n")).toContain("first friction");
  });

  it("is idempotent on re-run with the same sink", async () => {
    const configPath = join(workDir, "config.yml");
    const noopDetect = () => ({
      claudeCodeSettingsPath: null,
      ghAvailable: false,
      linearKeyPresent: false,
      agentTasksTokenPresent: false,
    });
    await runInit({
      configPath,
      sink: "stdout-json",
      yes: true,
      detect: noopDetect,
    });
    const second = await runInit({
      configPath,
      sink: "stdout-json",
      yes: true,
      detect: noopDetect,
    });
    expect(second.configWritten).toBe(false);
    expect(second.configExistedBefore).toBe(true);
  });

  it("installs the Stop-hook into a Claude settings.json when asked", async () => {
    const claudeSettings = join(workDir, "claude", "settings.json");
    const configPath = join(workDir, "config.yml");
    const out = await runInit({
      configPath,
      sink: "markdown-file",
      yes: true,
      installStopHook: true,
      detect: () => ({
        claudeCodeSettingsPath: claudeSettings,
        ghAvailable: false,
        linearKeyPresent: false,
        agentTasksTokenPresent: false,
      }),
    });
    expect(out.stopHookWrittenTo).toBe(claudeSettings);
    const json = JSON.parse(readFileSync(claudeSettings, "utf8")) as {
      hooks: {
        Stop: Array<{ matcher: string; hooks: Array<{ command: string }> }>;
      };
    };
    const group = json.hooks.Stop[0];
    expect(group.matcher).toBe("");
    expect(
      group.hooks.some((h) => h.command.includes("friction-log scan")),
    ).toBe(true);
  });

  it("mergeStopHook is idempotent and merges into an existing Stop group", () => {
    const existing = JSON.stringify({
      hooks: {
        Stop: [{ matcher: "", hooks: [{ type: "command", command: "other" }] }],
      },
    });
    const once = mergeStopHook(existing);
    const twice = mergeStopHook(once);
    expect(once).toBe(twice);
    const parsed = JSON.parse(once) as {
      hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> };
    };
    const commands = parsed.hooks.Stop[0].hooks.map((h) => h.command);
    expect(commands).toContain("other");
    expect(commands.some((c) => c.includes("friction-log scan"))).toBe(true);
  });

  it("mergeConfigYaml preserves user-set fields outside the touched sink", () => {
    const existing =
      "sinks:\n  github-issues:\n    repo: x/y\nsome_user_key: kept\n";
    const merged = mergeConfigYaml(existing, "markdown-file");
    expect(merged).toContain("repo: x/y");
    expect(merged).toContain("some_user_key: kept");
    expect(merged).not.toContain("default_sink");
  });

  it("mergeConfigYaml leaves sync_export untouched when init is not asked to write one (no drift-bug repeat)", () => {
    // The pre-existing drift bug: init.ts wrote `default_sink` but loadConfig
    // never read it back. Guard the opposite failure mode for sync_export: a
    // plain `init` run (no --sync-export-* flags) must not silently drop or
    // rewrite an already-configured sync_export block.
    const existing =
      "sync_export:\n  path: /tmp/export.json\n  origin: macbook\n";
    const merged = mergeConfigYaml(existing, "markdown-file");
    expect(merged).toContain("path: /tmp/export.json");
    expect(merged).toContain("origin: macbook");
  });

  it("roundtrip: init writes the sync_export block and loadConfig reads it back (AC4)", async () => {
    const configPath = join(workDir, "config.yml");
    const out = await runInit({
      configPath,
      sink: "markdown-file",
      yes: true,
      installStopHook: false,
      syncExport: {
        path: "/tmp/friction-log-sync.json",
        origin: "macbook",
        peerPaths: ["/tmp/peer.json"],
      },
      detect: () => ({
        claudeCodeSettingsPath: null,
        ghAvailable: false,
        linearKeyPresent: false,
        agentTasksTokenPresent: false,
      }),
    });
    expect(out.configWritten).toBe(true);
    const cfg = loadConfig(configPath);
    expect(cfg.syncExport).toEqual({
      path: "/tmp/friction-log-sync.json",
      origin: "macbook",
      peerPaths: ["/tmp/peer.json"],
    });
    expect(out.nextSteps.join("\n")).toContain("sync-export configured");
  });

  it("re-running init without --sync-export-* preserves a previously-written block", async () => {
    const configPath = join(workDir, "config.yml");
    const noopDetect = () => ({
      claudeCodeSettingsPath: null,
      ghAvailable: false,
      linearKeyPresent: false,
      agentTasksTokenPresent: false,
    });
    await runInit({
      configPath,
      sink: "markdown-file",
      yes: true,
      syncExport: { path: "/tmp/friction-log-sync.json", origin: "macbook" },
      detect: noopDetect,
    });
    await runInit({
      configPath,
      sink: "markdown-file",
      yes: true,
      detect: noopDetect,
    });
    const cfg = loadConfig(configPath);
    expect(cfg.syncExport).toEqual({
      path: "/tmp/friction-log-sync.json",
      origin: "macbook",
      peerPaths: [],
    });
  });
});
