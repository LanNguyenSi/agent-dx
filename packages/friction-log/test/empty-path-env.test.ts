import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runList } from "../src/commands/list.js";
import { runLog } from "../src/commands/log.js";
import { loadConfig } from "../src/config.js";
import { FrictionDb } from "../src/db.js";
import {
  defaultConfigPath,
  defaultDbPath,
  defaultMarkdownSinkDir,
  envPath,
  syncExportOriginOverride,
  syncExportPathOverride,
} from "../src/paths.js";
import { MarkdownFileSink } from "../src/sinks/markdown-file.js";
import { loadTemplate, render } from "../src/templates.js";
import type { Friction } from "../src/types.js";

const PKG = join(import.meta.dirname, "..");
// `--import tsx` is resolved against the working directory, so the children
// run from another directory (the relative-path tests below) need the loader's
// absolute path, which is what that specifier resolves to from this package.
const TSX_LOADER = createRequire(join(PKG, "package.json")).resolve("tsx");
// Real-process tests spawn tsx; keep them well above vitest's 5 s default and
// below the child kill timer.
const REAL_PROCESS_TEST_MS = 40_000;
const CHILD_KILL_MS = 15_000;

const EMPTY = "";
const BLANK = "   ";

const XDG_DATA_DEFAULT_DB = join(
  homedir(),
  ".local",
  "share",
  "friction-log",
  "db.sqlite",
);
const XDG_CONFIG_DEFAULT_CONFIG = join(
  homedir(),
  ".config",
  "friction-log",
  "config.yml",
);
const XDG_DATA_DEFAULT_MARKDOWN = join(
  homedir(),
  ".local",
  "share",
  "friction-log",
  "frictions",
);

const PATH_ENV_KEYS = [
  "FRICTION_LOG_DB",
  "FRICTION_LOG_CONFIG",
  "FRICTION_LOG_MARKDOWN_DIR",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "FRICTION_LOG_SYNC_EXPORT_PATH",
  "FRICTION_LOG_SYNC_EXPORT_ORIGIN",
] as const;

function setEnv(name: (typeof PATH_ENV_KEYS)[number], value: string): void {
  process.env[name] = value;
}

let scratch: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "fl-empty-path-"));
  savedEnv = {};
  for (const k of PATH_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  for (const k of PATH_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(scratch, { recursive: true, force: true });
});

describe("envPath helper", () => {
  it("returns undefined for unset, empty and whitespace-only (unset wins)", () => {
    expect(envPath("FRICTION_LOG_DB")).toBeUndefined();
    setEnv("FRICTION_LOG_DB", EMPTY);
    expect(envPath("FRICTION_LOG_DB")).toBeUndefined();
    setEnv("FRICTION_LOG_DB", BLANK);
    expect(envPath("FRICTION_LOG_DB")).toBeUndefined();
  });

  it("returns a set value unchanged, not trimmed (set value wins)", () => {
    setEnv("FRICTION_LOG_DB", join(scratch, "db.sqlite"));
    expect(envPath("FRICTION_LOG_DB")).toBe(join(scratch, "db.sqlite"));
    setEnv("FRICTION_LOG_DB", " /keep/spaces ");
    expect(envPath("FRICTION_LOG_DB")).toBe(" /keep/spaces ");
  });
});

describe("FRICTION_LOG_SYNC_EXPORT_PATH / _ORIGIN overrides", () => {
  it("unset, empty and whitespace-only count as unset for both", () => {
    expect(syncExportPathOverride()).toBeUndefined();
    expect(syncExportOriginOverride()).toBeUndefined();
    setEnv("FRICTION_LOG_SYNC_EXPORT_PATH", EMPTY);
    setEnv("FRICTION_LOG_SYNC_EXPORT_ORIGIN", BLANK);
    expect(syncExportPathOverride()).toBeUndefined();
    expect(syncExportOriginOverride()).toBeUndefined();
  });

  it("a set value wins unchanged for both", () => {
    setEnv("FRICTION_LOG_SYNC_EXPORT_PATH", join(scratch, "export.json"));
    setEnv("FRICTION_LOG_SYNC_EXPORT_ORIGIN", "this-machine");
    expect(syncExportPathOverride()).toBe(join(scratch, "export.json"));
    expect(syncExportOriginOverride()).toBe("this-machine");
  });
});

describe("FRICTION_LOG_DB resolution", () => {
  it("unset falls back to the XDG data home default", () => {
    expect(defaultDbPath()).toBe(XDG_DATA_DEFAULT_DB);
  });

  it('empty value counts as unset and falls back to the default ("" -> default)', () => {
    setEnv("FRICTION_LOG_DB", EMPTY);
    expect(defaultDbPath()).toBe(XDG_DATA_DEFAULT_DB);
  });

  it("whitespace-only value counts as unset and falls back to the default", () => {
    setEnv("FRICTION_LOG_DB", BLANK);
    expect(defaultDbPath()).toBe(XDG_DATA_DEFAULT_DB);
  });

  it("a set value wins over the default", () => {
    const p = join(scratch, "explicit", "db.sqlite");
    setEnv("FRICTION_LOG_DB", p);
    expect(defaultDbPath()).toBe(p);
  });

  it.each([
    ["a plain relative path", "store.sqlite"],
    ["a relative path with directories", "var/db/store.sqlite"],
    ["a path relative to the current directory", "./store.sqlite"],
    ["the current directory", "."],
    [":memory:", ":memory:"],
  ])(
    "%s is kept exactly as given (resolved against the working directory)",
    (_label, value) => {
      setEnv("FRICTION_LOG_DB", value);
      expect(defaultDbPath()).toBe(value);
    },
  );
});

describe("FRICTION_LOG_CONFIG resolution", () => {
  it("unset falls back to the XDG config home default", () => {
    expect(defaultConfigPath()).toBe(XDG_CONFIG_DEFAULT_CONFIG);
  });

  it('empty value counts as unset and falls back to the default ("" -> default)', () => {
    setEnv("FRICTION_LOG_CONFIG", EMPTY);
    expect(defaultConfigPath()).toBe(XDG_CONFIG_DEFAULT_CONFIG);
  });

  it("whitespace-only value counts as unset and falls back to the default", () => {
    setEnv("FRICTION_LOG_CONFIG", BLANK);
    expect(defaultConfigPath()).toBe(XDG_CONFIG_DEFAULT_CONFIG);
  });

  it("a set value wins over the default", () => {
    const p = join(scratch, "explicit", "config.yml");
    setEnv("FRICTION_LOG_CONFIG", p);
    expect(defaultConfigPath()).toBe(p);
  });

  it("a relative value is kept as given (resolved against the working directory)", () => {
    setEnv("FRICTION_LOG_CONFIG", "config.yml");
    expect(defaultConfigPath()).toBe("config.yml");
  });
});

describe("FRICTION_LOG_MARKDOWN_DIR resolution", () => {
  it("unset falls back to the XDG data home default", () => {
    expect(defaultMarkdownSinkDir()).toBe(XDG_DATA_DEFAULT_MARKDOWN);
  });

  it('empty value counts as unset and falls back to the default ("" -> default)', () => {
    setEnv("FRICTION_LOG_MARKDOWN_DIR", EMPTY);
    expect(defaultMarkdownSinkDir()).toBe(XDG_DATA_DEFAULT_MARKDOWN);
  });

  it("whitespace-only value counts as unset and falls back to the default", () => {
    setEnv("FRICTION_LOG_MARKDOWN_DIR", BLANK);
    expect(defaultMarkdownSinkDir()).toBe(XDG_DATA_DEFAULT_MARKDOWN);
  });

  it("a set value wins over the default", () => {
    const p = join(scratch, "notes");
    setEnv("FRICTION_LOG_MARKDOWN_DIR", p);
    expect(defaultMarkdownSinkDir()).toBe(p);
  });

  it("a relative value is kept as given (resolved against the working directory)", () => {
    setEnv("FRICTION_LOG_MARKDOWN_DIR", "notes");
    expect(defaultMarkdownSinkDir()).toBe("notes");
  });
});

describe("XDG_DATA_HOME resolution", () => {
  it("unset gives the homedir default for the db path", () => {
    expect(defaultDbPath()).toBe(XDG_DATA_DEFAULT_DB);
  });

  it('empty value counts as unset and gives the homedir default ("" -> homedir)', () => {
    setEnv("XDG_DATA_HOME", EMPTY);
    expect(defaultDbPath()).toBe(XDG_DATA_DEFAULT_DB);
  });

  it("whitespace-only value counts as unset and gives the homedir default", () => {
    setEnv("XDG_DATA_HOME", BLANK);
    expect(defaultDbPath()).toBe(XDG_DATA_DEFAULT_DB);
  });

  it("a set value wins for both the db and the markdown dir", () => {
    const xdg = join(scratch, "data");
    setEnv("XDG_DATA_HOME", xdg);
    expect(defaultDbPath()).toBe(join(xdg, "friction-log", "db.sqlite"));
    expect(defaultMarkdownSinkDir()).toBe(
      join(xdg, "friction-log", "frictions"),
    );
  });

  it.each([
    ["a plain relative path", ".local/share"],
    ["a path relative to the current directory", "./data"],
    ["a path relative to the parent directory", "../data"],
    ["the current directory", "."],
  ])(
    "a relative value (%s) counts as unset and gives the homedir default",
    (_label, value) => {
      setEnv("XDG_DATA_HOME", value);
      expect(defaultDbPath()).toBe(XDG_DATA_DEFAULT_DB);
      expect(defaultMarkdownSinkDir()).toBe(XDG_DATA_DEFAULT_MARKDOWN);
    },
  );
});

describe("XDG_CONFIG_HOME resolution", () => {
  it("unset gives the homedir default for the config path", () => {
    expect(defaultConfigPath()).toBe(XDG_CONFIG_DEFAULT_CONFIG);
  });

  it('empty value counts as unset and gives the homedir default ("" -> homedir)', () => {
    setEnv("XDG_CONFIG_HOME", EMPTY);
    expect(defaultConfigPath()).toBe(XDG_CONFIG_DEFAULT_CONFIG);
  });

  it("whitespace-only value counts as unset and gives the homedir default", () => {
    setEnv("XDG_CONFIG_HOME", BLANK);
    expect(defaultConfigPath()).toBe(XDG_CONFIG_DEFAULT_CONFIG);
  });

  it("a set value wins for the config path", () => {
    const xdg = join(scratch, "config");
    setEnv("XDG_CONFIG_HOME", xdg);
    expect(defaultConfigPath()).toBe(join(xdg, "friction-log", "config.yml"));
  });

  it.each([
    ["a plain relative path", ".config"],
    ["a path relative to the current directory", "./config"],
    ["a path relative to the parent directory", "../config"],
    ["the current directory", "."],
  ])(
    "a relative value (%s) counts as unset and gives the homedir default",
    (_label, value) => {
      setEnv("XDG_CONFIG_HOME", value);
      expect(defaultConfigPath()).toBe(XDG_CONFIG_DEFAULT_CONFIG);
    },
  );
});

describe("combination: which input wins", () => {
  it("empty FRICTION_LOG_DB with a set XDG_DATA_HOME uses the XDG data home", () => {
    const xdg = join(scratch, "data");
    setEnv("FRICTION_LOG_DB", EMPTY);
    setEnv("XDG_DATA_HOME", xdg);
    expect(defaultDbPath()).toBe(join(xdg, "friction-log", "db.sqlite"));
  });

  it("empty FRICTION_LOG_DB with a whitespace-only XDG_DATA_HOME falls back to homedir", () => {
    setEnv("FRICTION_LOG_DB", EMPTY);
    setEnv("XDG_DATA_HOME", BLANK);
    expect(defaultDbPath()).toBe(XDG_DATA_DEFAULT_DB);
  });

  it("both FRICTION_LOG_DB and XDG_DATA_HOME empty give the homedir default", () => {
    setEnv("FRICTION_LOG_DB", EMPTY);
    setEnv("XDG_DATA_HOME", EMPTY);
    expect(defaultDbPath()).toBe(XDG_DATA_DEFAULT_DB);
  });

  it("a set FRICTION_LOG_DB wins over a set XDG_DATA_HOME", () => {
    setEnv("FRICTION_LOG_DB", join(scratch, "db.sqlite"));
    setEnv("XDG_DATA_HOME", join(scratch, "data"));
    expect(defaultDbPath()).toBe(join(scratch, "db.sqlite"));
  });

  it("empty FRICTION_LOG_CONFIG with a set XDG_CONFIG_HOME uses the XDG config home", () => {
    const xdg = join(scratch, "config");
    setEnv("FRICTION_LOG_CONFIG", EMPTY);
    setEnv("XDG_CONFIG_HOME", xdg);
    expect(defaultConfigPath()).toBe(join(xdg, "friction-log", "config.yml"));
  });

  it("empty FRICTION_LOG_CONFIG with a whitespace-only XDG_CONFIG_HOME falls back to homedir", () => {
    setEnv("FRICTION_LOG_CONFIG", EMPTY);
    setEnv("XDG_CONFIG_HOME", BLANK);
    expect(defaultConfigPath()).toBe(XDG_CONFIG_DEFAULT_CONFIG);
  });

  it("both FRICTION_LOG_CONFIG and XDG_CONFIG_HOME empty give the homedir default", () => {
    setEnv("FRICTION_LOG_CONFIG", EMPTY);
    setEnv("XDG_CONFIG_HOME", EMPTY);
    expect(defaultConfigPath()).toBe(XDG_CONFIG_DEFAULT_CONFIG);
  });

  it("a set FRICTION_LOG_CONFIG wins over a set XDG_CONFIG_HOME", () => {
    setEnv("FRICTION_LOG_CONFIG", join(scratch, "config.yml"));
    setEnv("XDG_CONFIG_HOME", join(scratch, "config"));
    expect(defaultConfigPath()).toBe(join(scratch, "config.yml"));
  });

  it("an empty FRICTION_LOG_DB with a relative XDG_DATA_HOME falls back to homedir", () => {
    setEnv("FRICTION_LOG_DB", EMPTY);
    setEnv("XDG_DATA_HOME", ".local/share");
    expect(defaultDbPath()).toBe(XDG_DATA_DEFAULT_DB);
  });

  it("a relative FRICTION_LOG_DB wins over a relative XDG_DATA_HOME", () => {
    setEnv("FRICTION_LOG_DB", "store.sqlite");
    setEnv("XDG_DATA_HOME", ".local/share");
    expect(defaultDbPath()).toBe("store.sqlite");
  });

  it("an empty FRICTION_LOG_CONFIG with a relative XDG_CONFIG_HOME falls back to homedir", () => {
    setEnv("FRICTION_LOG_CONFIG", EMPTY);
    setEnv("XDG_CONFIG_HOME", ".config");
    expect(defaultConfigPath()).toBe(XDG_CONFIG_DEFAULT_CONFIG);
  });
});

describe("FrictionDb refuses an empty explicit path", () => {
  // A silent fallback to the default location would create the db under
  // XDG_DATA_HOME, so point that into the scratch dir and require that
  // nothing appears there after a refused call.
  function expectNoFallbackDb(): void {
    setEnv("XDG_DATA_HOME", join(scratch, "data"));
    expect(existsSync(join(scratch, "data"))).toBe(false);
    expect(existsSync(join(scratch, "data", "friction-log", "db.sqlite"))).toBe(
      false,
    );
  }

  it('new FrictionDb("") throws, creates nothing, and does not fall back', () => {
    expect(() => new FrictionDb(EMPTY)).toThrow(/database path is empty/);
    expectNoFallbackDb();
    expect(existsSync(join(scratch, "data", "friction-log"))).toBe(false);
  });

  it('new FrictionDb("   ") throws, creates nothing, and does not fall back', () => {
    expect(() => new FrictionDb(BLANK)).toThrow(/database path is empty/);
    expectNoFallbackDb();
    expect(existsSync(join(scratch, "data", "friction-log"))).toBe(false);
  });

  it(":memory: still works", () => {
    const db = new FrictionDb(":memory:");
    try {
      expect(db.schemaVersion()).toBe(3);
    } finally {
      db.close();
    }
  });

  it("a real path still creates its parent directory and opens", () => {
    const p = join(scratch, "deep", "nested", "db.sqlite");
    const db = new FrictionDb(p);
    try {
      expect(existsSync(p)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('runLog({ dbPath: "" }) rejects and runList({ dbPath: "" }) rejects', () => {
    // A refused command must not reach a config either, so a hypothetical
    // fallback could never pick up a real config file or write anywhere.
    setEnv("XDG_DATA_HOME", join(scratch, "data"));
    setEnv("XDG_CONFIG_HOME", join(scratch, "cfg"));
    setEnv("FRICTION_LOG_CONFIG", join(scratch, "none.yml"));
    expect(() => runLog({ title: "x", dbPath: EMPTY })).toThrow(
      /database path is empty/,
    );
    expect(() => runLog({ title: "x", dbPath: BLANK })).toThrow(
      /database path is empty/,
    );
    expect(() => runList({ dbPath: EMPTY })).toThrow(/database path is empty/);
    expect(existsSync(join(scratch, "data", "friction-log", "db.sqlite"))).toBe(
      false,
    );
  });
});

describe("loadConfig and the markdown sink refuse an empty path", () => {
  it('loadConfig("") and loadConfig("   ") throw with no fallback', () => {
    expect(() => loadConfig(EMPTY)).toThrow(/config path is empty/);
    expect(() => loadConfig(BLANK)).toThrow(/config path is empty/);
  });

  it("loadConfig() with no argument still resolves the env-aware default", () => {
    setEnv("FRICTION_LOG_CONFIG", EMPTY);
    setEnv("XDG_CONFIG_HOME", join(scratch, "config"));
    expect(loadConfig().sinks).toEqual({});
  });

  it('new MarkdownFileSink("") and ("   ") throw for an empty base dir', () => {
    setEnv("FRICTION_LOG_MARKDOWN_DIR", join(scratch, "notes"));
    expect(() => new MarkdownFileSink(EMPTY)).toThrow(
      /base directory is empty/,
    );
    expect(() => new MarkdownFileSink(BLANK)).toThrow(
      /base directory is empty/,
    );
    // The refused constructor created nothing, and did not fall back either.
    expect(existsSync(join(scratch, "notes"))).toBe(false);
  });

  it('sinkTarget "" keeps its meaning: falsy target falls back to the base dir', async () => {
    const baseDir = join(scratch, "notes");
    const sink = new MarkdownFileSink(baseDir);
    const t = loadTemplate("tool-error");
    const f: Friction = {
      id: 7,
      sessionId: null,
      toolSurface: "mcp:x/y",
      title: "empty sink target",
      description: "d",
      capturedAt: "2026-05-17T19:00:00.000Z",
      severity: null,
      category: "tool-error",
      status: "open",
      recurrenceOfId: null,
      source: "manual",
    };
    const result = await sink.file(f, render(t, f), { sinkTarget: EMPTY });
    expect(result.ok).toBe(true);
    expect(result.sinkTarget.startsWith(join(baseDir, ""))).toBe(true);
    expect(existsSync(result.sinkTarget)).toBe(true);
  });
});

describe("CLI and a second process with an empty env var (real process)", () => {
  let dir: string;
  let baseEnv: NodeJS.ProcessEnv;

  function cli(
    args: string[],
    extraEnv: NodeJS.ProcessEnv = {},
    cwd: string = PKG,
  ) {
    return spawnSync(
      process.execPath,
      ["--import", TSX_LOADER, join(PKG, "src", "cli.ts"), ...args],
      {
        cwd,
        env: { ...baseEnv, ...extraEnv },
        encoding: "utf8",
        timeout: CHILD_KILL_MS,
      },
    );
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "fl-empty-path-cli-"));
    baseEnv = {
      ...process.env,
      HOME: dir,
      XDG_CONFIG_HOME: join(dir, "cfg"),
      XDG_DATA_HOME: join(dir, "data"),
      FRICTION_LOG_CONFIG: join(dir, "none.yml"),
      FRICTION_LOG_SYNC_EXPORT_PATH: "",
      FRICTION_LOG_SYNC_EXPORT_ORIGIN: "",
    };
    for (const k of PATH_ENV_KEYS) delete baseEnv[k];
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it(
    'log --db "" exits non-zero with the empty-path message on stderr',
    () => {
      const r = cli(["log", "--title", "x", "--db", EMPTY]);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("database path is empty");
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    'log --db "   " exits non-zero with the empty-path message on stderr',
    () => {
      const r = cli(["log", "--title", "x", "--db", BLANK]);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("database path is empty");
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    'sync-export --config "" exits non-zero with the empty-config message',
    () => {
      const r = cli(["sync-export", "--config", EMPTY]);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("config path is empty");
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    'FRICTION_LOG_DB="" with XDG_DATA_HOME set: log then list in new processes see the row',
    () => {
      const dataHome = join(dir, "data");
      const env = {
        FRICTION_LOG_DB: EMPTY,
        XDG_DATA_HOME: dataHome,
        FRICTION_LOG_MARKDOWN_DIR: BLANK,
      };
      const logged = cli(["log", "--title", "empty db var row"], env);
      expect(logged.status).toBe(0);
      const listed = cli(["list"], env);
      expect(listed.status).toBe(0);
      expect(listed.stdout).toContain("empty db var row");
      expect(existsSync(join(dataHome, "friction-log", "db.sqlite"))).toBe(
        true,
      );
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "a relative XDG_DATA_HOME is ignored: log in one directory and list in another share the one default store",
    () => {
      const env = { XDG_DATA_HOME: ".xdg-data" };
      const a = join(dir, "a");
      const b = join(dir, "b");
      mkdirSync(a, { recursive: true });
      mkdirSync(b, { recursive: true });
      const logged = cli(["log", "--title", "relative xdg row"], env, a);
      expect(logged.status).toBe(0);
      const listed = cli(["list"], env, b);
      expect(listed.status).toBe(0);
      expect(listed.stdout).toContain("relative xdg row");
      expect(
        existsSync(join(dir, ".local", "share", "friction-log", "db.sqlite")),
      ).toBe(true);
      expect(existsSync(join(a, ".xdg-data"))).toBe(false);
      expect(existsSync(join(b, ".xdg-data"))).toBe(false);
    },
    REAL_PROCESS_TEST_MS,
  );

  it(
    "a relative FRICTION_LOG_DB still names a path under the working directory",
    () => {
      const env = { FRICTION_LOG_DB: "store.sqlite" };
      const a = join(dir, "a");
      const b = join(dir, "b");
      mkdirSync(a, { recursive: true });
      mkdirSync(b, { recursive: true });
      const logged = cli(["log", "--title", "relative db row"], env, a);
      expect(logged.status).toBe(0);
      expect(existsSync(join(a, "store.sqlite"))).toBe(true);
      const listed = cli(["list"], env, a);
      expect(listed.status).toBe(0);
      expect(listed.stdout).toContain("relative db row");
      // Another working directory is another store: the value stayed relative,
      // exactly as it was before a relative XDG value began counting as unset.
      expect(existsSync(join(b, "store.sqlite"))).toBe(false);
    },
    REAL_PROCESS_TEST_MS,
  );
});
