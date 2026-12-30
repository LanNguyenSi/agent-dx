import Database from "better-sqlite3";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { formatDigest, runDigest } from "../src/commands/digest.js";
import { runFile } from "../src/commands/file.js";
import { runImport } from "../src/commands/import.js";
import { runLog } from "../src/commands/log.js";
import { runRm } from "../src/commands/rm.js";
import { runScan } from "../src/commands/scan.js";
import { runSyncExport } from "../src/commands/sync-export.js";
import { runUpdate } from "../src/commands/update.js";
import { FrictionDb } from "../src/db.js";

const PKG = join(import.meta.dirname, "..");

function writeScanTranscript(path: string): void {
  writeFileSync(
    path,
    [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu1", name: "Bash", input: {} }],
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
}

let tmp: string;
let dbPath: string;
let configPath: string;
let syncExportPath: string;

// loadConfig honors FRICTION_LOG_SYNC_EXPORT_PATH/_ORIGIN as overrides; clear
// them so a developer's real shell env can never leak into these tests.
const ENV_KEYS = [
  "FRICTION_LOG_SYNC_EXPORT_PATH",
  "FRICTION_LOG_SYNC_EXPORT_ORIGIN",
] as const;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "friction-log-sync-export-"));
  dbPath = join(tmp, "db.sqlite");
  configPath = join(tmp, "config.yml");
  syncExportPath = join(tmp, "export", "friction-log.json");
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
});

function writeSyncExportConfig(extraYaml = ""): void {
  writeFileSync(
    configPath,
    `sync_export:\n  path: ${JSON.stringify(syncExportPath)}\n  origin: test-machine\n${extraYaml}`,
  );
}

function readPayload(): {
  origin: string;
  records: Array<Record<string, unknown>>;
} {
  return JSON.parse(readFileSync(syncExportPath, "utf8")) as {
    origin: string;
    records: Array<Record<string, unknown>>;
  };
}

describe("runSyncExport", () => {
  it("throws a clear error when sync_export is not configured", () => {
    writeFileSync(configPath, "sinks: {}\n");
    expect(() => runSyncExport({ dbPath, configPath })).toThrow(/sync_export/);
  });

  it("writes every friction with no cap (>100 rows), sorted captured_at asc with an id tiebreaker", () => {
    const db = new FrictionDb(dbPath);
    try {
      // Insert 120 frictions in reverse chronological order so ascending
      // output order is a real assertion, not an artifact of insertion order.
      for (let i = 120; i >= 1; i--) {
        db.insertFriction({
          title: `friction-${i}`,
          source: "manual",
          capturedAt: new Date(2026, 0, 1, 0, 0, 0, i).toISOString(),
        });
      }
      // Two rows sharing the exact same captured_at to exercise the id tiebreaker.
      const tieAt = new Date(2026, 0, 2).toISOString();
      const tieA = db.insertFriction({
        title: "tie-a",
        source: "manual",
        capturedAt: tieAt,
      });
      const tieB = db.insertFriction({
        title: "tie-b",
        source: "manual",
        capturedAt: tieAt,
      });
      expect(tieA.id).toBeLessThan(tieB.id);
    } finally {
      db.close();
    }
    writeSyncExportConfig();
    const out = runSyncExport({ dbPath, configPath });
    expect(out.count).toBe(122);
    expect(out.origin).toBe("test-machine");
    const payload = readPayload();
    expect(payload.origin).toBe("test-machine");
    expect(payload.records).toHaveLength(122);
    expect(payload.records[0].title).toBe("friction-1");
    expect(payload.records[119].title).toBe("friction-120");
    expect(payload.records[120].title).toBe("tie-a");
    expect(payload.records[121].title).toBe("tie-b");
  });

  it("two runs without an intervening mutation are byte-identical", () => {
    const db = new FrictionDb(dbPath);
    try {
      db.insertFriction({ title: "a", source: "manual" });
      db.insertFriction({ title: "b", source: "manual", description: "x" });
    } finally {
      db.close();
    }
    writeSyncExportConfig();
    runSyncExport({ dbPath, configPath });
    const first = readFileSync(syncExportPath);
    runSyncExport({ dbPath, configPath });
    const second = readFileSync(syncExportPath);
    expect(Buffer.compare(first, second)).toBe(0);
    expect(first.toString("utf8")).not.toContain("exportedAt");
  });
});

describe("write-through: maybeSyncExport wired into all 6 mutating commands", () => {
  it("log: writes sync-export after a successful log", () => {
    writeSyncExportConfig();
    const out = runLog({ title: "wired", dbPath, configPath });
    const payload = readPayload();
    expect(payload.records).toHaveLength(1);
    expect(payload.records[0].id).toBe(out.id);
  });

  it("log: is a no-op when sync_export is not configured", () => {
    const missingConfig = join(tmp, "no-such-config.yml");
    runLog({ title: "unwired", dbPath, configPath: missingConfig });
    expect(existsSync(syncExportPath)).toBe(false);
  });

  it("scan: writes sync-export after inserting scan candidates", async () => {
    writeSyncExportConfig();
    const transcript = join(tmp, "s1.jsonl");
    writeFileSync(
      transcript,
      [
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "tu1", name: "Bash", input: {} }],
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
    const out = await runScan({
      transcriptPath: transcript,
      sessionId: "s1",
      dbPath,
      configPath,
    });
    expect(out.inserted).toBe(1);
    const payload = readPayload();
    expect(payload.records).toHaveLength(1);
  });

  it("import: writes sync-export after importing markdown files", () => {
    writeSyncExportConfig();
    const importDir = join(tmp, "memory");
    mkdirSync(importDir, { recursive: true });
    writeFileSync(
      join(importDir, "a.md"),
      "---\ntitle: imported friction\n---\nbody\n",
    );
    const out = runImport({
      format: "markdown-frontmatter",
      path: importDir,
      dbPath,
      configPath,
    });
    expect(out.imported).toBe(1);
    const payload = readPayload();
    expect(payload.records).toHaveLength(1);
    expect(payload.records[0].title).toBe("imported friction");
  });

  it("update: sync-export reflects the new status", () => {
    writeSyncExportConfig();
    const logged = runLog({ title: "to-update", dbPath, configPath });
    const out = runUpdate({
      frictionId: logged.id,
      status: "wontfix",
      dbPath,
      configPath,
    });
    const payload = readPayload();
    expect(payload.records[0].status).toBe("wontfix");
    expect(out.status).toBe("wontfix");
  });

  it("rm: sync-export drops the removed friction", () => {
    writeSyncExportConfig();
    const a = runLog({ title: "keep", dbPath, configPath });
    const b = runLog({ title: "drop", dbPath, configPath });
    runRm({ frictionId: b.id, dbPath, configPath });
    const payload = readPayload();
    expect(payload.records).toHaveLength(1);
    expect(payload.records[0].id).toBe(a.id);
  });

  it("file: sync-export reflects status=filed alongside the sink write", async () => {
    writeSyncExportConfig();
    const logged = runLog({ title: "to-file", dbPath, configPath });
    const sinkDir = join(tmp, "sink");
    await runFile({
      frictionId: logged.id,
      sink: "markdown-file",
      sinkTarget: sinkDir,
      dbPath,
      configPath,
    });
    const payload = readPayload();
    expect(payload.records[0].status).toBe("filed");
  });

  it("is a no-op across all 6 commands when sync_export is not configured", async () => {
    const missingConfig = join(tmp, "absent.yml");
    const logged = runLog({ title: "a", dbPath, configPath: missingConfig });
    runUpdate({
      frictionId: logged.id,
      status: "open",
      dbPath,
      configPath: missingConfig,
    });
    const importDir = join(tmp, "memory2");
    mkdirSync(importDir, { recursive: true });
    writeFileSync(join(importDir, "a.md"), "---\ntitle: x\n---\nbody\n");
    runImport({
      format: "markdown-frontmatter",
      path: importDir,
      dbPath,
      configPath: missingConfig,
    });
    const logged2 = runLog({ title: "b", dbPath, configPath: missingConfig });
    const sinkDir = join(tmp, "sink2");
    await runFile({
      frictionId: logged2.id,
      sink: "markdown-file",
      sinkTarget: sinkDir,
      dbPath,
      configPath: missingConfig,
    });
    runRm({ frictionId: logged.id, dbPath, configPath: missingConfig });
    expect(existsSync(syncExportPath)).toBe(false);
  });
});

describe("write-through hardening", () => {
  it("(HIGH regression) a config.yml with no sync_export block but otherwise malformed does not fail any mutating command", async () => {
    // Non-mapping `sinks` value: loadConfig(configPath) throws when this is
    // loaded, with a message that has nothing to do with sync_export at
    // all. Before the fix, log/scan/import/update/rm called loadConfig
    // directly at the call site (outside maybeSyncExport's try/catch),
    // AFTER their own mutation had already committed, so this would crash
    // the command with the row already written (a retry would duplicate).
    writeFileSync(configPath, "sinks: hello\n");
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      expect(() => runLog({ title: "a", dbPath, configPath })).not.toThrow();
      const logged = runLog({ title: "b", dbPath, configPath });
      expect(() =>
        runUpdate({
          frictionId: logged.id,
          status: "wontfix",
          dbPath,
          configPath,
        }),
      ).not.toThrow();

      const importDir = join(tmp, "memory-regression");
      mkdirSync(importDir, { recursive: true });
      writeFileSync(
        join(importDir, "a.md"),
        "---\ntitle: imported under broken config\n---\nbody\n",
      );
      expect(() =>
        runImport({
          format: "markdown-frontmatter",
          path: importDir,
          dbPath,
          configPath,
        }),
      ).not.toThrow();

      const transcript = join(tmp, "regression.jsonl");
      writeScanTranscript(transcript);
      await expect(
        runScan({
          transcriptPath: transcript,
          sessionId: "regression",
          dbPath,
          configPath,
        }),
      ).resolves.toMatchObject({ inserted: 1 });

      const toRemove = runLog({ title: "c", dbPath, configPath });
      expect(() =>
        runRm({ frictionId: toRemove.id, dbPath, configPath }),
      ).not.toThrow();

      // All the mutations actually landed: a broken config degraded the
      // write-through, it did not degrade the primary command.
      const db = new FrictionDb(dbPath);
      try {
        expect(db.listFrictions({ limit: 100 }).length).toBeGreaterThanOrEqual(
          4,
        );
      } finally {
        db.close();
      }
      expect(
        stderrSpy.mock.calls.some((c) =>
          String(c[0]).includes("sync-export write-through failed"),
        ),
      ).toBe(true);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("a write failure (unwritable target directory) warns but does not throw, and the mutation is not rolled back", () => {
    const readonlyDir = join(tmp, "readonly-target");
    mkdirSync(readonlyDir, { recursive: true });
    writeFileSync(
      configPath,
      `sync_export:\n  path: ${JSON.stringify(join(readonlyDir, "export.json"))}\n  origin: test-machine\n`,
    );
    chmodSync(readonlyDir, 0o500); // r-x: cannot create the .tmp file inside it
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      const out = runLog({
        title: "survives write failure",
        dbPath,
        configPath,
      });
      expect(out.id).toBeGreaterThan(0);
      const db = new FrictionDb(dbPath);
      try {
        expect(db.getFriction(out.id)?.title).toBe("survives write failure");
      } finally {
        db.close();
      }
      expect(
        stderrSpy.mock.calls.some((c) =>
          String(c[0]).includes("sync-export write-through failed"),
        ),
      ).toBe(true);
      expect(existsSync(join(readonlyDir, "export.json.tmp"))).toBe(false);
    } finally {
      stderrSpy.mockRestore();
      chmodSync(readonlyDir, 0o700); // restore so afterEach's rmSync can clean up
    }
  });

  it("does not leave a .tmp file behind after a successful write", () => {
    writeSyncExportConfig();
    runLog({ title: "atomic", dbPath, configPath });
    expect(existsSync(syncExportPath)).toBe(true);
    expect(existsSync(`${syncExportPath}.tmp`)).toBe(false);
  });
});

describe("sync_export.path must be a regular file (a link there is never replaced)", () => {
  // Each row is what a non-regular file at the export path used to cost: the
  // rename replaced a link, a link's target was read and then renamed over,
  // and a FIFO blocked the very read that decides whether to write. The
  // refusal happens before that read, so a linked target that already holds
  // the identical export buys no exemption either.
  const nonRegularCases: Array<{
    label: string;
    plant: (path: string) => void;
    refusal: RegExp;
    after: (path: string) => void;
  }> = [
    {
      label: "symbolic link to a regular file",
      plant: (path) => {
        writeFileSync(join(tmp, "victim.json"), "victim content");
        symlinkSync(join(tmp, "victim.json"), path);
      },
      refusal:
        /symbolic link at sync_export\.path .* set sync_export\.path to the link's target/,
      after: (path) => {
        expect(lstatSync(path).isSymbolicLink()).toBe(true);
        expect(readFileSync(join(tmp, "victim.json"), "utf8")).toBe(
          "victim content",
        );
      },
    },
    {
      label: "dangling symbolic link",
      plant: (path) => symlinkSync(join(tmp, "nothing-here.json"), path),
      refusal: /symbolic link/,
      after: (path) => {
        expect(lstatSync(path).isSymbolicLink()).toBe(true);
        expect(existsSync(join(tmp, "nothing-here.json"))).toBe(false);
      },
    },
    {
      label: "symbolic link whose target already holds the identical export",
      plant: (path) => {
        runSyncExport({ dbPath, configPath });
        renameSync(path, join(tmp, "identical-target.json"));
        symlinkSync(join(tmp, "identical-target.json"), path);
      },
      refusal: /symbolic link/,
      after: (path) => {
        expect(lstatSync(path).isSymbolicLink()).toBe(true);
        expect(
          JSON.parse(readFileSync(join(tmp, "identical-target.json"), "utf8")),
        ).toMatchObject({ origin: "test-machine" });
      },
    },
    {
      label: "directory",
      plant: (path) => mkdirSync(path),
      refusal: /it is a directory, not a regular file/,
      after: (path) => {
        expect(lstatSync(path).isDirectory()).toBe(true);
        expect(readdirSync(path)).toEqual([]);
      },
    },
    {
      label: "socket",
      // A killed listener leaves its socket file behind; the relative name
      // stays below the length limit of a socket path.
      plant: (path) => {
        spawnSync(
          process.execPath,
          [
            "-e",
            "require('node:net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))",
            basename(path),
          ],
          { cwd: dirname(path), stdio: "ignore", timeout: CLI_KILL_MS },
        );
      },
      refusal: /it is a socket, not a regular file/,
      after: (path) => expect(lstatSync(path).isSocket()).toBe(true),
    },
  ];

  it.each(nonRegularCases)(
    "refuses a $label at the export path and leaves it alone",
    ({ plant, refusal, after }) => {
      writeSyncExportConfig();
      mkdirSync(join(tmp, "export"), { recursive: true });
      const db = new FrictionDb(dbPath);
      try {
        db.insertFriction({
          title: "one row",
          toolSurface: "tool-x",
          source: "manual",
        });
      } finally {
        db.close();
      }
      plant(syncExportPath);
      let message = "";
      try {
        runSyncExport({ dbPath, configPath });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain(syncExportPath);
      expect(message).toMatch(refusal);
      expect(existsSync(`${syncExportPath}.${process.pid}.tmp`)).toBe(false);
      after(syncExportPath);
    },
  );

  it("a mutating command keeps its row and warns once about a link at the export path", () => {
    const exportPath = join(tmp, "write-through-link.json");
    const victim = join(tmp, "write-through-victim.json");
    writeFileSync(victim, "victim content");
    symlinkSync(victim, exportPath);
    writeFileSync(
      configPath,
      `sync_export:\n  path: ${JSON.stringify(exportPath)}\n  origin: test-machine\n`,
    );
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      const out = runLog({
        title: "row survives the link",
        dbPath,
        configPath,
      });
      expect(out.id).toBeGreaterThan(0);
      const db = new FrictionDb(dbPath);
      try {
        expect(db.getFriction(out.id)?.title).toBe("row survives the link");
      } finally {
        db.close();
      }
      const warnings = stderrSpy.mock.calls.filter((c) =>
        String(c[0]).includes("sync-export write-through failed"),
      );
      expect(warnings).toHaveLength(1);
      expect(String(warnings[0][0])).toContain(exportPath);
      expect(lstatSync(exportPath).isSymbolicLink()).toBe(true);
      expect(readFileSync(victim, "utf8")).toBe("victim content");
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("writes an export whose path is below a linked parent directory", () => {
    const real = join(tmp, "linked-parent-real");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, join(tmp, "linked-parent"));
    const exportPath = join(tmp, "linked-parent", "export.json");
    writeFileSync(
      configPath,
      `sync_export:\n  path: ${JSON.stringify(exportPath)}\n  origin: test-machine\n`,
    );
    const out = runSyncExport({ dbPath, configPath });
    expect(out.count).toBe(0);
    expect(
      JSON.parse(readFileSync(join(real, "export.json"), "utf8")),
    ).toMatchObject({ origin: "test-machine" });
  });

  function cliRun(dir: string, args: string[]) {
    return spawnSync(
      process.execPath,
      ["--import", "tsx", join(PKG, "src", "cli.ts"), ...args],
      {
        cwd: PKG,
        encoding: "utf8",
        timeout: CLI_KILL_MS,
        env: {
          HOME: dir,
          PATH: process.env["PATH"],
          GIT_ALLOW_PROTOCOL: "file",
        },
      },
    );
  }

  it(
    "sync-export exits 1 with a link at sync_export.path, link and target untouched",
    () => {
      const dir = mkdtempSync(join(tmp, "cli-link-"));
      const victim = join(dir, "victim.json");
      writeFileSync(victim, "victim content");
      const exportPath = join(dir, "export.json");
      symlinkSync(victim, exportPath);
      const cfg = join(dir, "config.yml");
      writeFileSync(
        cfg,
        `sync_export:\n  path: ${JSON.stringify(exportPath)}\n  origin: test-machine\n`,
      );
      const r = cliRun(dir, [
        "sync-export",
        "--config",
        cfg,
        "--db",
        join(dir, "db.sqlite"),
      ]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(exportPath);
      expect(r.stderr).toContain("set sync_export.path to the link's target");
      expect(lstatSync(exportPath).isSymbolicLink()).toBe(true);
      expect(readFileSync(victim, "utf8")).toBe("victim content");
      expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    },
    CLI_TEST_MS,
  );

  it(
    "sync-export refuses a FIFO at sync_export.path instead of blocking on it",
    () => {
      const dir = mkdtempSync(join(tmp, "cli-fifo-"));
      const fifo = join(dir, "export.fifo");
      execFileSync("mkfifo", [fifo]);
      const cfg = join(dir, "fifo-config.yml");
      writeFileSync(
        cfg,
        `sync_export:\n  path: ${JSON.stringify(fifo)}\n  origin: test-machine\n`,
      );
      // No reader ever opens the FIFO: the refusal does not look at it, so the
      // command answers at once instead of blocking in the read.
      const r = cliRun(dir, [
        "sync-export",
        "--config",
        cfg,
        "--db",
        join(dir, "fifo.sqlite"),
      ]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(fifo);
      expect(r.stderr).toContain("it is a FIFO, not a regular file");
      expect(lstatSync(fifo).isFIFO()).toBe(true);
    },
    CLI_TEST_MS,
  );
});

describe("digest --include-peers", () => {
  it("local rows are identical with and without the flag when peer_paths is empty", () => {
    writeSyncExportConfig();
    const db = new FrictionDb(dbPath);
    try {
      db.insertFriction({
        title: "a",
        toolSurface: "tool-x",
        source: "manual",
      });
      db.insertFriction({ title: "b", toolSurface: "tool-x", source: "scan" });
    } finally {
      db.close();
    }
    const without = runDigest({ groupBy: "tool", dbPath });
    const withFlag = runDigest({
      groupBy: "tool",
      dbPath,
      configPath,
      includePeers: true,
    });
    expect(withFlag.rows).toEqual(without.rows);
    expect(withFlag.peers).toEqual([]);
  });

  it("renders a separate origin-labeled section per configured peer file, without touching local numbers", () => {
    const peerPath = join(tmp, "peer-machine.json");
    writeFileSync(
      peerPath,
      JSON.stringify({
        origin: "peer-machine",
        records: [
          {
            id: 1,
            sessionId: null,
            toolSurface: "tool-y",
            title: "peer friction",
            description: null,
            capturedAt: "2026-01-01T00:00:00.000Z",
            severity: null,
            category: null,
            status: "open",
            recurrenceOfId: null,
            source: "manual",
            tags: [],
          },
        ],
      }),
    );
    writeSyncExportConfig(`  peer_paths:\n    - ${JSON.stringify(peerPath)}\n`);
    const db = new FrictionDb(dbPath);
    try {
      db.insertFriction({
        title: "local friction",
        toolSurface: "tool-x",
        source: "manual",
      });
    } finally {
      db.close();
    }

    const localOnly = runDigest({ groupBy: "tool", dbPath });
    const out = runDigest({
      groupBy: "tool",
      dbPath,
      configPath,
      includePeers: true,
    });
    expect(out.rows).toEqual(localOnly.rows);
    expect(out.peers).toHaveLength(1);
    expect(out.peers?.[0].origin).toBe("peer-machine");
    expect(out.peers?.[0].error).toBeUndefined();
    expect(out.peers?.[0].rows.map((r) => r.group)).toEqual(["tool-y"]);
    expect(out.peers?.[0].rows[0].total).toBe(1);
    // tasks are never replayed into the peer scratch db, so this is always null.
    expect(out.peers?.[0].rows[0].avgHoursToTriage).toBeNull();

    const rendered = formatDigest(out);
    expect(rendered).toContain("peer origin=peer-machine");
    expect(rendered).toContain("tool-y");
  });

  it("replays peer records without a recurrence lookup", () => {
    const peerPath = join(tmp, "peer.json");
    const record = {
      title: "same",
      capturedAt: "2026-01-01T00:00:00.000Z",
      status: "open",
    };
    writeFileSync(
      peerPath,
      JSON.stringify({ origin: "p", records: [record, record] }),
    );
    writeSyncExportConfig(`  peer_paths:\n    - ${JSON.stringify(peerPath)}\n`);
    const prepare = vi.spyOn(Database.prototype, "prepare");
    const lookups = () =>
      prepare.mock.calls.filter(([sql]) =>
        String(sql).includes("recurrence_of_id IS NULL"),
      ).length;
    try {
      const out = runDigest({
        groupBy: "tool",
        dbPath,
        configPath,
        includePeers: true,
      });
      expect(out.peers?.[0].rows[0].total).toBe(2);
      expect(lookups()).toBe(0);
      // Control: an ordinary insert is seen by the same filter.
      runLog({ title: "same", dbPath, configPath });
      expect(lookups()).toBe(1);
    } finally {
      prepare.mockRestore();
    }
  });

  it("degrades to a warning section instead of crashing on a missing or corrupt peer file", () => {
    const missingPeer = join(tmp, "does-not-exist.json");
    const corruptPeer = join(tmp, "corrupt.json");
    writeFileSync(corruptPeer, "{ not valid json");
    writeSyncExportConfig(
      `  peer_paths:\n    - ${JSON.stringify(missingPeer)}\n    - ${JSON.stringify(corruptPeer)}\n`,
    );
    const out = runDigest({
      groupBy: "tool",
      dbPath,
      configPath,
      includePeers: true,
    });
    expect(out.peers).toHaveLength(2);
    expect(out.peers?.[0].error).toMatch(/could not read/);
    expect(out.peers?.[1].error).toMatch(/could not parse/);
    expect(out.peers?.every((p) => p.rows.length === 0)).toBe(true);
    expect(() => formatDigest(out)).not.toThrow();
    expect(formatDigest(out)).toContain("WARNING");
  });

  it("hostile peer file: malformed records are skipped and counted, valid-but-odd fields degrade gracefully", () => {
    const peerPath = join(tmp, "hostile-peer.json");
    writeFileSync(
      peerPath,
      JSON.stringify({
        origin: "hostile-machine",
        records: [
          {
            title: "valid one",
            toolSurface: "demo-tool",
            capturedAt: "2026-01-01T00:00:00.000Z",
            status: "open",
            severity: "high",
            source: "manual",
            recurrenceOfId: null,
          },
          // unknown status: must be skipped, not silently coerced to 'open'.
          {
            title: "bad status",
            toolSurface: "demo-tool",
            capturedAt: "2026-01-01T00:00:00.000Z",
            status: "archived",
            severity: "high",
            source: "manual",
          },
          // non-string title: must be skipped.
          {
            title: 12345,
            toolSurface: "demo-tool",
            capturedAt: "2026-01-01T00:00:00.000Z",
            status: "open",
            severity: "high",
            source: "manual",
          },
          // non-ISO capturedAt: must be skipped (not silently included in
          // every --last window via string comparison).
          {
            title: "bad date",
            toolSurface: "demo-tool",
            capturedAt: "not-a-date",
            status: "open",
            severity: "high",
            source: "manual",
          },
          // invalid severity/source: NOT skipped, degrades to null/'import'.
          {
            title: "coerced fields",
            toolSurface: "demo-tool",
            capturedAt: "2026-01-02T00:00:00.000Z",
            status: "open",
            severity: "nonsense",
            source: "bogus",
          },
        ],
      }),
    );
    writeSyncExportConfig(`  peer_paths:\n    - ${JSON.stringify(peerPath)}\n`);
    const out = runDigest({
      groupBy: "tool",
      dbPath,
      configPath,
      includePeers: true,
    });
    expect(out.peers).toHaveLength(1);
    const peer = out.peers![0];
    expect(peer.error).toBeUndefined();
    expect(peer.skipped).toBe(3);
    expect(peer.rows).toHaveLength(1);
    expect(peer.rows[0].group).toBe("demo-tool");
    expect(peer.rows[0].total).toBe(2);
    expect(peer.rows[0].open).toBe(2);

    const rendered = formatDigest(out);
    expect(rendered).toContain("3 record(s) skipped as malformed");
  });

  it("non-ISO but Date.parse-able capturedAt is normalized to ISO, not string-compared into every --last window", () => {
    // Date.parse accepts 'Jan 1 1999'; stored verbatim it would sort
    // ABOVE every ISO timestamp in the plain string compare and land a
    // 27-year-old record inside every --last window.
    const peerPath = join(tmp, "lenient-date-peer.json");
    writeFileSync(
      peerPath,
      JSON.stringify({
        origin: "lenient-machine",
        records: [
          {
            title: "ancient non-iso",
            toolSurface: "ancient-tool",
            capturedAt: "Jan 1 1999 00:00:00 GMT",
            status: "open",
            severity: "high",
            source: "manual",
            recurrenceOfId: null,
          },
          {
            title: "recent iso",
            toolSurface: "recent-tool",
            capturedAt: new Date().toISOString(),
            status: "open",
            severity: "high",
            source: "manual",
            recurrenceOfId: null,
          },
        ],
      }),
    );
    writeSyncExportConfig(`  peer_paths:\n    - ${JSON.stringify(peerPath)}\n`);
    const out = runDigest({
      groupBy: "tool",
      dbPath,
      configPath,
      includePeers: true,
      last: "7d",
    });
    const peer = out.peers![0];
    expect(peer.error).toBeUndefined();
    // The ancient record is valid (skipped=0) but must fall OUTSIDE the
    // 7-day window once normalized to ISO; only the recent one remains.
    expect(peer.skipped).toBe(0);
    expect(peer.rows.map((r) => r.group)).toEqual(["recent-tool"]);
  });

  it("no-op runs leave the export file mtime untouched (content-compare skip)", () => {
    writeSyncExportConfig();
    const logged = runLog({ title: "mtime probe", dbPath, configPath });
    const before = statSync(syncExportPath).mtimeMs;
    // A mutation-free re-export must compare-and-skip, not rewrite.
    runSyncExport({ dbPath, configPath });
    expect(statSync(syncExportPath).mtimeMs).toBe(before);
    // An update to the same status is a no-op mutation: no write-through.
    runUpdate({ frictionId: logged.id, status: "open", dbPath, configPath });
    expect(statSync(syncExportPath).mtimeMs).toBe(before);
  });

  it("peer recurrence fidelity: an explicit recurrenceOfId in the export data is counted even when replay-order heuristics would miss it", () => {
    // Reproduces the reviewer's proof: record 2 is exported with
    // recurrenceOfId=1 (the origin's own bookkeeping), but by the time it
    // replays into the scratch db, record 1's status has already been
    // flipped to 'resolved', so insertFriction's own open-root heuristic
    // (which requires the root to still be 'open') would fail to re-derive
    // the link and report 0 recurrences instead of 1.
    const peerPath = join(tmp, "recurrence-peer.json");
    writeFileSync(
      peerPath,
      JSON.stringify({
        origin: "peer-machine",
        records: [
          {
            title: "flaky test fails",
            toolSurface: "ci",
            capturedAt: "2026-01-01T00:00:00.000Z",
            status: "resolved",
            recurrenceOfId: null,
            source: "manual",
          },
          {
            title: "flaky test fails",
            toolSurface: "ci",
            capturedAt: "2026-01-05T00:00:00.000Z",
            status: "open",
            recurrenceOfId: 1,
            source: "manual",
          },
        ],
      }),
    );
    writeSyncExportConfig(`  peer_paths:\n    - ${JSON.stringify(peerPath)}\n`);
    const out = runDigest({
      groupBy: "tool",
      dbPath,
      configPath,
      includePeers: true,
    });
    const peer = out.peers![0];
    expect(peer.skipped).toBe(0);
    expect(peer.rows).toHaveLength(1);
    expect(peer.rows[0].group).toBe("ci");
    expect(peer.rows[0].total).toBe(2);
    expect(peer.rows[0].recurrences).toBe(1);
  });

  it("refuses a peer export over the 16 MiB limit as a warning naming size and limit, leaving local rows and other peers intact", () => {
    const bigPeer = join(tmp, "huge-peer.json");
    const fd = openSync(bigPeer, "w");
    try {
      ftruncateSync(fd, 16 * 1024 * 1024 + 1);
    } finally {
      closeSync(fd);
    }
    const goodPeer = join(tmp, "good-peer.json");
    writeFileSync(
      goodPeer,
      JSON.stringify({
        origin: "good-machine",
        records: [
          {
            title: "good friction",
            toolSurface: "tool-good",
            capturedAt: "2026-01-01T00:00:00.000Z",
            status: "open",
            source: "manual",
            recurrenceOfId: null,
          },
        ],
      }),
    );
    writeSyncExportConfig(
      `  peer_paths:\n    - ${JSON.stringify(bigPeer)}\n    - ${JSON.stringify(goodPeer)}\n`,
    );
    const db = new FrictionDb(dbPath);
    try {
      db.insertFriction({
        title: "local friction",
        toolSurface: "tool-local",
        source: "manual",
      });
    } finally {
      db.close();
    }

    const localOnly = runDigest({ groupBy: "tool", dbPath });
    const out = runDigest({
      groupBy: "tool",
      dbPath,
      configPath,
      includePeers: true,
    });
    // Local digest is completely unaffected.
    expect(out.rows).toEqual(localOnly.rows);
    expect(out.peers).toHaveLength(2);
    const bigSection = out.peers![0];
    expect(bigSection.rows).toEqual([]);
    expect(bigSection.skipped).toBe(0);
    expect(bigSection.error).toContain(String(16 * 1024 * 1024 + 1));
    expect(bigSection.error).toContain("16 MiB");
    expect(bigSection.error).toContain("16777216");
    // The other peer is unchanged.
    const goodSection = out.peers![1];
    expect(goodSection.error).toBeUndefined();
    expect(goodSection.origin).toBe("good-machine");
    expect(goodSection.rows.map((r) => r.group)).toEqual(["tool-good"]);
    expect(() => formatDigest(out)).not.toThrow();
  });

  it("refuses a peer export that reports no size but streams past the 16 MiB limit", () => {
    // A FIFO peer reports fstat size 0, so only the bytes read can show it
    // is over the limit. Through the CLI the peer read must stop shortly
    // past the limit (a reader that trusted the reported size would keep
    // reading the whole stream) and turn that one peer into a warning while
    // the local digest still renders. With no exact size, the warning says
    // the peer is "more than" the limit rather than naming a byte count.
    const big = join(tmp, "stream-peer.json");
    execFileSync("mkfifo", [big]);
    const cfg = join(tmp, "fifo-sync-config.yml");
    writeFileSync(
      cfg,
      `sync_export:\n  path: ${JSON.stringify(join(tmp, "local-sync-out.json"))}\n  origin: test-machine\n  peer_paths:\n    - ${JSON.stringify(big)}\n`,
    );
    const db = new FrictionDb(dbPath);
    try {
      db.insertFriction({
        title: "local still renders",
        toolSurface: "tool-local",
        source: "manual",
      });
    } finally {
      db.close();
    }
    const pieces = Math.floor((16 * 1024 * 1024) / 200) + 4096;
    const writer = spawn(
      "/bin/sh",
      [
        "-c",
        `dd if=/dev/zero bs=200 count=${pieces} 2>/dev/null > "$1"`,
        "sh",
        big,
      ],
      { stdio: "ignore" },
    );
    try {
      const r = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          join(PKG, "src", "cli.ts"),
          "digest",
          "--group-by",
          "tool",
          "--include-peers",
          "--db",
          dbPath,
          "--config",
          cfg,
        ],
        {
          cwd: PKG,
          encoding: "utf8",
          timeout: 60000,
          env: {
            HOME: tmp,
            PATH: process.env["PATH"],
            GIT_ALLOW_PROTOCOL: "file",
          },
        },
      );
      expect(r.status).toBe(0); // the digest itself succeeds despite the peer
      expect(r.stdout).toContain("tool-local"); // the local digest still renders
      expect(r.stderr).toContain(
        "skipped: peer file is more than 16777216 bytes",
      );
      expect(r.stderr).toContain("16 MiB");
    } finally {
      writer.kill();
    }
  }, 120_000);
});

const CLI_TEST_MS = 40_000;
const CLI_KILL_MS = 15_000;

describe("CLI --config on log, scan, import, update and rm (real process)", () => {
  interface CliSetup {
    dir: string;
    dbPath: string;
    flagConfig: string;
    envConfig: string;
    defaultConfig: string;
    exports: Record<
      "flag" | "variable" | "default",
      { path: string; origin: string }
    >;
  }

  function cli(
    setup: CliSetup,
    args: string[],
    extraEnv: NodeJS.ProcessEnv = {},
    input?: string,
  ) {
    return spawnSync(
      process.execPath,
      ["--import", "tsx", join(PKG, "src", "cli.ts"), ...args],
      {
        cwd: PKG,
        env: {
          HOME: setup.dir,
          PATH: process.env["PATH"],
          XDG_CONFIG_HOME: join(setup.dir, "xdg"),
          XDG_DATA_HOME: join(setup.dir, "data"),
          ...extraEnv,
        },
        encoding: "utf8",
        timeout: CLI_KILL_MS,
        input,
      },
    );
  }

  function makeSetup(): CliSetup {
    const dir = mkdtempSync(join(tmpdir(), "friction-log-cli-config-"));
    const writeConfig = (path: string, exportPath: string, origin: string) => {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(
        path,
        `sync_export:\n  path: ${JSON.stringify(exportPath)}\n  origin: ${origin}\n`,
      );
    };
    const flagConfig = join(dir, "flag.yml");
    const envConfig = join(dir, "env.yml");
    const defaultConfig = join(dir, "xdg", "friction-log", "config.yml");
    writeConfig(flagConfig, join(dir, "flag-export.json"), "flag-origin");
    writeConfig(envConfig, join(dir, "env-export.json"), "env-origin");
    writeConfig(
      defaultConfig,
      join(dir, "default-export.json"),
      "default-origin",
    );
    return {
      dir,
      dbPath: join(dir, "db.sqlite"),
      flagConfig,
      envConfig,
      defaultConfig,
      exports: {
        flag: { path: join(dir, "flag-export.json"), origin: "flag-origin" },
        variable: { path: join(dir, "env-export.json"), origin: "env-origin" },
        default: {
          path: join(dir, "default-export.json"),
          origin: "default-origin",
        },
      },
    };
  }

  function sourceArgs(
    setup: CliSetup,
    source: "flag" | "variable" | "default",
  ): { configArgs: string[]; env: NodeJS.ProcessEnv } {
    if (source === "flag") {
      return {
        configArgs: ["--config", setup.flagConfig],
        env: { FRICTION_LOG_CONFIG: setup.envConfig },
      };
    }
    if (source === "variable") {
      return { configArgs: [], env: { FRICTION_LOG_CONFIG: setup.envConfig } };
    }
    return { configArgs: [], env: {} };
  }

  function seedId(setup: CliSetup): number {
    const r = cli(setup, [
      "log",
      "--title",
      "seed",
      "--db",
      setup.dbPath,
      "--config",
      join(setup.dir, "missing.yml"),
    ]);
    expect(r.status).toBe(0);
    const m = /friction id=(\d+)/.exec(r.stdout);
    expect(m).not.toBeNull();
    return Number(m![1]);
  }

  function runCommand(
    setup: CliSetup,
    command: string,
    configArgs: string[],
    env: NodeJS.ProcessEnv,
  ) {
    const db = ["--db", setup.dbPath];
    if (command === "log") {
      return cli(
        setup,
        ["log", "--title", "cli row", ...db, ...configArgs],
        env,
      );
    }
    if (command === "scan") {
      const transcript = join(setup.dir, "s1.jsonl");
      writeScanTranscript(transcript);
      return cli(
        setup,
        [
          "scan",
          "--transcript",
          transcript,
          "--session",
          "s1",
          ...db,
          ...configArgs,
        ],
        env,
      );
    }
    if (command === "import") {
      const importDir = join(setup.dir, "memory");
      mkdirSync(importDir, { recursive: true });
      writeFileSync(
        join(importDir, "a.md"),
        "---\ntitle: imported friction\n---\nbody\n",
      );
      return cli(setup, ["import", importDir, ...db, ...configArgs], env);
    }
    if (command === "update") {
      return cli(
        setup,
        [
          "update",
          String(seedId(setup)),
          "--status",
          "resolved",
          ...db,
          ...configArgs,
        ],
        env,
      );
    }
    return cli(setup, ["rm", String(seedId(setup)), ...db, ...configArgs], env);
  }

  function readExport(path: string): {
    origin: string;
    records: Array<Record<string, unknown>>;
  } {
    return JSON.parse(readFileSync(path, "utf8")) as {
      origin: string;
      records: Array<Record<string, unknown>>;
    };
  }

  const COMMANDS = ["log", "scan", "import", "update", "rm"] as const;
  const SOURCES = ["flag", "variable", "default"] as const;

  it.each(COMMANDS.flatMap((c) => SOURCES.map((s) => [c, s] as const)))(
    "%s reads sync_export from the %s config source",
    (command, source) => {
      const setup = makeSetup();
      try {
        const { configArgs, env } = sourceArgs(setup, source);
        const r = runCommand(setup, command, configArgs, env);
        expect(r.status).toBe(0);
        const expected = setup.exports[source];
        expect(existsSync(expected.path)).toBe(true);
        const payload = readExport(expected.path);
        expect(payload.origin).toBe(expected.origin);
        expect(payload.records).toHaveLength(command === "rm" ? 0 : 1);
        if (command === "update") {
          expect(payload.records[0].status).toBe("resolved");
        }
        for (const other of SOURCES) {
          if (other !== source) {
            expect(existsSync(setup.exports[other].path)).toBe(false);
          }
        }
      } finally {
        rmSync(setup.dir, { recursive: true, force: true });
      }
    },
    CLI_TEST_MS,
  );

  it(
    "scan --stdin-payload carries --config through the payload branch",
    () => {
      const setup = makeSetup();
      try {
        const transcript = join(setup.dir, "stdin.jsonl");
        writeScanTranscript(transcript);
        const r = cli(
          setup,
          [
            "scan",
            "--stdin-payload",
            "--db",
            setup.dbPath,
            "--config",
            setup.flagConfig,
          ],
          { FRICTION_LOG_CONFIG: setup.envConfig },
          JSON.stringify({
            session_id: "stdin-session",
            transcript_path: transcript,
          }),
        );
        expect(r.status).toBe(0);
        expect(readExport(setup.exports.flag.path).origin).toBe("flag-origin");
        expect(existsSync(setup.exports.variable.path)).toBe(false);
      } finally {
        rmSync(setup.dir, { recursive: true, force: true });
      }
    },
    CLI_TEST_MS,
  );

  it.each(COMMANDS.flatMap((c) => ["", "   "].map((v) => [c, v] as const)))(
    "%s with blank --config %j refuses before storing, whatever FRICTION_LOG_CONFIG says",
    (command, blank) => {
      const setup = makeSetup();
      try {
        const r = runCommand(setup, command, ["--config", blank], {
          FRICTION_LOG_CONFIG: setup.envConfig,
        });
        expect(r.status).toBe(1);
        expect(r.stderr).toMatch(/^friction-log: config path is empty/);
        if (command === "update" || command === "rm") {
          const db = new FrictionDb(setup.dbPath);
          try {
            expect(db.listFrictions({ limit: 100 })).toHaveLength(1);
            expect(db.listFrictions({ limit: 100 })[0].status).toBe("open");
          } finally {
            db.close();
          }
        } else {
          expect(existsSync(setup.dbPath)).toBe(false);
        }
        for (const s of SOURCES) {
          expect(existsSync(setup.exports[s].path)).toBe(false);
        }
      } finally {
        rmSync(setup.dir, { recursive: true, force: true });
      }
    },
    CLI_TEST_MS,
  );

  it.each(["", "   "] as const)(
    "scan --silent with blank --config %j prints one stderr line, exits 0, stores nothing",
    (blank) => {
      const setup = makeSetup();
      try {
        const r = cli(
          setup,
          [
            "scan",
            "--silent",
            "--stdin-payload",
            "--db",
            setup.dbPath,
            "--config",
            blank,
          ],
          { FRICTION_LOG_CONFIG: setup.envConfig },
          "{}",
        );
        expect(r.status).toBe(0);
        expect(r.stderr.trim().split("\n")).toHaveLength(1);
        expect(r.stderr).toContain("config path is empty");
        expect(existsSync(setup.dbPath)).toBe(false);
      } finally {
        rmSync(setup.dir, { recursive: true, force: true });
      }
    },
    CLI_TEST_MS,
  );

  it(
    "log with a missing --config file stores the row, exports nothing, and ignores FRICTION_LOG_CONFIG",
    () => {
      const setup = makeSetup();
      try {
        const r = cli(
          setup,
          [
            "log",
            "--title",
            "missing config",
            "--db",
            setup.dbPath,
            "--config",
            join(setup.dir, "no-such.yml"),
          ],
          { FRICTION_LOG_CONFIG: setup.envConfig },
        );
        expect(r.status).toBe(0);
        expect(existsSync(setup.exports.variable.path)).toBe(false);
        const db = new FrictionDb(setup.dbPath);
        try {
          expect(db.listFrictions({ limit: 100 })).toHaveLength(1);
        } finally {
          db.close();
        }
      } finally {
        rmSync(setup.dir, { recursive: true, force: true });
      }
    },
    CLI_TEST_MS,
  );

  it(
    "log with an unreadable --config leaves the change in place, warns, and exits 0",
    () => {
      const setup = makeSetup();
      try {
        const broken = join(setup.dir, "broken.yml");
        writeFileSync(broken, "sinks: hello\n");
        const r = cli(setup, [
          "log",
          "--title",
          "broken config",
          "--db",
          setup.dbPath,
          "--config",
          broken,
        ]);
        expect(r.status).toBe(0);
        expect(r.stderr).toContain("sync-export write-through failed");
        const db = new FrictionDb(setup.dbPath);
        try {
          expect(db.listFrictions({ limit: 100 })).toHaveLength(1);
        } finally {
          db.close();
        }
      } finally {
        rmSync(setup.dir, { recursive: true, force: true });
      }
    },
    CLI_TEST_MS,
  );

  it.each([
    ["   ", "   ", "flag", "flag-origin"],
    ["   ", "env-origin-override", "flag", "env-origin-override"],
    ["env-override.json", "   ", "env-override.json", "flag-origin"],
    [
      "env-override.json",
      "env-origin-override",
      "env-override.json",
      "env-origin-override",
    ],
  ] as const)(
    "blank sync-export env counts as unset (path=%j origin=%j)",
    (envPathValue, envOriginValue, expectedFile, expectedOrigin) => {
      const setup = makeSetup();
      try {
        const r = cli(
          setup,
          [
            "log",
            "--title",
            "env blank",
            "--db",
            setup.dbPath,
            "--config",
            setup.flagConfig,
          ],
          {
            FRICTION_LOG_SYNC_EXPORT_PATH:
              envPathValue === "   "
                ? envPathValue
                : join(setup.dir, envPathValue),
            FRICTION_LOG_SYNC_EXPORT_ORIGIN: envOriginValue,
          },
        );
        expect(r.status).toBe(0);
        const expected =
          expectedFile === "flag"
            ? setup.exports.flag.path
            : join(setup.dir, expectedFile);
        expect(readExport(expected).origin).toBe(expectedOrigin);
        // A blank name would resolve against the working directory of the CLI.
        expect(existsSync(join(PKG, "   "))).toBe(false);
      } finally {
        rmSync(join(PKG, "   "), { force: true });
        rmSync(setup.dir, { recursive: true, force: true });
      }
    },
    CLI_TEST_MS,
  );
});
