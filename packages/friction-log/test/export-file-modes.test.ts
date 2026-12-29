import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  closeSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

  it("does not follow a symlink planted at the temp path and publishes a regular 0600 file", () => {
    seedFriction("a");
    const target = join(tmp, "friction-log.json");
    const victim = join(tmp, "victim.txt");
    writeFileSync(victim, "untouched\n");
    chmodSync(victim, 0o644);
    symlinkSync(victim, `${target}.${process.pid}.tmp`);
    writeSyncExportConfig(target);

    runSyncExport({ dbPath, configPath });

    expect(readFileSync(victim, "utf8")).toBe("untouched\n");
    expect(modeOf(victim)).toBe(0o644);
    expect(lstatSync(target).isFile()).toBe(true);
    expect(lstatSync(target).isSymbolicLink()).toBe(false);
    expect(modeOf(target)).toBe(0o600);
    expect(existsSync(`${target}.${process.pid}.tmp`)).toBe(false);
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
  it("empties an existing --out file that is longer than the new export", () => {
    seedFriction("a");
    const outPath = join(tmp, "out.json");
    writeFileSync(outPath, "x".repeat(50_000));

    const res = runExport({ format: "json", out: outPath, dbPath });

    expect(readFileSync(outPath, "utf8")).toBe(res.rendered);
  });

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

describe("export --out naming a symbolic link", () => {
  it.each([
    ["a regular file", true, "out.json"],
    ["nothing", false, "out.json"],
    // A number for a name must not pass as a descriptor.
    ["a regular file under a number for a name", true, "3"],
  ])(
    "refuses a link to %s, naming the path and leaving the target alone",
    (_label, exists, name) => {
      seedFriction("a");
      const target = join(tmp, "victim.txt");
      if (exists) {
        writeFileSync(target, "untouched\n");
        chmodSync(target, 0o644);
      }
      const outPath = join(tmp, name);
      symlinkSync(target, outPath);

      expect(() => runExport({ format: "json", out: outPath, dbPath })).toThrow(
        `symbolic link ${outPath}`,
      );

      expect(lstatSync(outPath).isSymbolicLink()).toBe(true);
      expect(existsSync(target)).toBe(exists);
      if (exists) {
        expect(readFileSync(target, "utf8")).toBe("untouched\n");
        expect(modeOf(target)).toBe(0o644);
      }
    },
  );

  it("reports a missing directory as that, not as a link", () => {
    seedFriction("a");
    const outPath = join(tmp, "missing", "out.json");

    expect(() => runExport({ format: "json", out: outPath, dbPath })).toThrow(
      /^ENOENT/,
    );
  });

  it("writes through a link to a device", () => {
    seedFriction("a");
    const outPath = join(tmp, "null-link");
    symlinkSync("/dev/null", outPath);

    const res = runExport({ format: "json", out: outPath, dbPath });

    expect(res.count).toBe(1);
  });
});

// On macOS `/dev/fd/3` is the descriptor itself; on Linux it is a link the
// kernel keeps, which the link rule must not mistake for one put at the path.
describe("export --out naming an inherited descriptor", () => {
  it.each([
    ["a regular file", '"$@" 3>"$SINK"'],
    ["a pipe", '{ "$@" 3>&1 1>/dev/null; } | cat >"$SINK"'],
  ])(
    "writes to /dev/fd/3 when descriptor 3 is %s",
    (_label, script) => {
      seedFriction("a");
      const sinkPath = join(tmp, "fd3.txt");
      const res = spawnSync(
        "/bin/sh",
        [
          "-c",
          script,
          "sh",
          process.execPath,
          "--import",
          "tsx",
          join(PKG, "src", "cli.ts"),
          "export",
          "--out",
          "/dev/fd/3",
        ],
        {
          cwd: PKG,
          encoding: "utf8",
          timeout: CHILD_KILL_MS,
          env: {
            ...process.env,
            HOME: tmp,
            XDG_CONFIG_HOME: join(tmp, "cfg"),
            XDG_DATA_HOME: join(tmp, "data"),
            FRICTION_LOG_CONFIG: configPath,
            FRICTION_LOG_DB: dbPath,
            SINK: sinkPath,
          },
        },
      );

      expect(res.stderr).not.toContain("symbolic link");
      expect(res.status).toBe(0);
      const records = JSON.parse(readFileSync(sinkPath, "utf8")) as unknown[];
      expect(records).toHaveLength(1);
    },
    REAL_PROCESS_TEST_MS,
  );
});

describe("export --out and open descriptors", () => {
  it("leaves none open after several exports", () => {
    seedFriction("a");
    const out = join(tmp, "out.json");
    runExport({ format: "json", out, dbPath });
    const openDescriptors = () => readdirSync("/dev/fd").length;

    const before = openDescriptors();
    for (let i = 0; i < 5; i += 1) {
      runExport({ format: "json", out, dbPath });
    }

    expect(openDescriptors()).toBe(before);
  });
});

describe("export --out naming another process's descriptor", () => {
  // The shell is the other process. The command inherits descriptor 3 on the
  // same file, so only the directory of the path tells the two apart.
  it.runIf(process.platform === "linux")(
    "refuses /proc/<pid>/fd/3 and leaves the file unchanged",
    () => {
      seedFriction("a");
      const sinkPath = join(tmp, "fd3.txt");
      const res = spawnSync(
        "/bin/sh",
        [
          "-c",
          'exec 3>"$SINK"; echo keep >&3; "$@" "/proc/$$/fd/3"; exit $?',
          "sh",
          process.execPath,
          "--import",
          "tsx",
          join(PKG, "src", "cli.ts"),
          "export",
          "--out",
        ],
        {
          cwd: PKG,
          encoding: "utf8",
          timeout: CHILD_KILL_MS,
          env: {
            ...process.env,
            HOME: tmp,
            XDG_CONFIG_HOME: join(tmp, "cfg"),
            XDG_DATA_HOME: join(tmp, "data"),
            FRICTION_LOG_CONFIG: configPath,
            FRICTION_LOG_DB: dbPath,
            SINK: sinkPath,
          },
        },
      );

      expect(res.stderr).toContain("symbolic link /proc/");
      expect(res.status).toBe(1);
      expect(readFileSync(sinkPath, "utf8")).toBe("keep\n");
    },
    REAL_PROCESS_TEST_MS,
  );
});

describe("export --out on files that are not regular files", () => {
  it("writes to /dev/null without trying to change its mode", () => {
    seedFriction("a");

    const res = runExport({ format: "json", out: "/dev/null", dbPath });

    expect(res.count).toBe(1);
  });

  it(
    "writes through a pipe (--out /dev/stdout with a piped stdout) and exits 0",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "friction-log-modes-pipe-"));
      try {
        const res = spawnSync(
          process.execPath,
          [
            "--import",
            "tsx",
            join(PKG, "src", "cli.ts"),
            "export",
            "--format",
            "json",
            "--out",
            "/dev/stdout",
          ],
          {
            cwd: PKG,
            encoding: "utf8",
            timeout: CHILD_KILL_MS,
            stdio: ["ignore", "pipe", "pipe"],
            env: {
              ...process.env,
              HOME: dir,
              XDG_CONFIG_HOME: join(dir, "cfg"),
              XDG_DATA_HOME: join(dir, "data"),
              FRICTION_LOG_CONFIG: join(dir, "none.yml"),
              FRICTION_LOG_DB: join(dir, "db.sqlite"),
            },
          },
        );
        expect(res.stderr).not.toContain("EINVAL");
        expect(res.status).toBe(0);
        expect(JSON.parse(res.stdout)).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    REAL_PROCESS_TEST_MS,
  );
});

describe("export --out naming this process's stdout or stderr", () => {
  it.each([
    ["/dev/stdout", "stdout"],
    ["/dev/fd/1", "stdout"],
    ["/proc/self/fd/1", "stdout"],
    ["/dev/stderr", "stderr"],
    ["/dev/fd/2", "stderr"],
    ["/proc/self/fd/2", "stderr"],
  ] as const)(
    "%s is written through process.%s, not opened again",
    (out, stream) => {
      seedFriction("a");
      const spy = vi
        .spyOn(process[stream], "write")
        .mockImplementation(() => true);
      try {
        const res = runExport({ format: "json", out, dbPath });
        expect(spy).toHaveBeenCalledWith(res.rendered);
      } finally {
        spy.mockRestore();
      }
    },
  );
});

describe("export --out /dev/stdout redirected to a regular file", () => {
  it(
    "appends to the redirect target without truncating it or changing its mode",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "friction-log-modes-redirect-"));
      const target = join(dir, "out.txt");
      writeFileSync(target, "prior line\n");
      chmodSync(target, 0o644);
      const fd = openSync(target, "a");
      try {
        const res = spawnSync(
          process.execPath,
          [
            "--import",
            "tsx",
            join(PKG, "src", "cli.ts"),
            "export",
            "--format",
            "json",
            "--out",
            "/dev/stdout",
          ],
          {
            cwd: PKG,
            encoding: "utf8",
            timeout: CHILD_KILL_MS,
            stdio: ["ignore", fd, "pipe"],
            env: {
              ...process.env,
              HOME: dir,
              XDG_CONFIG_HOME: join(dir, "cfg"),
              XDG_DATA_HOME: join(dir, "data"),
              FRICTION_LOG_CONFIG: join(dir, "none.yml"),
              FRICTION_LOG_DB: join(dir, "db.sqlite"),
            },
          },
        );
        expect(res.status).toBe(0);
        const text = readFileSync(target, "utf8");
        expect(text.startsWith("prior line\n")).toBe(true);
        expect(JSON.parse(text.slice("prior line\n".length))).toEqual([]);
        expect(modeOf(target)).toBe(0o644);
      } finally {
        closeSync(fd);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    REAL_PROCESS_TEST_MS,
  );
});

describe("export --out naming the redirect target in another spelling", () => {
  it.each([
    ["a symlink to /dev/stdout", "link"],
    ["the redirected file itself", "same"],
    ["a symlink to the redirected file", "link-to-file"],
  ] as const)(
    "%s keeps the append redirect's content and mode",
    (_label, kind) => {
      const dir = mkdtempSync(join(tmpdir(), "friction-log-modes-spelling-"));
      const target = join(dir, "out.txt");
      writeFileSync(target, "prior line\n");
      chmodSync(target, 0o644);
      let outPath = target;
      if (kind === "link") {
        outPath = join(dir, "stdout-link");
        symlinkSync("/dev/stdout", outPath);
      } else if (kind === "link-to-file") {
        outPath = join(dir, "file-link");
        symlinkSync(target, outPath);
      }
      const fd = openSync(target, "a");
      try {
        const res = spawnSync(
          process.execPath,
          [
            "--import",
            "tsx",
            join(PKG, "src", "cli.ts"),
            "export",
            "--format",
            "json",
            "--out",
            outPath,
          ],
          {
            cwd: PKG,
            encoding: "utf8",
            timeout: CHILD_KILL_MS,
            stdio: ["ignore", fd, "pipe"],
            env: {
              ...process.env,
              HOME: dir,
              XDG_CONFIG_HOME: join(dir, "cfg"),
              XDG_DATA_HOME: join(dir, "data"),
              FRICTION_LOG_CONFIG: join(dir, "none.yml"),
              FRICTION_LOG_DB: join(dir, "db.sqlite"),
            },
          },
        );
        expect(res.status).toBe(0);
        const text = readFileSync(target, "utf8");
        expect(text.startsWith("prior line\n")).toBe(true);
        expect(JSON.parse(text.slice("prior line\n".length))).toEqual([]);
        expect(modeOf(target)).toBe(0o644);
      } finally {
        closeSync(fd);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    REAL_PROCESS_TEST_MS,
  );
});

describe("export --out naming a redirected stderr in another spelling", () => {
  it(
    "writes through stderr and keeps the redirect's content and mode",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "friction-log-modes-stderr-"));
      const target = join(dir, "err.txt");
      writeFileSync(target, "prior line\n");
      chmodSync(target, 0o644);
      const outPath = join(dir, "stderr-link");
      symlinkSync("/dev/stderr", outPath);
      const fd = openSync(target, "a");
      try {
        const res = spawnSync(
          process.execPath,
          [
            "--import",
            "tsx",
            join(PKG, "src", "cli.ts"),
            "export",
            "--format",
            "json",
            "--out",
            outPath,
          ],
          {
            cwd: PKG,
            encoding: "utf8",
            timeout: CHILD_KILL_MS,
            stdio: ["ignore", "pipe", fd],
            env: {
              ...process.env,
              HOME: dir,
              XDG_CONFIG_HOME: join(dir, "cfg"),
              XDG_DATA_HOME: join(dir, "data"),
              FRICTION_LOG_CONFIG: join(dir, "none.yml"),
              FRICTION_LOG_DB: join(dir, "db.sqlite"),
            },
          },
        );
        expect(res.status).toBe(0);
        expect(res.stdout).toBe("");
        const text = readFileSync(target, "utf8");
        expect(text.startsWith("prior line\n[]\n")).toBe(true);
        expect(modeOf(target)).toBe(0o644);
      } finally {
        closeSync(fd);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    REAL_PROCESS_TEST_MS,
  );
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
