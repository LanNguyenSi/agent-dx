import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runExport } from "../src/commands/export.js";
import { runSyncExport } from "../src/commands/sync-export.js";
import { FrictionDb } from "../src/db.js";

const PKG = join(import.meta.dirname, "..");
const REAL_PROCESS_TEST_MS = 40_000;
const CHILD_KILL_MS = 15_000;

const ENV_KEYS = [
  "FRICTION_LOG_SYNC_EXPORT_PATH",
  "FRICTION_LOG_SYNC_EXPORT_ORIGIN",
  "FRICTION_LOG_DB",
  "FRICTION_LOG_CONFIG",
] as const;

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

let tmp: string;
let dbPath: string;
let configPath: string;
let savedEnv: Record<string, string | undefined>;
let savedUmask: number;

// Every assertion below is about the modes friction-log itself asks for, so
// the umask of the machine running the suite must not be able to explain (or
// hide) a group/world bit: pin 0o022, which would leave 0644 / 0755 on a
// plain default write, and restore it afterwards.
beforeEach(() => {
  savedUmask = process.umask(0o022);
  tmp = mkdtempSync(join(tmpdir(), "friction-log-file-modes-"));
  dbPath = join(tmp, "db.sqlite");
  configPath = join(tmp, "config.yml");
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

function seedFriction(title: string): void {
  const db = new FrictionDb(dbPath);
  try {
    db.insertFriction({ title, source: "manual" });
  } finally {
    db.close();
  }
}

function writeSyncExportConfig(path: string): void {
  writeFileSync(
    configPath,
    `sync_export:\n  path: ${JSON.stringify(path)}\n  origin: test-machine\n`,
  );
}

describe("sync-export file modes", () => {
  it("writes a new export file 0600 and creates a missing destination directory 0700", () => {
    seedFriction("a");
    const parent = join(tmp, "synced-by-me");
    mkdirSync(parent, { mode: 0o755 });
    const createdDir = join(parent, "nested");
    const target = join(createdDir, "friction-log.json");
    writeSyncExportConfig(target);

    runSyncExport({ dbPath, configPath });

    expect(modeOf(target)).toBe(0o600);
    expect(modeOf(target) & 0o077).toBe(0);
    expect(modeOf(createdDir)).toBe(0o700);
    expect(modeOf(createdDir) & 0o077).toBe(0);
    // A directory that already existed is not re-modelled.
    expect(modeOf(parent)).toBe(0o755);
  });

  it("leaves an existing destination directory's mode unchanged", () => {
    seedFriction("a");
    const existingDir = join(tmp, "already-there");
    mkdirSync(existingDir, { mode: 0o755 });
    const target = join(existingDir, "friction-log.json");
    writeSyncExportConfig(target);

    runSyncExport({ dbPath, configPath });

    expect(modeOf(target)).toBe(0o600);
    expect(modeOf(existingDir)).toBe(0o755);
  });

  it("narrows an existing 0644 export file to 0600 when the content changes", () => {
    seedFriction("a");
    const target = join(tmp, "friction-log.json");
    writeFileSync(target, '{"origin":"test-machine","records":[]}\n');
    chmodSync(target, 0o644);
    writeSyncExportConfig(target);

    runSyncExport({ dbPath, configPath });

    expect(modeOf(target)).toBe(0o600);
    expect(modeOf(target) & 0o077).toBe(0);
    const payload = JSON.parse(readFileSync(target, "utf8")) as {
      records: unknown[];
    };
    expect(payload.records).toHaveLength(1);
  });

  it("publishes 0600 even when a 0644 temp file from a crashed run is already there", () => {
    seedFriction("a");
    const target = join(tmp, "friction-log.json");
    const staleTmp = `${target}.${process.pid}.tmp`;
    writeFileSync(staleTmp, "left behind by a crashed run\n");
    chmodSync(staleTmp, 0o644);
    writeSyncExportConfig(target);

    runSyncExport({ dbPath, configPath });

    expect(modeOf(target)).toBe(0o600);
    expect(modeOf(target) & 0o077).toBe(0);
    const payload = JSON.parse(readFileSync(target, "utf8")) as {
      records: unknown[];
    };
    expect(payload.records).toHaveLength(1);
    expect(existsSync(staleTmp)).toBe(false);
  });

  it("skips the write when the content is unchanged, so the mode on disk stays whatever it was", () => {
    seedFriction("a");
    const target = join(tmp, "friction-log.json");
    writeSyncExportConfig(target);

    runSyncExport({ dbPath, configPath });
    expect(modeOf(target)).toBe(0o600);

    // The skip is a property of the content compare, not of the mode: an
    // unchanged re-export must not touch the file at all, so a mode someone
    // else put on it survives until the content actually changes again.
    chmodSync(target, 0o644);
    const before = statSync(target);
    runSyncExport({ dbPath, configPath });
    const after = statSync(target);

    expect(modeOf(target)).toBe(0o644);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });
});

describe("export --out file modes", () => {
  it("writes a new --out file 0600", () => {
    seedFriction("a");
    const outPath = join(tmp, "out.json");

    const res = runExport({ format: "json", out: outPath, dbPath });

    expect(modeOf(outPath)).toBe(0o600);
    expect(modeOf(outPath) & 0o077).toBe(0);
    expect(readFileSync(outPath, "utf8")).toBe(res.rendered);
  });

  it("narrows an existing 0644 --out file to 0600 and replaces its content", () => {
    seedFriction("a");
    const outPath = join(tmp, "out.json");
    writeFileSync(outPath, "world readable placeholder\n");
    chmodSync(outPath, 0o644);

    const res = runExport({ format: "csv", out: outPath, dbPath });

    expect(modeOf(outPath)).toBe(0o600);
    expect(modeOf(outPath) & 0o077).toBe(0);
    const onDisk = readFileSync(outPath, "utf8");
    expect(onDisk).toBe(res.rendered);
    expect(onDisk).not.toContain("placeholder");
  });
});

describe("sync-export through the real CLI", () => {
  it(
    "leaves the file the next reader opens with no group or world bits",
    async () => {
      const cliDir = mkdtempSync(join(tmpdir(), "friction-log-modes-cli-"));
      const target = join(cliDir, "synced", "cli.json");
      try {
        const res = spawnSync(
          process.execPath,
          ["--import", "tsx", join(PKG, "src", "cli.ts"), "sync-export"],
          {
            cwd: PKG,
            encoding: "utf8",
            timeout: CHILD_KILL_MS,
            env: {
              ...process.env,
              HOME: cliDir,
              XDG_CONFIG_HOME: join(cliDir, "cfg"),
              XDG_DATA_HOME: join(cliDir, "data"),
              FRICTION_LOG_CONFIG: join(cliDir, "none.yml"),
              FRICTION_LOG_DB: join(cliDir, "db.sqlite"),
              FRICTION_LOG_SYNC_EXPORT_PATH: target,
              FRICTION_LOG_SYNC_EXPORT_ORIGIN: "cli-machine",
            },
          },
        );
        expect(res.status).toBe(0);
        expect(res.stderr).toContain("sync-export: wrote");
        expect(res.stderr).not.toContain("failed");

        // The consumer's own view: stat and read what the next process opens.
        expect(statSync(target).mode & 0o077).toBe(0);
        expect(statSync(join(cliDir, "synced")).mode & 0o077).toBe(0);
        expect(
          (JSON.parse(readFileSync(target, "utf8")) as { origin: string })
            .origin,
        ).toBe("cli-machine");
      } finally {
        rmSync(cliDir, { recursive: true, force: true });
      }
    },
    REAL_PROCESS_TEST_MS,
  );
});
