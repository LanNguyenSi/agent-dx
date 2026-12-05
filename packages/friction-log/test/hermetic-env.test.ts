import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

import { loadConfig } from "../src/config.js";
import {
  defaultConfigPath,
  defaultDbPath,
  defaultMarkdownSinkDir,
} from "../src/paths.js";

const PKG = join(import.meta.dirname, "..");
const REAL_PROCESS_TEST_MS = 40_000;
const CHILD_KILL_MS = 15_000;

// FRICTION_LOG_TEST_ROOT is exported by test/setup/hermetic-env.ts. The guard
// only makes sense once that setup has run, so a missing root is a hard fail.
const root = process.env.FRICTION_LOG_TEST_ROOT;
if (!root) {
  throw new Error(
    "hermetic-env: FRICTION_LOG_TEST_ROOT is unset; the hermetic setup did not run",
  );
}

// `under(root, p)` is true when p is root itself or lies below it, judged with
// path.relative (a string prefix would accept a sibling like "/a/ROOTX" for a
// root of "/a/ROOT").
function under(rootPath: string, p: string): boolean {
  const rel = relative(rootPath, p);
  if (isAbsolute(rel)) return false;
  if (rel === "") return true;
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

const PATH_ENV_KEYS = [
  "FRICTION_LOG_DB",
  "FRICTION_LOG_CONFIG",
  "FRICTION_LOG_MARKDOWN_DIR",
  "FRICTION_LOG_SYNC_EXPORT_PATH",
  "FRICTION_LOG_SYNC_EXPORT_ORIGIN",
] as const;
const CREDENTIAL_ENV_KEYS = ["LINEAR_API_KEY", "AGENT_TASKS_TOKEN"] as const;

describe("hermetic test environment", () => {
  it("parks every resolved path under the per-file temp root", () => {
    const paths = [
      homedir(),
      defaultDbPath(),
      defaultConfigPath(),
      defaultMarkdownSinkDir(),
      process.env.XDG_DATA_HOME ?? "",
      process.env.XDG_CONFIG_HOME ?? "",
      process.env.CLAUDE_HOME ?? "",
    ];
    for (const p of paths) {
      expect(under(root, p), `${p} not under ${root}`).toBe(true);
    }
  });

  it("clears the five FRICTION_LOG_* path vars and the two credential vars", () => {
    for (const k of PATH_ENV_KEYS) {
      expect(process.env[k], `${k} should be unset`).toBeUndefined();
    }
    for (const k of CREDENTIAL_ENV_KEYS) {
      expect(process.env[k], `${k} should be unset`).toBeUndefined();
    }
  });

  it("loadConfig() at the default path carries no syncExport", () => {
    expect(loadConfig().syncExport).toBeUndefined();
  });

  it("the passwd home is not a prefix of any resolved path", () => {
    // os.userInfo().homedir reads the passwd entry and is unaffected by HOME,
    // so a leaked path built from the real home still shows it. When the temp
    // root itself sits under the passwd home (the lane puts TMPDIR there), the
    // under-root assertion above already pins every path to the throwaway
    // root, and this passwd-home prefix check would be false for that reason
    // alone, so it is skipped in that case and the root check stands instead.
    const passwdHome = userInfo().homedir;
    if (under(passwdHome, root)) return;
    const paths = [
      homedir(),
      defaultDbPath(),
      defaultConfigPath(),
      defaultMarkdownSinkDir(),
      process.env.CLAUDE_HOME ?? "",
    ];
    for (const p of paths) {
      expect(under(passwdHome, p), `${p} leaked under ${passwdHome}`).toBe(
        false,
      );
    }
  });

  it(
    "a spawned CLI with no --db/--config writes its db under the temp root, and list sees it",
    () => {
      const env = { ...process.env };
      const logged = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          join(PKG, "src", "cli.ts"),
          "log",
          "--title",
          "hermetic child row",
        ],
        {
          cwd: PKG,
          env,
          encoding: "utf8",
          timeout: CHILD_KILL_MS,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      expect(logged.status).toBe(0);
      const dbPath = join(root, ".local", "share", "friction-log", "db.sqlite");
      expect(under(root, dbPath)).toBe(true);
      expect(existsSync(dbPath)).toBe(true);

      const listed = spawnSync(
        process.execPath,
        ["--import", "tsx", join(PKG, "src", "cli.ts"), "list"],
        {
          cwd: PKG,
          env,
          encoding: "utf8",
          timeout: CHILD_KILL_MS,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      expect(listed.status).toBe(0);
      expect(listed.stdout).toContain("hermetic child row");
    },
    REAL_PROCESS_TEST_MS,
  );
});
